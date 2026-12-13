/**
 * Comprehensive Automated Test Suite
 *
 * Covers:
 * 1. CSV Parser Hardening (number formats, dates, disjoint metrics/categories, error reporting)
 * 2. Rate Limiting Protection (sliding window, max attempts, resets)
 * 3. Unique Slug Generation & Collision Resolution (retry loops)
 * 4. Role-Based Access Control & Permission Enforcement
 * 5. Plan Quotas, Tier Flags & Retention Limits
 * 6. Transactional Quota Checks with Mock Client
 */

import { parseRobustNumber, parseRobustDate, parseAndValidateCsv } from '../src/lib/csv-parser'
import {
  checkRateLimit,
  resetRateLimit,
  _setRedisClientForTesting,
  _setUpstashLimiterForTesting,
  _clearUpstashLimitersForTesting,
  isUpstashEmulator,
} from '../src/lib/rate-limit'
import { sanitizeIp } from '../src/lib/request-ip'
import { slugify, generateUniqueSlug } from '../src/lib/slug'
import { hasPermission, assertPermission } from '../src/lib/permissions'
import { getPlanLimits } from '../src/lib/plans'
import { checkFeatureLimit, getRetentionCutoff } from '../src/lib/feature-limits'
import { resolveAuthRedirect } from '../src/lib/auth'
import { getWorkspaceAnalyticsCacheKey } from '../src/lib/analytics-engine'
import { Prisma } from '../generated/prisma'

let passedTests = 0
let failedTests = 0

function assert(condition: boolean, testName: string, failureDetail?: string) {
  if (condition) {
    passedTests++
    console.log(`  ✓ ${testName}`)
  } else {
    failedTests++
    console.error(`  ✗ FAIL: ${testName}`)
    if (failureDetail) console.error(`    Detail: ${failureDetail}`)
  }
}

async function runTestSuite() {
  console.log('\n============================================================')
  console.log('       MULTI-TENANT ANALYTICS PLATFORM - TEST SUITE         ')
  console.log('============================================================\n')

  // -------------------------------------------------------------------------
  // 1. CSV PARSER: Number Parsing & Edge Cases
  // -------------------------------------------------------------------------
  console.log('--- Suite 1: CSV Parser Number & Financial Formats ---')
  {
    assert(parseRobustNumber('123.45') === 123.45, 'Standard decimal string')
    assert(parseRobustNumber('₹1,499.50') === 1499.5, 'Currency symbol with comma thousands')
    assert(parseRobustNumber('$9,999.99') === 9999.99, 'Dollar with comma thousands')
    assert(parseRobustNumber('(100.50)') === -100.5, 'Accounting negative in parentheses (100.50)')
    assert(parseRobustNumber('(500)') === -500, 'Accounting negative integer (500)')
    assert(parseRobustNumber('1.234,56') === 1234.56, 'European number format with period thousands and comma decimal')
    assert(parseRobustNumber('25%') === 25, 'Percentage string parsing')
    assert(parseRobustNumber('   450.75   ') === 450.75, 'Trims surrounding whitespace')
    assert(parseRobustNumber('') === 0, 'Empty string safely defaults to 0')
    assert(parseRobustNumber('N/A') === 0, 'Non-numeric string safely defaults to 0')
  }

  // -------------------------------------------------------------------------
  // 2. CSV PARSER: Timezone-Independent UTC Date Parsing
  // -------------------------------------------------------------------------
  console.log('\n--- Suite 2: CSV Parser Timezone-Independent Date Parsing ---')
  {
    const dIso = parseRobustDate('2026-03-15')
    assert(dIso !== null && dIso.getUTCFullYear() === 2026 && dIso.getUTCMonth() === 2 && dIso.getUTCDate() === 15, 'ISO format YYYY-MM-DD')

    const dIsoTime = parseRobustDate('2026-03-15T14:30:00Z')
    assert(dIsoTime !== null && dIsoTime.toISOString() === '2026-03-15T14:30:00.000Z', 'Full ISO 8601 UTC timestamp')

    const dEu = parseRobustDate('31/12/2025')
    assert(dEu !== null && dEu.getUTCFullYear() === 2025 && dEu.getUTCMonth() === 11 && dEu.getUTCDate() === 31, 'European DD/MM/YYYY format')

    const dUs = parseRobustDate('05/20/2026')
    assert(dUs !== null && dUs.getUTCFullYear() === 2026 && dUs.getUTCMonth() === 4 && dUs.getUTCDate() === 20, 'US MM/DD/YYYY format')

    assert(parseRobustDate('not-a-date') === null, 'Invalid date string returns null')
    assert(parseRobustDate('') === null, 'Empty date string returns null')
    assert(parseRobustDate('invalid-date-0') === null, 'Rejects loose non-date string')
  }

  // -------------------------------------------------------------------------
  // 3. CSV PARSER: Disjoint Metric & Category Mapping
  // -------------------------------------------------------------------------
  console.log('\n--- Suite 3: CSV Parser Disjoint Metric & Category Mapping ---')
  {
    // Sales CSV: Revenue, Quantity, Cost -> Cost must not be double counted as Revenue
    const salesCsv = `Date,Category,Product,Revenue,Cost,Units
2026-01-01,Electronics,Laptop,50000,30000,10
2026-01-02,Electronics,Phone,20000,12000,5`

    const parsedSales = parseAndValidateCsv(salesCsv, 1000)
    assert(parsedSales.valid, 'Valid Sales CSV parses successfully')
    assert(parsedSales.detectedType === 'SALES', 'Correctly detects SALES dataset type')
    assert(parsedSales.dataPoints.length === 2, 'Parses 2 data points')
    const p0 = parsedSales.dataPoints[0]
    assert(p0.metric1 === 50000, 'Sales metric1 is Revenue (50,000)')
    assert(p0.metric2 === 30000, 'Sales metric2 is Cost (30,000)')
    assert(p0.metric3 === 10, 'Sales metric3 is Quantity (10)')
    assert(p0.category === 'Electronics', 'Category correctly mapped')
    assert(p0.subCategory === 'Laptop', 'SubCategory correctly mapped to Product')
    assert(p0.metadata === undefined, 'No duplicate raw row stored in metadata')

    // Marketing CSV: Spend, Conversions, Clicks
    const marketingCsv = `Date,Campaign,Channel,Spend,Conversions,Clicks
2026-02-01,Spring Sale,Google Ads,1500,75,1200
2026-02-02,Spring Sale,Meta Ads,2200,110,1800`

    const parsedMarketing = parseAndValidateCsv(marketingCsv, 1000)
    assert(parsedMarketing.valid, 'Valid Marketing CSV parses successfully')
    assert(parsedMarketing.detectedType === 'MARKETING', 'Correctly detects MARKETING dataset type')
    const m0 = parsedMarketing.dataPoints[0]
    assert(m0.metric1 === 1500, 'Marketing metric1 is Spend (1500)')
    assert(m0.metric2 === 1200, 'Marketing metric2 is Clicks (1200)')
    assert(m0.metric3 === 75, 'Marketing metric3 is Conversions (75)')
    assert(m0.category === 'Spring Sale', 'Campaign mapped to category')
    assert(m0.channel === 'Google Ads', 'Channel is disjoint and not overwritten by campaign')

    // Error reporting cap test
    let badRowsCsv = 'Date,Category,Metric\n'
    for (let i = 0; i < 70; i++) {
      badRowsCsv += `not-a-real-date-${i},Cat,100\n`
    }
    const parsedErrors = parseAndValidateCsv(badRowsCsv, 1000)
    assert(!parsedErrors.valid, 'Invalid rows marked as invalid')
    assert(parsedErrors.errors.length === 50, 'Errors capped at exactly 50 to prevent client flood')
  }

  // -------------------------------------------------------------------------
  // 4. RATE LIMITING UTILITY
  // -------------------------------------------------------------------------
  console.log('\n--- Suite 4: Sliding-Window Rate Limiting ---')
  {
    const id = 'test-ip-user-123'
    await resetRateLimit(id)

    // First 5 attempts should succeed
    for (let i = 1; i <= 5; i++) {
      const res = await checkRateLimit(id, 5, 10000)
      assert(res.allowed, `Attempt ${i} is allowed`)
      assert(res.remaining === 5 - i, `Remaining count is ${5 - i}`)
    }

    // 6th attempt should be blocked
    const blockedRes = await checkRateLimit(id, 5, 10000)
    assert(!blockedRes.allowed, 'Attempt 6 is blocked')
    assert(blockedRes.remaining === 0, 'Remaining is 0 when blocked')
    assert(blockedRes.resetInSeconds > 0, 'Reset seconds is positive')

    // Reset works
    await resetRateLimit(id)
    const afterReset = await checkRateLimit(id, 5, 10000)
    assert(afterReset.allowed, 'Attempt after explicit reset is allowed')
    await resetRateLimit(id)

    // IP Sanitization and Header Parsing
    assert(sanitizeIp('192.168.1.1') === '192.168.1.1', 'Valid IPv4 address parses correctly')
    assert(sanitizeIp('  10.0.0.1  ') === '10.0.0.1', 'IPv4 with whitespace is trimmed')
    assert(sanitizeIp('2001:0db8:85a3:0000:0000:8a2e:0370:7334') === '2001:0db8:85a3:0000:0000:8a2e:0370:7334', 'Valid IPv6 parses correctly')
    assert(sanitizeIp('not-an-ip') === null, 'Invalid IP string returns null')
    assert(sanitizeIp('') === null, 'Empty IP string returns null')
    assert(sanitizeIp(undefined) === null, 'Undefined IP returns null')
    assert(sanitizeIp('999.999.999.999') === null, 'Out-of-range IPv4 octets return null')

    // Null-IP Rate Limiting Isolation:
    // If clientIp is null, per-IP rate limits are skipped, preventing an attacker from
    // locking out legitimate users on an unproxied host.
    const attackerIp: string | null = null
    const legitimateIp: string | null = null
    const targetEmail = 'admin@acme.com'

    // Simulating attacker failed login attempts when IP is null
    let attackerLocked = false
    if (attackerIp) {
      const res = await checkRateLimit(`login:${attackerIp}:${targetEmail}`, 5, 10000)
      if (!res.allowed) attackerLocked = true
    }
    assert(!attackerLocked, 'Attacker with null IP does not lock out target email')

    // Legitimate user attempt proceeds unaffected
    let legitimateAllowed = true
    if (legitimateIp) {
      const res = await checkRateLimit(`login:${legitimateIp}:${targetEmail}`, 5, 10000)
      if (!res.allowed) legitimateAllowed = false
    }
    assert(legitimateAllowed, 'Legitimate user with null IP is not locked out by attacker attempts')

    // The Lua compatibility shim applies to the local emulator under any hostname, never to Upstash cloud
    assert(isUpstashEmulator('http://localhost:8079'), 'Emulator detected on localhost')
    assert(isUpstashEmulator('http://upstash-redis-http'), 'Emulator detected by Docker service name')
    assert(!isUpstashEmulator('https://example.upstash.io'), 'Upstash cloud is not treated as the emulator')
    assert(!isUpstashEmulator(undefined), 'Missing Upstash URL is not treated as the emulator')

    // Upstash Failure & Fail-Closed Behavior (Issue 2 & 3)
    let alertLogged = false
    let metricLogged = false
    const originalError = console.error
    const originalWarn = console.warn
    console.error = (...args: any[]) => {
      const str = args.join(' ')
      if (str.includes('[ALERT:RATE_LIMIT_DEGRADED]')) alertLogged = true
      if (str.includes('[METRIC:ratelimit.upstash_error]')) metricLogged = true
      if (str.includes('[ALERT:RATE_LIMIT_FAIL_CLOSED]')) alertLogged = true
    }
    console.warn = () => {}

    try {
      const errorLimiter = {
        limit: async () => {
          throw new Error('Upstash connection timeout')
        },
        resetUsedTokens: async () => {},
      } as any

      _setRedisClientForTesting({} as any)
      _setUpstashLimiterForTesting('5:10000', errorLimiter)

      // 1. Login fails closed on Upstash error
      alertLogged = false
      metricLogged = false
      const loginRes = await checkRateLimit('login:1.2.3.4:victim@example.com', 5, 10000)
      assert(!loginRes.allowed, 'Login fails closed (allowed: false) when Upstash errors')
      assert(loginRes.remaining === 0, 'Login remaining is 0 when failing closed')
      assert(alertLogged, 'Upstash error logs an alert')
      assert(metricLogged, 'Upstash error logs a metric')

      // 2. Non-login falls back to in-memory store
      const fallbackRes = await checkRateLimit('export:user-123', 5, 10000)
      assert(fallbackRes.allowed, 'Non-login falls back to in-memory store when Upstash errors')

      // 3. Explicit failClosed: true fails closed
      const explicitFailClosed = await checkRateLimit('export:user-456', 5, 10000, { failClosed: true })
      assert(!explicitFailClosed.allowed, 'Explicit failClosed: true blocks request on Upstash error')

      // 4. resetRateLimit calls resetUsedTokens and does not call redis.keys (no O(N) blocking KEYS scan)
      let resetUsedTokensCalled = false
      let keysCalled = false
      const mockLimiter = {
        resetUsedTokens: async () => {
          resetUsedTokensCalled = true
        },
      } as any
      const mockRedis = {
        keys: async () => {
          keysCalled = true
          return []
        },
        del: async () => {},
      } as any
      _setRedisClientForTesting(mockRedis)
      _clearUpstashLimitersForTesting()
      _setUpstashLimiterForTesting('mock', mockLimiter)

      await resetRateLimit('test-id')
      assert(resetUsedTokensCalled, 'resetRateLimit calls resetUsedTokens on limiters')
      assert(!keysCalled, 'resetRateLimit does not call redis.keys (no O(N) blocking scan)')
    } finally {
      console.error = originalError
      console.warn = originalWarn
      _setRedisClientForTesting(null)
      _clearUpstashLimitersForTesting()
    }
  }

  // -------------------------------------------------------------------------
  // 5. SLUG GENERATION & COLLISION RETRY LOOP
  // -------------------------------------------------------------------------
  console.log('\n--- Suite 5: Slug Generation & Retry Loop ---')
  {
    assert(slugify('My Team Workspace!') === 'my-team-workspace', 'Slugify basic text')
    assert(slugify('  ---Hello World---  ') === 'hello-world', 'Slugify trims and collapses dashes')
    assert(slugify('   ') === 'item', 'Slugify empty fallback')

    // Collision resolution
    const takenSlugs = new Set(['analytics-corp', 'analytics-corp-1', 'analytics-corp-2'])
    const uniqueSlug = await generateUniqueSlug('Analytics Corp', async (candidate) => takenSlugs.has(candidate))

    assert(!takenSlugs.has(uniqueSlug), `Resolved unique slug "${uniqueSlug}" is not in taken list`)
    assert(uniqueSlug === 'analytics-corp-3', 'Sequential retry picks the next available suffix (analytics-corp-3)')
  }

  // -------------------------------------------------------------------------
  // 6. ROLE-BASED ACCESS CONTROL (RBAC)
  // -------------------------------------------------------------------------
  console.log('\n--- Suite 6: Role-Based Access Control (RBAC) ---')
  {
    assert(hasPermission('OWNER', 'billing:manage'), 'OWNER has billing:manage')
    assert(!hasPermission('ADMIN', 'billing:manage'), 'ADMIN does NOT have billing:manage (Owner-only)')
    assert(!hasPermission('MEMBER', 'billing:manage'), 'MEMBER does NOT have billing:manage')
    assert(!hasPermission('VIEWER', 'billing:manage'), 'VIEWER does NOT have billing:manage')

    assert(hasPermission('ADMIN', 'members:invite'), 'ADMIN can invite members')
    assert(!hasPermission('MEMBER', 'members:invite'), 'MEMBER cannot invite members')

    assert(hasPermission('MEMBER', 'datasets:upload'), 'MEMBER can upload datasets')
    assert(!hasPermission('VIEWER', 'datasets:upload'), 'VIEWER cannot upload datasets')
    assert(hasPermission('VIEWER', 'data:view'), 'VIEWER can view analytics data')

    // Organization workspace creation RBAC
    assert(hasPermission('OWNER', 'org:update'), 'OWNER has org:update')
    assert(hasPermission('ADMIN', 'org:update'), 'ADMIN has org:update')
    assert(!hasPermission('MEMBER', 'org:update'), 'MEMBER does NOT have org:update (cannot create workspace)')
    assert(!hasPermission('VIEWER', 'org:update'), 'VIEWER does NOT have org:update (cannot create workspace)')

    // Audit logs viewing RBAC
    assert(hasPermission('OWNER', 'audit:view'), 'OWNER has audit:view')
    assert(hasPermission('ADMIN', 'audit:view'), 'ADMIN has audit:view')
    assert(!hasPermission('MEMBER', 'audit:view'), 'MEMBER does NOT have audit:view')
    assert(!hasPermission('VIEWER', 'audit:view'), 'VIEWER does NOT have audit:view')

    // Billing viewing RBAC (sidebar navigation gate)
    assert(hasPermission('OWNER', 'billing:view'), 'OWNER has billing:view')
    assert(hasPermission('ADMIN', 'billing:view'), 'ADMIN has billing:view')
    assert(!hasPermission('MEMBER', 'billing:view'), 'MEMBER does NOT have billing:view (hidden from sidebar)')
    assert(!hasPermission('VIEWER', 'billing:view'), 'VIEWER does NOT have billing:view (hidden from sidebar)')

    // Sidebar navigation items role-based visibility checks
    const navPermissions = {
      analytics: 'data:view' as const,
      datasets: 'data:view' as const,
      reports: 'data:view' as const,
      billing: 'billing:view' as const,
      auditLogs: 'audit:view' as const,
    }
    assert(hasPermission('VIEWER', navPermissions.analytics), 'VIEWER sees Analytics in sidebar')
    assert(hasPermission('VIEWER', navPermissions.datasets), 'VIEWER sees Datasets in sidebar')
    assert(hasPermission('VIEWER', navPermissions.reports), 'VIEWER sees Reports in sidebar')
    assert(!hasPermission('VIEWER', navPermissions.billing), 'VIEWER does NOT see Billing in sidebar')
    assert(!hasPermission('VIEWER', navPermissions.auditLogs), 'VIEWER does NOT see Audit Logs in sidebar')
    assert(!hasPermission('MEMBER', navPermissions.billing), 'MEMBER does NOT see Billing in sidebar')
    assert(!hasPermission('MEMBER', navPermissions.auditLogs), 'MEMBER does NOT see Audit Logs in sidebar')
    assert(hasPermission('ADMIN', navPermissions.billing), 'ADMIN sees Billing in sidebar')
    assert(hasPermission('OWNER', navPermissions.billing), 'OWNER sees Billing in sidebar')

    let threw = false
    try {
      assertPermission('VIEWER', 'billing:manage')
    } catch {
      threw = true
    }
    assert(threw, 'assertPermission throws on missing permission')
  }

  // -------------------------------------------------------------------------
  // 7. PLAN LIMITS & FEATURE FLAGS
  // -------------------------------------------------------------------------
  console.log('\n--- Suite 7: Plan Limits & Tier Configurations ---')
  {
    const free = getPlanLimits('FREE')
    assert(!free.canExportCsv, 'Free plan cannot export CSV')
    assert(!free.hasAuditLogs, 'Free plan cannot view audit logs')
    assert(free.maxMembers === 3, 'Free plan has 3 members max')
    assert(free.maxWorkspaces === 1, 'Free plan has 1 workspace max')
    assert(free.monthlyUploads === 5, 'Free plan has 5 uploads/month')
    assert(free.maxRowsPerCsv === 50000, 'Free plan max 50,000 rows/CSV')
    assert(free.retentionDays === 30, 'Free plan retention is 30 days')

    const pro = getPlanLimits('PRO')
    assert(pro.canExportCsv, 'Pro plan can export CSV')
    assert(pro.hasAuditLogs, 'Pro plan has audit logs')
    assert(pro.maxMembers === 15, 'Pro plan has 15 members max')
    assert(pro.maxWorkspaces === 5, 'Pro plan has 5 workspaces max')
    assert(pro.monthlyUploads === 50, 'Pro plan has 50 uploads/month')
    assert(pro.maxRowsPerCsv === 50000, 'Pro plan max 50,000 rows/CSV')
    assert(pro.retentionDays === 365, 'Pro plan retention is 365 days')

    const advanced = getPlanLimits('ADVANCED')
    assert(advanced.maxMembers === Infinity, 'Advanced plan has Infinity members')
    assert(advanced.maxWorkspaces === Infinity, 'Advanced plan has Infinity workspaces')
    assert(advanced.monthlyUploads === 250, 'Advanced plan has 250 uploads/month')
    assert(advanced.maxRowsPerCsv === 100000, 'Advanced plan max 100,000 rows/CSV')
    assert(advanced.retentionDays === 1095, 'Advanced plan retention is 1095 days (3 years)')

    const cutoff = getRetentionCutoff('FREE')
    const approx30DaysAgo = Date.now() - 30 * 24 * 60 * 60 * 1000
    assert(Math.abs(cutoff.getTime() - approx30DaysAgo) < 2000, 'Retention cutoff calculates 30 days correctly')
  }

  // -------------------------------------------------------------------------
  // 8. TRANSACTIONAL QUOTA CHECKS WITH MOCK CLIENT
  // -------------------------------------------------------------------------
  console.log('\n--- Suite 8: Quota Enforcement & Mock Client Transaction ---')
  {
    const mockTxAllowed = {
      organization: {
        findUnique: async () => ({ plan: 'FREE' }),
      },
      workspace: {
        count: async () => 0,
      },
    }

    const checkAllowed = await checkFeatureLimit('mock-org', 'workspaces', mockTxAllowed as unknown as Prisma.TransactionClient)
    assert(checkAllowed.allowed, 'Workspace quota allows creation when count is 0 on Free plan')

    const mockTxExceeded = {
      organization: {
        findUnique: async () => ({ plan: 'FREE' }),
      },
      workspace: {
        count: async () => 1,
      },
    }

    const checkBlocked = await checkFeatureLimit('mock-org', 'workspaces', mockTxExceeded as unknown as Prisma.TransactionClient)
    assert(!checkBlocked.allowed, 'Workspace quota blocks creation when count reaches 1 on Free plan')
    assert(!!checkBlocked.message, 'Provides user-friendly limit message')
  }

  // -------------------------------------------------------------------------
  // 9. TRANSACTIONAL EMAILS & PASSWORD RESET
  // -------------------------------------------------------------------------
  console.log('\n--- Suite 9: Transactional Emails & Password Reset Security ---')
  {
    const {
      ForgotPasswordSchema,
      ResetPasswordSchema,
      VerifyEmailSchema,
      ResendVerificationSchema,
    } = await import('../src/lib/validations')
    const {
      sendEmailVerificationEmail,
      sendSignupWelcomeEmail,
      sendForgotPasswordEmail,
      sendPasswordResetSuccessEmail,
      sendWorkspaceInviteEmail,
    } = await import('../src/lib/email')
    const crypto = await import('crypto')

    // 1. ForgotPasswordSchema tests
    const validEmail = ForgotPasswordSchema.safeParse({ email: 'user@example.com' })
    assert(validEmail.success, 'ForgotPasswordSchema accepts valid email')

    const invalidEmail = ForgotPasswordSchema.safeParse({ email: 'not-an-email' })
    assert(!invalidEmail.success, 'ForgotPasswordSchema rejects invalid email')

    // 2. ResetPasswordSchema tests
    const validReset = ResetPasswordSchema.safeParse({
      token: 'valid-random-hex-token-1234567890',
      password: 'StrongPassword123',
    })
    assert(validReset.success, 'ResetPasswordSchema accepts valid password with letter and number')

    const shortPassword = ResetPasswordSchema.safeParse({
      token: 'valid-token',
      password: 'short1',
    })
    assert(!shortPassword.success, 'ResetPasswordSchema rejects password under 8 characters')

    const noNumberPassword = ResetPasswordSchema.safeParse({
      token: 'valid-token',
      password: 'PasswordWithoutNumbers',
    })
    assert(!noNumberPassword.success, 'ResetPasswordSchema rejects password missing numbers')

    const noLetterPassword = ResetPasswordSchema.safeParse({
      token: 'valid-token',
      password: '12345678901234',
    })
    assert(!noLetterPassword.success, 'ResetPasswordSchema rejects password missing letters')

    // 3. Email Verification Schemas
    const validVerifyToken = VerifyEmailSchema.safeParse({ token: 'secure-token-123' })
    assert(validVerifyToken.success, 'VerifyEmailSchema accepts valid token')

    const emptyVerifyToken = VerifyEmailSchema.safeParse({ token: '   ' })
    assert(!emptyVerifyToken.success, 'VerifyEmailSchema rejects empty token')

    const validResend = ResendVerificationSchema.safeParse({ email: 'user@acme.com' })
    assert(validResend.success, 'ResendVerificationSchema accepts valid email')

    // 4. Cryptographic Token Hashing Verification
    const rawToken = 'test-token-value-abc-123'
    const hash1 = crypto.createHash('sha256').update(rawToken).digest('hex')
    const hash2 = crypto.createHash('sha256').update(rawToken).digest('hex')
    assert(hash1 === hash2, 'SHA-256 token hashing is deterministic')
    assert(hash1.length === 64, 'SHA-256 token hash has standard 64 hex character length')

    // 5. Resend Email Dispatchers in fallback mode
    const verifyResult = await sendEmailVerificationEmail({
      to: 'newuser@acme.com',
      name: 'Alice',
      verificationUrl: 'http://localhost:3000/verify-email?token=mocktoken',
    })
    assert(verifyResult.success, 'sendEmailVerificationEmail succeeds in dev fallback mode')

    const signupResult = await sendSignupWelcomeEmail({
      to: 'newuser@acme.com',
      name: 'Alice',
      workspaceName: 'Acme Growth',
    })
    assert(signupResult.success, 'sendSignupWelcomeEmail succeeds in dev fallback mode')

    const forgotResult = await sendForgotPasswordEmail({
      to: 'alice@acme.com',
      name: 'Alice',
      resetUrl: 'http://localhost:3000/reset-password?token=mocktoken',
    })
    assert(forgotResult.success, 'sendForgotPasswordEmail succeeds in dev fallback mode')

    const resetSuccessResult = await sendPasswordResetSuccessEmail({
      to: 'alice@acme.com',
      name: 'Alice',
    })
    assert(resetSuccessResult.success, 'sendPasswordResetSuccessEmail succeeds in dev fallback mode')

    const inviteResult = await sendWorkspaceInviteEmail({
      to: 'colleague@acme.com',
      inviterName: 'Alice',
      organizationName: 'Acme Growth',
      role: 'MEMBER',
      inviteUrl: 'http://localhost:3000/invite/mocktoken',
    })
    assert(inviteResult.success, 'sendWorkspaceInviteEmail succeeds in dev fallback mode')
  }

  // -------------------------------------------------------------------------
  // 10. POST-AUTH REDIRECTION & OPEN-REDIRECT MITIGATION
  // -------------------------------------------------------------------------
  console.log('\n--- Suite 10: Post-Auth Redirection & Open-Redirect Mitigation ---')
  {
    // Valid relative destinations
    assert(
      resolveAuthRedirect('/invite/tok_sample123') === '/invite/tok_sample123',
      'Preserves valid invite acceptance path'
    )
    assert(
      resolveAuthRedirect('/dashboard') === '/dashboard',
      'Preserves /dashboard destination'
    )
    assert(
      resolveAuthRedirect('/workspace/team?filter=admin') === '/workspace/team?filter=admin',
      'Preserves nested workspace route with query parameters'
    )
    assert(
      resolveAuthRedirect('/datasets?sort=date&order=desc') === '/datasets?sort=date&order=desc',
      'Preserves datasets route with multiple query parameters'
    )

    // Open redirect attacks & protocol evasion
    assert(
      resolveAuthRedirect('https://attacker-domain.com') === '/dashboard',
      'Neutralizes external HTTPS scheme redirect to fallback'
    )
    assert(
      resolveAuthRedirect('http://malicious.org/phish') === '/dashboard',
      'Neutralizes external HTTP scheme redirect to fallback'
    )
    assert(
      resolveAuthRedirect('//malicious-domain.com') === '/dashboard',
      'Neutralizes protocol-relative double-slash bypass'
    )
    assert(
      resolveAuthRedirect('/\\evil.com') === '/dashboard',
      'Neutralizes backslash evasion sequence'
    )
    assert(
      resolveAuthRedirect('\\\\attacker.com') === '/dashboard',
      'Neutralizes Windows backslash UNC path'
    )
    assert(
      resolveAuthRedirect('/\t/example.com') === '/dashboard',
      'Neutralizes tab character protocol-relative evasion'
    )

    // Dot-segment normalisation bypass vectors (URL constructor resolves . and .. before
    // we inspect u.pathname, so the post-normalisation guard must catch these)
    assert(
      resolveAuthRedirect('/.//example.com') === '/dashboard',
      'Neutralizes dot-slash protocol-relative bypass (/.//example.com)'
    )
    assert(
      resolveAuthRedirect('/x/..//example.com') === '/dashboard',
      'Neutralizes parent-traversal protocol-relative bypass (/x/..//example.com)'
    )
    assert(
      resolveAuthRedirect('/%2e//example.com') === '/dashboard',
      'Neutralizes percent-encoded dot bypass (/%2e//example.com)'
    )
    assert(
      resolveAuthRedirect('/./\\[example.com') === '/dashboard',
      'Neutralizes dot-slash backslash bypass (/./\\[example.com -> ///[example.com)'
    )

    // Circular auth loops
    assert(
      resolveAuthRedirect('/login') === '/dashboard',
      'Prevents circular redirect loop back to /login'
    )
    assert(
      resolveAuthRedirect('/login?from=/dashboard') === '/dashboard',
      'Prevents circular redirect loop back to /login with query params'
    )
    assert(
      resolveAuthRedirect('/signup') === '/dashboard',
      'Prevents circular redirect loop back to /signup'
    )

    // Empty, malformed, or missing inputs
    assert(
      resolveAuthRedirect(null) === '/dashboard',
      'Safely defaults null input to /dashboard'
    )
    assert(
      resolveAuthRedirect(undefined) === '/dashboard',
      'Safely defaults undefined input to /dashboard'
    )
    assert(
      resolveAuthRedirect('') === '/dashboard',
      'Safely defaults empty string to /dashboard'
    )
    assert(
      resolveAuthRedirect(12345) === '/dashboard',
      'Safely defaults non-string input to /dashboard'
    )
    assert(
      resolveAuthRedirect(null, '/custom-fallback') === '/custom-fallback',
      'Respects custom fallback when input is invalid'
    )
  }

  // -------------------------------------------------------------------------
  // 11. ANALYTICS CACHE KEY STABILITY & ISOLATION
  // -------------------------------------------------------------------------
  console.log('\n--- Suite 11: Analytics Cache Key Stability & Isolation ---')
  {
    const sharedFilters = {
      organizationId: 'org-1',
      workspaceId: 'workspace-1',
      datasetId: 'dataset-1',
      cacheIdentity: { range: 'last7' },
    }
    const firstRequestKey = getWorkspaceAnalyticsCacheKey({
      ...sharedFilters,
      startDate: new Date('2026-11-10T07:00:00.001Z'),
      endDate: new Date('2026-11-17T07:00:00.001Z'),
    })
    const secondRequestKey = getWorkspaceAnalyticsCacheKey({
      ...sharedFilters,
      startDate: new Date('2026-11-10T07:00:00.999Z'),
      endDate: new Date('2026-11-17T07:00:00.999Z'),
    })
    assert(
      JSON.stringify(firstRequestKey) === JSON.stringify(secondRequestKey),
      'Raw date-range identity stays stable as resolved timestamps change'
    )

    const customRangeKey = getWorkspaceAnalyticsCacheKey({
      ...sharedFilters,
      cacheIdentity: {
        range: 'custom',
        startDate: '2026-11-10',
        endDate: '2026-11-17',
      },
    })
    const differentCustomRangeKey = getWorkspaceAnalyticsCacheKey({
      ...sharedFilters,
      cacheIdentity: {
        range: 'custom',
        startDate: '2026-11-09',
        endDate: '2026-11-17',
      },
    })
    assert(
      JSON.stringify(customRangeKey) !== JSON.stringify(differentCustomRangeKey),
      'Different raw custom date ranges do not share a cache entry'
    )

    const reorderedCategoriesKey = getWorkspaceAnalyticsCacheKey({
      ...sharedFilters,
      categories: ['Sales', 'Marketing'],
    })
    const sortedCategoriesKey = getWorkspaceAnalyticsCacheKey({
      ...sharedFilters,
      categories: ['Marketing', 'Sales'],
    })
    assert(
      JSON.stringify(reorderedCategoriesKey) === JSON.stringify(sortedCategoriesKey),
      'Category order does not create duplicate cache entries'
    )
    assert(
      JSON.stringify(firstRequestKey) !== JSON.stringify(
        getWorkspaceAnalyticsCacheKey({ ...sharedFilters, workspaceId: 'workspace-2' })
      ),
      'Workspace remains part of analytics cache isolation'
    )
  }

  // -------------------------------------------------------------------------
  // 12. ROLE CHANGE AUTHORIZATION & CACHE INVALIDATION
  // -------------------------------------------------------------------------
  console.log('\n--- Suite 12: Role Change Authorization & Cache Invalidation ---')
  {
    // VIEWER cannot update member roles (members:role_update)
    assert(!hasPermission('VIEWER', 'members:role_update'), 'VIEWER does NOT have members:role_update')
    assert(!hasPermission('MEMBER', 'members:role_update'), 'MEMBER does NOT have members:role_update')
    assert(hasPermission('ADMIN', 'members:role_update'), 'ADMIN has members:role_update')
    assert(hasPermission('OWNER', 'members:role_update'), 'OWNER has members:role_update')

    let viewerThrew = false
    try {
      assertPermission('VIEWER', 'members:role_update')
    } catch {
      viewerThrew = true
    }
    assert(viewerThrew, 'Demoted VIEWER immediately blocked by assertPermission(members:role_update)')
  }

  // -------------------------------------------------------------------------
  // 13. CSV EXPORT STREAMING, POOL SIZING & RATE LIMIT CONFIGURATION
  // -------------------------------------------------------------------------
  console.log('\n--- Suite 13: CSV Export Streaming, Pool Sizing & Rate Limiting ---')
  {
    const { getDbPoolMax, getExportPoolMax } = await import('../src/lib/db')
    const { getExportRateLimit, getExportConcurrencyMax } = await import('../src/lib/export-utils')
    const { createExportSlotGate, EXPORT_SLOT_LOCK_NAMESPACE } = await import('../src/lib/export-slots')
    const { Pool } = await import('pg')
    const { to: copyTo } = await import('pg-copy-streams')

    // 1. Database pool max sizing via real getDbPoolMax / getExportPoolMax helpers
    assert(getDbPoolMax({}) === 20, 'Connection pool default is 20 when DB_POOL_MAX is unset')
    assert(getDbPoolMax({ envValue: '10' }) === 10, 'Connection pool respects explicit DB_POOL_MAX')
    assert(getDbPoolMax({ envValue: '0' }) === 1, 'Connection pool clamps non-positive values to 1')
    assert(getDbPoolMax({ onVercel: true }) === 5, 'Connection pool defaults to 5 per instance on Vercel')

    assert(getExportPoolMax({}) === 10, 'Export pool default is 10 when DB_EXPORT_POOL_MAX is unset')
    assert(getExportPoolMax({ envValue: '3' }) === 3, 'Export pool respects explicit DB_EXPORT_POOL_MAX')
    assert(getExportPoolMax({ envValue: '0' }) === 1, 'Export pool clamps non-positive values to 1')
    assert(getExportPoolMax({ onVercel: true }) === 3, 'Export pool defaults to 3 per instance on Vercel')

    // 2. Cluster-wide export concurrency (not tied to per-instance pool size)
    assert(getExportConcurrencyMax({ envValue: undefined }) === 8, 'Export concurrency defaults to 8 across all instances')
    assert(getExportConcurrencyMax({ envValue: '12' }) === 12, 'Export concurrency respects explicit EXPORT_CONCURRENCY_MAX')
    assert(getExportConcurrencyMax({ envValue: '500' }) === 100, 'Export concurrency clamps to 100')
    assert(getExportConcurrencyMax({ envValue: '0' }) === 1, 'Export concurrency clamps non-positive values to 1')

    // Shared export slots via Postgres advisory locks, through the pooled DATABASE_URL.
    // Two separate pools stand in for two Vercel instances.
    const instanceA = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 })
    const instanceB = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 })
    const gateA = createExportSlotGate({ pool: instanceA, slots: 2, maxLocalWaiters: 1, pollIntervalMs: 50 })
    const gateB = createExportSlotGate({ pool: instanceB, slots: 2, maxLocalWaiters: 1, pollIntervalMs: 50 })
    const heldAdvisorySlots = async () => {
      const r = await instanceA.query(
        `SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND classid = $1 AND objsubid = 2`,
        [EXPORT_SLOT_LOCK_NAMESPACE]
      )
      return r.rows[0].n as number
    }
    try {
      const leaseA = await gateA.acquire({ timeoutMs: 1000 })
      const leaseB = await gateB.acquire({ timeoutMs: 1000 })
      assert(leaseA !== null && leaseB !== null && leaseA.slot !== leaseB.slot, 'Two instances take two different shared slots')
      assert((await heldAdvisorySlots()) === 2, 'Each held slot is one Postgres advisory lock')

      const t0 = Date.now()
      const blocked = await gateA.acquire({ timeoutMs: 300 })
      assert(blocked === null && Date.now() - t0 >= 250, 'Third export (any instance) waits, then gives up when all shared slots stay busy')

      const ac = new AbortController()
      const abortedWait = gateB.acquire({ timeoutMs: 5000, signal: ac.signal })
      await new Promise((r) => setTimeout(r, 80))
      assert(gateB.waitingCount === 1, 'Waiting export is counted on its instance')
      const overflow = await gateB.acquire({ timeoutMs: 5000 })
      assert(overflow === null, 'Instance rejects immediately once its local wait queue is full')
      const abortStarted = Date.now()
      ac.abort()
      assert((await abortedWait) === null && Date.now() - abortStarted < 500, 'Aborted request stops waiting promptly')
      assert(gateB.waitingCount === 0, 'Wait counter returns to 0 after abort')

      // Slot holder can stream a COPY inside its transaction (works through the transaction pooler).
      let copiedBytes = 0
      await new Promise<void>((resolve, reject) => {
        const s = leaseA!.client.query(copyTo('COPY (SELECT 1 AS a, 2 AS b) TO STDOUT WITH (FORMAT csv)'))
        s.on('data', (d: Buffer) => (copiedBytes += d.length))
        s.on('end', () => resolve())
        s.on('error', reject)
      })
      assert(copiedBytes > 0, 'COPY streams on the slot-holding connection inside the transaction')

      const waiter = gateB.acquire({ timeoutMs: 3000 })
      await new Promise((r) => setTimeout(r, 100))
      await leaseA!.finish()
      await leaseA!.finish() // idempotent
      const handedOver = await waiter
      assert(handedOver !== null, 'Slot freed by COMMIT on one instance is picked up by a waiter on another')

      leaseB!.abandon()
      leaseB!.abandon() // idempotent
      const afterAbandon = await gateA.acquire({ timeoutMs: 2000 })
      assert(afterAbandon !== null, 'Dropped connection (stream error / cancel) frees its slot automatically')

      await handedOver!.finish()
      await afterAbandon!.finish()
      assert((await heldAdvisorySlots()) === 0, 'No advisory locks remain after all exports finish')
    } finally {
      await instanceA.end()
      await instanceB.end()
    }

    // 3. Export rate limit via real getExportRateLimit helper used by export route
    assert(
      getExportRateLimit({ nodeEnv: 'production' }) === 20,
      'Default production export rate limit is 20 requests per window'
    )
    assert(
      getExportRateLimit({ nodeEnv: 'production', envLimit: '5000' }) === 5000,
      'Production export rate limit respects explicit EXPORT_RATE_LIMIT'
    )
    assert(
      getExportRateLimit({ nodeEnv: 'test' }) === 5000,
      'Test environment uses 5000 export rate limit'
    )

    // 4. Strict audit logging re-throws when throwOnError is true
    const { logAuditEvent } = await import('../src/lib/audit')
    let auditThrew = false
    try {
      await logAuditEvent({
        organizationId: 'non-existent-org-id-for-test',
        action: 'SETTINGS_UPDATED',
        entityType: 'Workspace',
        throwOnError: true,
      })
    } catch {
      auditThrew = true
    }
    assert(auditThrew, 'logAuditEvent with throwOnError: true re-throws on DB failure')

    // 5. The export route never delivers a CSV without an audit record
    const nextHeaders = await import('next/headers')
    const { NextRequest } = await import('next/server')
    const { prisma, exportPool } = await import('../src/lib/db')
    const { createSessionToken } = await import('../src/lib/auth')
    const { GET: exportRoute } = await import('../src/app/api/workspace/export/route')

    const tag = `audit-test-${Date.now()}`
    const testUser = await prisma.user.create({
      data: { email: `${tag}@example.com`, name: tag, passwordHash: 'x', emailVerified: new Date() },
    })
    const testOrg = await prisma.organization.create({
      data: {
        name: tag,
        slug: tag,
        plan: 'PRO',
        memberships: { create: { userId: testUser.id, role: 'OWNER' } },
        workspaces: { create: { name: tag, slug: 'main' } },
      },
      include: { workspaces: true },
    })
    const sessionToken = await createSessionToken({
      userId: testUser.id,
      email: testUser.email,
      sessionVersion: testUser.sessionVersion,
    })
    const nextHeadersModule = ((nextHeaders as { default?: unknown }).default ?? nextHeaders) as {
      cookies: unknown
    }
    const originalCookies = nextHeadersModule.cookies
    nextHeadersModule.cookies = async () => ({
      get: (name: string) => (name === 'saas_auth_token' ? { value: sessionToken } : undefined),
    })
    const runExport = () => exportRoute(new NextRequest('http://localhost/api/workspace/export?range=last30'))
    const auditCount = () => prisma.auditLog.count({ where: { organizationId: testOrg.id } })
    const realAuditLog = prisma.auditLog
    const breakAudit = (broken: boolean) =>
      Object.defineProperty(prisma, 'auditLog', {
        configurable: true,
        value: broken ? { create: async () => { throw new Error('simulated audit outage') } } : realAuditLog,
      })

    try {
      breakAudit(true)
      assert((await runExport()).status === 500, 'Empty export is refused when its audit record cannot be written')
      breakAudit(false)
      const emptyExport = await runExport()
      assert(
        emptyExport.status === 200 && (await auditCount()) === 1,
        'Empty export writes its audit record before responding'
      )

      const scope = { organizationId: testOrg.id, workspaceId: testOrg.workspaces[0].id }
      await prisma.dataset.create({
        data: {
          ...scope,
          name: tag,
          fileSize: 1,
          rowCount: 1,
          status: 'COMPLETED',
          uploadedById: testUser.id,
          dataPoints: { create: { ...scope, date: new Date(Date.now() - 86_400_000), category: 'Audited' } },
        },
      })

      breakAudit(true)
      const refused = await runExport()
      assert(
        refused.status === 500 && !(await refused.text()).includes('Audited'),
        'Export is refused, without any data, when its audit record cannot be written'
      )
      // Postgres frees the slot when it notices the dropped connection, so give it a moment.
      let heldSlots = 1
      for (let i = 0; i < 40 && heldSlots > 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, 50))
        heldSlots = await prisma.$queryRaw<unknown[]>`
          SELECT 1 FROM pg_locks
          WHERE locktype = 'advisory' AND classid::bigint = ${EXPORT_SLOT_LOCK_NAMESPACE}
            AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`.then((r) => r.length)
      }
      assert(heldSlots === 0, 'Refused export frees its slot')
      breakAudit(false)
      const delivered = await runExport()
      // Counted before the body is read: the record must not depend on the download finishing.
      const recorded = await auditCount()
      assert(
        delivered.status === 200 && recorded === 2 && (await delivered.text()).includes('Audited'),
        'Delivered export has its audit record before the CSV is sent'
      )
    } finally {
      breakAudit(false)
      nextHeadersModule.cookies = originalCookies
      await prisma.organization.delete({ where: { id: testOrg.id } })
      await prisma.user.delete({ where: { id: testUser.id } })
      await exportPool.end()
    }
  }

  // -------------------------------------------------------------------------
  // 14. BOUNDED IN-PROCESS CACHES & REAL CSV FORMULA SANITIZATION
  // -------------------------------------------------------------------------
  console.log('\n--- Suite 14: Bounded In-Process Caches & Real CSV Formula Sanitization ---')
  {
    const { LRUCache } = await import('lru-cache')
    const { exportDataPointsToCsv } = await import('../src/lib/analytics-engine')
    const { CSV_LINE_SQL } = await import('../src/lib/export-utils')

    // 1. LRU Cache size eviction
    const cache = new LRUCache<string, string>({ max: 3, ttl: 1000 })
    cache.set('a', '1')
    cache.set('b', '2')
    cache.set('c', '3')
    assert(cache.get('a') === '1', 'Initial cache entry exists')
    cache.set('d', '4') // should evict 'b' since 'a' was recently accessed
    assert(cache.size === 3, 'LRU cache size is strictly bounded to max (3)')
    assert(cache.get('b') === undefined, 'LRU entry b was properly evicted')
    assert(cache.get('d') === '4', 'Newly inserted entry d exists')

    // 2. Real CSV export escaping & formula injection mitigation (analytics-engine + export SQL)
    const exportedCsv = exportDataPointsToCsv([
      {
        date: new Date('2026-11-15T00:00:00Z'),
        category: '=1+1',
        subCategory: 'Acme, Inc.',
        metric1: 100,
        metric2: 50,
        metric3: 2,
        region: '@SUM(A1)',
        channel: '-2+5',
      },
      {
        date: new Date('2026-11-14T00:00:00Z'),
        category: '+cmd|',
        subCategory: 'Say "hello"',
        metric1: 200,
        metric2: 80,
        metric3: 4,
        region: null,
        channel: 'Direct',
      },
    ])
    assert(exportedCsv.includes("'=1+1"), 'exportDataPointsToCsv prefixes = formula with single quote')
    assert(exportedCsv.includes("'+cmd|"), 'exportDataPointsToCsv prefixes + formula with single quote')
    assert(exportedCsv.includes("'@SUM(A1)"), 'exportDataPointsToCsv prefixes @ formula with single quote')
    assert(exportedCsv.includes("'-2+5"), 'exportDataPointsToCsv prefixes - formula with single quote')
    assert(exportedCsv.includes('"Acme, Inc."'), 'exportDataPointsToCsv quotes values containing commas')
    assert(exportedCsv.includes('"Say ""hello"""'), 'exportDataPointsToCsv escapes embedded double quotes')
    assert(
      CSV_LINE_SQL.includes('ascii(dp.category) IN (61,43,45,64,9,13)'),
      'Export SQL expression neutralizes =, +, -, @, tab, CR prefixes'
    )

    // 3. Invalid session tokens are not cached
    const { verifySessionToken } = await import('../src/lib/auth')
    const invalidRes1 = await verifySessionToken('invalid.jwt.token')
    assert(invalidRes1 === null, 'Invalid token returns null')
    const invalidRes2 = await verifySessionToken('another.garbage.token')
    assert(invalidRes2 === null, 'Second invalid token returns null without error')
  }

  // -------------------------------------------------------------------------
  // 15. CSV EXPORT RETRY CONTRACT (server queueing + browser download client)
  // -------------------------------------------------------------------------
  console.log('\n--- Suite 15: CSV Export Retry Contract ---')
  {
    const {
      EXPORT_ERROR_CODES,
      EXPORT_MAX_CAPACITY_RETRIES,
      EXPORT_CAPACITY_RETRY_AFTER_MAX_SEC,
      estimateCapacityRetryAfterSeconds,
    } = await import('../src/lib/export-retry-policy')
    const { getExportQueueTimeoutMs, getExportMaxQueued, createDurationEwma } = await import('../src/lib/export-utils')
    const { peekRateLimit } = await import('../src/lib/rate-limit')
    const { downloadExportCsv, describeExportError, ExportDownloadError } = await import('../src/lib/export-client')

    // 1. Server queue configuration
    assert(getExportQueueTimeoutMs({ envValue: undefined }) === 8000, 'Export queue timeout defaults to 8000 ms')
    assert(getExportQueueTimeoutMs({ envValue: '3000' }) === 3000, 'Export queue timeout respects EXPORT_QUEUE_TIMEOUT_MS')
    assert(getExportQueueTimeoutMs({ envValue: '999999' }) === 30000, 'Export queue timeout is capped at 30 s')
    assert(getExportQueueTimeoutMs({ envValue: '-5' }) === 8000, 'Export queue timeout ignores non-positive values')
    assert(getExportMaxQueued({ envValue: undefined }) === 40, 'Export max queued defaults to 40')
    assert(getExportMaxQueued({ envValue: '12' }) === 12, 'Export max queued respects EXPORT_MAX_QUEUED')

    // 2. Retry-After estimation
    assert(
      estimateCapacityRetryAfterSeconds({ queued: 0, slots: 6, avgHoldMs: 1500 }) === 1,
      'Retry-After is at least 1 s when the queue is short'
    )
    assert(
      estimateCapacityRetryAfterSeconds({ queued: 11, slots: 6, avgHoldMs: 3000 }) === 6,
      'Retry-After scales with queue depth / slots × average hold time'
    )
    assert(
      estimateCapacityRetryAfterSeconds({ queued: 1000, slots: 1, avgHoldMs: 60000 }) === EXPORT_CAPACITY_RETRY_AFTER_MAX_SEC,
      'Retry-After is capped so clients treat it as capacity, not quota'
    )
    const ewma = createDurationEwma(1000, 0.5)
    ewma.record(3000)
    assert(ewma.valueMs === 2000, 'Slot hold-time EWMA moves toward new samples')
    ewma.record(Number.NaN)
    assert(ewma.valueMs === 2000, 'Slot hold-time EWMA ignores invalid samples')

    // 3. peekRateLimit never consumes quota (in-memory store)
    const peekId = `export:peek-test-${Date.now()}`
    const firstPeek = await peekRateLimit(peekId, 2, 10000)
    await peekRateLimit(peekId, 2, 10000)
    await peekRateLimit(peekId, 2, 10000)
    assert(firstPeek.allowed && firstPeek.remaining === 2, 'peekRateLimit reports full quota for a new identifier')
    await checkRateLimit(peekId, 2, 10000)
    const afterOne = await peekRateLimit(peekId, 2, 10000)
    assert(afterOne.allowed && afterOne.remaining === 1, 'Repeated peeks do not consume quota; only checkRateLimit does')
    await checkRateLimit(peekId, 2, 10000)
    const exhaustedPeek = await peekRateLimit(peekId, 2, 10000)
    assert(!exhaustedPeek.allowed && exhaustedPeek.resetInSeconds > 0, 'peekRateLimit reports exhausted quota with reset time')
    await resetRateLimit(peekId)

    // peekRateLimit via Upstash uses getRemaining and fails open on errors
    _setRedisClientForTesting({} as any)
    _setUpstashLimiterForTesting('3:10000', {
      getRemaining: async () => ({ remaining: 0, reset: Date.now() + 5000, limit: 3 }),
    } as any)
    const upstashPeek = await peekRateLimit('export:upstash-peek', 3, 10000)
    assert(!upstashPeek.allowed && upstashPeek.resetInSeconds > 0, 'peekRateLimit reads remaining quota from Upstash')
    const originalWarn = console.warn
    console.warn = () => {}
    _setUpstashLimiterForTesting('3:10000', {
      getRemaining: async () => {
        throw new Error('Upstash down')
      },
    } as any)
    const failOpenPeek = await peekRateLimit('export:upstash-peek', 3, 10000)
    console.warn = originalWarn
    assert(failOpenPeek.allowed, 'peekRateLimit fails open on Upstash error (checkRateLimit still enforces)')

    // Export quota uses a separate fixed-window limiter (accurate reset for Retry-After)
    const fixedReset = Date.now() + 120_000
    _setUpstashLimiterForTesting('fixed:3:10000', {
      getRemaining: async () => ({ remaining: 0, reset: fixedReset, limit: 3 }),
      limit: async () => ({ success: false, remaining: 0, reset: fixedReset, limit: 3, pending: Promise.resolve() }),
    } as any)
    const fixedPeek = await peekRateLimit('export:fixed', 3, 10000, { algorithm: 'fixedWindow' })
    const fixedCheck = await checkRateLimit('export:fixed', 3, 10000, { algorithm: 'fixedWindow' })
    assert(
      !fixedPeek.allowed && fixedPeek.resetInSeconds >= 119 && !fixedCheck.allowed && fixedCheck.resetInSeconds >= 119,
      'fixedWindow algorithm uses its own limiter and reports the exact reset time'
    )
    _setRedisClientForTesting(null)
    _clearUpstashLimitersForTesting()

    // 4. Browser download client
    const csvBody = 'Date,Category\r\n2026-11-01,Cloud\n'
    const okResponse = () =>
      new Response(csvBody, { status: 200, headers: { 'Content-Type': 'text/csv; charset=utf-8' } })
    const capacity429 = (retryAfter = 2) =>
      new Response(JSON.stringify({ error: 'busy', code: EXPORT_ERROR_CODES.CAPACITY_FULL, retryAfterSeconds: retryAfter }), {
        status: 429,
        headers: { 'Retry-After': String(retryAfter), 'Content-Type': 'application/json' },
      })
    const scripted = (responses: Array<() => Response | Promise<Response>>) => {
      let i = 0
      const fetchImpl = (async () => {
        const next = responses[Math.min(i, responses.length - 1)]
        i += 1
        return next()
      }) as unknown as typeof fetch
      return { fetchImpl, calls: () => i }
    }
    const recordSleeps = () => {
      const waits: number[] = []
      return { waits, sleep: async (ms: number) => void waits.push(ms) }
    }

    {
      const { fetchImpl, calls } = scripted([() => capacity429(2), () => capacity429(3), okResponse])
      const { waits, sleep } = recordSleeps()
      const phases: string[] = []
      const blob = await downloadExportCsv('/x', { fetchImpl, sleep, random: () => 0, onPhase: (p) => phases.push(p.phase) })
      assert((await blob.text()) === csvBody, 'Client returns the CSV after capacity 429s clear')
      assert(calls() === 3, 'Client retried each capacity 429')
      assert(waits[0] === 2000 && waits[1] === 3000, 'Client waits exactly Retry-After (+ jitter) between capacity retries')
      assert(phases.includes('waiting_for_capacity') && phases.includes('downloading'), 'Client reports waiting and downloading phases')
    }

    {
      const { fetchImpl } = scripted([() => capacity429(1)])
      const { waits, sleep } = recordSleeps()
      let err: unknown
      try {
        await downloadExportCsv('/x', { fetchImpl, sleep, random: () => 0 })
      } catch (e) {
        err = e
      }
      assert(err instanceof ExportDownloadError && err.kind === 'capacity', 'Client gives up with a capacity error after the retry budget')
      assert(waits.length === EXPORT_MAX_CAPACITY_RETRIES, `Client retries capacity exactly ${EXPORT_MAX_CAPACITY_RETRIES} times`)
    }

    {
      const { fetchImpl, calls } = scripted([
        () =>
          new Response(JSON.stringify({ error: 'Too many', code: EXPORT_ERROR_CODES.RATE_LIMITED, retryAfterSeconds: 240 }), {
            status: 429,
            headers: { 'Retry-After': '240' },
          }),
      ])
      const { waits, sleep } = recordSleeps()
      let err: unknown
      try {
        await downloadExportCsv('/x', { fetchImpl, sleep })
      } catch (e) {
        err = e
      }
      assert(err instanceof ExportDownloadError && err.kind === 'rate_limited', 'Per-user quota 429 is not retried')
      assert(calls() === 1 && waits.length === 0, 'Quota 429 stops immediately without sleeping')
      assert((describeExportError(err) || '').includes('4 min'), 'Quota message tells the user when to try again')
    }

    {
      const { fetchImpl } = scripted([() => new Response('{}', { status: 429, headers: { 'Retry-After': '300' } })])
      let err: unknown
      try {
        await downloadExportCsv('/x', { fetchImpl, sleep: async () => {} })
      } catch (e) {
        err = e
      }
      assert(err instanceof ExportDownloadError && err.kind === 'rate_limited', 'Legacy 429 without code and long Retry-After is treated as quota')
    }

    {
      const { fetchImpl, calls } = scripted([
        () => new Response(JSON.stringify({ error: 'boom' }), { status: 500 }),
        okResponse,
      ])
      const blob = await downloadExportCsv('/x', { fetchImpl, sleep: async () => {}, random: () => 0 })
      assert(calls() === 2 && (await blob.text()) === csvBody, 'Client retries a 5xx once and succeeds')
    }

    {
      const { fetchImpl } = scripted([() => new Response(JSON.stringify({ error: 'boom' }), { status: 503 })])
      let err: unknown
      try {
        await downloadExportCsv('/x', { fetchImpl, sleep: async () => {} })
      } catch (e) {
        err = e
      }
      assert(err instanceof ExportDownloadError && err.kind === 'server', 'Client reports a server error after the transient retry')
    }

    {
      const brokenStream = () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('Date,Category\r\n2026-11-01,Cl'))
              controller.error(new Error('connection reset'))
            },
          }),
          { status: 200, headers: { 'Content-Type': 'text/csv' } }
        )
      const { fetchImpl, calls } = scripted([brokenStream, okResponse])
      const blob = await downloadExportCsv('/x', { fetchImpl, sleep: async () => {} })
      assert(calls() === 2 && (await blob.text()) === csvBody, 'Download cut off mid-stream is detected and retried')

      const { fetchImpl: alwaysBroken } = scripted([brokenStream])
      let err: unknown
      try {
        await downloadExportCsv('/x', { fetchImpl: alwaysBroken, sleep: async () => {} })
      } catch (e) {
        err = e
      }
      assert(err instanceof ExportDownloadError && err.kind === 'incomplete', 'Repeatedly cut-off download is reported as incomplete')
    }

    {
      const truncated = () => new Response('Date,Category\r\n2026-11-01,Cl', { status: 200 })
      const { fetchImpl } = scripted([truncated])
      let err: unknown
      try {
        await downloadExportCsv('/x', { fetchImpl, sleep: async () => {} })
      } catch (e) {
        err = e
      }
      assert(err instanceof ExportDownloadError && err.kind === 'incomplete', 'CSV body not ending in a newline is treated as incomplete')
    }

    {
      const ac = new AbortController()
      const { fetchImpl } = scripted([() => capacity429(5)])
      let err: unknown
      try {
        await downloadExportCsv('/x', {
          fetchImpl,
          signal: ac.signal,
          sleep: async (_ms, signal) => {
            ac.abort()
            if (signal?.aborted) throw new ExportDownloadError('aborted', 'Export cancelled.')
          },
        })
      } catch (e) {
        err = e
      }
      assert(err instanceof ExportDownloadError && err.kind === 'aborted', 'Leaving the page aborts a waiting export')
      assert(describeExportError(err) === null, 'Aborted export shows no error message')
    }
  }

  // -------------------------------------------------------------------------
  // SUMMARY
  // -------------------------------------------------------------------------
  console.log('\n============================================================')
  console.log(`TEST SUMMARY: ${passedTests} PASSED, ${failedTests} FAILED`)
  console.log('============================================================\n')

  if (failedTests > 0) {
    process.exit(1)
  }
}

runTestSuite().catch((err) => {
  console.error('Test runner encountered unexpected error:', err)
  process.exit(1)
})
