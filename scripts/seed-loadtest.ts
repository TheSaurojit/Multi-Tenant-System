import './mock-server-only.js'
import fs from 'fs'
import path from 'path'
import bcrypt from 'bcryptjs'
import { prisma, pool } from '../src/lib/db'
import { createSessionToken } from '../src/lib/auth'
import type { Role } from '../generated/prisma'

const TOTAL_USERS = Number(process.env.LOADTEST_USERS || 50)
const TOTAL_COMPANIES = Number(process.env.LOADTEST_COMPANIES || 5)
const ROWS_PER_COMPANY = Number(process.env.LOADTEST_ROWS_PER_COMPANY || 1_000_000)

const CATEGORIES = [
  'Enterprise Software',
  'Hardware Solutions',
  'Cloud Services',
  'Consulting',
  'Security Systems',
  'Data Warehousing',
  'AI Platforms',
  'Support Contracts',
]

// Role distribution per company: 1 OWNER, ~20% ADMIN, ~60% MEMBER, ~20% VIEWER
function getRoleForCompanyMember(memberIndex: number, companySize: number): Role {
  if (memberIndex === 0) return 'OWNER'
  if (companySize <= 2) return memberIndex === 1 ? 'ADMIN' : 'MEMBER'
  if (memberIndex <= Math.max(1, Math.floor(companySize * 0.2))) return 'ADMIN'
  if (memberIndex >= companySize - Math.max(1, Math.floor(companySize * 0.2))) return 'VIEWER'
  return 'MEMBER'
}

interface VuConfig {
  vu: number
  userId: string
  email: string
  role: Role
  canExport: boolean
  orgId: string
  orgSlug: string
  orgName: string
  workspaceId: string
  token: string
}

async function provisionUser(params: {
  email: string
  name: string
  role: Role
  orgId: string
  passwordHash: string
}): Promise<{ userId: string; token: string }> {
  const { email, name, role, orgId, passwordHash } = params
  const user = await prisma.user.upsert({
    where: { email },
    update: {
      name,
      sessionVersion: 1,
    },
    create: {
      email,
      name,
      passwordHash,
      emailVerified: new Date(),
      sessionVersion: 1,
    },
  })

  await prisma.membership.upsert({
    where: {
      userId_organizationId: {
        userId: user.id,
        organizationId: orgId,
      },
    },
    update: { role },
    create: {
      userId: user.id,
      organizationId: orgId,
      role,
    },
  })

  const token = await createSessionToken({
    userId: user.id,
    email: user.email,
    sessionVersion: user.sessionVersion,
  })
  return { userId: user.id, token }
}

async function seedLoadTest() {
  if (!Number.isInteger(TOTAL_USERS) || TOTAL_USERS < 1) {
    throw new Error(`Invalid LOADTEST_USERS: ${TOTAL_USERS}`)
  }
  if (!Number.isInteger(TOTAL_COMPANIES) || TOTAL_COMPANIES < 1 || TOTAL_COMPANIES > TOTAL_USERS) {
    throw new Error(`Invalid LOADTEST_COMPANIES: ${TOTAL_COMPANIES} (must be 1..${TOTAL_USERS})`)
  }
  if (!Number.isInteger(ROWS_PER_COMPANY) || ROWS_PER_COMPANY < 1) {
    throw new Error(`Invalid LOADTEST_ROWS_PER_COMPANY: ${ROWS_PER_COMPANY}`)
  }

  console.log('🚀 Setting up Multi-Company Load-Test Environment')
  console.log(`   • Demo Users       : ${TOTAL_USERS}`)
  console.log(`   • Companies        : ${TOTAL_COMPANIES}`)
  console.log(`   • Rows per Company : ${ROWS_PER_COMPANY.toLocaleString()}\n`)

  const passwordHash = await bcrypt.hash('password123', 10)
  const vus: VuConfig[] = []
  // Used only by test:quota. Kept out of `vus` so that no load test spends its
  // export quota, and test:quota never resets the quota of a load-test user.
  let quotaUser: { userId: string; token: string; orgId: string; workspaceId: string } | undefined
  const companiesSummary: Array<{
    id: string
    slug: string
    name: string
    workspaceId: string
    users: number
    roles: Record<Role, number>
    rowsSeeded: number
  }> = []

  const baseUsersPerCompany = Math.floor(TOTAL_USERS / TOTAL_COMPANIES)
  const extraUsers = TOTAL_USERS % TOTAL_COMPANIES
  let globalUserIndex = 0

  for (let c = 1; c <= TOTAL_COMPANIES; c++) {
    const orgSlug = `loadtest-company-${c}`
    const orgName = `LoadTest Company ${c}`

    const org = await prisma.organization.upsert({
      where: { slug: orgSlug },
      update: {
        name: orgName,
        plan: 'ADVANCED',
        subscriptionStatus: 'ACTIVE',
      },
      create: {
        name: orgName,
        slug: orgSlug,
        plan: 'ADVANCED',
        subscriptionStatus: 'ACTIVE',
      },
    })

    const workspace = await prisma.workspace.upsert({
      where: {
        organizationId_slug: {
          organizationId: org.id,
          slug: 'sales-ops',
        },
      },
      update: {
        name: 'Sales Operations',
      },
      create: {
        name: 'Sales Operations',
        slug: 'sales-ops',
        description: `Primary load-test workspace for ${orgName}`,
        organizationId: org.id,
      },
    })

    const companyUserCount = baseUsersPerCompany + (c <= extraUsers ? 1 : 0)
    const roleCounts: Record<Role, number> = { OWNER: 0, ADMIN: 0, MEMBER: 0, VIEWER: 0 }
    let ownerUserId = ''

    for (let m = 0; m < companyUserCount; m++) {
      globalUserIndex++
      const role = getRoleForCompanyMember(m, companyUserCount)
      roleCounts[role]++

      const email = `loadtest_vu_${globalUserIndex}@company${c}.local`
      const name = `LoadTest VU ${globalUserIndex} (${role})`

      const { userId, token } = await provisionUser({ email, name, role, orgId: org.id, passwordHash })

      if (!ownerUserId || role === 'OWNER') {
        ownerUserId = userId
      }

      vus.push({
        vu: globalUserIndex,
        userId,
        email,
        role,
        canExport: role !== 'VIEWER',
        orgId: org.id,
        orgSlug: org.slug,
        orgName: org.name,
        workspaceId: workspace.id,
        token,
      })
    }

    if (c === 1) {
      const provisioned = await provisionUser({
        email: 'loadtest_quota@company1.local',
        name: 'LoadTest Quota Test User',
        role: 'MEMBER',
        orgId: org.id,
        passwordHash,
      })
      quotaUser = { ...provisioned, orgId: org.id, workspaceId: workspace.id }
    }

    const datasetId = `ds_loadtest_c${c}`
    console.log(
      `🏢 [${c}/${TOTAL_COMPANIES}] ${orgName} (${companyUserCount} users: ${roleCounts.OWNER} OWNER, ${roleCounts.ADMIN} ADMIN, ${roleCounts.MEMBER} MEMBER, ${roleCounts.VIEWER} VIEWER)`
    )

    // Clean up any previous loadtest dataset for this company
    await pool.query(`DELETE FROM "DailyRollup" WHERE "datasetId" = $1`, [datasetId])
    await pool.query(`DELETE FROM "DataPoint" WHERE "datasetId" = $1`, [datasetId])
    await pool.query(`DELETE FROM "Dataset" WHERE "id" = $1`, [datasetId])

    await prisma.dataset.create({
      data: {
        id: datasetId,
        name: `Benchmark Dataset - ${orgName} (${ROWS_PER_COMPANY.toLocaleString()} rows)`,
        type: 'SALES',
        fileSize: Math.round((ROWS_PER_COMPANY / 1_000_000) * 85 * 1024 * 1024),
        rowCount: ROWS_PER_COMPANY,
        status: 'COMPLETED',
        organizationId: org.id,
        workspaceId: workspace.id,
        uploadedById: ownerUserId,
        categories: CATEGORIES,
      },
    })

    const insertStart = Date.now()
    await pool.query(
      `
      INSERT INTO "DataPoint" (
        "id", "datasetId", "organizationId", "workspaceId", "date",
        "category", "subCategory", "metric1", "metric2", "metric3",
        "region", "channel", "createdAt"
      )
      SELECT
        'dp_lt_c' || $1::text || '_' || s.i,
        $2,
        $3,
        $4,
        (CURRENT_DATE - ((s.i % 365) || ' days')::interval)::timestamp,
        (ARRAY['Enterprise Software', 'Hardware Solutions', 'Cloud Services', 'Consulting', 'Security Systems', 'Data Warehousing', 'AI Platforms', 'Support Contracts'])[1 + (s.i % 8)],
        'SubCategory-' || (s.i % 20),
        ROUND((10 + ((s.i * 17) % 500))::numeric, 2),
        ROUND((5 + ((s.i * 7) % 250))::numeric, 2),
        FLOOR(1 + ((s.i * 3) % 10)),
        (ARRAY['North America', 'Europe', 'APAC'])[1 + (s.i % 3)],
        (ARRAY['Direct', 'Partner', 'Web'])[1 + (s.i % 3)],
        NOW()
      FROM generate_series(1, $5::int) AS s(i);
      `,
      [c, datasetId, org.id, workspace.id, ROWS_PER_COMPANY]
    )
    const dpSecs = ((Date.now() - insertStart) / 1000).toFixed(2)

    const rollupStart = Date.now()
    await pool.query(
      `
      INSERT INTO "DailyRollup" (
        "id", "datasetId", "organizationId", "workspaceId", "date",
        "category", "metric1", "metric2", "metric3", "recordCount", "createdAt"
      )
      SELECT
        'dr_lt_c' || $1::text || '_' || md5(dp."datasetId" || ':' || dp."date"::date::text || ':' || dp."category"),
        dp."datasetId",
        dp."organizationId",
        dp."workspaceId",
        dp."date"::date,
        dp."category",
        SUM(dp."metric1"),
        SUM(dp."metric2"),
        SUM(dp."metric3"),
        COUNT(dp."id"),
        NOW()
      FROM "DataPoint" dp
      WHERE dp."datasetId" = $2
      GROUP BY dp."datasetId", dp."organizationId", dp."workspaceId", dp."date"::date, dp."category";
      `,
      [c, datasetId]
    )
    const rollupSecs = ((Date.now() - rollupStart) / 1000).toFixed(2)

    console.log(
      `   ✅ Seeded ${ROWS_PER_COMPANY.toLocaleString()} DataPoints in ${dpSecs}s + DailyRollups in ${rollupSecs}s`
    )

    companiesSummary.push({
      id: org.id,
      slug: org.slug,
      name: org.name,
      workspaceId: workspace.id,
      users: companyUserCount,
      roles: roleCounts,
      rowsSeeded: ROWS_PER_COMPANY,
    })
  }

  const tokens = vus.map((v) => v.token)
  const uniqueTokens = new Set(tokens).size
  if (uniqueTokens !== TOTAL_USERS) {
    throw new Error(`Expected ${TOTAL_USERS} unique tokens, got ${uniqueTokens}`)
  }

  const rootTokensPath = path.join(process.cwd(), 'loadtest-tokens.json')
  const configPath = path.join(process.cwd(), 'loadtest-config.json')

  fs.writeFileSync(rootTokensPath, JSON.stringify(tokens, null, 2), 'utf-8')
  fs.writeFileSync(
    configPath,
    JSON.stringify(
      {
        targetVus: TOTAL_USERS,
        companies: companiesSummary,
        vus,
        quotaUser,
      },
      null,
      2
    ),
    'utf-8'
  )

  console.log('\n💾 Wrote load-test artifacts:')
  console.log(`   - ${rootTokensPath}`)
  console.log(`   - ${configPath}`)
  console.log(
    `\n🎉 Done! Provisioned ${TOTAL_USERS} users across ${TOTAL_COMPANIES} companies with ${ROWS_PER_COMPANY.toLocaleString()} rows each.`
  )
}

seedLoadTest()
  .catch((err) => {
    console.error('❌ Load-test setup failed:', err)
    process.exit(1)
  })
  .finally(async () => {
    await prisma.$disconnect()
    await pool.end()
  })
