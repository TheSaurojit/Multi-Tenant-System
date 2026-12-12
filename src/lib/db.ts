import "server-only";
import "dotenv/config";

import { Pool } from 'pg'
import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from "../../generated/prisma";

const globalForPrisma = globalThis as unknown as {
  prisma?: PrismaClient
  pool?: Pool
  exportPool?: Pool
}

const connectionString = process.env.DATABASE_URL 

const isVercel = Boolean(process.env.VERCEL)

// Budget connections as: instances × (DB_POOL_MAX + DB_EXPORT_POOL_MAX) < pooler/Postgres limits.
// One long-lived Node process: 20 + 10. On Vercel many short-lived instances
// each hold their own pools, so defaults are small (5 + 3) and DATABASE_URL
// must point at a transaction-mode pooler (Neon "-pooler" host / Supabase
// pooler). Locally it points straight at Postgres.
export function getDbPoolMax(options?: { envValue?: string; onVercel?: boolean }): number {
  const raw = options ? options.envValue : process.env.DB_POOL_MAX
  const fallback = (options?.onVercel ?? (options ? false : isVercel)) ? 5 : 20
  const parsed = parseInt(raw || String(fallback), 10)
  return Math.max(1, Number.isFinite(parsed) ? parsed : fallback)
}

export function getExportPoolMax(options?: { envValue?: string; onVercel?: boolean }): number {
  const raw = options ? options.envValue : process.env.DB_EXPORT_POOL_MAX
  const fallback = (options?.onVercel ?? (options ? false : isVercel)) ? 3 : 10
  const parsed = parseInt(raw || String(fallback), 10)
  return Math.max(1, Number.isFinite(parsed) ? parsed : fallback)
}

const poolMax = getDbPoolMax()
const exportPoolMax = getExportPoolMax()

const pool =
  globalForPrisma.pool ??
  new Pool({
    connectionString,
    max: poolMax,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000,
  })

// Dedicated small pool for streaming CSV exports so long-running COPY queries
// can never exhaust the main pool used by auth, dashboard, and audit writes.
const exportPool =
  globalForPrisma.exportPool ??
  new Pool({
    connectionString,
    max: exportPoolMax,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000,
  })

if (process.env.NODE_ENV !== 'production') {
  globalForPrisma.pool = pool
  globalForPrisma.exportPool = exportPool
}

export { pool, exportPool }

const adapter = new PrismaPg(pool)

export const prisma =
  globalForPrisma.prisma ??
  new PrismaClient({
    adapter,
    log: process.env.NODE_ENV === 'development' ? ['error', 'warn'] : ['error'],
  })

if (process.env.NODE_ENV !== 'production') globalForPrisma.prisma = prisma
