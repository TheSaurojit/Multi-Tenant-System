import { getExportPoolMax } from './db'

/**
 * Shared helpers for CSV export rate limiting and SQL-side RFC 4180 / formula
 * injection escaping used by /api/workspace/export.
 */

export function getExportRateLimit(options?: {
  nodeEnv?: string
  envLimit?: string
}): number {
  const nodeEnv = options ? options.nodeEnv : process.env.NODE_ENV
  if (nodeEnv === 'test') {
    return 5000
  }
  const raw = options ? options.envLimit : process.env.EXPORT_RATE_LIMIT
  const parsed = parseInt(raw || '20', 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 20
}

export function getExportConcurrencyMax(options?: {
  envValue?: string
  exportPoolMax?: number
}): number {
  const poolMax = options?.exportPoolMax ?? getExportPoolMax()
  const defaultMax = Math.min(3, poolMax)
  const raw = options && 'envValue' in options ? options.envValue : process.env.EXPORT_CONCURRENCY_MAX
  if (!raw) {
    return defaultMax
  }
  const parsed = parseInt(raw, 10)
  if (!Number.isFinite(parsed)) {
    return defaultMax
  }
  return Math.min(poolMax, Math.max(1, parsed))
}

export function createExportSemaphore(maxConcurrent: number) {
  let active = 0
  return {
    tryAcquire(): (() => void) | null {
      if (active >= maxConcurrent) {
        return null
      }
      active += 1
      let released = false
      return () => {
        if (!released) {
          released = true
          active = Math.max(0, active - 1)
        }
      }
    },
    get activeCount() {
      return active
    },
  }
}

/**
 * Pure ascii/strpos CSV escaping + formula-injection neutralization in SQL
 * without regex overhead so Postgres avoids per-row regex compilation.
 */
export function sqlCsvEscapeExpr(col: string): string {
  return `(CASE
    WHEN ${col} IS NULL OR ${col} = '' THEN ''
    WHEN ascii(${col}) IN (61,43,45,64,9,13) AND (strpos(${col}, ',') > 0 OR strpos(${col}, '"') > 0 OR strpos(${col}, E'\\n') > 0 OR strpos(${col}, E'\\r') > 0)
      THEN '"''' || replace(${col}, '"', '""') || '"'
    WHEN ascii(${col}) IN (61,43,45,64,9,13)
      THEN '''' || ${col}
    WHEN strpos(${col}, ',') > 0 OR strpos(${col}, '"') > 0 OR strpos(${col}, E'\\n') > 0 OR strpos(${col}, E'\\r') > 0
      THEN '"' || replace(${col}, '"', '""') || '"'
    ELSE ${col}
  END)`
}

export const CSV_LINE_SQL =
  `to_char(dp.date, 'YYYY-MM-DD') || ',' || ` +
  `${sqlCsvEscapeExpr('dp.category')} || ',' || ` +
  `${sqlCsvEscapeExpr('dp."subCategory"')} || ',' || ` +
  `coalesce(dp.metric1::text, '0') || ',' || ` +
  `coalesce(dp.metric2::text, '0') || ',' || ` +
  `coalesce(dp.metric3::text, '0') || ',' || ` +
  `${sqlCsvEscapeExpr('dp.region')} || ',' || ` +
  `${sqlCsvEscapeExpr('dp.channel')}`

/**
 * Formula-injection neutralization for PostgreSQL COPY ... WITH (FORMAT csv).
 * COPY handles RFC 4180 quoting/escaping in C natively, so we only prefix
 * dangerous leading characters (=, +, -, @, tab, CR) with a single quote.
 */
export function sqlFormulaNeutralizeExpr(col: string): string {
  return `(CASE
    WHEN ${col} IS NULL OR ${col} = '' THEN ''
    WHEN ascii(${col}) IN (61,43,45,64,9,13) THEN '''' || ${col}
    ELSE ${col}
  END)`
}

export const COPY_SELECT_COLUMNS_SQL = [
  `to_char(dp.date, 'YYYY-MM-DD')`,
  sqlFormulaNeutralizeExpr('dp.category'),
  sqlFormulaNeutralizeExpr('dp."subCategory"'),
  `coalesce(dp.metric1, 0)`,
  `coalesce(dp.metric2, 0)`,
  `coalesce(dp.metric3, 0)`,
  sqlFormulaNeutralizeExpr('dp.region'),
  sqlFormulaNeutralizeExpr('dp.channel'),
].join(', ')
