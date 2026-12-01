# Convox Messenger round-robin completion checklist

The requirements source is the workspace [Messenger round-robin plan](../../../docs/plans/facebook-messenger-round-robin.md). Keep that plan authoritative; this file tracks implementation, verification, blockers, and local commits.

## Slice 1 — Baseline, execution checklist, and frontend checkout

- [x] Read workspace guidance and the complete implementation plan.
- [x] Confirm the backend branch, origin, and working tree; preserve the pre-existing `.env.example` changes.
- [x] Verify the frontend GitHub repository metadata. It exists, is public, has default branch `main`, size zero, and no branches.
- [x] Initialize the empty local `convox_fe/` checkout on `main` and configure its `origin`.
- [x] Create this plan-derived checklist with one section per requested slice.

**Status:** Complete. **Verification:** read-only Git status/remotes; GitHub repository metadata and branch lookup; no code tests apply. Git CLI could not resolve `github.com`; no network clone or push was attempted. The pre-existing backend `.env.example` entries were reviewed and included with Slice 3. **Blockers:** upstream frontend is empty; local Git network access is unavailable. **Implementation commits:** frontend `630bd8f`; backend `90e00a0`.

## Slice 2 — Backend API contracts and frontend shell

- [x] Publish typed OpenAPI contracts for auth, conversations, messages, Pages, agents, assignment outcomes, and stable errors while preserving existing `/api/v1` clients.
- [ ] Enforce and verify the same Page membership, assignee, and supervisor authorization rules across list, search, counts, detail, history, sends, status, and realtime paths. Search and total counts are available on the Postgres conversation list used by the Inbox; broader role-by-role authorization acceptance remains open.
- [x] Build the React/TypeScript/Vite/pnpm shell against mocked typed contracts, with routing, API client, Query cache, UI state, and Socket.IO client.
- [x] Apply the supplied palette to light and dark themes; honor system preference, persist selection, and prevent a flash of the wrong theme.
- [x] Implement the responsive collapsible sidebar, role-aware destinations, keyboard access, accessible icon labels/tooltips, and mobile drawer.
- [x] Verify focus visibility, text contrast, theme persistence, sidebar persistence, and both viewport modes. Sonner is configured with the active theme and rich colors; no shell flow currently emits a toast for a visual toast-state check.

**Status:** Foundation complete; broad role-by-role authorization verification remains open. The conversation API now exposes Postgres-backed search/count and history endpoints, consumed by the Inbox. **Tests/results:** backend typecheck, lint, unit tests (4 suites / 18 tests), build, and OpenAPI generation passed. `db:deploy` passed on isolated PostgreSQL; integration tests passed (9 tests) and E2E passed (4 tests) against isolated PostgreSQL/Redis, then the Compose project and volumes were removed. Frontend typecheck, lint, and production build passed. Browser acceptance verified role-aware navigation, saved light/dark choice, saved desktop sidebar collapse, keyboard skip link/focus ring, and the mobile drawer opening and Escape-to-close at 390×844. Contrast calculations passed for primary text, muted text, buttons, status colors, and focus ring; light muted gray was darkened slightly to `#707070` (4.63:1 against `#FFF5F5`). **External blockers:** no Meta credentials are required for this slice. **Implementation commits:** frontend `5b58061`, `5710e12`; backend `2f34baf`.

## Slice 3 — First-launch setup, generated credentials, username sign-in, and required onboarding

- [x] Add a closed-by-default `/seed` flow requiring a configured high-entropy token; rate-limit attempts and do not expose the token in URLs, responses, or logs.
- [x] Lock a singleton setup record and atomically check existing Super Admins and completion state, create the first account, audit it, and persist completion; keep setup closed across restart, token change, deactivation, and account removal.
- [x] Add case-insensitive unique usernames while retaining email sign-in during migration; support the first account before profile email/name exists.
- [x] Generate a cryptographically random 16-character alphanumeric password for authorized account creation; hash it, disclose it once with `Cache-Control: no-store`, and never persist or log plaintext.
- [x] Require first-login onboarding for all roles: full name, unique valid email, current password, and a different new password with the stated complexity rules and confirmation.
- [x] Persist first and last names separately, backfill existing full names deterministically, and retain `fullName` as a compatibility field in API responses.
- [x] Restrict pending accounts to onboarding, linking, and sign-out across HTTP, refresh, and realtime; atomically complete onboarding, replace the password, revoke limited sessions, and issue a full session.
- [x] Show one-time credentials only in a temporary success dialog with a single-action copy button; reload/close must discard them and ordinary account reads must omit passwords.
- [x] Verify wrong/missing tokens, concurrent first setup requests, inactive pre-existing Super Admins, direct API calls, stale forms, password rules, every role, and pending-session restrictions.

**Status:** Complete. The split-name persistence is a follow-up to this slice and is included with the Slice 6 implementation commit. **Tests/results:** Backend typecheck, lint, unit tests (4 suites / 18 tests), build, and OpenAPI generation passed. Against isolated PostgreSQL and Redis: `db:deploy`, integration tests (9), and E2E suites (2 suites / 7 tests) passed, covering setup locking, token failures, generated credentials, username/email login, onboarding validation, session invalidation, and pending HTTP/socket restrictions. Frontend typecheck, lint, and production build passed. Browser acceptance verified `/seed`, sign-in/onboarding at desktop and 390×844, a team-created agent's one-time credentials dialog and dismissal, plus logo-click expansion and the dedicated collapse button appearing only while expanded. **External blockers:** no Slice 3 blockers; live Meta configuration is required for Slice 4 verification. **Implementation commits:** frontend `8f08fe3`; backend `6513056`.

## Slice 4 — Facebook account linking and linked-account sign-in

- [x] Bind linking to the signed-in account, including a limited onboarding session; validate expiring single-use OAuth state and exchange/inspect tokens server-side.
- [x] Store a unique Meta app/user identity pair; reject replayed callbacks and identities linked to another account; keep link and sign-in callback intents separate.
- [x] Allow linking during and after onboarding for Super Admin, Admin, and Agent; never use email matching or public callback provisioning to link or create accounts.
- [x] Add Facebook sign-in only for existing active linked accounts with completed onboarding; return the same failure for unlinked, disabled, and onboarding-pending accounts.
- [x] Keep Page connection permissions in the administrator flow and retain password sign-in when Facebook is unavailable or unlinked. The identity flow requests only `public_profile` without a Business configuration; Business permissions remain controlled by the Meta configuration and require live review.
- [x] Verify callback expiry/replay, identity collision, unlinking, token app/user/validity checks, and one-time ticket redemption with mocked provider responses.
- [ ] Verify the deployed Meta Login for Business configuration and token exchange with a real test app/account before rollout.

**Status:** Implementation complete; live Meta rollout verification remains open. **Tests/results:** Backend typecheck, lint, build, OpenAPI generation, Prisma validation, and unit tests (5 suites / 27 tests) passed. Against isolated PostgreSQL and Redis, `db:deploy` passed, integration tests passed (9), and E2E suites passed (3 suites / 13 tests), including all three roles, pending-session linking, state expiry/replay, identity collisions, token app/user/validity checks, indistinguishable login failures, no email matching/provisioning, one-time session tickets, and unlinking. Frontend typecheck, lint, and production build passed. Browser acceptance verified the sign-in screen and a signed-in Agent's Account & Linking page; Link Facebook opened the OAuth popup and showed the generic fallback when the synthetic Meta app ID was rejected. No Facebook credentials were entered. **External blockers:** No real Meta app credentials, Login for Business configuration, or test account are available, so live provider exchange and the deployed permission configuration remain unverified. **Implementation commits:** frontend `0276bf6`; backend `a3f5649`.

## Slice 5 — Super Admin Page configuration, Page credentials, import dates, and agent memberships

- [x] Add Super Admin-only Page settings and API for immutable Meta Page ID, name, category, write-only token, connection health, and last sync; keep the token out of reads and audit metadata.
- [x] Encrypt Page tokens with a server-only key and persist them behind an opaque credential reference; verify Page identity, app permissions (including `pages_show_list` for subscription reads), and webhook subscription before activation using mocked Graph responses.
- [ ] Connect the credential reference to a deployment-managed secret manager. Current local storage uses AES-GCM ciphertext in PostgreSQL with `PAGE_CREDENTIAL_ENCRYPTION_KEY`; no external secret-manager integration is configured.
- [x] Add per-Page inclusive conversation start date and IANA time zone (default `Asia/Manila`), storing the resolved UTC cutoff. The date input maximum is today in the selected Page time zone, and create/update APIs reject future dates.
- [x] Hide pre-cutoff conversations, counts, details, message history, status/assignment operations, and analytics; ignore pre-cutoff webhook messages while preserving old records. Verify that a fresh customer reply can surface a dormant thread with only in-scope history.
- [x] Require explicit confirmation and audit the backward cutoff move; record `backfillPending` for the later importer.
- [ ] Cancel routing deadlines based solely on excluded messages when a cutoff moves forward; timeout ownership and deadlines are implemented in Slice 7.
- [x] Keep the cutoff stable during an active import so every batch uses the same cutoff snapshot; Page cutoff changes are rejected while a sync is queued or running.
- [x] Add an administrator Page-membership checklist with search, checkboxes, select-visible, clear, multiple, and empty states; keep Page creation/configuration Super Admin-only.
- [ ] Verify membership all/multiple/empty selections through the API and across roles, plus mobile-width and keyboard operation.
- [x] Verify Page-settings role gates, token secrecy, two Pages with separate cutoffs, inclusive local-midnight behavior, stale-message rejection, forward visibility, and dormant-thread recovery.
- [x] Reject future dates on both create and update. Browser verification confirmed the input `max` equals `2026-11-27` today in `Asia/Manila`.
- [x] Verify cutoff changes racing live sync; the E2E test confirms an active Page sync blocks cutoff edits.
- [ ] Run a real Graph connection check against a test Page.

**Status:** Core configuration, cutoff, membership UI, and the active-sync cutoff guard are implemented; managed-vault wiring, live Meta, timeout integration, and broader membership acceptance remain open. **Tests/results:** Backend typecheck, lint, unit tests (8 suites / 40 tests), build, OpenAPI generation, Prisma validation, and migration deployment passed. The Meta connection-checker follow-up test passed (1 suite / 6 tests) after adding the documented `pages_show_list` requirement for Page subscription reads. Against isolated PostgreSQL/Redis, integration tests passed (9 tests) and E2E passed (4 suites / 15 tests), including future-date rejection for create and update, role restrictions, token redaction, mocked connection health, two Page cutoffs, exact local-midnight inclusion, stale-event rejection, forward hiding, dormant-thread history scoping, and active-sync cutoff protection. Frontend typecheck, lint, and production build passed. Browser verification confirmed the date input maximum is today in the selected Page time zone and the Team & Routing membership controls render for a Super Admin. An initial E2E run shared Redis with the development server and an existing synthetic browser Super Admin; the final run used a fresh isolated database and Redis database and passed. **External blockers:** Live Meta credentials/test Page and a deployment-managed secret-manager service are unavailable; current official Meta docs show v27.0, so verify the pinned v26.0 permission/response behavior with a test Page. **Implementation commits:** frontend `80552d9`; backend `fedba35`, follow-ups `5e36ecb` and `dd11b01` (active-sync cutoff guard).

## Slice 6 — Webhook ingestion, historical import, reconciliation, and PostgreSQL inbox/history

- [x] Store in-scope webhook events and imported/reconciled history in one PostgreSQL timeline with Page-scoped contacts, provider message IDs, and stable timestamps.
- [x] Keep raw-body signature verification; persist supported webhook receipts before enqueue/acknowledgement; deduplicate webhook retries and import overlap by provider IDs.
- [x] Add bounded per-Page backfill and reconciliation with cursor checkpoints, rate-limit cooldown, retry/recovery, failed-run review/replay, and redacted diagnostics.
- [x] Apply each Page cutoff before persistence or routing; historical imports add resolved history without assignments, and reconciliation sends missed post-cutover messages through normal routing.
- [x] Enrich contacts from available Page participants and preserve sender type and Page scope for customer and Page replies.
- [x] Serve Inbox listing, search, totals, assignment state, and history pagination from PostgreSQL; opening or paging a thread does not fetch Graph history.
- [ ] Serve Dashboard, Page Telemetry, and Agent Handoffs metrics from PostgreSQL event history (tracked in Slice 9).
- [x] Verify synthetic duplicate receipts, import/webhook idempotency, cutoff boundaries, passive history without assignment/cursor movement, lease loss, and stale receipt recovery; review/replay is permission-gated and audited; E2E covers active-sync cutoff protection.
- [ ] Verify real Graph pagination/ID behavior, external Page replies, delayed/out-of-order events, and Graph outage/rate-limit recovery with test Pages.

**Status:** Implementation complete for webhook receipts, Page history sync/reconciliation, API review/replay, split user-name persistence, and the Postgres-backed Inbox. **Tests/results:** backend typecheck, lint, unit tests (14 suites / 83 tests), build, Prisma validation, and OpenAPI generation passed. The migration deployed to isolated PostgreSQL; integration tests passed (1 suite / 15 tests), and E2E passed (4 suites / 15 tests) on isolated PostgreSQL/Redis. Frontend typecheck, lint, and production build passed. Browser acceptance covered desktop/mobile Inbox sizing, sidebar account popup and account linking, logo-based expansion, collapse toggle, matching hover/focus hints and shortcut, redundant navbar name removal, and the conversation-date maximum. **External blockers:** a real Meta test Page and deployed configuration are unavailable; no real Graph history or rate-limit behavior was observed. Dashboard/report metrics remain in Slice 9. **Implementation commits:** frontend `75f22d1`; backend `dd11b01`.

## Slice 7 — Page-scoped round robin, membership revocation, and configurable timeout handoffs

- [x] Preserve one active conversation per Page/contact, independent Page cursors, atomic assignment history, deterministic locks, and cursor movement only on successful automatic assignment.
- [x] Require enabled Page membership, active/accepting status, fresh online presence, and capacity; enforce global and Page-specific workload limits under concurrency.
- [x] Reuse eligibility for initial assignment, backlog recovery, reopen, and timeout handoff; keep work unassigned and supervisor-visible when no agent qualifies.
- [x] Requeue open work on membership removal or account disablement and immediately revoke the former assignee's access.
- [x] Add a configurable unanswered timeout defaulting to 24 hours (allow 168 hours), durable per-conversation deadlines, restart-safe worker retries, and one replacement assignment at the saved deadline.
- [x] Preserve the original deadline across later inbound messages and keep manual transfer as a separately audited action; eligible replies and access changes cancel or replace deadlines transactionally.
- [x] Verify concurrent arrivals, independent Page cursors, membership exclusions, capacity limits, no replacement and later retry, repeated handoff idempotency, deadline preservation, reply/send races, and API/socket access loss.
- [ ] Exercise timeout recovery across an actual process restart and reconfiguration while a deadline is pending in staging.

**Status:** Implementation complete; local acceptance passed. **Tests/results:** backend typecheck, lint, unit tests (20 suites / 109 tests), build, Prisma validation, OpenAPI generation, isolated migration deployment (10 migrations), PostgreSQL integration (1 suite / 17 tests), and E2E (6 suites / 24 tests) passed. Tests cover simultaneous arrivals and cursor isolation, no eligible candidate, reopen, freshness and both capacity ceilings, Page membership requeue/revocation, default and 168-hour configuration bounds, saved deadlines across late inbound messages, one handoff, no-replacement retry, and socket/API denial after access loss. The repeatable worker is durable, but a process restart with a due deadline has not been run. **External blockers:** staging restart/roll-forward behavior and live Meta remain open. **Implementation commits:** backend `2cc1a4a79d15c1547e8f18eed8a2f6f670c27242`; frontend assigned-Page checklist is in shared Slice 7/8 commit `44df0de3f4b660eb87631bc113806bc6a5fbb97c`.

## Slice 8 — Reliable replies, realtime updates, and immediate access revocation

- [x] Separate Meta sends from database transactions using durable, idempotent send attempts and reconciliation of unknown outcomes; never silently resend an ambiguous send.
- [x] Expose server-derived reply eligibility, enforce the standard reply window independently from assignment timeout, and dispatch only while the sender still owns the conversation.
- [x] Persist read state and server-derived needs-reply state; add inbox unread/needs-reply filters and waiting-time display where supported.
- [x] Publish assignment, message, status, and presence events through a durable outbox and cross-instance delivery; authorize audiences at delivery and evict former owners after transfer.
- [x] Refresh the session on browser reload, refresh inbox state on reconnect, use bounded polling when sockets are unavailable, and clear user-scoped data on sign-out or access loss.
- [x] Verify duplicate request IDs, unknown outcomes without resend, expired reply windows, pending-send expiry, cross-instance delivery, stored-message uniqueness, and former-owner HTTP/socket denial.
- [ ] Verify the approved Human Agent window and reconnect/queue-recovery browser flows against staging.

**Status:** Implementation complete; local acceptance passed. **Tests/results:** backend checks listed under Slice 7 passed; frontend typecheck, lint, and production build passed. PostgreSQL E2E tests verify duplicate request IDs create one attempt, sends outside the standard 24-hour window are blocked server-side, a pending send fails if the window expires before dispatch, ambiguous outcomes remain `UNKNOWN` without automatic retry, and former owners lose API/socket access after a transfer. Cross-instance outbox E2E passed (1/1). Browser acceptance used a signed-in agent backed by isolated PostgreSQL and a mocked Messenger client: session and draft survived a full reload, the composer showed “Replying as Convox Browser Acceptance Page,” and the sent reply appeared once in the stored thread. **External blockers:** Meta Human Agent policy and two-instance staging/reconnect checks remain open. **Implementation commits:** backend `74616597e37f2455d0b76d3f889c5af2fdbcd9f6`; frontend shared Slice 7/8 commit `44df0de3f4b660eb87631bc113806bc6a5fbb97c`.

## Slice 9 — Dashboard, Page Telemetry, and filtered Agent Handoffs report

- [x] Provide role-protected Dashboard, Page Telemetry, and Agent Handoffs screens and APIs; deny agent report access at the API.
- [x] Match Page-scoped metrics, inclusive local dates, response ranges, verified human reply sources, live queue, and workload; keep live queue independent from the selected period.
- [x] Include unassigned work, Page health, and Page-level totals; unknown external senders appear only in Page totals unless attribution is verified.
- [x] Preserve reply history across transfers; count each timeout once against its original agent with the original threshold, excluding manual transfers and work still awaiting replacement.
- [x] Make the Timeout handoffs card open the matching filtered report; verify report dates, time zones, 9 PM business-day boundary, and totals with synthetic fixtures.

**Status:** Implementation complete; isolated PostgreSQL and browser acceptance passed. **Tests/results:** backend typecheck, lint, build, OpenAPI generation, Prisma validation, and unit tests (23 suites / 120 tests) passed; analytics integration passed against isolated PostgreSQL (1 suite / 3 tests). Frontend typecheck, lint, and production build passed; report pages were emitted as lazy chunks. Browser acceptance with synthetic data showed the Dashboard totals and independent live queue, the Timeout handoffs link’s active date/time-zone filters and matching one-handoff total, Page Telemetry’s 1-day default and 9 PM option, Page health/history and response samples, plus an Alice-to-Bob timeout handoff with its saved 24-hour threshold. **External blockers:** production Messenger echo source attribution is not yet populated by webhook ingestion, so unverified Page sends remain unknown; representative legacy parity and live Meta/staging checks remain open. **Implementation commits:** backend `5329494b68d9dc31f819d34a949f3e1ef6c07e17`; frontend `c065b220c50d7f41cc69f3069ffa9911597663b2`.

## Slice 10 — Web acceptance and staging verification

- [x] Verify Inbox browser flows for authenticated agents and supervisors: Page/status/needs-reply filters, history paging, one displayed reply, resolve, transfer, former-agent access loss, and server-derived reply-window blocking. Backend PostgreSQL E2E covers inbound assignment, socket authorization, reconnect/queue snapshot, and pending-send recovery after app restart for two agents and one supervisor.
- [x] Verify the matching expand/collapse sidebar hover hints and shortcut, mobile navigation drawer and Escape focus return, theme persistence, and Inbox loading, empty, and retryable error states. Earlier Slice 6 acceptance covered responsive Inbox sizing and keyboard navigation.
- [x] Run backend typecheck, lint, unit, integration, E2E, and build checks; run frontend typecheck, lint, build, and Playwright browser scenarios.
- [x] Use an isolated PostgreSQL/Redis stack and synthetic data for migration deployment, checkpoint/cooldown/credential-rotation recovery, assignment, send, transfer, access revocation, and restart recovery. No production customer data was used.
- [ ] Verify two independent test Pages, Meta permissions/webhooks, token rotation, queue restart/retry, checkpoint recovery, Graph rate limits, and cross-instance event delivery.
- [ ] Record staging observations and queue-health thresholds; do not claim pilot/production readiness without live verification.

**Status:** Local acceptance complete; staging and live-provider verification remain open. **Tests/results:** backend typecheck, lint, build, OpenAPI/Prisma validation, and unit tests (24 suites / 123 tests) passed; isolated PostgreSQL integration tests passed (2 suites / 20 tests), E2E passed (7 suites / 25 tests), and all ten committed migrations deployed. Frontend typecheck, lint, and production build passed; Playwright passed (8 tests) using synthetic API responses, including session refresh, agent filters/Page selection/history/reply/resolve, supervisor transfer/access loss, expired-window blocking, the collapse/expand hover hints, mobile drawer focus return, and loading/empty/error recovery. Earlier local browser acceptance used a PostgreSQL-backed signed-in agent session and mocked Messenger sends. The frontend build reports its main chunk at 502.89 kB, slightly above Vite's 500 kB warning threshold. **External blockers:** no staging services, two Meta test Pages, live Graph permissions/webhooks, or deployment/rollback access are available in this workspace; staging queue-health thresholds and real rate-limit behavior remain unmeasured. **Implementation commits:** backend `329f5e858c602ac87a17b3ce67260ab3422a563b`; frontend `b5f9a473abfe986ee845919c06c7ee20089b2654`.

## Slice 11 — Follow-up parity work

- [x] Add outbound media after the text send pipeline stabilizes; enforce 25 MB, allowlisted MIME/extension/signature matching, safe filenames, multipart part limits, ownership, audit, idempotency, and reply-window rules. Support JPEG, PNG, GIF, MP4, and MP3; PDF and office-document uploads remain disabled.
- [x] Add Page-scoped quick replies, password recovery, and an administrator audit viewer.
- [x] Audit session and message-send outcomes with actor/resource IDs; existing assignment and Page-configuration audits remain in place. Redact credentials, file bytes, and message bodies from ordinary audit metadata.
- [x] Keep bulk account import deferred until permission, validation, and audit behavior are specified.
- [x] Verify supported attachments, duplicate and uncertain sends, recovery request/reset controls, audit permissions, Page scope, and sensitive-data redaction.

**Status:** Local acceptance complete; live email and Meta delivery remain unverified. **Tests/results:** backend typecheck, lint, build, OpenAPI generation, Prisma validation and deployment (12 migrations, no pending changes), unit tests (30 suites / 162 tests), isolated PostgreSQL integration tests (2 suites / 20 tests), and isolated PostgreSQL/Redis E2E tests (7 suites / 26 tests) passed. E2E used a database-backed signed-in agent session and mocked Messenger sends to verify media persistence, one stored message for duplicate requests, uncertain status without resend, attachment-byte cleanup, Admin audit access, and agent audit denial. Frontend typecheck, lint, and production build passed; browser tests passed (12/12), including Page-scoped quick-reply management and insertion, neutral recovery request/reset flows, and both sidebar hover hints with `Ctrl+Shift+S`. The main frontend chunk is 511.00 kB, above Vite's 500 kB warning threshold. **External blockers:** Resend delivery needs `RESEND_API_KEY`, `PASSWORD_RECOVERY_FROM`, and `PUBLIC_APP_URL`; real email delivery, live Meta media delivery, and staging verification remain open. **Implementation commits:** backend `695c7fd4756bead782f591f87058d43981c0c844`; frontend `85e87bb77dbdbc1173d8c6332e90382e35f5dade`.

## Slice 12 — Post-web React Native/Expo app, APK releases, and Super Admin update policy

- [ ] Start only after Slice 10 web acceptance; build Android-first React Native/Expo app with Convox sign-in, onboarding, and conversation access rules.
- [ ] Add Super Admin release drafts for S3 or external APK delivery; verify package, signature, version/build, size, and SHA-256 before publish; keep artifacts outside Git.
- [ ] Add signed-in release information/download page, reusable install links, audit events, and release-specific metadata.
- [ ] Add a public pre-login update-policy endpoint scoped by platform/channel; force update only to a verified available build and keep rollback controls.
- [ ] Implement optional and blocking update prompts using native build numbers; recheck on launch, resume, and reconnect; a failed check must not invent a forced state.
- [ ] Use compatible Expo OTA channels/runtime policy; native changes require a signed EAS build; OTA updates never force a native update.
- [ ] Verify upload/link failures, mismatched APKs, expired links, inaccessible external delivery, unavailable forced builds, installation over prior signed build, rollback, and OTA compatibility on physical devices.

**Status:** Not started. **Tests/results:** pending. **External blockers:** S3 or approved external hosting, EAS signing/build access, and physical Android devices. **Implementation commits:** pending.

## Cross-slice rollout gates

- [ ] Staging: prove two independent synthetic test Pages; validate migrations/workers/frontend deploy and rollback; validate Meta permissions and webhook subscriptions.
- [ ] Pilot: use a named supervisor, record any cutover watermark, compare read-only when the legacy inbox is active, pause routing/sends on rollback, and inspect unresolved send attempts before switching back.
- [ ] Expand only after reviewing queue health, routing distribution, duplicate rates, and supervisor feedback; any legacy data migration requires a synthetic dry run first.
- [ ] Defer SaaS tenancy, subscriptions, and billing.

**Cross-slice status:** Not started. **Tests/results:** baseline backend checks are documented in the source plan; this checklist records only verification performed during implementation. **External blockers:** staging and live Meta access are currently unavailable from this workspace.
