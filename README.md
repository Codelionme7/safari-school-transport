# Safari School Transport

Multi-tenant school bus safety, student boarding verification, and real-time GPS telemetry backend built as a TypeScript / Node.js monorepo (`pnpm` workspaces + Turborepo).

## Architecture (Steps 1–5: Foundation, PostGIS RLS DB, API Gateway, Telemetry Ingestion & Journey Engine)

```text
.
├── apps/
│   ├── api/                    # @repo/api                 — Fastify v5 OAuth2/JWT, RBAC & privacy-scoped API Gateway
│   ├── telemetry-ingestion/    # @repo/telemetry-ingestion — MQTT + TCP/TLS edge tracker ingestion & backpressure service
│   └── journey-worker/         # @repo/journey-worker      — Stream consumer, PostGIS journey worker & GPS watchdog
├── packages/
│   ├── types/                  # @repo/types               — Shared Zod schemas, strict DTOs & MQTT topic helpers
│   ├── errors/                 # @repo/errors              — Typed domain errors, HTTP envelopes & guards
│   ├── config/                 # @repo/config              — Fail-fast Zod env validation & redacted snapshots
│   ├── logger/                 # @repo/logger              — Structured JSON Pino logger + PII/secret redaction
│   ├── db/                     # @repo/db                  — Postgres+PostGIS migrations, RLS wrappers & retention
│   ├── auth/                   # @repo/auth                — OAuth2/JWT, refresh rotation & role DTO projectors
│   ├── telemetry-pipeline/     # @repo/telemetry-pipeline  — Tracker crypto, normalizer, bounded buffer & Redis Streams PEL/DLQ
│   └── journey-engine/         # @repo/journey-engine      — Turf-compatible + PostGIS geospatial math, hysteresis & state machine
├── tools/
│   ├── telemetry-generator/    # @repo/telemetry-generator — Synthetic fleet MQTT/dry-run simulator
│   ├── healthcheck/            # @repo/healthcheck — Live & static Postgres/Redis/MQTT probes
│   └── retention-worker/       # @repo/retention-worker — 30-day purge & data-subject anonymization CLI
├── tests/
│   └── integration/            # Cross-package, PostgreSQL RLS & Fastify E2E integration suites
├── infra/
│   ├── postgres/init/          # PostGIS & extension bootstrap SQL
│   └── mosquitto/              # Mosquitto MQTT broker config
├── docker-compose.yml          # PostgreSQL 16 + PostGIS, Redis 7.4, Eclipse Mosquitto 2.0
└── .env.example                # Documented environment variable contract
```

## Prerequisites

- **Node.js**: `>=20.11.0` (LTS v22+ / v26 supported)
- **pnpm**: `>=9.0.0` (`corepack enable && corepack prepare pnpm@9.15.4 --activate`)
- **Docker & Docker Compose v2**: for local PostgreSQL + PostGIS, Redis, and Mosquitto

## Connecting to GitHub (`Codelionme7/safari-school-transport`)

If initializing from a local workspace before pushing to your repository:

```bash
git init -b main
git remote add origin https://github.com/Codelionme7/safari-school-transport.git
git add .
git commit -m "chore: bootstrap step 1 monorepo foundation"
git push -u origin main
```

Or if cloning an existing branch first, copy these files in or merge cleanly into `main`.

## GitHub Codespaces (Recommended)

This repository includes a preconfigured [`.devcontainer/devcontainer.json`](.devcontainer/devcontainer.json) with **Node.js 22**, **pnpm 9.15.4**, **Docker-in-Docker (Compose v2)**, and **GitHub CLI**.

When opened in Codespaces:

- `.devcontainer/post-create.sh` automatically activates `pnpm@9.15.4`, creates `.env` from `.env.example` if missing, and runs `pnpm install`.
- Start all local infrastructure and run the full verification suite:

  ```bash
  pnpm verify
  pnpm infra:up
  pnpm db:migrate
  REQUIRE_DB_TESTS=true pnpm test:db
  pnpm healthcheck
  pnpm telemetry:dry-run
  ```

## Quick Start

1. **Create your local environment file**:

   ```bash
   cp .env.example .env
   ```

   > All secrets in `.env.example` are development-only placeholders. `@repo/config` fails fast on missing variables and blocks `mock` providers or placeholder secrets when `NODE_ENV=production` or `NODE_ENV=staging`.

2. **Install workspace dependencies**:

   ```bash
   pnpm install
   ```

3. **Start local infrastructure (PostgreSQL 16 + PostGIS, Redis, Mosquitto)**:

   ```bash
   pnpm infra:up
   ```

4. **Verify infrastructure & configuration healthcheck**:

   ```bash
   pnpm healthcheck
   ```

   To verify configuration validation without live containers:

   ```bash
   pnpm healthcheck:static
   ```

5. **Run the full verification pipeline** (lint, format check, typecheck, build, unit + integration tests):

   ```bash
   pnpm verify
   ```

## Synthetic Telemetry Generator

Generate strictly validated synthetic bus telemetry (`synthetic: true`, zero real PII):

- **Dry-run (logs structured JSON without an MQTT broker)**:

  ```bash
  pnpm telemetry:dry-run
  ```

- **Publish to local Mosquitto broker**:

  ```bash
  pnpm telemetry:generate -- --buses 5 --ticks 20 --interval-ms 1000 --anomaly-rate 0.1
  ```

  Supported flags: `--buses`, `--interval-ms`, `--ticks` (`0` for continuous), `--seed`, `--anomaly-rate`, `--tenant-id`, `--dry-run`, `--help`.

## Shared Package Contracts

| Package                     | Responsibility                                                                                                                                                                                                                                                                                                     |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `@repo/types`               | Zod schemas & types for tenant context, telemetry events, safety alerts, boarding events, geofences, notifications, health checks, and MQTT topic build/parse helpers.                                                                                                                                             |
| `@repo/errors`              | `AppError` hierarchy (`ConfigValidationError`, `ValidationError`, `TenantIsolationError`, `TelemetryValidationError`, `DependencyUnavailableError`, etc.) with safe JSON/HTTP serialization.                                                                                                                       |
| `@repo/config`              | `loadConfig` / `parseConfig` with strict URL/secret/pool validation, production safety guardrails, deep-frozen `AppConfig`, and `getRedactedConfigSnapshot`.                                                                                                                                                       |
| `@repo/logger`              | `createLogger` using Pino with `AsyncLocalStorage` tenant/correlation propagation and automatic redaction of PII (`email`, `phone`, `studentName`, `guardianPhone`, etc.), JWTs, Bearer tokens, and DB credentials.                                                                                                |
| `@repo/db`                  | PostgreSQL 16 + PostGIS SQL migrations (`node-pg-migrate`), `safari_app` (`NOBYPASSRLS`) transaction wrappers (`withTenantContext` / `withPlatformAdminContext`), monthly partitioned telemetry, 30-day retention aggregation/purge, and data-subject anonymization.                                               |
| `@repo/auth`                | `scrypt` + pepper password hashing, `jose` HS256 short-lived JWT access tokens, refresh token rotation with family replay-theft revocation, JTI denylisting, and strict allowlist DTO projectors (`PARENT`, `DRIVER`, `ATTENDANT`, `SCHOOL_ADMIN`, `PLATFORM_ADMIN`).                                              |
| `@repo/api`                 | Fastify v5 REST API Gateway with RBAC middleware, OWASP security headers, CORS allowlist, Redis/in-memory rate limiting, `x-request-id` correlation, standardized `AppError` envelopes, and audit logging on sensitive reads/mutations.                                                                            |
| `@repo/telemetry-pipeline`  | Per-bus tracker token/HMAC & AES-256-GCM cryptography, coordinate/payload normalizer, `BoundedIngestionBuffer` backpressure queue, and Redis Streams `XREADGROUP` + `XACK` + PEL recovery (`XPENDING`/`XCLAIM`) + poison-message DLQ worker.                                                                       |
| `@repo/telemetry-ingestion` | Edge MQTT + persistent TCP/TLS NDJSON tracker ingestion service enforcing per-`bus_id` / per-`school_id` credential validation, socket pause/resume backpressure, and `/healthz` + `/metrics` probes.                                                                                                              |
| `@repo/journey-engine`      | Turf-compatible spherical + PostGIS geospatial evaluators, stop geofence hysteresis (enter/exit bands + min dwell), consecutive-point corridor deviation detection, ETA/delay calculation, and deterministic Journey State Machine.                                                                                |
| `@repo/journey-worker`      | Redis Streams consumer worker driving PostGIS journey evaluations, GPS signal-loss watchdogs, RLS `journey_domain_events` persistence, and idempotent notification stream publishing.                                                                                                                              |
| `@repo/notifications`       | Deterministic offline-first attendant boarding reconciler (`device_ts` LWW + causal tie-breaking + clock-skew clamping), authenticated RBAC WebSocket hub (`/ws/v1/trips/live`), FCM/APNs push + automatic SMS fallback adapters, parent quiet hours, consent checks, and Redis alert deduplication/rate limiting. |
| `@repo/notification-worker` | Redis Streams consumer worker dispatching scoped notifications and running periodic unacknowledged Push-to-SMS failover sweeps.                                                                                                                                                                                    |

## Offline Boarding Sync & Event-Driven Notifications (Step 6)

Start the Notification Dispatcher worker locally:

```bash
pnpm notifications:worker:dev
```

Key Step 6 endpoints & streams:

- `POST /api/v1/attendant/boarding-confirmations` & `POST /api/v1/attendant/boarding-sync` (`ATTENDANT` — idempotent single & offline batch queue sync for `BOARDED`, `ALIGHTED`, `NO_SHOW`, `EXCEPTION` with deterministic out-of-order `device_ts` reconciliation and `audit_logs` trail)
- `GET /ws/v1/trips/live` (`Upgrade: websocket` — authenticated role-scoped live trip updates enforcing REST RBAC & live consent checks)
- `PUT /api/v1/parent/notification-preferences` & `POST /api/v1/parent/notifications/:deliveryId/ack` (`PARENT` — quiet hours, FCM/APNs push tokens, and push ACK cancelling SMS fallback)

## Geospatial Engine & Journey State Machine Worker (Step 5)

Start the Journey State Machine worker locally:

```bash
pnpm journey:worker:dev
```

## Edge Telemetry Ingestion & Redis Streams Load Testing (Step 4)

Start the MQTT + TCP edge ingestion service locally:

```bash
pnpm telemetry:ingest:dev
```

Run the multi-bus synthetic load test (48 buses across 4 schools sending authenticated & AES-256-GCM encrypted telemetry every 5–10 seconds over MQTT + TCP into Redis Streams `XREADGROUP` + `XACK`):

```bash
pnpm telemetry:load-test
# Or quick smoke load test:
pnpm telemetry:load-test:quick
```

## API Gateway, Auth & Privacy-Scoped RBAC (Step 3)

Start the Fastify API Gateway locally:

```bash
pnpm api:dev
```

Key endpoints:

- `POST /oauth/token` (`grant_type: "password"` | `"refresh_token"`) & `POST /oauth/revoke`
- `GET /api/v1/parent/children/trips` & `GET /api/v1/parent/children/:studentId/eta` (`PARENT` — consented children relative ETA & assigned stop only)
- `GET /api/v1/driver/hud` (`DRIVER` — own assigned vehicle & next-stop HUD names/counts only)
- `GET /api/v1/attendant/trips/:tripId/roster` & `POST /api/v1/attendant/trips/:tripId/boarding-events` (`ATTENDANT` — assigned active/scheduled trip roster & idempotent boarding)
- `GET /api/v1/admin/fleet`, `GET /api/v1/admin/roster`, `GET /api/v1/admin/audit-logs`, `POST /api/v1/admin/consents` (`SCHOOL_ADMIN`)
- `GET /api/v1/platform/metrics` (`PLATFORM_ADMIN` — aggregated metrics only; blocked from raw minor PII endpoints)

## Database Migrations, RLS & Retention (Step 2)

1. **Apply migrations** (after `pnpm infra:up`):

   ```bash
   pnpm db:migrate
   ```

2. **Run PostgreSQL RLS & retention integration tests**:

   ```bash
   pnpm test:db
   ```

   Set `REQUIRE_DB_TESTS=true` in CI so the suite fails if Postgres is unreachable.

3. **Run the 30-day retention & purge job**:

   ```bash
   pnpm retention:dry-run
   pnpm retention:run
   ```

4. **Run data-subject anonymization**:

   ```bash
   pnpm privacy:anonymize -- --school-id <uuid> --subject-type STUDENT --subject-id <uuid> --actor-id <uuid> --reason "Guardian deletion request"
   ```

## Common Scripts

| Script                              | Description                                                 |
| ----------------------------------- | ----------------------------------------------------------- |
| `pnpm lint`                         | Run ESLint across all packages, tools, and tests            |
| `pnpm format:check`                 | Check Prettier formatting                                   |
| `pnpm typecheck`                    | Run strict TypeScript typechecking via Turborepo            |
| `pnpm build`                        | Build ESM + `.d.ts` outputs for all workspace packages      |
| `pnpm test`                         | Run unit tests across all workspace packages                |
| `pnpm test:integration`             | Run cross-package integration tests                         |
| `pnpm verify`                       | Run lint + format:check + typecheck + build + all tests     |
| `pnpm healthcheck`                  | Validate `.env` and probe Postgres+PostGIS, Redis, and MQTT |
| `pnpm infra:up` / `pnpm infra:down` | Start / stop Docker Compose services                        |
