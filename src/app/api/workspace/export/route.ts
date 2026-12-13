import { NextRequest, NextResponse } from 'next/server'
import { to as copyTo } from 'pg-copy-streams'
import { requireAuthUser } from '@/lib/auth'
import { pool, exportPool } from '@/lib/db'
import { assertPermission } from '@/lib/permissions'
import { checkRateLimit, peekRateLimit, type CheckRateLimitOptions } from '@/lib/rate-limit'
import { getPlanLimits } from '@/lib/plans'
import { ExportCsvFilterSchema } from '@/lib/validations'
import { resolveDateRange } from '@/lib/analytics-engine'
import { logAuditEvent } from '@/lib/audit'
import {
  COPY_SELECT_COLUMNS_SQL,
  createDurationEwma,
  getExportConcurrencyMax,
  getExportMaxQueued,
  getExportQueueTimeoutMs,
  getExportRateLimit,
} from '@/lib/export-utils'
import { createExportSlotGate } from '@/lib/export-slots'
import { EXPORT_ERROR_CODES, estimateCapacityRetryAfterSeconds } from '@/lib/export-retry-policy'

// Cluster-wide: EXPORT_CONCURRENCY_MAX exports at once across ALL instances.
const exportConcurrencyMax = getExportConcurrencyMax()
const exportQueueTimeoutMs = getExportQueueTimeoutMs()
const exportSlotGate = createExportSlotGate({
  pool: exportPool,
  slots: exportConcurrencyMax,
  maxLocalWaiters: getExportMaxQueued(),
})
// Average time an export holds a slot (acquire → stream end); feeds Retry-After.
const exportSlotHoldEwma = createDurationEwma(1500)

const EXPORT_RATE_WINDOW_MS = 5 * 60 * 1000
// Fixed window: Upstash reports the exact moment the quota resets, so the
// Retry-After / "try again in N min" we show users is accurate. (A sliding
// window's `reset` is only the end of the current bucket, not when the caller
// is actually allowed again.)
const EXPORT_RATE_OPTIONS: CheckRateLimitOptions = { algorithm: 'fixedWindow' }

function rateLimitedResponse(resetInSeconds: number) {
  return NextResponse.json(
    {
      error: 'Too many export requests. Please try again shortly.',
      code: EXPORT_ERROR_CODES.RATE_LIMITED,
      retryAfterSeconds: Math.max(1, resetInSeconds),
    },
    { status: 429, headers: { 'Retry-After': String(Math.max(1, resetInSeconds)) } }
  )
}

export async function GET(req: NextRequest) {
  try {
    const user = await requireAuthUser()
    assertPermission(user.role, 'data:export')

    // Peek only: a request that is later turned away for capacity (and retried
    // by the client) must not burn the user's quota. The token is consumed
    // once the export actually gets a slot.
    const maxExports = getExportRateLimit()
    const rateKey = `export:${user.id}`
    const exportRatePeek = await peekRateLimit(rateKey, maxExports, EXPORT_RATE_WINDOW_MS, EXPORT_RATE_OPTIONS)
    if (!exportRatePeek.allowed) {
      return rateLimitedResponse(exportRatePeek.resetInSeconds)
    }

    const currentMembership = user.memberships.find((m) => m.orgId === user.activeOrgId)
    const plan = currentMembership?.plan || 'FREE'
    const planLimits = getPlanLimits(plan)

    if (!planLimits.canExportCsv) {
      return NextResponse.json(
        {
          error: `CSV export is not available on your ${planLimits.name} plan. Upgrade to Pro or Advanced to export data.`,
        },
        { status: 403 }
      )
    }

    const searchParams = req.nextUrl.searchParams
    const rawParams = {
      datasetId: searchParams.get('datasetId') || undefined,
      range: searchParams.get('range') || undefined,
      startDate: searchParams.get('startDate') || undefined,
      endDate: searchParams.get('endDate') || undefined,
      category: searchParams.get('category') || undefined,
    }

    const parsed = ExportCsvFilterSchema.safeParse(rawParams)
    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Invalid export filter parameters.' },
        { status: 400 }
      )
    }
    const { datasetId, range, startDate: customStartDate, endDate: customEndDate, category } = parsed.data

    const retentionCutoff = new Date(Date.now() - planLimits.retentionDays * 24 * 60 * 60 * 1000)

    const { startDate: filterStart, endDate: filterEnd } = resolveDateRange({
      range,
      startDate: customStartDate,
      endDate: customEndDate,
    })

    let effectiveStartDate = filterStart
    if (!effectiveStartDate || effectiveStartDate < retentionCutoff) {
      effectiveStartDate = retentionCutoff
    }

    // Identify target completed dataset(s) upfront.
    let completedDatasets: Array<[string, string]> = []
    let allWorkspaceDatasetsCompleted = false

    if (datasetId && datasetId !== 'all') {
      const dsRes = await pool.query({
        text: `SELECT id, type FROM "Dataset"
               WHERE "organizationId" = $1 AND "workspaceId" = $2 AND status = 'COMPLETED' AND id = $3
               ORDER BY "createdAt" DESC`,
        values: [user.activeOrgId, user.activeWorkspaceId, datasetId],
        rowMode: 'array',
      })
      completedDatasets = dsRes.rows as Array<[string, string]>
    } else {
      const dsRes = await pool.query({
        text: `SELECT id, type, status FROM "Dataset"
               WHERE "organizationId" = $1 AND "workspaceId" = $2
               ORDER BY "createdAt" DESC`,
        values: [user.activeOrgId, user.activeWorkspaceId],
        rowMode: 'array',
      })
      const allRows = dsRes.rows as Array<[string, string, string]>
      const completedRows = allRows.filter((r) => r[2] === 'COMPLETED')
      completedDatasets = completedRows.map((r) => [r[0], r[1]])
      allWorkspaceDatasetsCompleted = allRows.length > 0 && completedRows.length === allRows.length
    }

    const isMarketing = completedDatasets[0]?.[1] === 'MARKETING'
    const dateTag = new Date().toISOString().split('T')[0]
    const headerRow = isMarketing
      ? 'Date,Category,SubCategory,Spend,Impressions,Conversions,Region,Channel\r\n'
      : 'Date,Category,SubCategory,Revenue,Cost,UnitsSold,Region,Channel\r\n'

    // Never pre-compress or set Content-Encoding: gzip here; Next.js / Vercel
    // handles HTTP compression based on the client's Accept-Encoding header.
    const responseHeaders: Record<string, string> = {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="workspace-export-${dateTag}.csv"`,
      'Cache-Control': 'no-cache, no-store',
      'X-Content-Type-Options': 'nosniff',
    }

    // Every delivered export must have an audit record, so this is awaited before
    // any CSV is sent and throws if the write fails: no record, no export.
    const recordExportAudit = () =>
      logAuditEvent({
        organizationId: user.activeOrgId,
        userId: user.id,
        action: 'SETTINGS_UPDATED',
        entityType: 'Workspace',
        entityId: user.activeWorkspaceId,
        details: {
          event: 'CSV_EXPORT',
          filters: rawParams,
        },
        throwOnError: true,
      })

    if (completedDatasets.length === 0) {
      const emptyRate = await checkRateLimit(rateKey, maxExports, EXPORT_RATE_WINDOW_MS, EXPORT_RATE_OPTIONS)
      if (!emptyRate.allowed) {
        return rateLimitedResponse(emptyRate.resetInSeconds)
      }
      await recordExportAudit()
      return new Response(headerRow, { status: 200, headers: responseHeaders })
    }

    // Cluster-wide slot (Postgres advisory lock), held by `lease.client` inside an
    // open transaction until the COPY finishes. See src/lib/export-slots.ts.
    const lease = await exportSlotGate.acquire({
      timeoutMs: exportQueueTimeoutMs,
      signal: req.signal,
    })
    if (!lease) {
      const retryAfterSeconds = estimateCapacityRetryAfterSeconds({
        queued: exportSlotGate.waitingCount,
        slots: exportConcurrencyMax,
        avgHoldMs: exportSlotHoldEwma.valueMs,
      })
      return NextResponse.json(
        {
          error: 'Export capacity is currently full. Please retry shortly.',
          code: EXPORT_ERROR_CODES.CAPACITY_FULL,
          retryAfterSeconds,
        },
        { status: 429, headers: { 'Retry-After': String(retryAfterSeconds) } }
      )
    }

    const slotAcquiredAt = Date.now()
    const recordHold = () => exportSlotHoldEwma.record(Date.now() - slotAcquiredAt)
    let released = false
    // Success → COMMIT (frees the slot) and reuse the connection; failure/cancel →
    // drop the connection, which ends the transaction and frees the slot server-side.
    const releaseClient = (destroy = false) => {
      if (released) return
      released = true
      recordHold()
      if (destroy) {
        lease.abandon()
      } else {
        void lease.finish()
      }
    }

    // The export is going to run: consume the quota token now.
    let exportRate: Awaited<ReturnType<typeof checkRateLimit>>
    try {
      exportRate = await checkRateLimit(rateKey, maxExports, EXPORT_RATE_WINDOW_MS, EXPORT_RATE_OPTIONS)
    } catch (rateErr) {
      releaseClient(false)
      throw rateErr
    }
    if (!exportRate.allowed) {
      // Lost a race with a parallel request from the same user since the peek.
      releaseClient(false)
      return rateLimitedResponse(exportRate.resetInSeconds)
    }

    const client = lease.client

    try {
      const esc = (v: string) => client.escapeLiteral(v)
      const toUtcTimestamp = (d: Date) => `${esc(d.toISOString().replace('Z', ''))}::timestamp`
      const clauses: string[] = [
        `dp."workspaceId" = ${esc(user.activeWorkspaceId)}`,
        `dp."organizationId" = ${esc(user.activeOrgId)}`,
        `dp.date >= ${toUtcTimestamp(effectiveStartDate)}`,
      ]

      // When all datasets in the workspace are COMPLETED and no specific datasetId
      // was requested, skip the datasetId predicate so Postgres scans the
      // (workspaceId, date DESC, id DESC) index directly.
      if (!allWorkspaceDatasetsCompleted) {
        const completedIds = completedDatasets.map((d) => d[0])
        if (completedIds.length === 1) {
          clauses.push(`dp."datasetId" = ${esc(completedIds[0])}`)
        } else {
          clauses.push(`dp."datasetId" = ANY(ARRAY[${completedIds.map(esc).join(', ')}]::text[])`)
        }
      }

      if (filterEnd) {
        clauses.push(`dp.date <= ${toUtcTimestamp(filterEnd)}`)
      }

      if (category && category !== 'all') {
        clauses.push(`dp.category = ${esc(category)}`)
      }

      const maxRows = Math.max(1, Math.floor(planLimits.maxRowsPerCsv))
      const copySql = `COPY (
        SELECT ${COPY_SELECT_COLUMNS_SQL}
        FROM "DataPoint" dp
        WHERE ${clauses.join(' AND ')}
        ORDER BY dp.date DESC, dp.id DESC
        LIMIT ${maxRows}
      ) TO STDOUT WITH (FORMAT csv)`

      const copyStream = client.query(copyTo(copySql))
      const encoder = new TextEncoder()
      const FLUSH_THRESHOLD = 64 * 1024
      let pendingChunks: Buffer[] = []
      let pendingBytes = 0

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          let closed = false

          const flushPending = () => {
            if (pendingBytes === 0) return
            const out = pendingChunks.length === 1 ? pendingChunks[0] : Buffer.concat(pendingChunks, pendingBytes)
            pendingChunks = []
            pendingBytes = 0
            controller.enqueue(out)
          }

          // Emit CSV header immediately so first bytes arrive right away.
          controller.enqueue(encoder.encode(headerRow))

          copyStream.on('data', (chunk: Buffer) => {
            if (closed) return
            pendingChunks.push(chunk)
            pendingBytes += chunk.length
            if (pendingBytes >= FLUSH_THRESHOLD) {
              flushPending()
              if (controller.desiredSize !== null && controller.desiredSize <= 0) {
                copyStream.pause()
              }
            }
          })

          copyStream.on('end', () => {
            releaseClient(false)
            if (!closed) {
              flushPending()
              closed = true
              controller.close()
            }
          })

          copyStream.on('error', (err: Error) => {
            console.error('[Export COPY Stream Error]', err)
            pendingChunks = []
            pendingBytes = 0
            releaseClient(true)
            if (!closed) {
              closed = true
              controller.error(err)
            }
          })
        },
        pull() {
          copyStream.resume()
        },
        cancel() {
          pendingChunks = []
          pendingBytes = 0
          copyStream.destroy()
          releaseClient(true)
        },
      })

      // Runs while Postgres works on the COPY, so it adds little or no delay. If it
      // fails, the catch below drops the connection and nothing has been sent.
      await recordExportAudit()

      return new Response(stream, {
        status: 200,
        headers: responseHeaders,
      })
    } catch (innerErr) {
      releaseClient(true)
      throw innerErr
    }
  } catch (err: unknown) {
    const rawMsg = err instanceof Error ? err.message : String(err)

    if (rawMsg.includes('NEXT_REDIRECT') || rawMsg.includes('Unauthorized')) {
      return NextResponse.json(
        { error: 'Unauthorized. Please sign in to export workspace data.' },
        { status: 401 }
      )
    }

    if (rawMsg.startsWith('Forbidden:')) {
      return NextResponse.json(
        { error: 'You do not have permission to export workspace data.' },
        { status: 403 }
      )
    }

    console.error('[Export Route Error]', err)
    return NextResponse.json(
      { error: 'An unexpected error occurred while generating the CSV export. Please try again later.' },
      { status: 500 }
    )
  }
}
