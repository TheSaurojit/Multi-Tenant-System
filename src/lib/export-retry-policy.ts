/**
 * Shared CSV-export retry contract between the export route (server) and the
 * dashboard download client (browser). Keep this module free of server-only
 * imports so both sides can use it.
 *
 * The numbers live in export-retry-policy.json so scripts/k6-load-test.js
 * reads exactly the same values (k6 cannot import TypeScript). Change them
 * there, never in a copy.
 */
import policy from './export-retry-policy.json'

/** Machine-readable `code` in 429 JSON bodies from /api/workspace/export. */
export const EXPORT_ERROR_CODES = {
  /** Cluster-wide export capacity is busy; retrying after Retry-After is expected to succeed. */
  CAPACITY_FULL: policy.errorCodes.capacityFull as 'EXPORT_CAPACITY_FULL',
  /** Per-user export quota exhausted; retrying before Retry-After will not help. */
  RATE_LIMITED: policy.errorCodes.rateLimited as 'EXPORT_RATE_LIMITED',
} as const

export type ExportErrorCode = (typeof EXPORT_ERROR_CODES)[keyof typeof EXPORT_ERROR_CODES]

/** How many times the client retries a capacity 429 before giving up. */
export const EXPORT_MAX_CAPACITY_RETRIES = policy.maxCapacityRetries

/** How many times the client retries a transient failure (5xx, network, cut-off download). */
export const EXPORT_MAX_TRANSIENT_RETRIES = policy.maxTransientRetries

/** Base delay before a transient retry (jitter is added on top). */
export const EXPORT_TRANSIENT_RETRY_BASE_MS = policy.transientRetryBaseMs

/** Bounds for the Retry-After the server sends on a capacity 429. */
export const EXPORT_CAPACITY_RETRY_AFTER_MIN_SEC = policy.capacityRetryAfterMinSec
export const EXPORT_CAPACITY_RETRY_AFTER_MAX_SEC = policy.capacityRetryAfterMaxSec

/** Random jitter added to each client retry delay, so rejected clients do not return in lockstep. */
export const EXPORT_RETRY_JITTER_MS = policy.retryJitterMs

/**
 * Estimate how long until a slot frees up for a caller that was just turned
 * away: (callers ahead of it / slots) × average time an export holds a slot.
 */
export function estimateCapacityRetryAfterSeconds(input: {
  queued: number
  slots: number
  avgHoldMs: number
}): number {
  const slots = Math.max(1, input.slots)
  const ahead = Math.max(0, input.queued) + 1
  const avgHoldSec = Math.max(0, input.avgHoldMs) / 1000
  const estimate = Math.ceil((ahead / slots) * avgHoldSec)
  if (!Number.isFinite(estimate)) return EXPORT_CAPACITY_RETRY_AFTER_MAX_SEC
  return Math.min(
    EXPORT_CAPACITY_RETRY_AFTER_MAX_SEC,
    Math.max(EXPORT_CAPACITY_RETRY_AFTER_MIN_SEC, estimate)
  )
}
