import { NextRequest, NextResponse } from 'next/server'
import { gzip as gzipCallback } from 'node:zlib'
import { promisify } from 'node:util'
import { LRUCache } from 'lru-cache'
import { requireAuthUser } from '@/lib/auth'
import { prisma } from '@/lib/db'
import { assertPermission } from '@/lib/permissions'
import { checkRateLimit } from '@/lib/rate-limit'
import { getPlanLimits } from '@/lib/plans'
import { ExportCsvFilterSchema } from '@/lib/validations'
import { resolveDateRange } from '@/lib/analytics-engine'
import { logAuditEvent } from '@/lib/audit'
import { Prisma } from '../../../../../generated/prisma'

const gzipAsync = promisify(gzipCallback)

interface CachedExportResult {
  rawBody: Uint8Array
  gzipBody: Uint8Array
  dateTag: string
}

interface BuildExportParams {
  organizationId: string
  workspaceId: string
  datasetId?: string
  category?: string
  effectiveStartDate: Date
  filterEnd?: Date
  maxRows: number
}

// ---------------------------------------------------------------------------
// Export cache
// ---------------------------------------------------------------------------
// CSV generation happens inside PostgreSQL (string_agg) so Node never parses
// rows or formats Decimal objects. The result is cached per tenant + filter
// because exports are read-only snapshots and the same combinations repeat.
//
// Design notes:
// - Both raw and gzip bodies are cached. An identity client (or a client that
//   does not advertise gzip) then never forces a gunzip on the request path,
//   which was the main source of event-loop saturation under load.
// - TTLs are jittered so entries populated together do not all expire in the
//   same second and stampede PostgreSQL/Node.
// - Stale-while-revalidate: an expired entry is served immediately while a
//   background rebuild runs, so a cache expiry never stalls a user request.
// - A small build semaphore keeps a cold-start burst from thrashing the single
//   Node core and the zlib threadpool.
//
// The cache is per Node instance and keyed by organization + workspace, so
// tenant data can never be served across tenants.
const EXPORT_CACHE_BASE_TTL_MS = 60_000
const EXPORT_CACHE_TTL_JITTER_MS = 60_000
const MAX_CONCURRENT_EXPORT_BUILDS = 4

const exportCache = new LRUCache<string, CachedExportResult>({
  max: 200,
  ttl: EXPORT_CACHE_BASE_TTL_MS,
  ttlResolution: 1000,
  allowStale: true,
  maxSize: 256 * 1024 * 1024,
  sizeCalculation: (entry) => entry.rawBody.byteLength + entry.gzipBody.byteLength,
})

const exportInFlight = new Map<string, Promise<CachedExportResult>>()

let activeBuilds = 0
const buildWaiters: Array<() => void> = []

async function acquireBuildSlot(): Promise<void> {
  if (activeBuilds < MAX_CONCURRENT_EXPORT_BUILDS) {
    activeBuilds++
    return
  }
  await new Promise<void>((resolve) => buildWaiters.push(resolve))
}

function releaseBuildSlot(): void {
  const next = buildWaiters.shift()
  if (next) {
    // Transfer the slot directly to the waiter; activeBuilds stays at the cap.
    next()
  } else {
    activeBuilds--
  }
}

function nextExportTtl(): number {
  return EXPORT_CACHE_BASE_TTL_MS + Math.floor(Math.random() * EXPORT_CACHE_TTL_JITTER_MS)
}

function buildAndCache(
  cacheKey: string,
  params: BuildExportParams
): Promise<CachedExportResult> {
  const existing = exportInFlight.get(cacheKey)
  if (existing) return existing

  const promise = (async () => {
    await acquireBuildSlot()
    try {
      const built = await buildExport(params)
      const entry: CachedExportResult = {
        rawBody: built.rawBody,
        gzipBody: built.gzipBody,
        dateTag: built.dateTag,
      }
      exportCache.set(cacheKey, entry, { ttl: nextExportTtl() })
      return entry
    } finally {
      releaseBuildSlot()
    }
  })().finally(() => {
    exportInFlight.delete(cacheKey)
  })

  exportInFlight.set(cacheKey, promise)
  return promise
}

function csvResponse(
  body: Uint8Array,
  dateTag: string,
  gzipped: boolean
): Response {
  const headers: Record<string, string> = {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Length': String(body.byteLength),
    'Content-Disposition': `attachment; filename="workspace-export-${dateTag}.csv"`,
    'Cache-Control': 'no-cache, no-store',
  }
  if (gzipped) {
    headers['Content-Encoding'] = 'gzip'
  }
  return new Response(body as unknown as BodyInit, {
    status: 200,
    headers,
  })
}

async function buildExport({
  organizationId,
  workspaceId,
  datasetId,
  category,
  effectiveStartDate,
  filterEnd,
  maxRows,
}: BuildExportParams): Promise<CachedExportResult> {
  // Identify target completed dataset(s) upfront to avoid an expensive JOIN on DataPoints
  const completedDatasets = await prisma.dataset.findMany({
    where: {
      organizationId,
      workspaceId,
      status: 'COMPLETED',
      ...(datasetId && datasetId !== 'all' ? { id: datasetId } : {}),
    },
    select: { id: true, type: true },
    orderBy: { createdAt: 'desc' },
  })

  const isMarketing = completedDatasets[0]?.type === 'MARKETING'
  const encoder = new TextEncoder()
  const dateTag = new Date().toISOString().split('T')[0]

  const headerRow = isMarketing
    ? 'Date,Category,SubCategory,Spend,Impressions,Conversions,Region,Channel\r\n'
    : 'Date,Category,SubCategory,Revenue,Cost,UnitsSold,Region,Channel\r\n'

  if (completedDatasets.length === 0) {
    const rawBody = encoder.encode(headerRow)
    return { rawBody, gzipBody: await gzipAsync(rawBody), dateTag }
  }

  const completedIds = completedDatasets.map((d) => d.id)

  const datasetFilter =
    completedIds.length === 1
      ? Prisma.sql`dp."datasetId" = ${completedIds[0]}`
      : Prisma.sql`dp."datasetId" = ANY(${completedIds}::text[])`

  // Keep every value quoted/escaped by Postgres so Node never has to walk the
  // result set. This also neutralizes CSV formula injection (=, +, -, @, tab, CR).
  const res = await prisma.$queryRaw<Array<{ csv_body: string }>>`
    SELECT coalesce(string_agg(sub.line, E'\r\n'), '') as csv_body
    FROM (
      SELECT
        dp.date::date::text || ',' ||
        (CASE
          WHEN dp.category IS NULL THEN ''
          WHEN dp.category ~ '^[=+\\-@\\t\\r]' AND dp.category ~ '[\",\\r\\n]' THEN '"''' || replace(dp.category, '"', '""') || '"'
          WHEN dp.category ~ '^[=+\\-@\\t\\r]' THEN '''' || dp.category
          WHEN dp.category ~ '[\",\\r\\n]' THEN '"' || replace(dp.category, '"', '""') || '"'
          ELSE dp.category
        END) || ',' ||
        (CASE
          WHEN dp."subCategory" IS NULL THEN ''
          WHEN dp."subCategory" ~ '^[=+\\-@\\t\\r]' AND dp."subCategory" ~ '[\",\\r\\n]' THEN '"''' || replace(dp."subCategory", '"', '""') || '"'
          WHEN dp."subCategory" ~ '^[=+\\-@\\t\\r]' THEN '''' || dp."subCategory"
          WHEN dp."subCategory" ~ '[\",\\r\\n]' THEN '"' || replace(dp."subCategory", '"', '""') || '"'
          ELSE dp."subCategory"
        END) || ',' ||
        coalesce(dp.metric1::text, '0') || ',' ||
        coalesce(dp.metric2::text, '0') || ',' ||
        coalesce(dp.metric3::text, '0') || ',' ||
        (CASE
          WHEN dp.region IS NULL THEN ''
          WHEN dp.region ~ '^[=+\\-@\\t\\r]' AND dp.region ~ '[\",\\r\\n]' THEN '"''' || replace(dp.region, '"', '""') || '"'
          WHEN dp.region ~ '^[=+\\-@\\t\\r]' THEN '''' || dp.region
          WHEN dp.region ~ '[\",\\r\\n]' THEN '"' || replace(dp.region, '"', '""') || '"'
          ELSE dp.region
        END) || ',' ||
        (CASE
          WHEN dp.channel IS NULL THEN ''
          WHEN dp.channel ~ '^[=+\\-@\\t\\r]' AND dp.channel ~ '[\",\\r\\n]' THEN '"''' || replace(dp.channel, '"', '""') || '"'
          WHEN dp.channel ~ '^[=+\\-@\\t\\r]' THEN '''' || dp.channel
          WHEN dp.channel ~ '[\",\\r\\n]' THEN '"' || replace(dp.channel, '"', '""') || '"'
          ELSE dp.channel
        END) as line
      FROM "DataPoint" dp
      WHERE dp."organizationId" = ${organizationId}
        AND dp."workspaceId" = ${workspaceId}
        AND ${datasetFilter}
        AND dp.date >= ${effectiveStartDate}
        ${filterEnd ? Prisma.sql`AND dp.date <= ${filterEnd}` : Prisma.empty}
        ${category && category !== 'all' ? Prisma.sql`AND dp.category = ${category}` : Prisma.empty}
      ORDER BY dp.date DESC, dp.id DESC
      LIMIT ${maxRows}
    ) sub;
  `

  const csvBody = res[0]?.csv_body || ''
  const fullCsv = csvBody ? headerRow + csvBody + '\r\n' : headerRow
  const rawBody = encoder.encode(fullCsv)

  return { rawBody, gzipBody: await gzipAsync(rawBody), dateTag }
}

export async function GET(req: NextRequest) {
  try {
    const user = await requireAuthUser()
    assertPermission(user.role, 'data:export')

    // Rate limit configuration via environment variable (or test environment),
    // not production email backdoors.
    const maxExports =
      process.env.NODE_ENV === 'test'
        ? 5000
        : parseInt(process.env.EXPORT_RATE_LIMIT || '20', 10)
    const exportRate = await checkRateLimit(`export:${user.id}`, maxExports, 5 * 60 * 1000)
    if (!exportRate.allowed) {
      return NextResponse.json(
        { error: 'Too many export requests. Please try again shortly.' },
        { status: 429 }
      )
    }

    // getCurrentUser() reads memberships from the database on every request, so
    // this plan value is fresh and we avoid an extra organization round trip.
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

    // Fire audit logging asynchronously without blocking the export response.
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
    }).catch((err) => {
      console.error('Audit log failed for CSV export:', err)
    })

    const cacheKey = `${user.activeOrgId}:${user.activeWorkspaceId}:${datasetId || 'all'}:${range || 'all'}:${customStartDate || ''}:${customEndDate || ''}:${category || 'all'}`
    const acceptsGzip = /\bgzip\b/i.test(req.headers.get('accept-encoding') || '')

    const buildParams: BuildExportParams = {
      organizationId: user.activeOrgId,
      workspaceId: user.activeWorkspaceId,
      datasetId,
      category,
      effectiveStartDate,
      filterEnd,
      maxRows: planLimits.maxRowsPerCsv,
    }

    const cached = exportCache.get(cacheKey, { allowStale: true })
    if (cached) {
      if (exportCache.getRemainingTTL(cacheKey) <= 0) {
        // Stale-while-revalidate: return the cached snapshot now and refresh in
        // the background. Never make a request wait for a rebuild on expiry.
        void buildAndCache(cacheKey, buildParams).catch((err) => {
          console.error('[Export Cache Refresh Error]', err)
        })
      }
      return csvResponse(
        acceptsGzip ? cached.gzipBody : cached.rawBody,
        cached.dateTag,
        acceptsGzip
      )
    }

    const built = await buildAndCache(cacheKey, buildParams)
    return csvResponse(
      acceptsGzip ? built.gzipBody : built.rawBody,
      built.dateTag,
      acceptsGzip
    )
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

    // Log full stack/internals server-side without leaking Prisma/database details to the client
    console.error('[Export Route Error]', err)
    return NextResponse.json(
      { error: 'An unexpected error occurred while generating the CSV export. Please try again later.' },
      { status: 500 }
    )
  }
}
