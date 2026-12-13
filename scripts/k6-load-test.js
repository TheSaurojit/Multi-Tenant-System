import http from "k6/http";
import { check, sleep } from "k6";
import { Trend, Counter } from "k6/metrics";

const TARGET_VUS = Number(__ENV.VUS || 50);
const RAMP_DURATION = __ENV.RAMP_DURATION || "20s";
const HOLD_DURATION = __ENV.DURATION || "2m";
const COOLDOWN_DURATION = __ENV.COOLDOWN_DURATION || "10s";
const EXPORT_RATIO = Number(__ENV.EXPORT_RATIO ?? 0.1);
const TEST_RBAC = __ENV.TEST_RBAC === "true";

// Think time between a VU's actions, in seconds. Real users pause between
// clicks; without it each VU fires far more exports than the per-user quota
// (20 / 5 min) allows and the test measures a load no real user can create.
// That realistic load is light (~12 req/s at 50 VUs), so it cannot reveal a
// throughput regression: the loadtest:stress / loadtest:export scripts set both
// to 0.05 and need a raised EXPORT_RATE_LIMIT on the server.
const THINK_TIME_MIN = Number(__ENV.THINK_TIME_MIN ?? 2);
const THINK_TIME_MAX = Number(__ENV.THINK_TIME_MAX ?? 5);

// Optional regression gate (used by CI). Without think time each VU waits for its
// response before sending the next request, so a slower app shows up mainly as
// fewer requests per second; MIN_RPS is the check that catches it.
const MIN_RPS = Number(__ENV.MIN_RPS || 0);
const DASHBOARD_P95_MS = Number(__ENV.DASHBOARD_P95_MS || 2000);
if (!(MIN_RPS >= 0) || !(DASHBOARD_P95_MS > 0)) {
  throw new Error("MIN_RPS and DASHBOARD_P95_MS must be numbers");
}

// Same retry contract as the browser (src/lib/export-client.ts): one shared file.
const EXPORT_POLICY = JSON.parse(open("../src/lib/export-retry-policy.json"));

// Vercel Deployment Protection: "Protection Bypass for Automation" secret, when
// load-testing a protected preview deployment.
const VERCEL_PROTECTION_BYPASS = __ENV.VERCEL_PROTECTION_BYPASS || "";

// Custom metrics
const dashboardDuration = new Trend("dashboard_duration", true);
const dashboardLast7Duration = new Trend("dashboard_last7_duration", true);
// Time from click to complete file for successful exports, including every
// capacity wait and retry: what the user actually experiences.
const exportDuration = new Trend("export_duration", true);
const exportCapacityRetries = new Counter("export_capacity_retries");
const exportTransientRetries = new Counter("export_transient_retries");
// Exports a real user would see fail (tagged with reason).
const exportFailures = new Counter("export_failures");
const successfulRequests = new Counter("successful_requests");
const failedRequests = new Counter("failed_requests");

export const options = {
  summaryTrendStats: ["avg", "min", "med", "max", "p(90)", "p(95)", "p(99)"],
  stages: [
    { duration: RAMP_DURATION, target: TARGET_VUS },
    { duration: HOLD_DURATION, target: TARGET_VUS },
    { duration: COOLDOWN_DURATION, target: 0 },
  ],
  // No blanket http_req_duration threshold: a single export request may now
  // wait server-side for a slot, so per-request time is not what the user
  // feels. dashboard_duration and export_duration are the user-facing numbers.
  thresholds: {
    ...(MIN_RPS > 0 ? { http_reqs: [`rate>=${MIN_RPS}`] } : {}),
    ...(EXPORT_RATIO < 1 ? { dashboard_duration: [`p(95)<${DASHBOARD_P95_MS}`, "p(99)<3000"] } : {}),
    ...(EXPORT_RATIO > 0
      ? { export_duration: ["p(95)<2000", "p(99)<3000"], export_failures: ["count==0"] }
      : {}),
    failed_requests: ["count==0"],
  },
};

// BASE_URLS (comma-separated) spreads VUs over several app instances, the way
// Vercel spreads users over function instances; each VU sticks to one instance.
// Export slots and quotas are shared cluster-wide (Postgres + Upstash), so this
// is the realistic local stand-in for production. BASE_URL is the single-URL form.
const BASE_URLS = (__ENV.BASE_URLS || __ENV.BASE_URL || "http://localhost:3000")
  .split(",")
  .map((u) => u.trim())
  .filter(Boolean);

const PRESET_RANGES = ["last7", "last30", "last90", "ytd", "all"];
const BENCHMARK_CATEGORIES = [
  "all",
  "Enterprise Software",
  "Hardware Solutions",
  "Cloud Services",
  "Consulting",
  "Security Systems",
  "Data Warehousing",
  "AI Platforms",
  "Support Contracts",
];

function formatDateOffset(daysAgo) {
  const d = new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000);
  return d.toISOString().split("T")[0];
}

const CUSTOM_RANGES = [
  { start: formatDateOffset(45), end: formatDateOffset(15) },
  { start: formatDateOffset(90), end: formatDateOffset(30) },
  { start: formatDateOffset(180), end: formatDateOffset(120) },
];

function tryReadJson(paths) {
  for (const p of paths) {
    try {
      return JSON.parse(open(p));
    } catch {
      // try next path
    }
  }
  return null;
}

const loadedConfig = tryReadJson(["./loadtest-config.json", "../loadtest-config.json"]);

let VUS_LIST = [];
if (__ENV.SESSION_TOKENS) {
  const tokens = JSON.parse(__ENV.SESSION_TOKENS);
  const activeOrg = __ENV.ACTIVE_ORG || loadedConfig?.activeOrg || "";
  const activeWorkspace = __ENV.ACTIVE_WORKSPACE || loadedConfig?.activeWorkspace || "";
  VUS_LIST = tokens.map((token, idx) => ({
    vu: idx + 1,
    token,
    orgId: activeOrg,
    workspaceId: activeWorkspace,
    role: "MEMBER",
    canExport: true,
  }));
} else if (loadedConfig && Array.isArray(loadedConfig.vus) && loadedConfig.vus.length > 0) {
  VUS_LIST = loadedConfig.vus;
} else {
  const fallbackTokens = __ENV.SESSION_TOKENS_FILE
    ? JSON.parse(open(__ENV.SESSION_TOKENS_FILE))
    : tryReadJson(["./loadtest-tokens.json", "../loadtest-tokens.json"]) || [];
  const activeOrg = __ENV.ACTIVE_ORG || loadedConfig?.activeOrg || "";
  const activeWorkspace = __ENV.ACTIVE_WORKSPACE || loadedConfig?.activeWorkspace || "";
  VUS_LIST = fallbackTokens.map((token, idx) => ({
    vu: idx + 1,
    token,
    orgId: activeOrg,
    workspaceId: activeWorkspace,
    role: "MEMBER",
    canExport: true,
  }));
}

if (
  !Number.isInteger(TARGET_VUS) ||
  TARGET_VUS < 1 ||
  !Array.isArray(VUS_LIST) ||
  VUS_LIST.length < TARGET_VUS ||
  new Set(VUS_LIST.map((v) => v.token)).size < TARGET_VUS ||
  VUS_LIST.slice(0, TARGET_VUS).some((v) => typeof v.token !== "string" || v.token.length === 0)
) {
  throw new Error(
    `Need at least ${TARGET_VUS} distinct, non-empty VU session tokens. Run "npm run loadtest:seed" first.`
  );
}

function sessionCookie(vu) {
  const cookies = [`saas_auth_token=${vu.token}`];
  if (vu.orgId) cookies.push(`saas_active_org=${vu.orgId}`);
  if (vu.workspaceId) cookies.push(`saas_active_workspace=${vu.workspaceId}`);
  return cookies.join("; ");
}

// Stop before measuring if any saved session is no longer valid (expired, or the
// user logged out / reset the password since seeding). Such a VU would only ever
// be redirected to /login, which looks like an app failure in the results.
export function setup() {
  const vus = VUS_LIST.slice(0, TARGET_VUS);
  const responses = http.batch(
    vus.map((vu) => {
      const headers = { Cookie: sessionCookie(vu), "User-Agent": "k6-loadtest/1.0" };
      if (VERCEL_PROTECTION_BYPASS) headers["x-vercel-protection-bypass"] = VERCEL_PROTECTION_BYPASS;
      return ["GET", `${BASE_URLS[0]}/dashboard?range=last7`, null, { headers, redirects: 0 }];
    })
  );
  const stale = vus.filter((_, i) => [302, 307, 401].includes(responses[i].status)).map((vu) => vu.vu);
  if (stale.length > 0) {
    throw new Error(
      `Saved session is no longer valid for ${stale.length} of ${vus.length} users (VU ${stale.join(", ")}). ` +
        'Run "npm run loadtest:seed" to refresh them.'
    );
  }
}

export default function () {
  const vu = VUS_LIST[(__VU - 1) % VUS_LIST.length];
  const BASE_URL = BASE_URLS[(__VU - 1) % BASE_URLS.length];

  // Dynamic randomized query parameters per iteration
  const rangeIdx = (__ITER + __VU * 7) % (PRESET_RANGES.length + CUSTOM_RANGES.length);
  let rangeParam;
  let isLast7 = false;
  if (rangeIdx < PRESET_RANGES.length) {
    const rangeName = PRESET_RANGES[rangeIdx];
    rangeParam = `range=${rangeName}`;
    if (rangeName === "last7") isLast7 = true;
  } else {
    const cr = CUSTOM_RANGES[rangeIdx - PRESET_RANGES.length];
    rangeParam = `range=custom&startDate=${cr.start}&endDate=${cr.end}`;
  }

  const catIdx = (__ITER * 3 + __VU * 11) % BENCHMARK_CATEGORIES.length;
  const cat = BENCHMARK_CATEGORIES[catIdx];
  const catParam = cat !== "all" ? `&category=${encodeURIComponent(cat)}` : "";

  const wantsExport =
    EXPORT_RATIO >= 1 || (EXPORT_RATIO > 0 && ((__ITER + __VU) % Math.round(1 / EXPORT_RATIO)) === 0);

  // VIEWER role lacks data:export permission; test 403 RBAC if TEST_RBAC=true, otherwise hit dashboard
  const hitExport = wantsExport && (vu.canExport || TEST_RBAC);
  const expectForbidden = hitExport && !vu.canExport;

  const useIdentityEncoding = hitExport && ((__ITER + __VU) % 5 === 0);
  const path = hitExport
    ? (__ENV.EXPORT_PATH || `/api/workspace/export?${rangeParam}${catParam}`)
    : (__ENV.TARGET_PATH || `/dashboard?${rangeParam}${catParam}`);

  const headers = {
    Cookie: sessionCookie(vu),
    "User-Agent": "k6-loadtest/1.0",
    Accept: hitExport
      ? "text/csv,text/plain,*/*"
      : "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  };
  if (useIdentityEncoding) {
    headers["Accept-Encoding"] = "identity";
  }
  if (VERCEL_PROTECTION_BYPASS) {
    headers["x-vercel-protection-bypass"] = VERCEL_PROTECTION_BYPASS;
  }

  let ok;
  if (hitExport && !expectForbidden) {
    ok = runExportLikeBrowser(`${BASE_URL}${path}`, headers, useIdentityEncoding);
  } else {
    const res = http.get(`${BASE_URL}${path}`, { headers, redirects: 0 });
    if (!hitExport) {
      dashboardDuration.add(res.timings.duration);
      if (isLast7 || path.includes("range=last7")) {
        dashboardLast7Duration.add(res.timings.duration);
      }
    }
    const checks = expectForbidden
      ? { "viewer export blocked (403)": (r) => r.status === 403 }
      : {
          "status is 200": (r) => r.status === 200,
          "not redirected": (r) => r.status !== 307 && r.status !== 302,
        };
    ok = check(res, checks);
  }

  if (ok) {
    successfulRequests.add(1);
  } else {
    failedRequests.add(1);
  }

  sleep(THINK_TIME_MIN + Math.random() * Math.max(0, THINK_TIME_MAX - THINK_TIME_MIN));
}

function getHeader(r, name) {
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(r.headers)) {
    if (k.toLowerCase() === target) return v;
  }
  return undefined;
}

function parseJsonBody(res) {
  try {
    return res.json();
  } catch {
    return null;
  }
}

function retryAfterSeconds(res, body) {
  const header = Number(getHeader(res, "retry-after"));
  if (Number.isFinite(header) && header > 0) return header;
  const fromBody = Number(body && body.retryAfterSeconds);
  if (Number.isFinite(fromBody) && fromBody > 0) return fromBody;
  return undefined;
}

/**
 * Mirrors downloadExportCsv() in src/lib/export-client.ts:
 * - 429 EXPORT_CAPACITY_FULL → wait Retry-After + jitter, retry up to maxCapacityRetries
 * - 429 EXPORT_RATE_LIMITED  → fail (the user sees "export limit reached")
 * - 5xx / network error / cut-off body → retry maxTransientRetries, then fail
 * A download only counts as complete if it is a CSV ending with a newline.
 * Returns true when the user would have received a complete file.
 */
function runExportLikeBrowser(url, headers, useIdentityEncoding) {
  const start = Date.now();
  const jitterSec = () => (Math.random() * EXPORT_POLICY.retryJitterMs) / 1000;
  let capacityRetries = 0;
  let transientRetries = 0;
  let failure = null;
  let res;

  const retryTransient = (reason) => {
    if (transientRetries >= EXPORT_POLICY.maxTransientRetries) {
      failure = reason;
      return false;
    }
    transientRetries += 1;
    exportTransientRetries.add(1, { reason });
    sleep(EXPORT_POLICY.transientRetryBaseMs / 1000 + jitterSec());
    return true;
  };

  for (;;) {
    res = http.get(url, { headers, redirects: 0, tags: { kind: "export" } });

    if (res.status === 429) {
      const body = parseJsonBody(res);
      const wait = retryAfterSeconds(res, body);
      const code = body && body.code;
      const isRateLimited =
        code === EXPORT_POLICY.errorCodes.rateLimited ||
        (!code && (wait || 0) > EXPORT_POLICY.capacityRetryAfterMaxSec);
      if (isRateLimited) {
        failure = "rate_limited";
        break;
      }
      if (capacityRetries >= EXPORT_POLICY.maxCapacityRetries) {
        failure = "capacity_gave_up";
        break;
      }
      capacityRetries += 1;
      exportCapacityRetries.add(1);
      sleep((wait || 1) + jitterSec());
      continue;
    }

    if (res.status === 0 || res.status >= 500) {
      if (retryTransient(res.status === 0 ? "network" : "server")) continue;
      break;
    }

    if (res.status !== 200) {
      failure = `http_${res.status}`;
      break;
    }

    const contentType = getHeader(res, "content-type") || "";
    const contentEncoding = getHeader(res, "content-encoding");
    const complete =
      res.error_code === 0 &&
      typeof res.body === "string" &&
      res.body.startsWith("Date,") &&
      res.body.endsWith("\n");
    if (!complete) {
      if (retryTransient("incomplete")) continue;
      break;
    }
    if (!contentType.includes("text/csv")) {
      failure = "wrong_content_type";
      break;
    }
    if (useIdentityEncoding && contentEncoding) {
      failure = "unexpected_content_encoding";
      break;
    }
    break;
  }

  if (failure) {
    exportFailures.add(1, { reason: failure });
    check(res, { [`export completed (failed: ${failure})`]: () => false });
    return false;
  }
  exportDuration.add(Date.now() - start);
  check(res, { "export completed": () => true });
  return true;
}

