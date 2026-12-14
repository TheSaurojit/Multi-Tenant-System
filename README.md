# 🚀 Enterprise Multi-Tenant SaaS Business Analytics Platform

[![Next.js 16](https://img.shields.io/badge/Next.js-16.4-black?style=for-the-badge&logo=next.js)](https://nextjs.org/)
[![React 19](https://img.shields.io/badge/React-19.2-blue?style=for-the-badge&logo=react)](https://react.dev/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.0-3178C6?style=for-the-badge&logo=typescript)](https://www.typescriptlang.org/)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-16-336791?style=for-the-badge&logo=postgresql)](https://www.postgresql.org/)
[![Prisma ORM](https://img.shields.io/badge/Prisma-7.10-2D3748?style=for-the-badge&logo=prisma)](https://www.prisma.io/)
[![Stripe](https://img.shields.io/badge/Stripe-Billing-635BFF?style=for-the-badge&logo=stripe)](https://stripe.com/)
[![Tailwind CSS v4](https://img.shields.io/badge/Tailwind_CSS-v4-38B2AC?style=for-the-badge&logo=tailwind-css)](https://tailwindcss.com/)

A modern, enterprise-ready **B2B Multi-Tenant SaaS Platform** built with **Next.js 16 (App Router)**, **PostgreSQL**, **Prisma ORM**, and **Stripe**. 

It enables companies (Organizations) and their teams to upload business CSV data (sales, marketing, conversion metrics), automatically generates real-time KPI dashboards and interactive charts, isolates project data across Child Workspaces, enforces granular Role-Based Access Control (RBAC), and manages tiered subscription quotas through Stripe.

---

## 📑 Table of Contents

- [Core Features](#-core-features)
- [Multi-Tenant Architecture](#-multi-tenant-architecture)
- [Tech Stack](#-tech-stack)
- [Prerequisites](#-prerequisites)
- [Step-by-Step Setup Guide](#-step-by-step-setup-guide)
- [Stripe Configuration & Webhooks](#-stripe-configuration--webhooks)
- [Default Demo Credentials](#-default-demo-credentials)
- [Platform Usage Guide](#-platform-usage-guide)
- [Project Directory Structure](#-project-directory-structure)
- [NPM Scripts](#-npm-scripts)
- [Troubleshooting & FAQs](#-troubleshooting--frequently-asked-questions-faq)

---

## ✨ Core Features

### 🏢 1. Hierarchical 2-Level Multi-Tenancy
- **Level 1 (Organization)**: Holds company-wide billing subscriptions, invoices, and team memberships.
- **Level 2 (Child Workspaces)**: Departmental sandboxes (e.g., *Sales Operations*, *Marketing Labs*). Datasets, KPI calculations, and reports are strictly isolated per workspace.

### 📊 2. Dynamic CSV Ingestion & Validation Engine
- Instant CSV parsing and validation using **PapaParse**.
- Automated schema detection for sales, marketing, and custom business data.
- Handles row validation, date standardization, and numerical normalization.
- Enforces plan-based ingestion limits (e.g., 50k rows on Free vs. 100k rows on Advanced).

### 📈 3. Real-Time Analytics & Interactive Dashboards
- **Instant KPI Computation**: Gross & Net Revenue, Average Order Value (AOV), Total Orders, and Conversion Rates.
- **Interactive Visualizations (Recharts)**: Revenue over time, sales by channel, regional performance, and category distribution.
- **Saved Reports & Views**: Save custom filters, metrics, and chart views; export any view back to clean CSV.

### 🔐 4. Granular Role-Based Access Control (RBAC)
- 4 built-in roles:
  - **`OWNER`**: Company billing, organization settings, role assignments, audit logs.
  - **`ADMIN`**: Team invites, dataset uploads, report creation, audit log access.
  - **`MEMBER`**: Dataset uploads, report creation, dashboard exploration.
  - **`VIEWER`**: Read-only dashboard access.
- Declarative UI components (`<AuthGuard>`, `<RoleGate>`, `<PermissionGate>`).

### 💳 5. Tiered Stripe Subscription Billing & Quota Gating
- Self-serve Stripe Checkout with tiered monthly subscriptions:
  - **Free (₹0/mo)**: 1 workspace, 3 members, 5 uploads/mo (up to 250k rows/mo), 50k rows/CSV.
  - **Pro (₹1,499/mo)**: 5 workspaces, 15 members, 50 uploads/mo (up to 2.5M rows/mo), 50k rows/CSV, 1-yr retention.
  - **Advanced (₹4,999/mo)**: Unlimited workspaces, 50+ members, 250 uploads/mo (up to 25M rows/mo), 100k rows/CSV, 3-yr retention.
- Real-time usage quota enforcement (workspace limits, seat limits, upload allowances).
- Full Stripe Customer Portal integration for customer card updates and invoice downloads.
- Real-time webhook synchronization (`checkout.session.completed`, `customer.subscription.updated`, `customer.subscription.deleted`, `invoice.payment_succeeded`).

### 👥 6. Team Collaboration & Onboarding
- Invite team members via unique tokenized email links.
- Onboarding invite acceptance flow (`/invite/[token]`).
- Instant role reassignment and seat revocation.

### 🛡️ 7. Security, Auth & Enterprise Audit Trail
- Stateless session security with signed JWTs in HTTP-Only cookies.
- Edge proxy middleware (`src/proxy.ts`) verifying authentication and cryptographic tokens.
- Immutable Audit Log (`/workspace/audit-logs`) tracking logins, data uploads, role modifications, and plan upgrades.

---

## 🏛 Multi-Tenant Architecture

```
                       ┌───────────────────────────────┐
                       │   Organization (Company)      │ ─── Tied to Stripe Subscription (Free / Pro / Advanced)
                       └───────────────┬───────────────┘
                                       │
                      ┌────────────────┴────────────────┐
                      ▼                                 ▼
           ┌───────────────────────┐         ┌───────────────────────┐
           │ Workspace: Sales Ops  │         │ Workspace: Marketing  │ ─── Isolated Project Sandboxes
           └──────────┬────────────┘         └──────────┬────────────┘
                      │                                 │
           ┌──────────┴────────────┐         ┌──────────┴────────────┐
           │ • Sales Datasets      │         │ • Marketing Datasets  │
           │ • Revenue Reports     │         │ • Campaign Reports    │
           │ • KPI Dashboards      │         │ • Cohort Analytics    │
           └───────────────────────┘         └───────────────────────┘
```

---

## 🛠 Tech Stack

| Layer | Technology |
|---|---|
| **Framework** | Next.js 16.4 (App Router, Server Actions, Server Components, Route Handlers) |
| **Language & UI** | TypeScript 5, React 19, Tailwind CSS v4, Lucide React Icons |
| **Data Visualization** | Recharts (Line, Bar, Area, Distribution charts) |
| **Database & ORM** | PostgreSQL 16 with Prisma ORM 7.10 |
| **Authentication** | Jose (Stateless JWTs), Bcrypt.js (Password Hashing), HTTP-Only Cookies |
| **Payments & Billing** | Stripe Node SDK (Checkout Sessions, Customer Portal, Webhook HMAC Verification) |
| **File Processing** | PapaParse (Client & Server CSV Ingestion) |
| **Containerization** | Docker & Docker Compose (Local PostgreSQL & Redis) |

---

## 📦 Prerequisites

Before running the project locally, ensure you have:
- **Node.js** (v20.19+, v22.12+, or v24+)
- **npm** or **pnpm**
- **Docker Desktop** (recommended: runs PostgreSQL and Redis locally with no extra configuration) OR a hosted PostgreSQL database (e.g. Neon, Supabase, AWS RDS).
- **Stripe Account** (optional; everything except paid plan checkout and the billing portal works without keys).

---

## 🚀 Step-by-Step Setup Guide

### 1. Clone & Install Dependencies
```bash
git clone https://github.com/TheSaurojit/Multi-Tenant-System.git
cd Multi-Tenant-System
npm install
```
*(Prisma Client is automatically generated via `postinstall` upon `npm install`).*

### 2. Configure Environment Variables
Copy the example environment file:

```bash
# macOS / Linux / Git Bash / PowerShell
cp .env.example .env

# Windows Command Prompt (CMD)
copy .env.example .env
```

**For local testing with Docker, no edits are needed**: the copied values work as they are. Your `.env` is private and gitignored, so never commit or share it.

For reference, these are the available variables:
```env
# -----------------------------------------------------------------------------
# 1. Database Connection (REQUIRED)
# Default points to local Docker PostgreSQL on port 5432
# -----------------------------------------------------------------------------
# App runtime. On Vercel, use the POOLED url (Neon "-pooler" host / Supabase transaction pooler).
DATABASE_URL="postgresql://saas_user:saas_password@localhost:5432/saas_analytics?schema=public"
# Prisma CLI (migrate / studio). Use the DIRECT, non-pooled url. Falls back to DATABASE_URL if unset.
DIRECT_URL="postgresql://saas_user:saas_password@localhost:5432/saas_analytics?schema=public"

# -----------------------------------------------------------------------------
# 2. App & Authentication Secrets (REQUIRED)
# -----------------------------------------------------------------------------
NEXT_PUBLIC_APP_URL="http://localhost:3000"
JWT_SECRET="your-strong-random-secret-key-min-32-chars"

# -----------------------------------------------------------------------------
# 3. Stripe Configuration (OPTIONAL for local dev)
# If left as the .env.example placeholders, the app runs but paid checkout shows "not configured"
# -----------------------------------------------------------------------------
STRIPE_SECRET_KEY="sk_test_..."
NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY="pk_test_..."
STRIPE_WEBHOOK_SECRET="whsec_..."
STRIPE_PRO_PRICE_ID="price_..."
STRIPE_ADVANCED_PRICE_ID="price_..."

# -----------------------------------------------------------------------------
# 4. Resend Transactional Email (OPTIONAL for local dev)
# If omitted, verification & password reset links are logged directly to the terminal
# -----------------------------------------------------------------------------
RESEND_API_KEY="re_..."
RESEND_FROM_EMAIL="SaaS Analytics <onboarding@resend.dev>"

# -----------------------------------------------------------------------------
# 5. Reverse Proxy & Security Headers (REQUIRED in Production / Docker / VPS)
# -----------------------------------------------------------------------------
TRUSTED_IP_HEADER="x-forwarded-for"   # e.g. "x-forwarded-for", "cf-connecting-ip", "x-real-ip"
FORCE_HTTPS="false"                  # Set to "true" behind TLS-terminating reverse proxies

# -----------------------------------------------------------------------------
# 6. Distributed Rate Limiting (OPTIONAL locally, RECOMMENDED on Vercel)
# If unset, limits are kept in memory and counted separately by each instance
# Values below are for the local Docker stand-in started by `npm run db:up`
# Leave both empty if you use neither: login is blocked if the configured Redis is unreachable
# -----------------------------------------------------------------------------
UPSTASH_REDIS_REST_URL="http://localhost:8079"
UPSTASH_REDIS_REST_TOKEN="local_upstash_dev_token"

# -----------------------------------------------------------------------------
# 7. CSV Export Limits & Connection Pools (OPTIONAL, defaults shown)
# -----------------------------------------------------------------------------
EXPORT_RATE_LIMIT="20"               # Exports per user per 5 minutes
EXPORT_CONCURRENCY_MAX="8"           # Exports running at once across ALL instances (1-100)
EXPORT_QUEUE_TIMEOUT_MS="8000"       # Max wait for a free export slot before a 429 (max 30000)
EXPORT_MAX_QUEUED="40"               # Exports allowed to wait at once, per instance
# Leave the pool sizes unset unless tuning: defaults drop to 5 / 3 automatically on Vercel
# DB_POOL_MAX="20"                   # App connections per instance
# DB_EXPORT_POOL_MAX="10"            # Export connections per instance
```

> [!IMPORTANT]
> **Reverse Proxy, Compression & Client IP Configuration (`TRUSTED_IP_HEADER` & `FORCE_HTTPS`):**  
> In production environments (Docker, VPS, Kubernetes, AWS, Nginx, Cloudflare), set `TRUSTED_IP_HEADER` to the header provided by your ingress proxy. This allows per-IP rate-limiting and security audit logs to track real client IPs accurately. On Vercel, this is auto-detected via `x-vercel-forwarded-for`. If unconfigured in production, startup will fail with a clear prompt to prevent security misconfigurations.  
> Set `FORCE_HTTPS="true"` if your reverse proxy terminates TLS while the upstream Node service runs on plain HTTP, ensuring HSTS and CSP `upgrade-insecure-requests` are applied.  
> `next.config.ts` sets `compress: false` so multi-MB CSV export streams don't saturate Node's event loop; enable gzip/brotli compression at your reverse proxy or CDN.

### 3. Start Local Services (PostgreSQL & Redis)
Start the local Docker services:

* **Local Docker**  
  If Docker Desktop is running, start PostgreSQL 16, Redis, and the Upstash-compatible HTTP proxy used for rate limiting:
  ```bash
  npm run db:up
  ```



### 4. Run Database Migrations
Apply version-controlled Prisma database migrations:
```bash
npm run db:migrate
```
*(In production or CI/CD pipelines, run `npm run db:deploy` to apply migrations non-interactively).*

### 5. Seed Demo Data
Populate the database with sample organizations, multiple child workspaces, team members with different roles, sample datasets, and security audit logs:
```bash
npm run db:seed
```

The demo rows are dated so that the newest is today. They age: after about a month the dashboard's default "Last 30 Days" view is empty again. To bring an existing database (such as a live demo) up to date without wiping it, point `DATABASE_URL` at it and run:
```bash
npm run demo:refresh
```

### 6. Start the Development Server
```bash
npm run dev
```

Open [http://localhost:3000](http://localhost:3000) in your browser and sign in with one of the seeded demo accounts, e.g. `owner@acme.com` (password and other accounts: see [Default Demo Credentials](#-default-demo-credentials)).

---

## 💳 Stripe Configuration & Webhooks

The platform features full Stripe Checkout and Customer Portal integration.

### Setting Up Test Mode in Stripe Dashboard
1. Go to the [Stripe Dashboard](https://dashboard.stripe.com/) and toggle **Test Mode** on.
2. In **Developers ➔ API Keys**, copy:
   - **Secret key** (`sk_test_...`) ➔ `STRIPE_SECRET_KEY`
   - **Publishable key** (`pk_test_...`) ➔ `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY`
3. In **Product Catalog**, create your subscription products:
   - **Pro Plan**: Recurring monthly (e.g. ₹1,499) ➔ copy the Price ID (`price_...`) into `STRIPE_PRO_PRICE_ID`.
   - **Advanced Plan**: Recurring monthly (e.g. ₹4,999) ➔ copy the Price ID (`price_...`) into `STRIPE_ADVANCED_PRICE_ID`.
4. In **Settings ➔ Billing ➔ Customer portal**, click **Activate** so users can manage cards and cancel subscriptions.

### Forwarding Webhooks Locally
To test end-to-end webhook delivery on `localhost`, use the [Stripe CLI](https://docs.stripe.com/stripe-cli):

```bash
stripe listen --forward-to localhost:3000/api/webhooks/stripe --all-snapshot
```

The CLI will display your webhook secret:
```text
> Ready! Your webhook signing secret is whsec_xxxxxxxxxxxxxxxxxxxxxxxxxxxx
```

Copy this secret into `.env`:
```env
STRIPE_WEBHOOK_SECRET="whsec_xxxxxxxxxxxxxxxxxxxxxxxxxxxx"
```

Restart `npm run dev`. When you complete checkout with test card `4242 4242 4242 4242`, Stripe will dispatch the webhook and update your database immediately!

---

## 🔑 Default Demo Credentials

When running `npm run db:seed`, the following demo accounts are created with password **`password123`**:

| Email | Role | Organization | Current Plan | Permissions & What You Can Test |
|---|---|---|---|---|
| `owner@acme.com` | **OWNER** | Acme Analytics Inc. & Beta Launch Labs | Pro Plan | Full Admin access: Stripe billing, team invites, workspace management, audit logs. **Owns both Acme (Pro) and Beta (Free)** — toggle between them via the Organization Switcher. |
| `admin@acme.com` | **ADMIN** | Acme Analytics Inc. | Pro Plan | Management access: team invites, CSV uploads, workspace creation, audit logs. |
| `member@acme.com` | **MEMBER** | Acme Analytics Inc. | Pro Plan | Standard team member: CSV uploads, saved custom reports, dashboard analysis. |
| `viewer@acme.com` | **VIEWER** | Acme Analytics Inc. | Pro Plan | Read-only viewer: dashboard KPI analysis. Billing, team management, and audit logs are restricted via RBAC. |

> [!TIP]
> **Testing Free Plan Quotas:**  
> Log in as `owner@acme.com` and click the **Organization Switcher** (top-left of the sidebar) to toggle between **Acme Analytics Inc.** (`PRO` Plan: 5 workspaces, 50 uploads/mo) and **Beta Launch Labs** (`FREE` Plan: 1 workspace limit, 5 uploads/mo).

---

## 📖 Platform Usage Guide

### 1. Switching & Creating Workspaces
- Click the **Workspace Switcher** in the left sidebar to toggle between sibling workspaces (e.g., *Sales Operations* vs. *Marketing Labs*).
- Click **"New Workspace"** to navigate to `/workspace/create` to add a new project sandbox.
- Quotas are actively checked against the organization's plan (e.g., Free: 1 workspace, Pro: 5 workspaces).

### 2. Creating New Organizations
- Click the **Organization Switcher** in the top section of the sidebar.
- Click **"New Organization"** to navigate to `/organization/create`.
- Creating an organization assigns you the `OWNER` role, generates an initial `Primary Workspace`, and starts you on the Free plan.

### 3. Uploading CSV Data
- Navigate to **Datasets** or click **"Upload CSV"** in the top navigation header.
- **Ready-to-use Sample Datasets:** You can download freshly generated sample files directly from the `/datasets` page or via the API (`/api/samples/sales-data.csv` and `/api/samples/marketing-data.csv`):
  - `sales-data.csv` (Tests `SALES` schema: revenue, cost, orders, regions, products)
  - `marketing-data.csv` (Tests `MARKETING` schema: campaigns, channels, spend, clicks, conversions)
  > [!NOTE]
  > **Dynamic Date Generation & Retention:** Sample CSV downloads generate dates dynamically relative to the current date (`today - 14 days` to `today`). This ensures that uploads on the Free plan (which has a 30-day data retention window) immediately populate KPIs, charts, and summaries without historical rows being trimmed by retention.
- Drag and drop either file into the upload dropzone. The platform automatically detects the dataset schema, computes summary statistics, and generates KPI visualizations.

### 4. Custom Reports & Filters
- Under **Saved Reports**, apply dynamic date range filters, category segmentations, and chart preferences.
- Save custom reports for team-wide sharing or export the filtered data to CSV.

### 5. Managing Team & Invitations
- Navigate to **Team & Roles** (`/workspace/team`).
- Enter a colleague's email address and assign a role (`ADMIN`, `MEMBER`, `VIEWER`).
- An invitation link is generated that allows the invitee to join the organization.

### 6. Billing & Quota Management
- Navigate to **Billing & Plans** (`/workspace/billing`).
- Review live quota progress bars (Team Seats, Monthly Uploads, Workspaces).
- Upgrade to **Pro** or **Advanced** via Stripe Checkout.
- Click **"Stripe Customer Portal"** to manage cards or view past invoices.

### 7. Audit Activity Trail
- Navigate to **Audit Logs** (`/workspace/audit-logs`) (accessible to Owners and Admins).
- Filter and inspect immutable security logs for logins, file uploads, role changes, and plan upgrades with exact timestamps and IP addresses.

---

## 📁 Project Directory Structure

```text
├── .github/workflows/ci.yml      # CI: typecheck, lint, tests, build, then Redis & load tests
├── e2e/                          # Playwright browser tests
├── scripts/
│   ├── k6-load-test.js           # k6 load test (realistic, stress & export-only modes)
│   ├── run-loadtest.ps1          # PowerShell wrapper around the k6 test
│   ├── seed-loadtest.ts          # Load-test users, sessions & rows
│   ├── run-tests.ts              # Unit/integration test suite (npm test)
│   └── test-rate-limit-redis.ts  # Shared rate-limit test against real Redis
├── public/
│   └── samples/                  # Pre-configured sample CSV datasets (sales & marketing)
├── prisma/
│   ├── schema.prisma             # Multi-tenant PostgreSQL database models & enums
│   ├── migrations/               # Version-controlled SQL migration history
│   └── seed.ts                   # Demo dataset & user seeding script
├── src/
│   ├── app/
│   │   ├── (auth)/               # Auth routes (login, signup, forgot-password, reset-password, verify-email, invite)
│   │   ├── (dashboard)/          # Authenticated app shell
│   │   │   ├── dashboard/        # Main KPI charts & metrics view
│   │   │   ├── datasets/         # CSV upload & dataset management
│   │   │   ├── reports/          # Saved custom reports & export
│   │   │   ├── organization/     # Organization creation page
│   │   │   └── workspace/        # Workspace creation, billing, team, audit logs
│   │   ├── actions/              # Next.js Server Actions (auth, billing, team, dataset, report)
│   │   └── api/                  # API Route Handlers (webhooks/stripe, auth/verify, workspace/export)
│   ├── components/
│   │   ├── auth/                 # Auth guards, role gates & access denied UI
│   │   ├── billing/              # Plan comparison cards & Stripe portal trigger
│   │   ├── layout/               # Sidebar, dashboard shell & headers
│   │   ├── organization/         # Organization creation form
│   │   ├── team/                 # Member management & invite dialogs
│   │   ├── ui/                   # Reusable UI primitives (buttons, modals, badges)
│   │   └── workspace/            # Workspace creation form
│   ├── contexts/                 # Client React AuthContext
│   ├── lib/
│   │   ├── analytics-engine.ts   # Metric computations, AOV, revenue aggregations
│   │   ├── audit.ts              # Immutable audit logging helper
│   │   ├── auth.ts               # Session verification & password hashing
│   │   ├── csv-parser.ts         # PapaParse engine & schema validation
│   │   ├── db.ts                 # Prisma Client & pg pools (pool + exportPool)
│   │   ├── email.ts              # Resend transactional email delivery & dev console fallback
│   │   ├── export-client.ts      # Browser CSV download with retry handling
│   │   ├── export-retry-policy.json # Retry settings shared by server, browser & k6
│   │   ├── export-retry-policy.ts # Typed access to the retry policy & Retry-After estimate
│   │   ├── export-slots.ts       # Cluster-wide export slots (Postgres advisory locks)
│   │   ├── export-utils.ts       # CSV export limits/settings & SQL formula escaping
│   │   ├── feature-limits.ts     # Plan quota gatekeeping logic
│   │   ├── permissions.ts        # RBAC role-to-permission mapping
│   │   ├── plans.ts              # Plan configurations & pricing metadata
│   │   ├── rate-limit.ts         # Distributed rate limiting (Upstash Redis, in-memory fallback)
│   │   ├── request-ip.ts         # Trusted proxy client IP extraction
│   │   ├── stripe.ts             # Stripe SDK, checkout & portal session generators
│   │   └── validations.ts        # Zod schemas for auth, filters, datasets & reports
│   └── proxy.ts                  # Edge security middleware & route protection
├── .env.example                  # Environment variable reference template
├── docker-compose.yml            # Local PostgreSQL, Redis & Upstash emulator
└── package.json                  # Dependencies and execution scripts
```

---

## 📜 NPM Scripts

| Command | Description |
|---|---|
| `npm run dev` | Starts the Next.js local development server on `http://localhost:3000` |
| `npm run build` | Compiles Prisma client and builds the production Next.js application |
| `npm run start` | Runs the compiled production build |
| `npm run lint` | Runs ESLint to check code quality |
| `npm test` | Runs the automated unit/integration test suite (CSV parsing, RBAC, rate limiting, plan quotas, analytics cache identity, and more) |
| `npm run test:redis` | Proves rate limits are shared across processes through the local Redis emulator (needs `npm run db:up`) |
| `npm run test:quota` | Proves a running production server allows exactly 20 exports per user and refuses the 21st, using its own seeded user (needs `loadtest:seed` and a server without a raised `EXPORT_RATE_LIMIT`) |
| `npm run test:e2e` | Runs Playwright headless E2E & browser performance tests (`e2e/csv-export.spec.ts`) |
| `npm run test:e2e:headed` | Runs Playwright E2E tests in a visible Chromium window for visual debugging |
| `npm run postinstall` | Generates Prisma Client (`prisma generate`) automatically upon `npm install` |
| `npm run db:up` | Starts the local PostgreSQL, Redis and Upstash-compatible proxy containers via Docker Compose |
| `npm run db:down` | Stops the local Docker Compose containers |
| `npm run db:migrate` | Runs Prisma development migrations (`prisma migrate dev`) |
| `npm run db:deploy` | Applies production migrations non-interactively (`prisma migrate deploy`) |
| `npm run db:seed` | Resets and seeds the database with standard demo users, orgs, and datasets |
| `npm run demo:refresh` | Moves the seeded demo datasets forward so their newest row is today. Deletes nothing, so it is safe on a live demo |
| `npm run db:studio` | Launches Prisma Studio GUI on `http://localhost:5555` to view/edit database records |
| `npm run loadtest:seed` | Provisions 50 demo users across 5 companies with `OWNER`/`ADMIN`/`MEMBER`/`VIEWER` roles and seeds 1M rows per company |
| `npm run loadtest:run` | Runs k6 50-VU mixed load test with realistic 2–5 s think time (90% dashboard / 10% CSV export) |
| `npm run loadtest:stress` | Same mix with almost no think time, to catch throughput regressions (server needs `EXPORT_RATE_LIMIT=5000`) |
| `npm run loadtest:export` | Runs k6 50-VU CSV export benchmark with almost no think time (`EXPORT_RATIO=1`, server needs `EXPORT_RATE_LIMIT=5000`) |
| `npm run loadtest:quick` | Runs a 15-second k6 smoke test |

## k6 Performance Test & Playwright E2E

Optional. These need two extra tools: [k6](https://grafana.com/docs/k6/latest/set-up/install-k6/) for the load tests, and a Playwright browser for the E2E tests:

```bash
npx playwright install chromium
```

### 1. Seed 50 Multi-Company Users & 1M Rows per Company
Run the unified seed script (`scripts/seed-loadtest.ts`, which replaces the legacy single-org `create-loadtest-users.ts` and `seed-1m-loadtest.ts` scripts):

```powershell
npm run loadtest:seed
```

This creates **50 demo users** distributed across **5 companies** (`LoadTest Company 1`–`5`, on the `ADVANCED` plan with a `sales-ops` workspace), assigns **`OWNER`**, **`ADMIN`**, **`MEMBER`**, and **`VIEWER`** roles in each company, and seeds **1,000,000 `DataPoint` rows** plus **`DailyRollup` aggregations** per company. It also creates one extra user, kept out of the load tests, whose export quota only `test:quota` uses. It writes per-VU JWT session tokens and org/workspace mappings to gitignored `loadtest-config.json` and `loadtest-tokens.json`.

You can customize the scale with environment variables:
```powershell
$env:LOADTEST_USERS = "50"; $env:LOADTEST_COMPANIES = "5"; $env:LOADTEST_ROWS_PER_COMPANY = "1000000"; npm run loadtest:seed
```

Logging out as a demo user, or resetting its password, invalidates its saved session. k6 checks all sessions first and stops with exit code 107 if any is no longer valid; run the seed again to refresh them.

### 2. Start the Production Server
Start the local services (Postgres, Redis + Upstash-compatible proxy) and a production build with the **real** per-user export quota (20 exports / 5 minutes), so the test sees what users see:

```powershell
docker compose up -d
npm run build
npm start
```

Always test the production server (`npm start`), never `next dev`: its numbers are many times slower and mean nothing.

Do **not** raise `EXPORT_RATE_LIMIT` for the realistic test (`loadtest:run`): a quota error is a real user-facing failure and the test must count it. Only `loadtest:stress` and `loadtest:export` need `$env:EXPORT_RATE_LIMIT = "5000"` on the server, because they deliberately export faster than any real user can. The variable stays set until you close that terminal, so start the server from a new one before a realistic run.

### 3. Run k6 Load Tests & Playwright Verification
- **Realistic Mixed Load (90% dashboard / 10% CSV export):** `npm run loadtest:run` answers "do 50 real users get a fast app?". It is only ~12 req/s, so it cannot show a throughput regression.
- **Mixed Stress (same mix, 0.05 s think time, server needs raised quota):** `npm run loadtest:stress` answers "did the app get slower?". Compare its `http_reqs` rate with an earlier run on the same machine. Exports queue for the 8 shared slots here, so with 1M rows `export_duration` p95 lands around 2 s and can cross its limit from normal variation; judge export speed for real users by `loadtest:run`.
- **CSV Export Stress Benchmark (`EXPORT_RATIO=1`, server needs raised quota):** `npm run loadtest:export`
- **PowerShell Runner (auto-seeds if tokens are missing/expired):** `.\scripts\run-loadtest.ps1` for the realistic run; add `-Stress` or `-ExportOnly` for the stress modes, and `-Quick` for a 15-second run
- **Playwright Browser E2E & Download Timing:** `npm run test:e2e` (or `npm run test:e2e:headed` for headed mode)

In `scripts/k6-load-test.js`, export-capable roles (`OWNER`, `ADMIN`, `MEMBER`) stream CSV exports, while `VIEWER` VUs hit `/dashboard` (or verify `403 Forbidden` when `-e TEST_RBAC=true` is passed). The scenario randomizes preset ranges (`last7`, `last30`, `last90`, `ytd`, `all`), custom date ranges, and categories.

**Exports behave exactly like the browser.** k6 reads the same retry rules as the dashboard (`src/lib/export-retry-policy.json`): it waits out capacity `429`s (`EXPORT_CAPACITY_FULL`) using `Retry-After`, up to the same retry limit; it treats a quota `429` (`EXPORT_RATE_LIMITED`) as a failure; it retries a 5xx, network error or cut-off download once; and it only counts a CSV as delivered if it is complete (ends with a newline).

| Metric | Meaning |
|---|---|
| `export_duration` | Click → complete file for successful exports, **including** every wait and retry (target p95 < 2 s, p99 < 3 s) |
| `export_failures{reason}` | Exports a real user would see fail: `rate_limited`, `capacity_gave_up`, `server`, `network`, `incomplete`, … (target 0) |
| `export_capacity_retries` / `export_transient_retries` | How often exports had to wait or retry |
| `dashboard_duration` | Dashboard page response time |

VUs pause `THINK_TIME_MIN`–`THINK_TIME_MAX` seconds (default 2–5 s) between actions, like real users. Lowering it makes each VU export faster than any real user can within the quota.

Set `MIN_RPS` and `DASHBOARD_P95_MS` (default 2000) to fail the run below a request rate or above a dashboard p95, e.g. `k6 run -e THINK_TIME_MIN=0.05 -e THINK_TIME_MAX=0.05 -e MIN_RPS=40 -e DASHBOARD_P95_MS=1500 scripts/k6-load-test.js`.

**Load tests in CI.** The `perf` job runs `test:redis`, then a short realistic run and `test:quota` against a server with the real export quota, then restarts the server with `EXPORT_RATE_LIMIT=5000` for a stress run, all on 5 × 200k rows. It fails if the server ever fell back to in-memory rate limiting.

**The stress gate does nothing until you set `PERF_MIN_RPS`.** Until then a failed stress run (including failed requests or exports) still leaves the job green, so a green `perf` job does not mean the stress run passed: check the result in the job summary. Setting only `PERF_DASHBOARD_P95_MS` does not turn the gate on. It starts out this way because GitHub runners are slower and noisier than a PC. After 5–10 runs, take the numbers from the job summaries and set two repository variables (Settings → Secrets and variables → Actions → Variables); a slow stress run then fails the job:
- `PERF_MIN_RPS`: about 70% of the median `http_reqs` rate
- `PERF_DASHBOARD_P95_MS`: about 1.5 × the median `dashboard_duration` p(95)

200k rows keeps CI quick but can hide queries that are only slow on large tables, so run the 1M-row test locally before big database changes.

To mimic Vercel's many instances locally, start several servers (e.g. `npx next start -p 3001`) and pass `-e BASE_URLS=http://localhost:3000,http://localhost:3001,http://localhost:3002`; each VU sticks to one instance, while export slots and quotas stay shared through Postgres and Redis.

### 4. Load-Test a Vercel Preview Deployment
Testing against localhost hides real network latency (slow downloads hold export slots longer). Run the same test against a Vercel preview that uses your production-like Neon/Supabase and Upstash:

1. Point your local `.env` `DATABASE_URL` at that preview's database and run `npm run loadtest:seed`, so the tokens belong to users in that database (sign tokens with the preview's `JWT_SECRET`).
2. If the preview has Deployment Protection, create a *Protection Bypass for Automation* secret in the Vercel project settings.
3. Run:
   ```powershell
   $env:BASE_URL = "https://<your-preview>.vercel.app"
   $env:VERCEL_PROTECTION_BYPASS = "<bypass secret>"   # only if protected
   npm run loadtest:run
   ```
Vercel's firewall may challenge or rate-limit heavy automated traffic from one IP; if requests start failing with 403/429 that are not from the app (no `code` in the body), check the project's Firewall settings before reading the results.

---

## 🔧 Troubleshooting & Frequently Asked Questions (FAQ)

### 1. Port 5432 is already in use (`bind: address already in use`)
* **Cause**: You already have PostgreSQL installed and running on your host machine outside Docker.
* **Solution**: Either stop your local PostgreSQL service:
  ```bash
  # Windows PowerShell (as Admin)
  Stop-Service postgresql*

  # macOS
  brew services stop postgresql

  # Linux (systemd)
  sudo systemctl stop postgresql
  ```
  **Or** change the host port in `docker-compose.yml` to `"127.0.0.1:5433:5432"`, and update both URLs in `.env` to port `5433`:
  ```env
  DATABASE_URL="postgresql://saas_user:saas_password@localhost:5433/saas_analytics?schema=public"
  DIRECT_URL="postgresql://saas_user:saas_password@localhost:5433/saas_analytics?schema=public"
  ```

### 2. Can I run the project without Docker?
* **Yes, absolutely!** You do not need Docker installed. You can use any free hosted PostgreSQL provider like [Neon](https://neon.tech/) or [Supabase](https://supabase.com/).
* Create a free database, then set both connection strings in your `.env`: the **pooled** one as `DATABASE_URL` (used by the app) and the **direct, non-pooled** one as `DIRECT_URL` (used by Prisma migrations, which can fail through a transaction pooler).
* Without Docker there is no local Redis: leave `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` empty to use in-memory rate limiting, or use a hosted Upstash database. Then run:
  ```bash
  npm run db:deploy
  npm run db:seed
  npm run dev
  ```

### 3. How do I test without Stripe keys?
* Leave the placeholder values from `.env.example`. Everything except payments works: the seeded **Acme Analytics Inc.** organization is already on the Pro plan and **Beta Launch Labs** is on Free, so you can test both plans.
* Upgrading to a paid plan or opening the Stripe customer portal needs real Stripe **test-mode** keys; without them the app shows a "Stripe billing is not configured" message.

### 4. How do I test emails (verification & password reset) without a Resend key?
* If `RESEND_API_KEY` is not provided, the platform automatically enables **Development Fallback Mode**. When an email is sent (such as email verification, welcome email, or password reset), the email content and clickable action link are printed directly to your development terminal console.

### 5. How do I reset or wipe the demo data?
* If you created test organizations or uploaded test files and want to restore the clean demo state:
  ```bash
  npm run db:seed
  ```
  This cleanly resets all database tables and repopulates the standard demo users, organizations, workspaces, and datasets.

---

## 📄 License
This project is open-source and available under the [MIT License](LICENSE).
