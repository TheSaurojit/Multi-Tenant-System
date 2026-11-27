import "server-only";
import "dotenv/config";

import { Pool } from 'pg'
import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from "../../generated/prisma";

const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient; pool?: Pool }

const connectionString = process.env.DATABASE_URL 

// Budget connections as: instances × DB_POOL_MAX < Postgres max_connections.
// The previous default of 5 left almost no headroom for concurrent dashboard
// queries + export batches on a single instance. 20 is a safe default for one
// Node process; lower it when running multiple instances behind a proxy.
const poolMax = Math.max(1, parseInt(process.env.DB_POOL_MAX || '20', 10))

const pool =
  globalForPrisma.pool ??
  new Pool({
    connectionString,
    max: poolMax,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000,
  })

if (process.env.NODE_ENV !== 'production') globalForPrisma.pool = pool

const adapter = new PrismaPg(pool)

export const prisma =
  globalForPrisma.prisma ??
  new PrismaClient({
    adapter,
    log: process.env.NODE_ENV === 'development' ? ['error', 'warn'] : ['error'],
  })

if (process.env.NODE_ENV !== 'production') globalForPrisma.prisma = prisma
