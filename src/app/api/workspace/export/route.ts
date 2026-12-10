import { NextRequest, NextResponse } from 'next/server'
import type { PoolClient } from 'pg'
import { to as copyTo } from 'pg-copy-streams'
import { requireAuthUser } from '@/lib/auth'
import { pool, exportPool } from '@/lib/db'
import { assertPermission } from '@/lib/permissions'
import { checkRateLimit } from '@/lib/rate-limit'
import { getPlanLimits } from '@/lib/plans'
import { ExportCsvFilterSchema } from '@/lib/validations'
import { resolveDateRange } from '@/lib/analytics-engine'
import { logAuditEvent } from '@/lib/audit'
import {
  COPY_SELECT_COLUMNS_SQL,
  createExportSemaphore,
  getExportConcurrencyMax,
  getExportRateLimit,
} from '@/lib/export-utils'

const exportSemaphore = createExportSemaphore(getExportConcurrencyMax())

export async function GET(req: NextRequest) {
  try {
    const user = await requireAuthUser()
    assertPermission(user.role, 'data:export')

    const maxExports = getExportRateLimit()
    const exportRate = await checkRateLimit(`export:${user.id}`, maxExports, 5 * 60 * 1000)
    if (!exportRate.allowed) {
      return NextResponse.json(
        { error: 'Too many export requests. Please try again shortly.' },
        { status: 429 }
      )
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

    if (completedDatasets.length === 0) {
      return new Response(headerRow, { status: 200, headers: responseHeaders })
    }

    const releaseSlot = exportSemaphore.tryAcquire()
    if (!releaseSlot) {
      return NextResponse.json(
        { error: 'Export capacity is currently full. Please retry shortly.' },
        { status: 429, headers: { 'Retry-After': '2' } }
      )
    }

    // Fire-and-forget inside request context so audit logging runs in parallel
    // with exportPool.connect() + COPY instead of blocking export TTFB.
    void logAuditEvent({
      organizationId: user.activeOrgId,
      userId: user.id,
      action: 'SETTINGS_UPDATED',
      entityType: 'Workspace',
      entityId: user.activeWorkspaceId,
      details: {
        event: 'CSV_EXPORT',
        filters: rawParams,
      },
    })

    let client: PoolClient
    try {
      client = await exportPool.connect()
    } catch (connectErr) {
      releaseSlot()
      throw connectErr
    }

    let released = false
    const releaseClient = (destroy = false) => {
      if (!released) {
        released = true
        client.release(destroy)
        releaseSlot()
      }
    }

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
