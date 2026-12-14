/**
 * Proves the real per-user export quota on a running production server: exactly
 * 20 exports succeed, the next one gets the quota 429 the browser shows as
 * "export limit reached". The load tests cannot cover this: at realistic speed
 * no user reaches the quota, and the stress run raises it.
 *
 * Runs as its own user (`quotaUser` from loadtest:seed), so it neither depends on
 * nor resets the quota of a load-test user.
 *
 * Needs a server started WITHOUT a raised EXPORT_RATE_LIMIT, and loadtest:seed.
 * Run: npm run test:quota
 */
import fs from 'fs'

// Same local defaults as test-rate-limit-redis.ts. .env is deliberately not
// loaded, so this never touches a production Upstash database by accident.
process.env.UPSTASH_REDIS_REST_URL ||= 'http://localhost:8079'
process.env.UPSTASH_REDIS_REST_TOKEN ||= 'local_upstash_dev_token'

const BASE_URL = process.env.BASE_URL || 'http://localhost:3000'
const QUOTA = 20
// Must match EXPORT_RATE_WINDOW_MS / EXPORT_RATE_OPTIONS in the export route.
const WINDOW_MS = 5 * 60 * 1000
const OPTIONS = { algorithm: 'fixedWindow' } as const

interface QuotaUser {
  userId: string
  token: string
  orgId: string
  workspaceId: string
}

// Windows are fixed slots aligned to the clock, the same way Upstash numbers them.
const currentWindow = () => Math.floor(Date.now() / WINDOW_MS)

async function assertQuota(user: QuotaUser) {
  for (let i = 1; i <= QUOTA + 1; i++) {
    const res = await fetch(`${BASE_URL}/api/workspace/export?range=last7&category=Consulting`, {
      headers: {
        Cookie: `saas_auth_token=${user.token}; saas_active_org=${user.orgId}; saas_active_workspace=${user.workspaceId}`,
      },
      redirect: 'manual',
    })
    const body = await res.text()

    if (i <= QUOTA) {
      if (res.status !== 200 || !body.startsWith('Date,')) {
        throw new Error(`Export ${i} of ${QUOTA} should succeed, got ${res.status}: ${body.slice(0, 200)}`)
      }
      continue
    }

    if (res.status !== 429) {
      throw new Error(
        `Export ${i} should exceed the quota of ${QUOTA}, got ${res.status}. Is EXPORT_RATE_LIMIT raised on the server?`
      )
    }
    const { code } = JSON.parse(body)
    const retryAfter = Number(res.headers.get('retry-after'))
    if (code !== 'EXPORT_RATE_LIMITED' || !(retryAfter >= 1 && retryAfter <= WINDOW_MS / 1000)) {
      throw new Error(`Wrong quota response: code ${code}, Retry-After ${res.headers.get('retry-after')}`)
    }
    console.log(`✅ ${QUOTA} exports allowed, export ${i} refused: ${code}, Retry-After ${retryAfter}s`)
  }
}

async function main() {
  const { peekRateLimit, resetRateLimit } = await import('../src/lib/rate-limit')
  const { quotaUser } = JSON.parse(fs.readFileSync('loadtest-config.json', 'utf-8')) as { quotaUser?: QuotaUser }
  if (!quotaUser) throw new Error('No quotaUser in loadtest-config.json. Run npm run loadtest:seed again.')

  const key = `export:${quotaUser.userId}`
  // resetRateLimit only clears limiters this process has used; the peek creates it.
  await peekRateLimit(key, QUOTA, WINDOW_MS, OPTIONS)

  try {
    for (let attempt = 1; ; attempt++) {
      // Clears what an earlier, interrupted run of this test may have left behind.
      await resetRateLimit(key)
      const startWindow = currentWindow()
      try {
        await assertQuota(quotaUser)
        return
      } catch (err) {
        // If a new window began mid-run the quota refilled, so the result proves
        // nothing. The retry starts right after the boundary and has ~5 minutes.
        if (attempt > 1 || currentWindow() === startWindow) throw err
        console.log('A new quota window began mid-run, trying once more...')
      }
    }
  } finally {
    await resetRateLimit(key)
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('❌ Export quota test failed:', err instanceof Error ? err.message : err)
    process.exit(1)
  })
