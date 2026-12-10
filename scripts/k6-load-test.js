import http from "k6/http";
import { check, sleep } from "k6";
import { Trend, Counter } from "k6/metrics";

const TARGET_VUS = Number(__ENV.VUS || 50);
const RAMP_DURATION = __ENV.RAMP_DURATION || "20s";
const HOLD_DURATION = __ENV.DURATION || "2m";
const COOLDOWN_DURATION = __ENV.COOLDOWN_DURATION || "10s";
const EXPORT_RATIO = Number(__ENV.EXPORT_RATIO ?? 0.1);
const TEST_RBAC = __ENV.TEST_RBAC === "true";
const MAX_EXPORT_RETRIES = Number(__ENV.MAX_EXPORT_RETRIES ?? 25);

// Custom metrics
const dashboardDuration = new Trend("dashboard_duration", true);
const dashboardLast7Duration = new Trend("dashboard_last7_duration", true);
const exportDuration = new Trend("export_duration", true);
const successfulRequests = new Counter("successful_requests");
const failedRequests = new Counter("failed_requests");

export const options = {
  summaryTrendStats: ["avg", "min", "med", "max", "p(90)", "p(95)", "p(99)"],
  stages: [
    { duration: RAMP_DURATION, target: TARGET_VUS },
    { duration: HOLD_DURATION, target: TARGET_VUS },
    { duration: COOLDOWN_DURATION, target: 0 },
  ],
  thresholds: {
    http_req_duration: ["p(95)<2000", "p(99)<3000"],
    ...(EXPORT_RATIO < 1 ? { dashboard_duration: ["p(95)<2000", "p(99)<3000"] } : {}),
    ...(EXPORT_RATIO > 0 ? { export_duration: ["p(95)<2000", "p(99)<3000"] } : {}),
    failed_requests: ["count==0"],
  },
};

const BASE_URL = __ENV.BASE_URL || "http://localhost:3000";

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

export default function () {
  const vu = VUS_LIST[(__VU - 1) % VUS_LIST.length];
  const cookieHeaders = [`saas_auth_token=${vu.token}`];
  if (vu.orgId) {
    cookieHeaders.push(`saas_active_org=${vu.orgId}`);
  }
  if (vu.workspaceId) {
    cookieHeaders.push(`saas_active_workspace=${vu.workspaceId}`);
  }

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
    Cookie: cookieHeaders.join("; "),
    "User-Agent": "k6-loadtest/1.0",
    Accept: hitExport
      ? "text/csv,text/plain,*/*"
      : "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  };
  if (useIdentityEncoding) {
    headers["Accept-Encoding"] = "identity";
  }

  const getHeader = (r, name) => {
    const target = name.toLowerCase();
    for (const [k, v] of Object.entries(r.headers)) {
      if (k.toLowerCase() === target) return v;
    }
    return undefined;
  };

  let res = http.get(`${BASE_URL}${path}`, { headers, redirects: 0 });
  let exportAttempts = 0;
  while (hitExport && !expectForbidden && res.status === 429 && exportAttempts < MAX_EXPORT_RETRIES) {
    exportAttempts += 1;
    const retryAfter = Number(getHeader(res, "retry-after"));
    const baseDelay = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : 2;
    sleep(baseDelay + Math.random());
    res = http.get(`${BASE_URL}${path}`, { headers, redirects: 0 });
  }

  if (hitExport && !expectForbidden) {
    exportDuration.add(res.timings.duration);
  } else if (!hitExport) {
    dashboardDuration.add(res.timings.duration);
    if (isLast7 || path.includes("range=last7")) {
      dashboardLast7Duration.add(res.timings.duration);
    }
  }

  let checks;
  if (expectForbidden) {
    checks = {
      "viewer export blocked (403)": (r) => r.status === 403,
    };
  } else {
    checks = {
      "status is 200": (r) => r.status === 200,
      "not redirected": (r) => r.status !== 307 && r.status !== 302,
    };
    if (hitExport) {
      checks["CSV content type"] = (r) => getHeader(r, "content-type")?.includes("text/csv");
      checks["CSV body received"] = (r) => typeof r.body === "string" && r.body.startsWith("Date,");
      checks["not double-gzipped"] = (r) =>
        useIdentityEncoding
          ? !getHeader(r, "content-encoding") && typeof r.body === "string" && r.body.startsWith("Date,")
          : typeof r.body === "string" && r.body.startsWith("Date,");
    }
  }

  const ok = check(res, checks);
  if (ok) {
    successfulRequests.add(1);
  } else {
    failedRequests.add(1);
  }

  sleep(0.05);
}
