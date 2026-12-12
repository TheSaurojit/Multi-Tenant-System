import { Ratelimit } from '@upstash/ratelimit'
import { Redis } from '@upstash/redis'

interface RateLimitRecord {
  attempts: number
  resetTime: number
}

export interface RateLimitResult {
  allowed: boolean
  remaining: number
  resetInSeconds: number
}

export interface CheckRateLimitOptions {
  /**
   * If true, rate limit checks fail closed (block request with allowed: false)
   * if Upstash Redis encounters an outage or error, instead of falling back to
   * the local per-instance in-memory store.
   *
   * High-risk actions (such as login attempts) fail closed by default when
   * Upstash is configured to prevent distributed brute-force bypasses across
   * serverless function instances.
   */
  failClosed?: boolean
  /**
   * Upstash algorithm. 'slidingWindow' (default) smooths bursts, but its
   * `reset` is only the end of the current bucket, so resetInSeconds can be far
   * shorter than the real wait. 'fixedWindow' reports the exact reset time; use
   * it when the reset is shown to users (e.g. Retry-After). The in-memory
   * fallback is a fixed window either way.
   */
  algorithm?: 'slidingWindow' | 'fixedWindow'
}

// In-memory fallback store for local development, test environments, or when Upstash is unconfigured
const inMemoryStore = new Map<string, RateLimitRecord>()

// Periodically clean up expired records in memory
if (typeof setInterval !== 'undefined') {
  setInterval(() => {
    const now = Date.now()
    for (const [key, record] of inMemoryStore.entries()) {
      if (now > record.resetTime) {
        inMemoryStore.delete(key)
      }
    }
  }, 10 * 60 * 1000).unref?.()
}

// Initialize Upstash Redis client if credentials are configured
const upstashUrl = process.env.UPSTASH_REDIS_REST_URL
const upstashToken = process.env.UPSTASH_REDIS_REST_TOKEN

export const isUpstashConfigured = Boolean(upstashUrl && upstashToken)

/**
 * True when UPSTASH_REDIS_REST_URL points at a local Upstash-compatible proxy
 * (docker compose "upstash-redis-http" → stock Redis), never Upstash cloud.
 */
function isLocalUpstashEmulator(url: string | undefined): boolean {
  if (!url) return false
  try {
    const { hostname } = new URL(url)
    return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]'
  } catch {
    return false
  }
}

/**
 * @upstash/ratelimit's Lua scripts start with `#!lua flags=allow-key-locking`,
 * an Upstash-only flag that stock Redis rejects ("Unexpected flag in script
 * shebang"). For the local emulator only, strip that flag before EVAL. EVALSHA
 * of the original hash then always misses (NOSCRIPT) and the library falls back
 * to EVAL, which costs one extra local round trip — acceptable in dev.
 */
function withLocalScriptCompat(redis: Redis): Redis {
  // @upstash/redis returns an auto-pipelining Proxy, so overriding `eval` by
  // assignment is ignored; wrap it in our own Proxy instead.
  return new Proxy(redis, {
    get(target, prop) {
      if (prop === 'eval') {
        return (script: unknown, ...rest: unknown[]) =>
          (target.eval as (...args: unknown[]) => unknown)(
            typeof script === 'string' ? script.replace(/^#!lua flags=allow-key-locking/, '#!lua') : script,
            ...rest
          )
      }
      return Reflect.get(target, prop, target)
    },
  })
}

function createRedisClient(): Redis | null {
  if (!isUpstashConfigured) return null
  const client = new Redis({ url: upstashUrl!, token: upstashToken! })
  return isLocalUpstashEmulator(upstashUrl) ? withLocalScriptCompat(client) : client
}

let redisClient: Redis | null = createRedisClient()

const upstashLimiters = new Map<string, Ratelimit>()

function getUpstashLimiter(
  redis: Redis,
  maxAttempts: number,
  windowMs: number,
  algorithm: 'slidingWindow' | 'fixedWindow' = 'slidingWindow'
): Ratelimit {
  const cacheKey = algorithm === 'fixedWindow' ? `fixed:${maxAttempts}:${windowMs}` : `${maxAttempts}:${windowMs}`
  let limiter = upstashLimiters.get(cacheKey)
  if (!limiter) {
    limiter = new Ratelimit({
      redis,
      limiter:
        algorithm === 'fixedWindow'
          ? Ratelimit.fixedWindow(maxAttempts, `${windowMs} ms`)
          : Ratelimit.slidingWindow(maxAttempts, `${windowMs} ms`),
      // Separate key prefix so the two algorithms never read each other's counters.
      prefix: algorithm === 'fixedWindow' ? 'saas_rl_fw' : 'saas_rl',
    })
    upstashLimiters.set(cacheKey, limiter)
  }
  return limiter
}

/**
 * Distributed rate limiter.
 * Backed by Upstash Redis (@upstash/ratelimit) when UPSTASH_REDIS_REST_URL and
 * UPSTASH_REDIS_REST_TOKEN environment variables are set. This prevents rate-limit
 * bypasses across multiple Vercel serverless function instances and cold starts.
 *
 * Falls back to an in-memory sliding window store in local dev / test suites.
 */
export async function checkRateLimit(
  identifier: string,
  maxAttempts: number = 5,
  windowMs: number = 15 * 60 * 1000, // 15 minutes window
  options?: CheckRateLimitOptions
): Promise<RateLimitResult> {
  if (redisClient) {
    try {
      const limiter = getUpstashLimiter(redisClient, maxAttempts, windowMs, options?.algorithm)
      const res = await limiter.limit(identifier)
      const now = Date.now()
      const resetInSeconds = Math.max(0, Math.ceil((res.reset - now) / 1000))

      return {
        allowed: res.success,
        remaining: res.remaining,
        resetInSeconds,
      }
    } catch (err) {
      const isLogin = identifier.startsWith('login:') || identifier.startsWith('login-ip:')
      const shouldFailClosed = options?.failClosed ?? isLogin

      // Structured metric & alert logging for Upstash failure / degraded mode
      console.error(
        `[ALERT:RATE_LIMIT_DEGRADED] [METRIC:ratelimit.upstash_error] Upstash rate limit check failed for "${identifier}": ${
          err instanceof Error ? err.message : String(err)
        }`
      )

      if (shouldFailClosed) {
        console.error(
          `[ALERT:RATE_LIMIT_FAIL_CLOSED] [METRIC:ratelimit.fail_closed] Failing closed for login identifier "${identifier}" due to Upstash error`
        )
        return {
          allowed: false,
          remaining: 0,
          resetInSeconds: Math.max(60, Math.ceil(windowMs / 1000)),
        }
      }

      console.warn(
        `[METRIC:ratelimit.fallback_to_memory] Falling back to in-memory store for non-login identifier "${identifier}"`
      )
    }
  }

  // In-memory sliding window fallback
  const now = Date.now()
  const record = inMemoryStore.get(identifier)

  if (!record || now > record.resetTime) {
    inMemoryStore.set(identifier, {
      attempts: 1,
      resetTime: now + windowMs,
    })
    return {
      allowed: true,
      remaining: maxAttempts - 1,
      resetInSeconds: Math.ceil(windowMs / 1000),
    }
  }

  if (record.attempts >= maxAttempts) {
    return {
      allowed: false,
      remaining: 0,
      resetInSeconds: Math.ceil((record.resetTime - now) / 1000),
    }
  }

  record.attempts += 1
  return {
    allowed: true,
    remaining: maxAttempts - record.attempts,
    resetInSeconds: Math.ceil((record.resetTime - now) / 1000),
  }
}

/**
 * Read-only rate-limit check: reports whether `identifier` still has quota
 * WITHOUT consuming a token. Use it to reject over-quota callers early, then
 * call checkRateLimit() only once the action is actually going to run (e.g.
 * after a CSV export has acquired a capacity slot), so callers that are turned
 * away for capacity and retry do not burn their quota.
 *
 * Fails open on Upstash errors: the later checkRateLimit() still enforces.
 */
export async function peekRateLimit(
  identifier: string,
  maxAttempts: number = 5,
  windowMs: number = 15 * 60 * 1000,
  options?: Pick<CheckRateLimitOptions, 'algorithm'>
): Promise<RateLimitResult> {
  if (redisClient) {
    try {
      const limiter = getUpstashLimiter(redisClient, maxAttempts, windowMs, options?.algorithm)
      const res = await limiter.getRemaining(identifier)
      const resetInSeconds = Math.max(0, Math.ceil((res.reset - Date.now()) / 1000))
      return { allowed: res.remaining > 0, remaining: res.remaining, resetInSeconds }
    } catch (err) {
      console.warn(
        `[METRIC:ratelimit.peek_error] Upstash peek failed for "${identifier}", deferring to checkRateLimit: ${
          err instanceof Error ? err.message : String(err)
        }`
      )
      return { allowed: true, remaining: maxAttempts, resetInSeconds: Math.ceil(windowMs / 1000) }
    }
  }

  const now = Date.now()
  const record = inMemoryStore.get(identifier)
  if (!record || now > record.resetTime) {
    return { allowed: true, remaining: maxAttempts, resetInSeconds: Math.ceil(windowMs / 1000) }
  }
  const remaining = Math.max(0, maxAttempts - record.attempts)
  return {
    allowed: remaining > 0,
    remaining,
    resetInSeconds: Math.ceil((record.resetTime - now) / 1000),
  }
}

export async function resetRateLimit(identifier: string): Promise<void> {
  inMemoryStore.delete(identifier)

  if (redisClient) {
    try {
      for (const limiter of upstashLimiters.values()) {
        await limiter.resetUsedTokens(identifier)
      }
    } catch (err) {
      console.error('[RateLimit:Upstash] [ALERT:RATE_LIMIT_ERROR] Failed to reset rate limit tokens in Upstash:', err)
    }
  }
}

/**
 * Testing helpers to simulate Upstash configuration and errors without live network calls.
 */
export function _setRedisClientForTesting(client: Redis | null): void {
  redisClient = client
}

export function _setUpstashLimiterForTesting(key: string, limiter: Ratelimit): void {
  upstashLimiters.set(key, limiter)
}

export function _clearUpstashLimitersForTesting(): void {
  upstashLimiters.clear()
}
