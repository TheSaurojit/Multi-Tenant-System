/**
 * Proves the real per-user export quota on a running production server: exactly
 * 20 exports succeed, the next one gets the quota 429 the browser shows as
 * "export limit reached". The load tests cannot cover this: at realistic speed
 * no user reaches the quota, and the stress run raises it.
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

async function main() {
  const { peekRateLimit, resetRateLimit } = await import('../src/lib/rate-limit')
  const { vus } = JSON.parse(fs.readFileSync('loadtest-config.json', 'utf-8')) as {
    vus: Array<{ userId: string; token: string; orgId: string; workspaceId: string; canExport: boolean }>
  }
  const vu = vus.find((v) => v.canExport)
  if (!vu) throw new Error('No user with export permission in loadtest-config.json')

  const key = `export:${vu.userId}`
  const peek = () => peekRateLimit(key, QUOTA, WINDOW_MS, OPTIONS)

  // Windows are fixed 5-minute slots. Do not start just before one ends, or the
  // quota would refill halfway through.
  const { resetInSeconds } = await peek()
  if (resetInSeconds < 60) {
    console.log(`Waiting ${resetInSeconds + 1}s for the next quota window...`)
    await new Promise((resolve) => setTimeout(resolve, (resetInSeconds + 1) * 1000))
  }
  // The load test may already have used some of this user's quota.
  await resetRateLimit(key)

  try {
    for (let i = 1; i <= QUOTA + 1; i++) {
      const res = await fetch(`${BASE_URL}/api/workspace/export?range=last7&category=Consulting`, {
        headers: {
          Cookie: `saas_auth_token=${vu.token}; saas_active_org=${vu.orgId}; saas_active_workspace=${vu.workspaceId}`,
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
