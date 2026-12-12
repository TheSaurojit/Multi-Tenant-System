import type { Pool, PoolClient } from 'pg'

/**
 * Cluster-wide CSV export slots.
 *
 * On Vercel every function instance has its own memory, so an in-process
 * semaphore limits nothing globally. Instead, each export takes one of
 * `slots` Postgres TRANSACTION-level advisory locks (see the
 * try_acquire_export_slot() migration) on the same connection that then runs
 * the COPY, inside one transaction:
 *
 *   BEGIN → try_acquire_export_slot() → COPY ... TO STDOUT → COMMIT
 *
 * The lock is released by COMMIT/ROLLBACK, or by Postgres itself if the
 * function crashes or the connection drops, so slots can never leak. This is
 * safe behind transaction-mode poolers (PgBouncer, Neon, Supavisor) because the
 * whole lease is one transaction.
 *
 * Callers that find every slot busy poll (without holding a connection) until
 * `timeoutMs`; at most `maxLocalWaiters` may wait per instance.
 */

/** Advisory-lock namespace for export slots: ASCII "EXPT". */
export const EXPORT_SLOT_LOCK_NAMESPACE = 0x45585054

export interface ExportSlotLease {
  /** Connection holding the slot; run the export on it, inside the open transaction. */
  client: PoolClient
  slot: number
  /** Commit (export finished) or roll back, and return the connection to the pool. Idempotent. */
  finish(): Promise<void>
  /** Drop the connection without reusing it (stream error / client cancelled). Idempotent. */
  abandon(): void
}

export interface ExportSlotGateOptions {
  pool: Pick<Pool, 'connect'>
  slots: number
  maxLocalWaiters: number
  pollIntervalMs?: number
  random?: () => number
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
}

function sleepUnlessAborted(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const timer = setTimeout(done, Math.max(0, ms))
    function done() {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    signal?.addEventListener('abort', done, { once: true })
  })
}

export function createExportSlotGate(options: ExportSlotGateOptions) {
  const {
    pool,
    slots,
    maxLocalWaiters,
    pollIntervalMs = 250,
    random = Math.random,
    sleep = sleepUnlessAborted,
  } = options
  let localWaiters = 0

  async function tryAcquireOnce(): Promise<ExportSlotLease | null> {
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const res = await client.query<{ slot: number | null }>(
        'SELECT try_acquire_export_slot($1, $2) AS slot',
        [EXPORT_SLOT_LOCK_NAMESPACE, slots]
      )
      const slot = res.rows[0]?.slot ?? null
      if (slot === null) {
        await client.query('ROLLBACK')
        client.release()
        return null
      }

      let settled = false
      return {
        client,
        slot,
        async finish() {
          if (settled) return
          settled = true
          try {
            await client.query('COMMIT')
            client.release()
          } catch {
            client.release(true)
          }
        },
        abandon() {
          if (settled) return
          settled = true
          // Destroying the connection ends the transaction server-side, which frees the slot.
          client.release(true)
        },
      }
    } catch (err) {
      client.release(true)
      throw err
    }
  }

  return {
    /** Exports currently waiting for a slot on this instance. */
    get waitingCount() {
      return localWaiters
    },

    /** Returns a lease, or null if no slot freed up within timeoutMs (or the request was aborted). */
    async acquire({ timeoutMs, signal }: { timeoutMs: number; signal?: AbortSignal }): Promise<ExportSlotLease | null> {
      if (signal?.aborted) return null
      const deadline = Date.now() + Math.max(0, timeoutMs)
      let waiting = false
      try {
        for (;;) {
          const lease = await tryAcquireOnce()
          if (lease) {
            if (signal?.aborted) {
              await lease.finish()
              return null
            }
            return lease
          }
          if (!waiting) {
            if (localWaiters >= maxLocalWaiters) return null
            waiting = true
            localWaiters += 1
          }
          const remaining = deadline - Date.now()
          if (remaining <= 0 || signal?.aborted) return null
          const jitter = Math.floor(random() * pollIntervalMs * 0.5)
          await sleep(Math.min(remaining, pollIntervalMs + jitter), signal)
          if (signal?.aborted) return null
        }
      } finally {
        if (waiting) localWaiters -= 1
      }
    },
  }
}
