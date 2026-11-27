import React from 'react'
import { LRUCache } from 'lru-cache'
import { requireAuthUser } from '@/lib/auth'
import { getWorkspaceAnalytics, resolveDateRange } from '@/lib/analytics-engine'
import { prisma } from '@/lib/db'
import { DashboardView } from '@/components/dashboard/dashboard-view'
import { EmptyState } from '@/components/ui/empty-state'
import { BarChart3 } from 'lucide-react'

import { getPlanLimits } from '@/lib/plans'
import { getRetentionCutoff } from '@/lib/feature-limits'
import { Prisma } from '../../../../generated/prisma'

type RecentPointRaw = Prisma.DataPointGetPayload<{
  select: {
    id: true
    datasetId: true
    organizationId: true
    workspaceId: true
    date: true
    category: true
    subCategory: true
    metric1: true
    metric2: true
    metric3: true
    region: true
    channel: true
    metadata: true
    createdAt: true
  }
}>

type SavedReportItem = Prisma.SavedReportGetPayload<Record<string, never>>

interface DashboardDataCacheEntry {
  analytics: Awaited<ReturnType<typeof getWorkspaceAnalytics>>
  savedReports: SavedReportItem[]
  recentPoints: RecentPointRaw[]
}

// Serve stale entries while a background refresh runs. A cache expiry should
// never make a user wait for 7 analytics queries, which is what caused latency
// spikes once a 30s window rolled over under load.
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
          customStartDateStr,
          customEndDateStr,
          startDate,
          endDate,
          effectiveRecentStart,
        } = params

        // Resolve completed datasets once to eliminate repeated JOINs on 1M rows
        const completedDatasets = await prisma.dataset.findMany({
          where: {
            organizationId,
            workspaceId,
            status: 'COMPLETED',
            ...(datasetId && datasetId !== 'all' ? { id: datasetId } : {}),
          },
          select: { id: true },
        })
        const completedIds = completedDatasets.map((d) => d.id)

        const recentWhere: Prisma.DataPointWhereInput = {
          organizationId,
          workspaceId,
          datasetId: completedIds.length === 1 ? completedIds[0] : { in: completedIds },
          date: {
            gte: effectiveRecentStart,
            ...(endDate ? { lte: endDate } : {}),
          },
        }
        if (category) recentWhere.category = { in: category }

        const results = await Promise.all([
          getWorkspaceAnalytics({
            organizationId,
            workspaceId,
            datasetId,
            startDate,
            endDate,
            categories: category,
            cacheIdentity: {
              range,
              startDate: customStartDateStr,
              endDate: customEndDateStr,
            },
          }),
          prisma.savedReport.findMany({
            where: {
              organizationId,
              workspaceId,
            },
            orderBy: { updatedAt: 'desc' },
          }),
          prisma.dataPoint.findMany({
            where: recentWhere,
            select: {
              id: true,
              datasetId: true,
              organizationId: true,
              workspaceId: true,
              date: true,
              category: true,
              subCategory: true,
              metric1: true,
              metric2: true,
              metric3: true,
              region: true,
              channel: true,
              metadata: true,
              createdAt: true,
            },
            orderBy: { date: 'desc' },
            take: 15,
          }),
        ])

        const entry: DashboardDataCacheEntry = {
          analytics: results[0],
          savedReports: results[1],
          recentPoints: results[2],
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

  // Serialize Prisma Decimal objects to plain numbers for RSC boundary
  const serializedRecentPoints = recentPoints.map((p) => ({
    id: p.id,
    datasetId: p.datasetId,
    organizationId: p.organizationId,
    workspaceId: p.workspaceId,
    date: p.date,
    category: p.category,
    subCategory: p.subCategory,
    metric1: Number(p.metric1) || 0,
    metric2: Number(p.metric2) || 0,
    metric3: Number(p.metric3) || 0,
    region: p.region,
    channel: p.channel,
    metadata: p.metadata,
    createdAt: p.createdAt,
  }))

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
        recentPoints={serializedRecentPoints}
        currentUser={currentUser}
        isMarketing={analytics.isMarketing}
        canExportCsv={planLimits.canExportCsv}
        retentionInfo={analytics.retentionInfo}
      />
    </div>
  )
}
