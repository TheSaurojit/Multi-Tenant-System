import React from 'react'
import { LRUCache } from 'lru-cache'
import { requireAuthUser } from '@/lib/auth'
import { computeWorkspaceAnalytics, DatasetItem, resolveDateRange } from '@/lib/analytics-engine'
import { pool } from '@/lib/db'
import { DashboardView, DataPointItem, SavedReportItem } from '@/components/dashboard/dashboard-view'
import { EmptyState } from '@/components/ui/empty-state'
import { BarChart3 } from 'lucide-react'

import { getPlanLimits } from '@/lib/plans'
import { getRetentionCutoff } from '@/lib/feature-limits'
import { Plan } from '../../../../generated/prisma'

interface DashboardDataCacheEntry {
  analytics: Awaited<ReturnType<typeof computeWorkspaceAnalytics>>
  savedReports: SavedReportItem[]
  recentPoints: DataPointItem[]
}

// Serve stale entries while a background refresh runs. A cache expiry should
// never make a user wait for analytics queries, which caused latency spikes
// once a TTL window rolled over under load.
const dashboardDataCache = new LRUCache<string, DashboardDataCacheEntry>({
  max: 200,
  ttl: 60_000,
  allowStale: true,
})
const dashboardInFlight = new Map<string, Promise<DashboardDataCacheEntry>>()

interface DashboardDataParams {
  organizationId: string
  workspaceId: string
  datasetId?: string
  range: string
  category?: string[]
  plan?: Plan
  customStartDateStr?: string
  customEndDateStr?: string
  startDate?: Date
  endDate?: Date
  effectiveRecentStart?: Date
}

function getDashboardCacheKey({
  organizationId,
  workspaceId,
  datasetId,
  range,
  category,
  customStartDateStr,
  customEndDateStr,
}: DashboardDataParams): string {
  return `${organizationId}:${workspaceId}:${datasetId || 'all'}:${range}:${category ? category.join(',') : 'all'}:${customStartDateStr || ''}:${customEndDateStr || ''}`
}

function fetchDashboardData(
  params: DashboardDataParams,
  cacheKey: string
): Promise<DashboardDataCacheEntry> {
  let inFlight = dashboardInFlight.get(cacheKey)
  if (!inFlight) {
    inFlight = (async () => {
      try {
        const {
          organizationId,
          workspaceId,
          datasetId,
          range,
          category,
          plan,
          customStartDateStr,
          customEndDateStr,
          startDate,
          endDate,
          effectiveRecentStart,
        } = params

        // Fetch datasets and saved reports once via pool.query to avoid duplicate
        // Dataset queries and Prisma overhead on cold/varied filter misses.
        const [dsRes, repRes] = await Promise.all([
          pool.query({
            text: `SELECT id, name, type, "rowCount", status, "createdAt"
                   FROM "Dataset"
                   WHERE "organizationId" = $1 AND "workspaceId" = $2
                   ORDER BY "createdAt" DESC`,
            values: [organizationId, workspaceId],
            rowMode: 'array',
          }),
          pool.query({
            text: `SELECT id, name, description, filters, "updatedAt"
                   FROM "SavedReport"
                   WHERE "organizationId" = $1 AND "workspaceId" = $2
                   ORDER BY "updatedAt" DESC`,
            values: [organizationId, workspaceId],
            rowMode: 'array',
          }),
        ])

        const allDatasets: DatasetItem[] = dsRes.rows.map((r) => ({
          id: r[0] as string,
          name: r[1] as string,
          type: r[2] as string,
          rowCount: Number(r[3] || 0),
          status: r[4] as string,
          createdAt: r[5] as Date,
        }))

        const savedReports: SavedReportItem[] = repRes.rows.map((r) => ({
          id: r[0] as string,
          name: r[1] as string,
          description: (r[2] as string | null) ?? null,
          filters: r[3],
          updatedAt: r[4] as Date,
        }))

        const completedIds = allDatasets
          .filter((d) => d.status === 'COMPLETED' && (!datasetId || datasetId === 'all' || d.id === datasetId))
          .map((d) => d.id)

        const recentValues: unknown[] = [organizationId, workspaceId]
        const recentClauses: string[] = [
          '"organizationId" = $1',
          '"workspaceId" = $2',
        ]
        if (completedIds.length === 1) {
          recentValues.push(completedIds[0])
          recentClauses.push(`"datasetId" = $${recentValues.length}`)
        } else if (completedIds.length > 1) {
          recentValues.push(completedIds)
          recentClauses.push(`"datasetId" = ANY($${recentValues.length}::text[])`)
        }
        if (effectiveRecentStart) {
          recentValues.push(effectiveRecentStart)
          recentClauses.push(`date >= $${recentValues.length}`)
        }
        if (endDate) {
          recentValues.push(endDate)
          recentClauses.push(`date <= $${recentValues.length}`)
        }
        if (category && category.length > 0) {
          recentValues.push(category)
          recentClauses.push(`category = ANY($${recentValues.length}::text[])`)
        }

        const [analytics, recentRes] = await Promise.all([
          computeWorkspaceAnalytics({
            organizationId,
            workspaceId,
            datasetId,
            startDate,
            endDate,
            categories: category,
            plan,
            datasets: allDatasets,
            cacheIdentity: {
              range,
              startDate: customStartDateStr,
              endDate: customEndDateStr,
            },
          }),
          completedIds.length === 0
            ? Promise.resolve({ rows: [] as unknown[][] })
            : pool.query({
                text: `SELECT id, date, category, "subCategory",
                              metric1::float8, metric2::float8, metric3::float8,
                              region, channel
                       FROM "DataPoint"
                       WHERE ${recentClauses.join(' AND ')}
                       ORDER BY date DESC, id DESC
                       LIMIT 15`,
                values: recentValues,
                rowMode: 'array',
              }),
        ])

        const recentPoints: DataPointItem[] = recentRes.rows.map((r) => ({
          id: r[0] as string,
          date: r[1] as Date,
          category: r[2] as string,
          subCategory: (r[3] as string | null) ?? null,
          metric1: Number(r[4]) || 0,
          metric2: Number(r[5]) || 0,
          metric3: Number(r[6]) || 0,
          region: (r[7] as string | null) ?? null,
          channel: (r[8] as string | null) ?? null,
        }))

        const entry: DashboardDataCacheEntry = {
          analytics,
          savedReports,
          recentPoints,
        }
        dashboardDataCache.set(cacheKey, entry)
        return entry
      } finally {
        dashboardInFlight.delete(cacheKey)
      }
    })()
    dashboardInFlight.set(cacheKey, inFlight)
  }

  return inFlight
}

async function getCachedDashboardData(
  params: DashboardDataParams
): Promise<DashboardDataCacheEntry> {
  const cacheKey = getDashboardCacheKey(params)
  const cachedData = dashboardDataCache.get(cacheKey, { allowStale: true })

  if (cachedData) {
    if (dashboardDataCache.getRemainingTTL(cacheKey) <= 0) {
      void fetchDashboardData(params, cacheKey).catch((err) => {
        console.error('Dashboard background refresh failed:', err)
      })
    }
    return cachedData
  }

  return fetchDashboardData(params, cacheKey)
}

export default async function DashboardPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>
}) {
  const currentUser = await requireAuthUser()

  const resolvedParams = await searchParams
  const datasetId = typeof resolvedParams.datasetId === 'string' ? resolvedParams.datasetId : undefined
  const range = typeof resolvedParams.range === 'string' && resolvedParams.range ? resolvedParams.range : 'last30'
  const category = typeof resolvedParams.category === 'string' && resolvedParams.category !== 'all' ? [resolvedParams.category] : undefined
  const customStartDateStr = typeof resolvedParams.startDate === 'string' ? resolvedParams.startDate : undefined
  const customEndDateStr = typeof resolvedParams.endDate === 'string' ? resolvedParams.endDate : undefined

  // Compute date range via shared resolver
  const { startDate, endDate } = resolveDateRange({
    range,
    startDate: customStartDateStr,
    endDate: customEndDateStr,
  })

  // Get active org plan limits from currentUser membership
  const currentMembership = currentUser.memberships.find((m) => m.orgId === currentUser.activeOrgId)
  const plan = currentMembership?.plan || 'FREE'
  const planLimits = getPlanLimits(plan)
  const retentionCutoff = getRetentionCutoff(plan)

  let effectiveRecentStart = startDate
  if (!effectiveRecentStart || effectiveRecentStart < retentionCutoff) {
    effectiveRecentStart = retentionCutoff
  }

  const { analytics, savedReports, recentPoints } = await getCachedDashboardData({
    organizationId: currentUser.activeOrgId,
    workspaceId: currentUser.activeWorkspaceId,
    datasetId,
    range,
    category,
    plan,
    customStartDateStr,
    customEndDateStr,
    startDate,
    endDate,
    effectiveRecentStart,
  })

  // Check if workspace has any datasets
  if (analytics.datasets.length === 0) {
    return (
      <div className="py-12">
        <EmptyState
          icon={BarChart3}
          title="No Analytics Data in this Workspace"
          description={`Upload your first sales or marketing CSV dataset to '${currentUser.activeWorkspaceName}' in ${currentUser.activeOrgName} to visualize trends, compute unit economics, and generate team reports.`}
          actionLabel="Upload First CSV Dataset"
          href="/datasets?upload=true"
        />
      </div>
    )
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
        <div>
          <h1 className="text-xl font-bold tracking-tight text-zinc-900 dark:text-zinc-100">
            Analytics Overview
          </h1>
          <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
            Real-time KPIs, performance trajectory, and segment breakdowns for {currentUser.activeWorkspaceName} ({currentUser.activeOrgName})
          </p>
        </div>
      </div>

      <DashboardView
        kpis={analytics.kpis}
        timeSeries={analytics.timeSeries}
        categoryBreakdown={analytics.categoryBreakdown}
        availableCategories={analytics.availableCategories}
        datasets={analytics.datasets}
        savedReports={savedReports}
        recentPoints={recentPoints}
        isMarketing={analytics.isMarketing}
        canExportCsv={planLimits.canExportCsv}
        retentionInfo={analytics.retentionInfo}
      />
    </div>
  )
}
