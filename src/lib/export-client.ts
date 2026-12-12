/**
 * Browser-side CSV export download with the retry contract from
 * export-retry-policy.ts:
 *
 * - 429 EXPORT_CAPACITY_FULL  → wait Retry-After (+ jitter) and retry, up to
 *   EXPORT_MAX_CAPACITY_RETRIES times ("Preparing export…" in the UI).
 * - 429 EXPORT_RATE_LIMITED   → stop; report when the quota resets.
 * - 5xx / network error / download cut off mid-stream → retry
 *   EXPORT_MAX_TRANSIENT_RETRIES time(s), then report.
 *
 * A cut-off download is detected two ways: response.blob() rejects when the
 * connection drops before the chunked body completes, and a complete export
 * always ends with a newline (header row ends "\r\n", every COPY row ends "\n").
 *
 * Pure and dependency-injected so it can be unit-tested without a browser.
 */
import {
  EXPORT_CAPACITY_RETRY_AFTER_MAX_SEC,
  EXPORT_ERROR_CODES,
  EXPORT_MAX_CAPACITY_RETRIES,
  EXPORT_MAX_TRANSIENT_RETRIES,
  EXPORT_RETRY_JITTER_MS,
  EXPORT_TRANSIENT_RETRY_BASE_MS,
} from './export-retry-policy'

export type ExportDownloadErrorKind =
  | 'rate_limited'
  | 'capacity'
  | 'incomplete'
  | 'server'
  | 'network'
  | 'forbidden'
  | 'unauthorized'
  | 'bad_request'
  | 'aborted'

export class ExportDownloadError extends Error {
  readonly kind: ExportDownloadErrorKind
  readonly retryAfterSeconds?: number

  constructor(kind: ExportDownloadErrorKind, message: string, retryAfterSeconds?: number) {
    super(message)
    this.name = 'ExportDownloadError'
    this.kind = kind
    this.retryAfterSeconds = retryAfterSeconds
  }
}

export type ExportPhase =
  | { phase: 'requesting' }
  | { phase: 'waiting_for_capacity'; attempt: number; maxAttempts: number; waitMs: number }
  | { phase: 'retrying_after_error'; reason: 'server' | 'network' | 'incomplete'; waitMs: number }
  | { phase: 'downloading' }

export interface DownloadExportOptions {
  signal?: AbortSignal
  onPhase?: (phase: ExportPhase) => void
  fetchImpl?: typeof fetch
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  random?: () => number
  maxCapacityRetries?: number
  maxTransientRetries?: number
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new ExportDownloadError('aborted', 'Export cancelled.'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, Math.max(0, ms))
    const onAbort = () => {
      clearTimeout(timer)
      reject(new ExportDownloadError('aborted', 'Export cancelled.'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function isAbort(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true
  if (err instanceof ExportDownloadError) return err.kind === 'aborted'
  return err instanceof Error && err.name === 'AbortError'
}

function parseRetryAfterSeconds(res: Response, body: { retryAfterSeconds?: unknown } | null): number | undefined {
  const header = Number(res.headers.get('retry-after'))
  if (Number.isFinite(header) && header > 0) return header
  const fromBody = Number(body?.retryAfterSeconds)
  if (Number.isFinite(fromBody) && fromBody > 0) return fromBody
  return undefined
}

async function readJsonBody(res: Response): Promise<{ error?: string; code?: string; retryAfterSeconds?: unknown } | null> {
  try {
    return (await res.json()) as { error?: string; code?: string; retryAfterSeconds?: unknown }
  } catch {
    return null
  }
}

async function endsWithNewline(blob: Blob): Promise<boolean> {
  if (blob.size === 0) return false
  const tail = await blob.slice(blob.size - 1).text()
  return tail === '\n'
}

export async function downloadExportCsv(url: string, options: DownloadExportOptions = {}): Promise<Blob> {
  const {
    signal,
    onPhase,
    fetchImpl = fetch,
    sleep = abortableSleep,
    random = Math.random,
    maxCapacityRetries = EXPORT_MAX_CAPACITY_RETRIES,
    maxTransientRetries = EXPORT_MAX_TRANSIENT_RETRIES,
  } = options

  let capacityRetries = 0
  let transientRetries = 0

  const retryTransient = async (
    reason: 'server' | 'network' | 'incomplete',
    finalError: ExportDownloadError
  ): Promise<void> => {
    if (transientRetries >= maxTransientRetries) throw finalError
    transientRetries += 1
    const waitMs = EXPORT_TRANSIENT_RETRY_BASE_MS + Math.floor(random() * EXPORT_RETRY_JITTER_MS)
    onPhase?.({ phase: 'retrying_after_error', reason, waitMs })
    await sleep(waitMs, signal)
  }

  for (;;) {
    onPhase?.({ phase: 'requesting' })

    let res: Response
    try {
      res = await fetchImpl(url, { signal, cache: 'no-store' })
    } catch (err) {
      if (isAbort(err, signal)) throw new ExportDownloadError('aborted', 'Export cancelled.')
      await retryTransient(
        'network',
        new ExportDownloadError('network', 'Could not reach the server. Check your connection and try again.')
      )
      continue
    }

    if (res.status === 429) {
      const body = await readJsonBody(res)
      const retryAfterSeconds = parseRetryAfterSeconds(res, body)
      // Older servers send no code: a long Retry-After can only be the per-user quota.
      const isRateLimited =
        body?.code === EXPORT_ERROR_CODES.RATE_LIMITED ||
        (!body?.code && (retryAfterSeconds ?? 0) > EXPORT_CAPACITY_RETRY_AFTER_MAX_SEC)
      if (isRateLimited) {
        throw new ExportDownloadError(
          'rate_limited',
          body?.error || 'Too many export requests.',
          retryAfterSeconds
        )
      }
      if (capacityRetries >= maxCapacityRetries) {
        throw new ExportDownloadError(
          'capacity',
          'Exports are very busy right now. Please try again in a minute.',
          retryAfterSeconds
        )
      }
      capacityRetries += 1
      const waitMs = (retryAfterSeconds ?? 1) * 1000 + Math.floor(random() * EXPORT_RETRY_JITTER_MS)
      onPhase?.({ phase: 'waiting_for_capacity', attempt: capacityRetries, maxAttempts: maxCapacityRetries, waitMs })
      await sleep(waitMs, signal)
      continue
    }

    if (res.status >= 500) {
      const body = await readJsonBody(res)
      await retryTransient(
        'server',
        new ExportDownloadError('server', body?.error || 'The export failed on the server. Please try again later.')
      )
      continue
    }

    if (!res.ok) {
      const body = await readJsonBody(res)
      const kind: ExportDownloadErrorKind =
        res.status === 401 ? 'unauthorized' : res.status === 403 ? 'forbidden' : 'bad_request'
      throw new ExportDownloadError(kind, body?.error || 'Failed to export CSV.')
    }

    onPhase?.({ phase: 'downloading' })
    let blob: Blob
    try {
      blob = await res.blob()
    } catch (err) {
      if (isAbort(err, signal)) throw new ExportDownloadError('aborted', 'Export cancelled.')
      await retryTransient(
        'incomplete',
        new ExportDownloadError('incomplete', 'The export was interrupted before it finished. Please try again.')
      )
      continue
    }

    if (!(await endsWithNewline(blob))) {
      await retryTransient(
        'incomplete',
        new ExportDownloadError('incomplete', 'The export was interrupted before it finished. Please try again.')
      )
      continue
    }

    return blob
  }
}

function formatWait(seconds: number): string {
  if (seconds < 60) return `${Math.max(1, Math.ceil(seconds))} s`
  const minutes = Math.ceil(seconds / 60)
  return minutes === 1 ? '1 min' : `${minutes} min`
}

/** User-facing message for an export failure. Returns null for a user-initiated cancel. */
export function describeExportError(err: unknown): string | null {
  if (!(err instanceof ExportDownloadError)) {
    return err instanceof Error && err.message ? err.message : 'CSV export failed.'
  }
  switch (err.kind) {
    case 'aborted':
      return null
    case 'rate_limited':
      return err.retryAfterSeconds
        ? `You've reached the export limit. Try again in ${formatWait(err.retryAfterSeconds)}.`
        : "You've reached the export limit. Please try again later."
    default:
      return err.message
  }
}
