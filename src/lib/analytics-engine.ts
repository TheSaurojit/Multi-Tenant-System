import { pool, prisma } from './db'
import Papa from 'papaparse'
import { getPlanLimits } from './plans'
import { Plan, Prisma } from '../../generated/prisma'
import { unstable_cache } from 'next/cache'

export interface AnalyticsFilter {
  organizationId: string
  workspaceId?: string
  datasetId?: string
  startDate?: Date
  endDate?: Date
  categories?: string[]
  plan?: Plan
  datasets?: DatasetItem[]
  cacheIdentity?: {
    range?: string
    startDate?: string
    endDate?: string
  }
}

export interface KpiSummary {
  primaryLabel: string
  primaryTotal: number
  primaryChange: number | null // percentage or null
  secondaryLabel: string
  secondaryTotal: number
  secondaryChange: number | null
  tertiaryLabel: string
  tertiaryTotal: number
  tertiaryChange: number | null
  efficiencyLabel: string
  efficiencyValue: number // AOV or ROAS
  efficiencyUnit: string
  totalRecords: number
}

export interface TimeSeriesPoint {
  date: string
  metric1: number
  metric2: number
  metric3: number
}

export interface CategoryBreakdownPoint {
  category: string
  total: number
  percentage: number
}

export interface DatasetItem {
  id: string
  name: string
  type: string
  rowCount: number
  status: string
  createdAt: Date
}

export interface RetentionInfo {
  retentionDays: number
  hiddenCount: number
  plan: string
}

export function resolveDateRange(params: {
  range?: string
  startDate?: string
  endDate?: string
}): { startDate?: Date; endDate?: Date } {
  const { startDate: customStartDateStr, endDate: customEndDateStr } = params
  // Default range preset to 'last30' when no range or custom dates are specified
  const range = params.range || (!customStartDateStr && !customEndDateStr ? 'last30' : undefined)
  const now = new Date()

  let startDate: Date | undefined
  let endDate: Date | undefined

  if (range === 'custom') {
    if (customStartDateStr) {
      const d = new Date(customStartDateStr)
      if (!isNaN(d.getTime())) startDate = d
    }
    if (customEndDateStr) {
      const d = new Date(customEndDateStr)
      if (!isNaN(d.getTime())) {
        d.setHours(23, 59, 59, 999)
        endDate = d
      }
    }
  } else if (range === 'last7') {
    startDate = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000)
    endDate = now
  } else if (range === 'last30') {
    startDate = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000)
    endDate = now
  } else if (range === 'last90') {
    startDate = new Date(now.getTime() - 90 * 24 * 60 * 60 * 1000)
    endDate = now
  } else if (range === 'ytd') {
    startDate = new Date(now.getFullYear(), 0, 1)
    endDate = now
  } else if (range === 'all') {
    endDate = now
  }

  // Fallback support for explicit date query strings if not set by range preset
  if (!startDate && customStartDateStr) {
    const d = new Date(customStartDateStr)
    if (!isNaN(d.getTime())) startDate = d
  }
  if (!endDate && customEndDateStr) {
    const d = new Date(customEndDateStr)
    if (!isNaN(d.getTime())) {
      d.setHours(23, 59, 59, 999)
      endDate = d
    }
  }

  return { startDate, endDate }
}

export async function computeWorkspaceAnalytics(filter: AnalyticsFilter) {
  const [org, allDatasets] = await Promise.all([
    filter.plan
      ? Promise.resolve({ plan: filter.plan })
      : prisma.organization.findUnique({
          where: { id: filter.organizationId },
          select: { plan: true },
        }),
    filter.datasets
      ? Promise.resolve(filter.datasets)
      : prisma.dataset.findMany({
          where: {
            organizationId: filter.organizationId,
            ...(filter.workspaceId ? { workspaceId: filter.workspaceId } : {}),
          },
          select: { id: true, name: true, type: true, rowCount: true, status: true, createdAt: true },
          orderBy: { createdAt: 'desc' },
        }),
  ])

  const planLimits = getPlanLimits(org?.plan || 'FREE')
  const retentionCutoff = new Date(Date.now() - planLimits.retentionDays * 24 * 60 * 60 * 1000)

  const completedDatasets = allDatasets.filter((d) => d.status === 'COMPLETED')
  const dataset = filter.datasetId && filter.datasetId !== 'all'
    ? completedDatasets.find((d) => d.id === filter.datasetId) || null
    : completedDatasets[0] || null

  const targetDatasetIds =
    filter.datasetId && filter.datasetId !== 'all'
      ? completedDatasets.some((d) => d.id === filter.datasetId)
        ? [filter.datasetId]
        : []
      : completedDatasets.map((d) => d.id)

  const isMarketing = dataset?.type === 'MARKETING'
  const primaryLabel = isMarketing ? 'Total Ad Spend' : 'Total Revenue'
  const secondaryLabel = isMarketing ? 'Impressions / Clicks' : 'Total Costs'
  const tertiaryLabel = isMarketing ? 'Total Conversions' : 'Units Sold'
  const efficiencyLabel = isMarketing ? 'Cost per Acquisition' : 'Average Order Value'
  const efficiencyUnit = '₹'

  if (targetDatasetIds.length === 0) {
    return {
      kpis: {
        primaryLabel,
        primaryTotal: 0,
        primaryChange: null,
        secondaryLabel,
        secondaryTotal: 0,
        secondaryChange: null,
        tertiaryLabel,
        tertiaryTotal: 0,
        tertiaryChange: null,
        efficiencyLabel,
        efficiencyValue: 0,
        efficiencyUnit,
        totalRecords: 0,
      },
      timeSeries: [] as TimeSeriesPoint[],
      categoryBreakdown: [] as CategoryBreakdownPoint[],
      availableCategories: [] as string[],
      datasets: allDatasets,
      isMarketing,
      retentionInfo: {
        retentionDays: planLimits.retentionDays,
        hiddenCount: 0,
        plan: org?.plan || 'FREE',
      },
    }
  }

  // Retention limit enforcement: date cannot be older than retentionCutoff
  let effectiveStartDate = filter.startDate
  if (!effectiveStartDate || effectiveStartDate < retentionCutoff) {
    effectiveStartDate = retentionCutoff
  }

  const values: unknown[] = [filter.organizationId]
  const baseClauses: string[] = ['"organizationId" = $1']

  if (filter.workspaceId) {
    values.push(filter.workspaceId)
    baseClauses.push(`"workspaceId" = $${values.length}`)
  }

  if (targetDatasetIds.length === 1) {
    values.push(targetDatasetIds[0])
    baseClauses.push(`"datasetId" = $${values.length}`)
  } else {
    values.push(targetDatasetIds)
    baseClauses.push(`"datasetId" = ANY($${values.length}::text[])`)
  }

  values.push(effectiveStartDate)
  const startParam = `$${values.length}`

  values.push(retentionCutoff)
  const retentionParam = `$${values.length}`

  const curClauses: string[] = [`date >= ${startParam}`]
  if (filter.endDate) {
    values.push(filter.endDate)
    curClauses.push(`date <= $${values.length}`)
  }

  let catClause = ''
  if (filter.categories && filter.categories.length > 0) {
    values.push(filter.categories)
    catClause = ` AND category = ANY($${values.length}::text[])`
  }

  const periodEnd = filter.endDate ?? new Date()
  const durationMs = periodEnd.getTime() - effectiveStartDate.getTime()
  let priorCte = 'prior AS (SELECT NULL::float8 AS m1, NULL::float8 AS m2, NULL::float8 AS m3)'
  if (durationMs > 0) {
    const rawPriorStart = new Date(effectiveStartDate.getTime() - durationMs)
    const priorStart = rawPriorStart >= retentionCutoff ? rawPriorStart : retentionCutoff
    values.push(priorStart)
    const priorStartParam = `$${values.length}`
    priorCte = `prior AS (
      SELECT COALESCE(SUM(metric1), 0)::float8 AS m1,
             COALESCE(SUM(metric2), 0)::float8 AS m2,
             COALESCE(SUM(metric3), 0)::float8 AS m3
      FROM base
      WHERE date >= ${priorStartParam} AND date < ${startParam}${catClause}
    )`
  }

  // Single CTE over DailyRollup replaces 6 separate Prisma queries and eliminates Dataset JOINs.
  const cteSql = `
    WITH base AS (
      SELECT date, category, metric1, metric2, metric3, "recordCount"
      FROM "DailyRollup"
      WHERE ${baseClauses.join(' AND ')}
    ),
    cur AS (
      SELECT date, category, metric1, metric2, metric3, "recordCount"
      FROM base
      WHERE ${curClauses.join(' AND ')}${catClause}
    ),
    ts AS (
      SELECT json_agg(t ORDER BY t.date ASC) AS rows FROM (
        SELECT to_char(date, 'YYYY-MM-DD') AS date,
               SUM(metric1)::float8 AS m1,
               SUM(metric2)::float8 AS m2,
               SUM(metric3)::float8 AS m3,
               SUM("recordCount")::int AS rc
        FROM cur
        GROUP BY date
      ) t
    ),
    cats AS (
      SELECT json_agg(c ORDER BY c.total DESC) AS rows FROM (
        SELECT category, SUM(metric1)::float8 AS total
        FROM cur
        GROUP BY category
      ) c
    ),
    ${priorCte},
    hidden AS (
      SELECT COALESCE(SUM("recordCount"), 0)::int AS cnt
      FROM base
      WHERE date < ${retentionParam}
    ),
    avail AS (
      SELECT array_agg(DISTINCT category ORDER BY category ASC) AS cats
      FROM base
      WHERE date >= ${retentionParam}
    )
    SELECT
      (SELECT rows FROM ts) AS ts,
      (SELECT rows FROM cats) AS cats,
      (SELECT row_to_json(prior) FROM prior) AS prior,
      (SELECT cnt FROM hidden) AS hidden_cnt,
      (SELECT cats FROM avail) AS avail_cats
  `

  interface RollupCteRow {
    ts: Array<{ date: string; m1: number; m2: number; m3: number; rc: number }> | null
    cats: Array<{ category: string; total: number }> | null
    prior: { m1: number | null; m2: number | null; m3: number | null } | null
    hidden_cnt: number | null
    avail_cats: string[] | null
  }

  const cteResult = await pool.query<RollupCteRow>({ text: cteSql, values })
  const row = cteResult.rows[0]

  const timeSeriesGroups = row?.ts || []
  const categoryGroups = row?.cats || []
  const availableCategories = (row?.avail_cats || []).filter(Boolean)
  const hiddenCount = Number(row?.hidden_cnt || 0)
  const datasets = allDatasets

  let primaryTotal = 0
  let secondaryTotal = 0
  let tertiaryTotal = 0
  let totalRecords = 0

  const timeSeries: TimeSeriesPoint[] = timeSeriesGroups.map((g) => {
    const m1 = Number(g.m1 || 0)
    const m2 = Number(g.m2 || 0)
    const m3 = Number(g.m3 || 0)
    const rc = Number(g.rc || 0)
    primaryTotal += m1
    secondaryTotal += m2
    tertiaryTotal += m3
    totalRecords += rc
    return {
      date: g.date,
      metric1: Math.round(m1 * 100) / 100,
      metric2: Math.round(m2 * 100) / 100,
      metric3: Math.round(m3 * 100) / 100,
    }
  })

  const categoryBreakdown: CategoryBreakdownPoint[] = categoryGroups.map((cg) => {
    const catTotal = Number(cg.total || 0)
    return {
      category: cg.category || 'Other',
      total: Math.round(catTotal * 100) / 100,
      percentage: primaryTotal > 0 ? Math.round((catTotal / primaryTotal) * 1000) / 10 : 0,
    }
  })

  let efficiencyValue = 0
  if (isMarketing) {
    efficiencyValue = tertiaryTotal > 0 ? primaryTotal / tertiaryTotal : 0
  } else {
    efficiencyValue = tertiaryTotal > 0 ? primaryTotal / tertiaryTotal : (totalRecords > 0 ? primaryTotal / totalRecords : 0)
  }

  let primaryChange: number | null = null
  let secondaryChange: number | null = null
  let tertiaryChange: number | null = null

  if (row?.prior && row.prior.m1 !== null) {
    const priorPrimary = Number(row.prior.m1 || 0)
    const priorSecondary = Number(row.prior.m2 || 0)
    const priorTertiary = Number(row.prior.m3 || 0)

    if (priorPrimary > 0) {
      primaryChange = Math.round(((primaryTotal - priorPrimary) / priorPrimary) * 1000) / 10
    }
    if (priorSecondary > 0) {
      secondaryChange = Math.round(((secondaryTotal - priorSecondary) / priorSecondary) * 1000) / 10
    }
    if (priorTertiary > 0) {
      tertiaryChange = Math.round(((tertiaryTotal - priorTertiary) / priorTertiary) * 1000) / 10
    }
  }

  return {
    kpis: {
      primaryLabel,
      primaryTotal: Math.round(primaryTotal * 100) / 100,
      primaryChange,
      secondaryLabel,
      secondaryTotal: Math.round(secondaryTotal * 100) / 100,
      secondaryChange,
      tertiaryLabel,
      tertiaryTotal: Math.round(tertiaryTotal * 100) / 100,
      tertiaryChange,
      efficiencyLabel,
      efficiencyValue: Math.round(efficiencyValue * 100) / 100,
      efficiencyUnit,
      totalRecords,
    },
    timeSeries,
    categoryBreakdown,
    availableCategories,
    datasets,
    isMarketing,
    retentionInfo: {
      retentionDays: planLimits.retentionDays,
      hiddenCount,
      plan: org?.plan || 'FREE',
    },
  }
}

export function getWorkspaceAnalyticsCacheKey(filter: AnalyticsFilter): string[] {
  const startStr = filter.cacheIdentity
    ? filter.cacheIdentity.startDate || 'none'
    : filter.startDate?.toISOString() || 'none'
  const endStr = filter.cacheIdentity
    ? filter.cacheIdentity.endDate || 'none'
    : filter.endDate?.toISOString() || 'none'
  const catStr =
    filter.categories && filter.categories.length > 0
      ? [...filter.categories].sort().join(',')
      : 'all'

  return [
    'workspace-analytics',
    filter.organizationId,
    filter.workspaceId || 'all',
    filter.datasetId || 'all',
    filter.cacheIdentity?.range || 'resolved',
    startStr,
    endStr,
    catStr,
  ]
}

export async function getWorkspaceAnalytics(filter: AnalyticsFilter) {
  if (typeof unstable_cache !== 'function') {
    return computeWorkspaceAnalytics(filter)
  }

  const workspaceId = filter.workspaceId || 'all'
  const cacheKey = getWorkspaceAnalyticsCacheKey(filter)

  const cachedFn = unstable_cache(
    async () => computeWorkspaceAnalytics(filter),
    cacheKey,
    {
      revalidate: 60,
      tags: [
        'analytics',
        `analytics-${workspaceId}`,
        `analytics-org-${filter.organizationId}`,
      ],
    }
  )

  return cachedFn()
}

function sanitizeCsvValue(val: unknown): string | number {
  if (val === null || val === undefined) return ''
  if (typeof val === 'number') return val
  const str = String(val)
  if (/^[=+\-@\t\r]/.test(str)) {
    return `'${str}`
  }
  return str
}

export function exportDataPointsToCsv(
  dataPoints: Array<{
    date?: Date | string
    category: string
    subCategory?: string | null
    metric1: number | Prisma.Decimal
    metric2: number | Prisma.Decimal
    metric3: number | Prisma.Decimal
    region?: string | null
    channel?: string | null
  }>,
  isMarketing: boolean = false
): string {
  const exportRows = dataPoints.map((p) => ({
    Date: p.date ? new Date(p.date).toISOString().split('T')[0] : '',
    Category: sanitizeCsvValue(p.category),
    SubCategory: sanitizeCsvValue(p.subCategory || ''),
    [isMarketing ? 'Spend' : 'Revenue']: Number(p.metric1),
    [isMarketing ? 'Impressions' : 'Cost']: Number(p.metric2),
    [isMarketing ? 'Conversions' : 'UnitsSold']: Number(p.metric3),
    Region: sanitizeCsvValue(p.region || ''),
    Channel: sanitizeCsvValue(p.channel || ''),
  }))

  return Papa.unparse(exportRows)
}
