import bcrypt from 'bcryptjs'
import { SignJWT, jwtVerify } from 'jose'
import { cookies } from 'next/headers'
import { redirect } from 'next/navigation'
import { cache } from 'react'
import { LRUCache } from 'lru-cache'
import { prisma, pool } from './db'
import { Role, Plan, Prisma } from '../../generated/prisma'

export function getJwtSecret(): Uint8Array {
  if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) {
    throw new Error(
      'FATAL: JWT_SECRET environment variable is missing or shorter than 32 characters. Set a secure secret in .env.'
    )
  }
  return new TextEncoder().encode(process.env.JWT_SECRET)
}

const JWT_SECRET = getJwtSecret()

const COOKIE_NAME = 'saas_auth_token'
const ORG_COOKIE_NAME = 'saas_active_org'
const WORKSPACE_COOKIE_NAME = 'saas_active_workspace'

export interface SessionPayload {
  userId: string
  email: string
  // Mirrors User.sessionVersion; a mismatch invalidates the token.
  sessionVersion: number
}

export interface CurrentUser {
  id: string
  email: string
  name: string
  avatarUrl: string | null
  activeOrgId: string
  activeOrgName: string
  activeOrgSlug: string
  activeWorkspaceId: string
  activeWorkspaceName: string
  activeWorkspaceSlug: string
  role: Role
  workspaces: {
    id: string
    name: string
    slug: string
    description: string | null
  }[]
  memberships: {
    orgId: string
    orgName: string
    orgSlug: string
    role: Role
    plan: Plan
  }[]
}

export async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, 10)
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  return bcrypt.compare(password, hash)
}

export async function createSessionToken(payload: SessionPayload): Promise<string> {
  return new SignJWT({ ...payload })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime('7d')
    .sign(JWT_SECRET)
}

const tokenPayloadCache = new LRUCache<string, SessionPayload>({
  max: 5000,
  ttl: 60_000,
})

export async function verifySessionToken(token: string): Promise<SessionPayload | null> {
  const cached = tokenPayloadCache.get(token)
  if (cached) {
    return cached
  }

  try {
    const { payload } = await jwtVerify(token, JWT_SECRET)
    if (!payload.userId || typeof payload.sessionVersion !== 'number') {
      return null
    }
    const sessionPayload: SessionPayload = {
      userId: payload.userId as string,
      email: payload.email as string,
      sessionVersion: payload.sessionVersion,
    }
    tokenPayloadCache.set(token, sessionPayload)
    return sessionPayload
  } catch {
    // Do not cache invalid tokens to prevent random cookie values from exhausting memory
    return null
  }
}

/**
 * Invalidates every previously issued session token for a user by bumping
 * their sessionVersion. Callers must issue a fresh token afterwards if the
 * current user should stay signed in.
 */
export async function bumpSessionVersion(userId: string): Promise<number> {
  const updated = await prisma.user.update({
    where: { id: userId },
    data: { sessionVersion: { increment: 1 } },
    select: { sessionVersion: true },
  })
  // Clear any cached session for this user
  for (const key of userDbCache.keys()) {
    if (key.startsWith(`${userId}:`)) userDbCache.delete(key)
  }
  tokenPayloadCache.clear()
  return updated.sessionVersion
}

type DbUserBasic = Prisma.UserGetPayload<{
  select: {
    id: true
    email: true
    name: true
    avatarUrl: true
    sessionVersion: true
  }
}>

const userDbCache = new LRUCache<string, DbUserBasic>({
  max: 1000,
  ttl: 60_000,
})
const userDbInFlight = new Map<string, Promise<DbUserBasic | null>>()

async function getCachedDbUser(userId: string, sessionVersion: number): Promise<DbUserBasic | null> {
  const cacheKey = `${userId}:${sessionVersion}`
  const cached = userDbCache.get(cacheKey)
  if (cached) {
    return cached
  }

  const inFlight = userDbInFlight.get(cacheKey)
  if (inFlight) {
    return inFlight
  }

  const queryPromise = (async () => {
    try {
      const user = await prisma.user.findUnique({
        where: { id: userId },
        select: {
          id: true,
          email: true,
          name: true,
          avatarUrl: true,
          sessionVersion: true,
        },
      })

      if (user) {
        userDbCache.set(cacheKey, user)
      }
      return user
    } finally {
      userDbInFlight.delete(cacheKey)
    }
  })()

  userDbInFlight.set(cacheKey, queryPromise)
  return queryPromise
}

/**
 * Issues a fresh session token with the user's CURRENT sessionVersion
 * (read from DB). Call after bumpSessionVersion so the acting user stays
 * signed in while all pre-bump tokens are rejected.
 */
export async function refreshSessionCookies(user: {
  id: string
  email: string
  activeOrgId?: string
  activeWorkspaceId?: string
}): Promise<void> {
  const dbUser = await prisma.user.findUnique({
    where: { id: user.id },
    select: { sessionVersion: true },
  })
  if (!dbUser) return
  const token = await createSessionToken({
    userId: user.id,
    email: user.email,
    sessionVersion: dbUser.sessionVersion,
  })
  await setAuthCookies(token, user.activeOrgId, user.activeWorkspaceId)
}

export async function setAuthCookies(token: string, orgId?: string, workspaceId?: string) {
  const cookieStore = await cookies()
  cookieStore.set(COOKIE_NAME, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/',
    maxAge: 60 * 60 * 24 * 7, // 7 days
  })

  if (orgId) {
    cookieStore.set(ORG_COOKIE_NAME, orgId, {
      httpOnly: false,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      path: '/',
      maxAge: 60 * 60 * 24 * 30, // 30 days
    })
  }

  if (workspaceId) {
    cookieStore.set(WORKSPACE_COOKIE_NAME, workspaceId, {
      httpOnly: false,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      path: '/',
      maxAge: 60 * 60 * 24 * 30, // 30 days
    })
  }
}

export async function setActiveOrgCookie(orgId: string) {
  const cookieStore = await cookies()
  cookieStore.set(ORG_COOKIE_NAME, orgId, {
    httpOnly: false,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/',
    maxAge: 60 * 60 * 24 * 30,
  })
}

export async function setActiveWorkspaceCookie(workspaceId: string) {
  const cookieStore = await cookies()
  cookieStore.set(WORKSPACE_COOKIE_NAME, workspaceId, {
    httpOnly: false,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/',
    maxAge: 60 * 60 * 24 * 30,
  })
}

export async function clearAuthCookies() {
  const cookieStore = await cookies()
  cookieStore.delete(COOKIE_NAME)
  cookieStore.delete(ORG_COOKIE_NAME)
  cookieStore.delete(WORKSPACE_COOKIE_NAME)
}

export const getCurrentUser = cache(async (): Promise<CurrentUser | null> => {
  try {
    const cookieStore = await cookies()
    const token = cookieStore.get(COOKIE_NAME)?.value
    if (!token) return null

    const session = await verifySessionToken(token)
    if (!session) return null

    const user = await getCachedDbUser(session.userId, session.sessionVersion)

    if (!user) return null

    // Revoked session (logout, removed from org, re-issued credentials)
    if (user.sessionVersion !== session.sessionVersion) return null

    // Memberships are NOT cached across requests so role changes and plan
    // changes take effect immediately without reading stale authorization data.
    const membershipResult = await pool.query({
      text: `SELECT m."organizationId", m.role, o.name, o.slug, o.plan,
                    w.id, w.name, w.slug, w.description
             FROM "Membership" m
             JOIN "Organization" o ON o.id = m."organizationId"
             LEFT JOIN "Workspace" w ON w."organizationId" = o.id
             WHERE m."userId" = $1
             ORDER BY m."createdAt" ASC, w."createdAt" ASC`,
      values: [user.id],
      rowMode: 'array',
    })

    if (membershipResult.rows.length === 0) return null

    const membershipMap = new Map<
      string,
      {
        orgId: string
        orgName: string
        orgSlug: string
        role: Role
        plan: Plan
        workspaces: { id: string; name: string; slug: string; description: string | null }[]
      }
    >()

    for (const row of membershipResult.rows) {
      const orgId = row[0] as string
      let entry = membershipMap.get(orgId)
      if (!entry) {
        entry = {
          orgId,
          role: row[1] as Role,
          orgName: row[2] as string,
          orgSlug: row[3] as string,
          plan: row[4] as Plan,
          workspaces: [],
        }
        membershipMap.set(orgId, entry)
      }
      if (row[5]) {
        entry.workspaces.push({
          id: row[5] as string,
          name: row[6] as string,
          slug: row[7] as string,
          description: (row[8] as string | null) ?? null,
        })
      }
    }

    const membershipsList = Array.from(membershipMap.values())

    // Determine active org
    const activeOrgCookie = cookieStore.get(ORG_COOKIE_NAME)?.value
    const activeMembership =
      membershipsList.find((m) => m.orgId === activeOrgCookie) ||
      membershipsList[0]

    // Determine active workspace inside the active org
    const activeWorkspaceCookie = cookieStore.get(WORKSPACE_COOKIE_NAME)?.value
    const orgWorkspaces = activeMembership.workspaces
    const activeWorkspace =
      orgWorkspaces.find((w) => w.id === activeWorkspaceCookie) ||
      orgWorkspaces[0] ||
      null

    // No workspace: signup/org-create/invite-accept guarantees at least one,
    // so this indicates a data problem — never write from this read path.
    if (!activeWorkspace) {
      console.error(
        `Organization ${activeMembership.orgId} has no workspace; skipping session construction.`
      )
      return null
    }

    return {
      id: user.id,
      email: user.email,
      name: user.name,
      avatarUrl: user.avatarUrl,
      activeOrgId: activeMembership.orgId,
      activeOrgName: activeMembership.orgName,
      activeOrgSlug: activeMembership.orgSlug,
      activeWorkspaceId: activeWorkspace.id,
      activeWorkspaceName: activeWorkspace.name,
      activeWorkspaceSlug: activeWorkspace.slug,
      role: activeMembership.role,
      workspaces: orgWorkspaces,
      memberships: membershipsList.map((m) => ({
        orgId: m.orgId,
        orgName: m.orgName,
        orgSlug: m.orgSlug,
        role: m.role,
        plan: m.plan,
      })),
    }
  } catch (error: unknown) {
    if (typeof error === 'object' && error !== null && 'digest' in error && (error as { digest?: string }).digest === 'DYNAMIC_SERVER_USAGE') {
      throw error
    }
    console.error('Failed to get current user:', error)
    // Re-throw DB/infrastructure errors so a busy database never turns a
    // valid session into a 401/redirect.
    throw error
  }
})

/**
 * Server-side guard that returns the authenticated user or redirects immediately to /login.
 * Eliminates repetitive `if (!currentUser) redirect('/login')` checks across server components.
 */
export async function requireAuthUser(redirectTo: string = '/login'): Promise<CurrentUser> {
  const user = await getCurrentUser()
  if (!user) {
    redirect(redirectTo)
  }
  return user
}

/**
 * Server-side helper that guarantees the active organization ID or redirects.
 */
export async function requireActiveOrgId(redirectTo: string = '/login'): Promise<string> {
  const user = await requireAuthUser(redirectTo)
  return user.activeOrgId
}

/**
 * Server-side helper that guarantees the active workspace ID or redirects.
 */
export async function requireActiveWorkspaceId(redirectTo: string = '/login'): Promise<string> {
  const user = await requireAuthUser(redirectTo)
  return user.activeWorkspaceId
}

export { resolveAuthRedirect } from './auth-redirect'


