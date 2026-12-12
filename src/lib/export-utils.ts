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

/**
 * Maximum CSV exports running at once ACROSS ALL INSTANCES (Postgres advisory-lock
 * slots, see export-slots.ts). Size it from what the database can stream
 * concurrently, not from per-instance pools. Default 8, clamped to 1..100.
 */
export function getExportConcurrencyMax(options?: { envValue?: string }): number {
  const raw = options && 'envValue' in options ? options.envValue : process.env.EXPORT_CONCURRENCY_MAX
  const parsed = parseInt(raw || '', 10)
  if (!Number.isFinite(parsed)) {
    return 8
  }
  return Math.min(100, Math.max(1, parsed))
}

function parsePositiveIntEnv(raw: string | undefined, fallback: number): number {
  const parsed = parseInt(raw || '', 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

/**
 * How long an export request waits in the slot queue before being turned away
 * with 429. Waiting in line is cheaper for the user than being rejected and
 * retrying (no lost place, no Retry-After sleep), so this is generous.
 */
export function getExportQueueTimeoutMs(options?: { envValue?: string }): number {
  const raw = options && 'envValue' in options ? options.envValue : process.env.EXPORT_QUEUE_TIMEOUT_MS
  return Math.min(30_000, parsePositiveIntEnv(raw, 8000))
}

/** Maximum export requests waiting for a slot PER INSTANCE before new ones are rejected immediately. */
export function getExportMaxQueued(options?: { envValue?: string }): number {
  const raw = options && 'envValue' in options ? options.envValue : process.env.EXPORT_MAX_QUEUED
  return parsePositiveIntEnv(raw, 40)
}

/**
 * Exponentially weighted moving average of how long exports hold a slot, used
 * to compute an honest Retry-After for capacity 429s.
 */
export function createDurationEwma(initialMs: number, alpha = 0.2) {
  let value = initialMs
  return {
    record(durationMs: number) {
      if (!Number.isFinite(durationMs) || durationMs < 0) return
      value = alpha * durationMs + (1 - alpha) * value
    },
    get valueMs() {
      return value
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
