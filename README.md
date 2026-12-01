# Convox Backend

NestJS API for Convox customer messaging, assignments, and Messenger integration.

## Requirements

- Node.js 22+
- pnpm 11+
- Docker Compose (PostgreSQL and Redis)

## Local development

```bash
cp .env.example .env
docker compose up -d postgres redis
pnpm install
pnpm db:generate
pnpm db:deploy
pnpm start:dev
```

The API listens on `http://localhost:4000`. Swagger is at `/api/docs` and readiness is at `/api/health/ready`.

Set unique development values for `JWT_ACCESS_SECRET` and `REFRESH_TOKEN_PEPPER` before starting. Do not use the sample values in production. `DATABASE_URL` is used by Prisma CLI commands; the application also supports the individual `DB_*` settings when `DATABASE_URL` is not set.

Password recovery uses Resend. Set `RESEND_API_KEY`, `PASSWORD_RECOVERY_FROM`, and `PUBLIC_APP_URL` to deliver reset links; the API returns the same neutral confirmation when these settings are missing. Use an HTTPS public URL outside local development.

## Database workflow

```bash
pnpm db:generate
pnpm db:migrate       # create/apply a local development migration
pnpm db:deploy        # apply committed migrations in deployed environments
pnpm db:seed          # requires seed credentials in .env
```

The initial migration includes the partial unique index that prevents more than one active conversation for a Page/contact pair.

## Checks

```bash
pnpm typecheck
pnpm lint
pnpm exec jest --runInBand
DATABASE_URL=postgresql://postgres:postgres@localhost:5432/convox_db?schema=public pnpm test:integration
DATABASE_URL=postgresql://postgres:postgres@localhost:5432/convox_db?schema=public pnpm test:e2e
pnpm build
```

Integration and E2E checks require the local PostgreSQL and Redis services. If their default host ports are occupied, launch Compose with alternate ports and set matching `DATABASE_URL` and `REDIS_URL` values for the test commands. E2E uses fake Meta credentials and mocks the Graph API request.

## PostgreSQL-backed browser acceptance

This opt-in acceptance runs the real frontend against a Nest test app, isolated PostgreSQL, and isolated Redis. The test app sends only through an in-memory Messenger mock. Use a dedicated local database whose name contains `test`, `e2e`, `roundrobin`, or `slice8`, plus a non-default Redis port and database index `1` or higher. The fixture rejects non-loopback services.

Apply migrations to that isolated database, then start the fixture from this checkout:

```bash
DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:55439/convox_slice8_test?schema=public \
REDIS_URL=redis://127.0.0.1:56379/15 NODE_ENV=test pnpm test:browser:fixture
```

In another terminal, run from `convox_fe/`:

```bash
PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/usr/bin/chromium pnpm test:e2e:postgres
```

The browser test signs in with a synthetic Agent, opens its assigned conversation, reloads a saved draft, sends a reply, and confirms one outbound row in PostgreSQL and one call to the fake Messenger. The fixture exposes diagnostics on loopback port `4011` and removes its synthetic records on shutdown; press Ctrl+C after the test finishes. It does not need Meta credentials or use the values from `.env`.

## API surface

The versioned REST API is under `/api/v1`:

- Auth: `/auth/login`, `/auth/refresh`, `/auth/logout`, `/auth/me`, `/auth/password-recovery`
- Users/agents: `/users/admins`, `/agents`
- Pages/membership/quick replies: `/pages`, `/pages/:pageId/agents`, `/pages/:pageId/quick-replies`
- Conversations/messages/assignment: `/conversations`, including multipart media replies at `/conversations/:id/media`
- Analytics: `/analytics/overview`, `/analytics/agents`
- Audit history: `/audit-logs` (Admin/Super Admin only)

The multipart media reply accepts JPEG (`.jpg`/`.jpeg`), PNG, GIF, MP4, and MP3 files up to 25 MB. Text and attachments are sent as separate messages. PDF and office document uploads are currently disabled.
- Meta callback: `/webhooks/meta`

Socket.IO clients connect to `/realtime` with an access token in the handshake `auth.token`. Room access is server-authorized against the current user and assignment.

## API contract

The HTTP response DTOs are published in Swagger at `/api/docs`. Regenerate the checked-in OpenAPI snapshot after changing a request or response contract:

```bash
pnpm openapi:generate
```

This writes `docs/api/openapi.json` without connecting to PostgreSQL, Redis, or Meta. The HTTP E2E suite also checks key live Swagger response schemas against the published contract.

## Temporary development Facebook Page

`META_PAGE_ID` and `META_PAGE_ACCESS_TOKEN` provide a local development/test fallback for one Page. Production ignores this fallback and requires the Page-specific credential record. Page tokens are encrypted with AES-256-GCM before their ciphertext is stored in PostgreSQL; keep `PAGE_CREDENTIAL_ENCRYPTION_KEY` in backend deployment secrets, separately from the database. Meta credentials are read only through the infrastructure credential provider and must not be logged or returned by API endpoints.

Configure `META_APP_ID`, `META_APP_SECRET`, and `META_WEBHOOK_VERIFY_TOKEN` for webhook ingestion. The public webhook callback is `/api/v1/webhooks/meta`; configure Meta to send webhook requests there after making the service reachable.
