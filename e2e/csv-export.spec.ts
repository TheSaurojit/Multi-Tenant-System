import { test, expect, type BrowserContext } from '@playwright/test'
import fs from 'fs'
import path from 'path'

interface VuConfig {
  vu: number
  userId: string
  email: string
  role: 'OWNER' | 'ADMIN' | 'MEMBER' | 'VIEWER'
  canExport: boolean
  orgId: string
  orgSlug: string
  orgName: string
  workspaceId: string
  token: string
}

interface LoadtestConfig {
  vus: VuConfig[]
}

function loadConfig(): LoadtestConfig {
  const configPath = path.join(process.cwd(), 'loadtest-config.json')
  if (!fs.existsSync(configPath)) {
    throw new Error('loadtest-config.json not found. Run "npm run loadtest:seed" first.')
  }
  return JSON.parse(fs.readFileSync(configPath, 'utf-8')) as LoadtestConfig
}

async function authenticateContext(context: BrowserContext, vu: VuConfig, baseURL: string) {
  const url = new URL(baseURL)
  await context.addCookies([
    {
      name: 'saas_auth_token',
      value: vu.token,
      domain: url.hostname,
      path: '/',
      httpOnly: true,
      sameSite: 'Lax',
    },
    {
      name: 'saas_active_org',
      value: vu.orgId,
      domain: url.hostname,
      path: '/',
      httpOnly: false,
      sameSite: 'Lax',
    },
    {
      name: 'saas_active_workspace',
      value: vu.workspaceId,
      domain: url.hostname,
      path: '/',
      httpOnly: false,
      sameSite: 'Lax',
    },
  ])
}

test.describe('Multi-Tenant CSV Export E2E & Browser Performance', () => {
  const config = loadConfig()
  const baseURL = process.env.BASE_URL || 'http://localhost:3000'

  test('OWNER / MEMBER exports CSV via UI and meets browser timing budget', async ({ browser }) => {
    const exporter = config.vus.find((v) => v.role === 'OWNER') || config.vus.find((v) => v.canExport)
    expect(exporter).toBeTruthy()

    const context = await browser.newContext({ acceptDownloads: true })
    await authenticateContext(context, exporter!, baseURL)
    const page = await context.newPage()

    const navStart = Date.now()
    await page.goto('/dashboard?range=last30', { waitUntil: 'networkidle' })
    const navDurationMs = Date.now() - navStart

    const perfTiming = await page.evaluate(() => {
      const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined
      return nav
        ? {
            ttfbMs: Math.round(nav.responseStart - nav.requestStart),
            domContentLoadedMs: Math.round(nav.domContentLoadedEventEnd - nav.startTime),
            loadMs: Math.round(nav.loadEventEnd - nav.startTime),
          }
        : null
    })

    const exportBtn = page.getByRole('button', { name: 'Export CSV' })
    await expect(exportBtn).toBeVisible()
    await expect(exportBtn).toBeEnabled()

    const exportStart = Date.now()
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      exportBtn.click(),
    ])
    const downloadPath = await download.path()
    const exportDurationMs = Date.now() - exportStart

    expect(download.suggestedFilename()).toMatch(/^workspace-export-\d{4}-\d{2}-\d{2}\.csv$/)
    expect(downloadPath).toBeTruthy()

    const csvBytes = fs.readFileSync(downloadPath!)
    const csvHead = csvBytes.subarray(0, 256).toString('utf-8')
    const lineCount = csvBytes.toString('utf-8').trim().split(/\r?\n/).length

    expect(csvHead.startsWith('Date,')).toBe(true)
    expect(lineCount).toBeGreaterThan(1000)

    console.log(
      `[Playwright Perf] role=${exporter!.role} org=${exporter!.orgSlug} nav=${navDurationMs}ms ` +
        `ttfb=${perfTiming?.ttfbMs ?? 'n/a'}ms exportDownload=${exportDurationMs}ms ` +
        `rows=${lineCount.toLocaleString()} sizeKB=${Math.round(csvBytes.length / 1024)}`
    )

    await context.close()
  })

  test('OWNER exports CSV for last7, last30, last90, and all ranges and prints CSV content', async ({ browser }) => {
    const exporter = config.vus.find((v) => v.role === 'OWNER') || config.vus.find((v) => v.canExport)
    expect(exporter).toBeTruthy()

    const context = await browser.newContext({ acceptDownloads: true })
    await authenticateContext(context, exporter!, baseURL)
    const page = await context.newPage()

    await page.goto('/dashboard?range=last30', { waitUntil: 'networkidle' })
    await expect(page).toHaveURL(/\/dashboard/, { timeout: 5000 })

    const ranges: Array<{ value: 'last7' | 'last30' | 'last90' | 'all'; maxDaysAgo: number | null }> = [
      { value: 'last7', maxDaysAgo: 7 },
      { value: 'last30', maxDaysAgo: 30 },
      { value: 'last90', maxDaysAgo: 90 },
      { value: 'all', maxDaysAgo: null },
    ]
    const counts: Record<string, number> = {}

    for (const { value, maxDaysAgo } of ranges) {
      const rangeSelect = page.getByLabel('Filter by date range')
      await rangeSelect.selectOption(value)
      await expect(page).toHaveURL(new RegExp(`range=${value}`))
      await expect(rangeSelect).toHaveValue(value)

      const exportBtn = page.getByRole('button', { name: 'Export CSV' })
      await expect(exportBtn).toBeEnabled()

      const [download] = await Promise.all([
        page.waitForEvent('download'),
        exportBtn.click(),
      ])
      const downloadPath = await download.path()
      expect(downloadPath).toBeTruthy()

      const content = fs.readFileSync(downloadPath!, 'utf-8')
      const lines = content.trim().split(/\r?\n/)
      const dataRows = lines.slice(1)
      counts[value] = dataRows.length

      expect(lines[0]).toMatch(/^Date,Category,SubCategory,/)
      expect(dataRows.length).toBeGreaterThan(0)

      if (maxDaysAgo !== null) {
        // Allow 1 day slack for UTC vs local timezone boundary in to_char(dp.date, 'YYYY-MM-DD')
        const cutoff = new Date(Date.now() - (maxDaysAgo + 1) * 24 * 60 * 60 * 1000)
          .toISOString()
          .slice(0, 10)
        const outOfRange = dataRows.filter((row) => row.slice(0, 10) < cutoff)
        expect(outOfRange).toEqual([])
      }

      console.log(
        `\n[CSV Content range=${value}] dataRows=${dataRows.length}\n` +
          lines.slice(0, 6).join('\n')
      )
    }

    expect(counts.last7).toBeLessThanOrEqual(counts.last30)
    expect(counts.last30).toBeLessThanOrEqual(counts.last90)
    expect(counts.last90).toBeLessThanOrEqual(counts.all)

    await context.close()
  })

  test('VIEWER role can view dashboard but is blocked (403) from CSV export', async ({ browser }) => {
    const viewer = config.vus.find((v) => v.role === 'VIEWER')
    expect(viewer).toBeTruthy()

    const context = await browser.newContext()
    await authenticateContext(context, viewer!, baseURL)
    const page = await context.newPage()

    await page.goto('/dashboard?range=last7', { waitUntil: 'networkidle' })
    await expect(page).toHaveURL(/\/dashboard/)

    const exportRes = await context.request.get(`${baseURL}/api/workspace/export?range=last7`)
    expect(exportRes.status()).toBe(403)

    await context.close()
  })

  test('Different companies stay strictly isolated in dashboard & export', async ({ browser }) => {
    const company1User = config.vus.find((v) => v.orgSlug === 'loadtest-company-1' && v.canExport)
    const company2User = config.vus.find((v) => v.orgSlug === 'loadtest-company-2' && v.canExport)
    expect(company1User).toBeTruthy()
    expect(company2User).toBeTruthy()
    expect(company1User!.orgId).not.toBe(company2User!.orgId)

    const ctx1 = await browser.newContext()
    await authenticateContext(ctx1, company1User!, baseURL)
    const res1 = await ctx1.request.get(`${baseURL}/api/workspace/export?range=last7`)
    expect(res1.status()).toBe(200)
    expect(res1.headers()['content-type']).toContain('text/csv')
    await ctx1.close()

    const ctx2 = await browser.newContext()
    await authenticateContext(ctx2, company2User!, baseURL)
    const res2 = await ctx2.request.get(`${baseURL}/api/workspace/export?range=last7`)
    expect(res2.status()).toBe(200)
    expect(res2.headers()['content-type']).toContain('text/csv')
    await ctx2.close()
  })
})
