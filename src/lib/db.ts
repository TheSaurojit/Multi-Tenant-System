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

// Budget connections as: instances × (DB_POOL_MAX + DB_EXPORT_POOL_MAX) < Postgres max_connections.
// The previous default of 75 risked exhausting Postgres max_connections across
// instances. 20 is a safe default for one Node process; lower it via
// DB_POOL_MAX when running multiple instances behind a proxy.
export function getDbPoolMax(options?: { envValue?: string }): number {
  const raw = options ? options.envValue : process.env.DB_POOL_MAX
  const parsed = parseInt(raw || '20', 10)
  return Math.max(1, Number.isFinite(parsed) ? parsed : 20)
}

export function getExportPoolMax(options?: { envValue?: string }): number {
  const raw = options ? options.envValue : process.env.DB_EXPORT_POOL_MAX
  const parsed = parseInt(raw || '10', 10)
  return Math.max(1, Number.isFinite(parsed) ? parsed : 10)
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
