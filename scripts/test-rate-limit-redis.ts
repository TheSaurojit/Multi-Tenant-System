/**
 * Proves that rate limits are really shared through Redis, using the local
 * Upstash emulator (docker compose: redis + upstash-redis-http). `npm test`
 * mocks the limiter, so only this test notices when the emulator or its Lua
 * compatibility shim breaks and limits silently become per-process.
 *
 * Run: npm run db:up && npm run test:redis
 */
import { execFile } from 'child_process'
import { promisify } from 'util'

// Defaults match docker-compose.yml. .env is deliberately not loaded, so this
// never runs against a production Upstash database by accident.
process.env.UPSTASH_REDIS_REST_URL ||= 'http://localhost:8079'
process.env.UPSTASH_REDIS_REST_TOKEN ||= 'local_upstash_dev_token'

const LIMIT = 3
const WINDOW_MS = 60 * 60 * 1000
const CALLS_PER_PROCESS = 5
const ALGORITHMS = ['fixedWindow', 'slidingWindow'] as const

type Algorithm = (typeof ALGORITHMS)[number]

// rate-limit.ts logs every Redis error and then degrades instead of throwing.
// Here any such log is a failure.
const redisErrors: string[] = []
for (const level of ['error', 'warn'] as const) {
  console[level] = (...args: unknown[]) => {
    redisErrors.push(args.map(String).join(' '))
  }
}

let failures = 0
function check(condition: boolean, message: string) {
  console.log(`${condition ? '✅' : '❌'} ${message}`)
  if (!condition) failures++
}

/** Child process: fire parallel calls, print how many were allowed. */
async function runWorker(id: string, algorithm: Algorithm) {
  const { checkRateLimit } = await import('../src/lib/rate-limit')
  const results = await Promise.all(
    Array.from({ length: CALLS_PER_PROCESS }, () => checkRateLimit(id, LIMIT, WINDOW_MS, { algorithm }))
  )
  console.log(JSON.stringify({ allowed: results.filter((r) => r.allowed).length, redisErrors }))
}

async function spawnWorker(id: string, algorithm: Algorithm): Promise<{ allowed: number; redisErrors: string[] }> {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [...process.execArgv, process.argv[1], '--worker', id, algorithm],
    { timeout: 60_000 }
  )
  return JSON.parse(stdout)
}

async function main() {
  const { checkRateLimit, peekRateLimit, resetRateLimit } = await import('../src/lib/rate-limit')

  for (const algorithm of ALGORITHMS) {
    const id = `redis-test:${algorithm}:${Date.now()}`
    const options = { algorithm }

    const before = await peekRateLimit(id, LIMIT, WINDOW_MS, options)
    check(before.remaining === LIMIT, `${algorithm}: peek reports full quota before any call`)

    const workers = await Promise.all([spawnWorker(id, algorithm), spawnWorker(id, algorithm)])
    redisErrors.push(...workers.flatMap((w) => w.redisErrors))
    const allowed = workers.reduce((sum, w) => sum + w.allowed, 0)
    check(
      allowed === LIMIT,
      `${algorithm}: 2 processes × ${CALLS_PER_PROCESS} parallel calls allow exactly ${LIMIT} (got ${allowed})`
    )

    const after = await peekRateLimit(id, LIMIT, WINDOW_MS, options)
    check(!after.allowed, `${algorithm}: this process sees the quota the other processes used up`)

    await resetRateLimit(id)
    const reset = await checkRateLimit(id, LIMIT, WINDOW_MS, options)
    check(reset.allowed && reset.remaining === LIMIT - 1, `${algorithm}: reset restores the quota`)
    await resetRateLimit(id)
  }

  check(redisErrors.length === 0, 'No Redis errors and no fallback to in-memory limits')
  for (const line of [...new Set(redisErrors)]) console.log(`   ${line}`)
  if (failures > 0) console.log('\nIs the emulator running? Start it with: npm run db:up')
}

const isWorker = process.argv[2] === '--worker'
;(isWorker ? runWorker(process.argv[3], process.argv[4] as Algorithm) : main())
  .then(() => process.exit(failures > 0 ? 1 : 0))
  .catch((err) => {
    console.log('❌ Redis rate-limit test crashed:', err)
    process.exit(1)
  })
