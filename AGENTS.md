# AGENTS.md

Instructions for AI agents working in this repository. One document, in the order a change travels: who may do it
(tenancy, permissions), how it is written (D1, ledger, numbers, approvals), the modules (die room, orders, press,
purchase and store, foundry, pack and dispatch, analytics), the platform and the portal, then the cross-cutting rules
(i18n, web bundle, testing, native, hardware). A rule here is a rule the code or a test enforces; where a test pins
it, the test is named. When code and this file disagree, fix the file in the same change.

## Project overview

ORRN (domain: orrn.in) is built as a sellable multi-company ERP SaaS for manufactured inventory operations: dies, bundles, stock, label printing, dispatches, packing lists, customers, permissions, auditability, web app, and native iOS/iPadOS/Android apps. This is like a collection of ERP modules that can be setup with different tenants based on their needs. The first plant is FourCubes (aluminium extrusion): the flow is order, press plan, die issue, press, ageing, pack, dispatch, packing list, with the stock ledger balancing at every step. The foundry and ageing modules came back to the hub (D31): the foundry is built (server, web and the phone); ageing has its contracts, its server (router, pack/dispatch/strip hooks, collector route, dev seed), its web screens and its phone station (see Ageing and the Native rules).

## Stack

- Package manager: Bun.
- Monorepo: Turborepo.
- Web: Vite + React + TanStack Router + TanStack Query + tRPC client.
- Native: Expo + React Native + expo-router.
- Shared UI: `@orrn/ui` Tamagui components, tokens, and Tamagui config for web and native.
- Server: `@orrn/server` tRPC package + thin Cloudflare Worker/Hono entrypoint.
- Auth: Better Auth with email/password and Expo support.
- Database: Cloudflare D1 / SQLite via Drizzle ORM.
- Infra: Alchemy.
- Printing: per-tenant LAN `orrn-spool` deployment; ORRN calls its HTTP API and receives signed webhooks.
- Pure rules (kg per 12 ft, drift, recovery, baki, capacity, close gates) live in `packages/domain`; routers are thin and the server computes every derived number. Clients never send them.

## Core commands

```bash
bun install
bun run dev
bun run dev:web
bun run dev:native
bun run dev:server
bun run check-types
bun run build
bun run db:generate
bun run db:push
bun run deploy
```

Gates and the per-worktree way of running them (ports, per-file server runs, e2e groups) are in "Testing rules" below and
in `docs/LOCAL_DEV.md`. Promotion to production is `docs/DEPLOY_PROMOTION.md`; agents never run it.

# 1. Tenancy and permissions

## Tenant isolation rules

- Every operational table must include `companyId` unless explicitly global/platform-only.
- Tenant APIs must never accept `companyId` from web/native inputs.
- `companyId` must be derived from authenticated server context.
- Every read, update, delete, export, search, count, sync pull, and join must be scoped by `companyId`.
- Prefer composite tenant indexes such as `(companyId, id)`, `(companyId, status)`, and `(companyId, serverSeq)`.
- Return generic `Not found` errors instead of revealing that a row exists in another tenant.
- Auth cookies are host-only `__Host-better-auth.*` cookies on the API host (security review 2026-11-04). Never set a
  cookie `Domain` or turn on `crossSubDomainCookies`: every `*.orrn.in` host, plant tunnels included, would receive
  every session. `lib/legacyCookies.ts` clears the old `__Secure-better-auth.*` ones and ends their sessions
  (`packages/server/test/auth-session-cookie.test.ts`).
- Do not sync or cache cross-tenant data in web or native clients.
- Every authenticated route (web + native) must enforce a session check and an
  active company membership check. Use the shared `requireCompanyMe` /
  `requirePlatformAdmin` guards on web and the `useMe()` gate on native; do
  not roll your own per-route session checks.
- Clear the React Query cache (`queryClient.clear()`) on sign-out, and drop
  all non-`auth.me` queries when the active `companyId` changes. The
  `TenantCacheGuard` on web (mounted once in `__root.tsx`) and its native
  equivalent handle this — do not delete them.
- Sign-out differs on purpose. Web (`shared/lib/sign-out-core.ts`): signing out while offline is refused (the
  session cookie is httpOnly, so only the server can end it, and the outbox with its lease stays until it
  has); the offline path only counts what would be lost (`warnLeaving`) and clears nothing. Native signs out
  locally even offline, because it wipes its own token. Do not "fix" one to match the other.
- A person can belong to several plants (companies). The active plant comes
  from the `x-orrn-company` request header, resolved in
  `packages/server/src/lib/tenantContext.ts`:
  - The header is honoured only when the user has a membership in that company
    and the company is active. Any other value makes every authenticated call
    fail with `403 FORBIDDEN` "You don't have access to that plant" — never a
    silent fallback to another plant.
  - Clients that get that error must clear their stored `x-orrn-company`
    value, refetch `auth.me` and let the user pick a plant again.
- After a plant switch (web) the server answers for the new plant while `auth.me` still carries the old plant's units.
  `PlantSwitcher` calls `expectPlant(newId)` (`shared/lib/plant-sync.ts`) before it leaves the page; `TenantFmtProvider`
  (keyed on the company id) and the portal's `PortalFmtProvider` render their content only when the units in hand
  belong to that plant, the loading state meanwhile, so no weight is read or typed under the old unit
  (`tenant-fmt.test.tsx`, `portal-fmt.test.tsx`). If `me` cannot be read again the page reloads.
  - Without the header, the active plant is the one last chosen with
    `company.switch({ companyId })`, else the newest membership.
  - `auth.me` returns `company` (the active plant) and `memberships:
    { companyId, name, role, setupPending }[]`; build the plant switcher and the plant picker from that.
  - A valid impersonation grant wins over `x-orrn-company`.
  - The header carries a choice, never authority: the server still derives
    `companyId` from the session + membership, and inputs still never carry
    `companyId`.

## Roles and client-side capability gating

- The canonical role-capability matrix lives in
  `packages/server/src/lib/permissions.ts` (`ACTIONS`, `ROLE_ACTIONS`, `can`,
  `canAny`, `APPROVER_ROLES`, `canApprove`). It is the single source of truth
  for server `actionProcedure(action)` guards and client `<Can>` / `useMe`
  hooks.
- Guard every new mutation with `actionProcedure(<plant action>)` (or `anyActionProcedure` when two actions
  both qualify) using the plant keys in `PLANT_ACTIONS`, not the legacy keys: `bundle.pack`, `bundle.void`,
  `stock.move`, `stock.count`, `dispatch.scan`, `dispatch.complete`, `cast.enter`, `cast.close`, `press.run`,
  `press.close`, `press.queue`, `die.reading`, `die.card`, `die.rerank`, `die.issue`, `die.maker`,
  `purchase.receipt`, `purchase.dcnote`, `store.txn`, `order.manage`, `order.plan`, `order.reallocate`,
  `order.price`, `invoice.link`, `packingList.combine`, `portal.manage`, `masters.draft`, `masters.publish`,
  `users.manage`, `export.accounts`, `reports.read`, `analytics.view`, `audit.read`, `support.request`,
  `qc.enter`, `ageing.view`, `ageing.enter`, `dispatch.return`. Every holder of a legacy key also holds its plant equivalent, so
  moving a guard to a plant key removes access from nobody (`packages/server/test/plant-roles.test.ts` pins
  this, and checks every plant action is a key of the matrix and has a procedure). One deliberate exception:
  `bundle.void` (and the legacy `bundle.transition`) is packer, supervisor, manager, admin (and owner); the floor
  `operator` was dropped from it (Q29, `plant-roles.test.ts`). `bundle.restore` leaves the packer out.
- The manager runs the floor (owner decision 2026-12-17): `stock.move` and `stock.count` are held by operator, packer,
  supervisor, office and manager (and owner), always the same holders. Admin does not hold them. A manager who asks to
  void a count's phantoms still cannot approve that request.
- Add new actions to that file (do not invent ad-hoc client-side booleans),
  then reuse them via `<Can do="…">` on web (`apps/web/src/shared/components/can.tsx`)
  and native (`apps/native/components/can.tsx`).
- Action buttons that mutate state must be wrapped in `<Can>` — never
  conditionally removed by hand. The server is still authoritative.
- Platform-admin-only links must be gated by `me.isPlatformAdmin`. Tenant
  users must never see `/platform/*` in their navigation.

## Impersonation

- The only way to impersonate a tenant is via the `x-orrn-impersonate-company`
  request header. The server honours it only when the caller is a platform
  admin **and** holds a valid row in `impersonation_grant` (not expired, not
  revoked). Never accept impersonation targets from the request body.
- Platform admins create grants via `platform.impersonationCreateGrant` (web
  console). The web client stores the target `companyId` in `sessionStorage`
  (with the grant's `expiresAt`; expired or corrupt values are dropped on read)
  and sends it as the header on every tRPC request. Revoke via
  `platform.impersonationRevokeGrant` when stopping impersonation.
- If the header is present but the grant is missing, expired, or revoked,
  authenticated tRPC calls return `403 Forbidden`. Clear sessionStorage and
  reload after revoke.
- Impersonation is **web-only** — native must not set the header. Native may
  show the banner if a session somehow includes impersonation metadata, but
  grant creation and tenant switching stay on web.
- `writeAudit` must always receive `ctx.impersonation` when impersonation is
  active so every audit row records `impersonatorId`. Do not call `writeAudit`
  with a synthetic context that drops it.
- Render the impersonation banner on every authenticated screen on both web
  and native. "Stop impersonating" revokes the grant, clears sessionStorage
  (web), and clears the React Query cache.

## User and role model

- Regular users can belong to several companies (plants), one membership per
  (user, company), each with its own role. See Tenant isolation for how the
  active plant is chosen.
- Platform admins are stored separately and are not normal tenant members.
- Company roles (13): `owner`, `admin` (plant admin), `manager`, `office`,
  `accountant`, `supervisor`, `packer`, `foundry`, `press`, `storekeeper`,
  `die_room`, `operator` (floor operator), `viewer`. The matrix follows the
  plant architecture digest §4.2; owner holds every tenant action.
- Approvals are in their own section below. Impersonation is above.

# 2. D1 limits and writes

## D1 writes (atomic multi-statement)

- Do **not** use `db.transaction()` on Cloudflare D1 — Drizzle emits SQL `BEGIN`, which D1 rejects.
- Perform reads with `db` first, then `atomicBatch()` from `@orrn/db/atomic` (re-exported as `@orrn/server/lib/atomic`) for writes that must succeed or fail together. `atomicBatchLast` returns the rows of the last statement (a SELECT).
- `nextCompanySeq()` runs outside the batch (a failed batch may leave a gap in sequence numbers; that is acceptable). The same holds for numbers from `nextDocNumber` / `allocateDocNumbers`. `docNumberInBatch` is the gap-free exception (work orders, `maint_wo`): it predicts the next number and returns a bump plus a guard to put in the document's own batch, so a failed batch takes no number; a stale prediction fails the batch (`isDocNumberStale`) and the caller reads again (work orders: at most 5 tries, then CONFLICT, never the raw D1 error).
- **At most 100 bound parameters per statement** (`D1_MAX_PARAMS` in `packages/db/src/chunk.ts`). `IN (...)` lists go through `mapInChunks` / `chunk` with `IN_LIST_CHUNK` (90); multi-row inserts use `rowsPerStatement(columnsPerRow)` or `pushChunkedInserts`. Never bind an id list into one statement; aggregate with GROUP BY instead. `packages/server/test/d1-limits.test.ts` exercises the limit.
- Name every bound column of a multi-row INSERT explicitly. Drizzle binds a JS default (`time_unconfirmed`, `source`, ...) for a column a row leaves out, which silently breaks the chunk arithmetic (seen at 7 dies in `pressRunInserts`).
- No transactions means every multi-row write needs a guard that makes a lost race fail the whole batch. The pattern: the guard lives in the statement's own WHERE (not only in a read before it), and the batch ends with an abort statement (`batchAbortUnless(...)`, or a module's own `dieRoomAbortUnless` / `foundryAbort` / `isStoreDrawAbort` / `isDieRoomAbort`) that violates a NOT NULL unless every statement landed. Catch the abort, re-read, and give the precise refusal (CONFLICT or BAD_REQUEST); `approval.decide` does the same through `explainApplyAbort`.
- In correlated subqueries name the outer table explicitly (`"sales_order_line"."company_id"`, `"press_plan"."id"`): a bare column in a single-table select binds to the INNER table. Never use `cast` unquoted in raw SQL (it is a keyword): interpolate `${cast}` or `sql.identifier("cast")`.
- Migrations are additive (`packages/db/src/migrations`, journal `meta/_journal.json`); a new one chains `prevId` off the previous snapshot and takes the next consecutive number (map in `docs/LOCAL_DEV.md`). Never edit a shipped migration. 0028 rebuilds `melt` and refuses to run if any melt row exists (D18): a local DB with melts must be reset.

### Worker performance rules

- **Worker startup (Cloudflare `[10021] Script startup exceeded CPU time limit`).** Everything the Worker
  entry imports statically evaluates at isolate startup, and that CPU is capped. Register every new
  top-level router lazily in `packages/server/src/routers/index.ts`:
  `key: lazy(() => import("./file").then((m) => m.fileRouter)),`. Never import a router module,
  `@orrn/auth` (the root), better-auth or `@anthropic-ai/sdk` statically from the entry path
  (`apps/server/src/*.ts`, `context.ts`, `packages/server/src/index.ts`, eager `lib/**`); use
  `const { x } = await import("...")` inside the handler. Code that enumerates
  `appRouter._def.procedures` calls `await loadAllRouters()` first; `createCaller` and the fetch adapter
  load what they call. A module-load side effect in a router (a registration) only runs when that router
  loads, so register it where it is read. Guard: `packages/server/test/router-lazy.test.ts`.
- Minimize Worker CPU and wall time.
- Paginate all lists, sync pulls, platform admin views, and audit views.
- Avoid full-table scans and N+1 query patterns.
- Do not generate PDFs/xlsx files in Workers; clients render exports from snapshots.
- Do not perform printer IO in Workers; delegate queueing and printer connectivity to orrn-spool.
- Keep webhook handlers O(1): verify signature, update one row, return.
- Large imports must be bounded by row/file limits and validated in manageable batches.

# 3. Ledger and locations

## Stock ledger and locations

- `stock_ledger` is append-only: never UPDATE or DELETE a row (a grep test in
  `packages/server/test/plant-ledger.test.ts` fails the build; only the dev-seed reset may delete).
  A correction is a new opposite-sign row with `reversal_of` = the row it cancels.
- Every stock-affecting submit writes its document rows, its ledger rows and an audit row in ONE
  `atomicBatch`. Use the builders in `packages/server/src/lib/ledger.ts` (`packRows`, `moveRows`,
  `voidRows`, `restoreRows`, `dispatchRows`, `openingRows`, `phantomVoidRows`). For existing bundles they are
  INSERT … SELECT statements that read location and weight at write time and land only if the
  bundle write beside them landed (the bundle carries this request's `server_seq`).
- Invariant (Review Focus 1): for every bundle, ledger balance = projection (available/reserved →
  +weight at `bundle.location_id`, dispatched/void → 0). Bundles from before the ledger have no rows
  and are skipped by every posting until `stock.openingBalance` takes them on.
- The only things that ever touch a ledger row are foreign-key actions: the company cascade
  (deleting a company deletes its rows) and `created_by` SET NULL (deleting a user blanks the actor).
  Code never UPDATEs or DELETEs one. `location_id` is `ON DELETE restrict`, so a location with ledger
  rows cannot be deleted (retire it instead).
- Locations: a location that holds stock (in-stock bundles or a non-zero ledger balance) cannot be
  retired or change `kind`. The check is part of the UPDATE itself (`locationIsEmpty`), not a read
  before it, and the other side is guarded too: `moveRows` only lands bundles while the target is
  still an active yard, and `createReceipt` inserts its `bundle_group` with `INSERT … SELECT` from the
  active yard, so a yard retired after the request read it makes the batch roll back (the bundle rows
  break their group foreign key). `stock.move` returns `moved` counted inside its own batch.
- Weights in the ledger are signed integer grams (`qty_g`). `location_id` NULL = place unknown
  (legacy); there is no location 0 and no default location. `createReceipt` requires a yard
  `locationId` once the company has an active yard location.

# 4. Document numbers

## Document numbers (doc series)

- Plant document numbers (bundle, cast, PL, lot, MRS/GRN, SO, press run, D/C note, count) come
  only from `nextDocNumber` / `allocateDocNumbers` / `docNumberInBatch` (`packages/server/src/lib/docNumber.ts`), backed by
  the `doc_series` counter per (company, doc_type, period). Never build a number client-side or
  with `nextCompanySeq` (that is the `serverSeq` sync cursor and the legacy `BG-` group code).
- Periods are computed on the company wall clock (`settings.timezone`, default `Asia/Kolkata`):
  `YYYY-MM` for bundle and cast (sequence resets each month), the Apr-Mar financial year
  (`2026-27`) for everything else. **Do not change `timezone` mid-period**: the period key would
  shift and a month/FY could be split or restarted.
- `settings.bundleNumbering` is `"plant"` (`26I4086`) or `"legacy"` (`BG-000001-B001`, default).
  A plant admin can switch only in a month with no bundles; platform staff (impersonating) any
  time. `settings.plSeries = { prefix, start }` sets the PL book prefix and the first number of
  each new FY (it does not renumber a series already started). Both are set via
  `company.updateSettings` (audited).
- `resolve.byCode` (signed in) resolves plant numbers, old month-only numbers (ambiguous across
  years), legacy cuids (`legacy_bundle_map`) and BG serials. The signed-out QR page
  (`resolve.publicBundle`) returns only `{ number, section }`; kg, pcs and status need a membership
  in that company. Numbers are sequential and there is no rate limit, so never add more public fields.
- **Shared legacy numbers (owner decision 2026-12-17, migration 0065).** A legacy bundle keeps the number
  printed on its label, so a live bundle and sold history (`bundle.historical = 1`) may share one. The unique
  index covers live bundles only; a number made in orrn is new to the whole plant (`lib/bundleNumbers.ts`).
  Never look a bundle up by `(company_id, serial)` and take the first row: use `resolveCode` (answers
  `ambiguous` with `choices`), `bundleBySerial` (refuses a shared number) or, for work only stock can take
  (yard move, count), `liveMatch`. `bundleCodes` gives the code that opens or adds one bundle (`code` on
  list and suggestion rows): send that, show `serial`. A label for such a bundle shows its number and its
  QR carries the old FCMS id. A sold bundle never goes on a dispatch, whichever way it is picked.
- Tests that depend on "now" must pin it with `setClockForTests` (`lib/clock.ts`); `createReceipt`
  reads that clock.

# 5. Approvals

## Approvals

- A submit that needs a second person opens an `approval` row (`lib/approval.ts`, in the same `atomicBatch` as the document) and is decided with `approval.decide`. One pending request per (company, kind, subject). The requester can never decide their own request (owner included); a decided request cannot be decided again.
- Kinds and who may decide them (`APPROVER_ROLES` in `lib/permissions.ts`, typed over every kind; `APPROVAL_KIND_MODULE` in `lib/moduleGate.ts` is typed the same way, so a new kind does not compile until both have it):

  | kind | approvers | what deciding does (`APPROVAL_APPLIERS`, `lib/approvalApply.ts`) |
  |---|---|---|
  | `dc_note` | owner, admin, manager | note status and the bori deduction posting; refused at write time when the bori would take an OK lot below what the foundry melted |
  | `cast_close` | owner, admin, manager, foundry | closes the cast, or re-opens it with the close-out cleared |
  | `die_rerank` | owner, admin, manager | applies the tier change (`die_tier_change`) |
  | `dispatch_overdraw` | owner, admin, manager | no applier, by design: `dispatch.complete` reads the status |
  | `dispatch_off_band` | owner, admin, manager | no applier, by design: subject = the dispatch item; `dispatch.complete` reads it (Q36, see Dispatch) |
  | `dispatch_late_entry` | owner, admin, manager | no applier, by design: subject = the dispatch; `dispatch.complete` with the same `occurredAt` reads it and names it in `late_entry_approval_id` (arch 52, see Dispatch) |
  | `phantom_void` | owner, admin, manager | voids a count's still-missing phantoms with reversal rows (one request per count) |
  | `die_owner_override` | owner, admin, manager | the approved row is the grant: `assertDieAllowed` reads it until `meta.closedAt` is set by `dieInstance.closeOwnerOverride`; approval stamps `meta.grantedAt`, a rejection writes nothing |
  | `order_reallocate` | owner, admin, manager | moves another customer's bundles (re-runs the owner gate at the decision) |
  | `press_time` | owner, supervisor, manager | clears `time_unconfirmed` on the run (tablet clock skewed more than 2 minutes) |
  | `press_reopen` | owner, admin, manager | reopens a logged run with reversal postings |
  | `press_late_entry` | owner, supervisor, manager | approved: the run's `late_entry_approval_id` names it and the close gate passes (billets still debit the cast); rejected: the late run is voided and a copy it held goes back to the rack |
  | `ageing_override` | owner, admin, manager | approved: stamps `ageing_batch.override_approval_id` (batch still held, guarded on status held/released); the supervisor's next `ageing.batches.release` then releases the soak/hardness rejects. Approving never releases by itself |
  | `price_change` | owner, admin, manager | XE-PRICE: subject = the `price_rate` row (a master rate, a customer term or a line override below the computed rate). Approved: the row becomes `active` (audit `price.rate.activate`), and for a line override on a confirmed order the frozen `price_breakup` takes it (`override` with `approvalId`, `approvedBy`) and `rate_paise` becomes it, in the decision's batch; rejected: `rejected` (`price.rate.reject`). Meta is `{ rateKind, key, effectiveFrom, orderId? }`, never money; the review sheet reads figures from `pricing.rates.get` (price.view; a line row also needs `order.price`). A line override (`rateKind: "line"`) is decided only by an approver who also holds `order.price` (owner, manager): `approval.decide` refuses admin, and the web shows admin the request without figures or buttons (`decideState`, `isLineOverride`). A master-rate change keeps owner, admin, manager |
- **Two people on every dispatch request (lead, 2026-11-10).** `dispatch_overdraw` and `dispatch_off_band` are requested by the person whose scan (or add) opened them, or by whoever pressed Complete when Complete opened them. The approver must be a different person holding an approver role (`approval.decide` refuses the requester). The person who presses Dispatch MAY be the approver: the scanner and the approver are then the two people. A note typed at Complete that fills a scanner's request keeps its author in `meta.noteById`; `approval.list` names that person as `noteByName`, and the approvals screens show "Note from {name}" when it is not the requester. Pinned by the "review 3" tests in `dispatch-tolerance-scan.test.ts` and `dispatch-off-band.test.ts`.
- A hook runs in the decision's own batch, scopes its statements by company and guards them with `decisionLanded`. A hook that can refuse adds its own batch abort and an explanation in `explainApplyAbort`, which `approval.decide` calls when the batch fails. A kind with an effect adds its hook to `APPROVAL_APPLIERS`; a kind without one says so in this table.
- **Prepare step.** Work that needs reads or allocation (party numbers, for one) cannot run inside the batch, so a kind may add an `APPROVAL_PREPARERS` entry (`lib/approvalApply.ts`). `approval.decide` runs it for the kind after the request is read and before the decision batch, and hands the result to the applier as `prepared`. A prepare step must spend only what the applier will really use (`order_reallocate` allocates party numbers only for bundles still available on the line they were asked from, so the customer's series has no gap); anything it allocates and the batch then refuses is lost, which the numbering convention (`allocateDocNumbers`) accepts as a residual gap.
- **Live facts.** The review sheet shows the FACTS of the thing a request touches, not only the requester's note, and Approve stays disabled until they load (Reject is open). The request's own meta is the snapshot (second); `approval.facts` (`lib/approvalFacts.ts`, open to every role like `list`, ids/names/kg/numbers only) is what is true now (first). `press_late_entry` reads the run (`press.runs.get`), `order_reallocate` reads each bundle (still available on the asked line, who would move, who takes a new party number, whether the target order is still open), `die_rerank` reads the copy now (tier, band, last reading against the band, and a flag when the copy changed after the ask). A tier request that changes nothing is refused when it is made (`planTierChange` `nothing_changes`), so a title never reads "tier 2 to 2"; a band lift names both bands. A new kind whose meta cannot stay true adds its facts to `loadApprovalFacts` and to `FACT_KINDS` in `approval-view.ts`.
- `approval.list` is readable by every role, so `meta` carries ids, numbers, bundles, kg and from/to only: never money (a `dc_note`'s rate is amount over kg), never weights of a note. `approval.list` also strips other keys and the request note for callers without purchase read access; approvers read figures from the document itself. The approval sheet must show what is being decided (an `order_reallocate` shows serials, kg and from/to, a `dispatch_overdraw` the per-line kg).
- Rejecting or withdrawing is a decision too: a pending `dispatch_overdraw` is never rewritten, a request for new figures withdraws the old one with the note "Withdrawn: ..." (see Dispatch).

# 6. Die room

## Sections, copies and tiers

- The `die` table is the SECTION catalogue (12170 Domal and its weight range per 12 ft); do not rename
  it. A physical copy ("oblique") is a `die_instance` row (`packages/db/src/schema/dies.ts`,
  `routers/dieInstance.ts`). Bundles and press runs reference the copy (`bundle.die_instance_id` is
  nullable for legacy stock and not a foreign key; validate it in code).
- `dieInstance.create`/`update` (die card fields) accept `die.card` OR `masters.publish` (ruling RP7,
  `anyActionProcedure`); nitriding stays `die.card`, tier proposals `die.rerank`.
- FCMS-seeded copies enter only through `legacy.importDieCopies` as `pending`: no tier, measured weight or
  cavities, no production transition and no bundle copy link. Sections can still pack without them. `releasePending`
  (masters.publish) requires an active section, measured kg/12ft, effective cavity count, approved tier and a review note.
- **How a new die is numbered** (`settings.dieRoom.naming`, owner and admin; `lib/dieNaming.ts` is the one rule). `oblique`
  (default): orrn gives the next number and passes over any number a live section or another die has, so nobody is
  asked for one. `typed`: the person adding the die types it (`code` on `dieInstance.create`). Either way a die is never
  renamed, and a new number may not equal a section number or another die's. Older rows may clash: `resolve.dieCode`
  (`lib/dieLookup.ts`) returns every match and the person picks. The die copies sheet import has a `dieNo` column under
  the same rule (`newDieNoCheck`); a row whose maker number names a die with another number here is refused
  (`die_no_differs`).
- The oblique code `{sectionCode}-{n}` and `n` are allocated inside the insert (`INSERT … SELECT`),
  unique per section, permanent, never reused; `update` cannot change them.
- **A tier IS a weight range of one section (owner, 2026-12-17)**: a wall thickness plus kg per 12 ft. Tier 1 is the
  lightest range, the next heavier one tier 2. The number is only the position in that order (`tiersOf` in
  `@orrn/domain` `weightTier.ts`), worked out on read and never stored, so adding a die never renumbers another. The
  ranges are the section's own (`die.weight_min_g` / `weight_max_g`, only while `die.range_declared`) and its active
  `die_band` rows (`lib/weightTiers.ts` `sectionTiers`). Only a range a brochure or a person stated counts:
  `range_declared = 0` marks a guess, which is never a tier, never sent to a client (0/0 instead) and never blocks a real
  range. Never derive a range from packed bundles. `die.create` takes no weights at all when nobody knows them (stored
  0/0, not declared); never ask for a stand-in such as 1 to 500000. An import row that brings a range states it, unless it
  says `rangeStated: false` (the FCMS cutover import does, for a range guessed from bundles). The 1 to 500000 stand-in
  (`isStandInRange`) is never stated, whoever sends it. Emptying both weights on the die form sets a stated range back to not known.
- `tierOfWeight` says where a measured kg/12ft falls: in one tier, in several (overlapping ranges: all are named), lighter
  than tier 1, heavier than the last, or between two. It never picks the nearest, and a missing range ("No known weight
  range") never blocks a bundle. Words come from `tierFitWords` + `dieRoom.fit.*`, the same on web and phone.
- Walls are hundredths of a mm (`wall_hundredth_mm`; 0.65 mm = 65); `wall_tenth_mm` stays beside it,
  rounded, for older apps and the duplicate guard. Read them with `wallHundredthsOf`. 0 = the wall is not known.
- On screen: "weight range" and "tier" for a range, never "band"; the hand-set `tier_rank` is "rank" / "die rank",
  never "tier". The table, column and procedure names (`die_band`, `tier_rank`, `proposeTier`) stay.
- Brochure ranges are loaded by `packages/server/scripts/weight-tiers-backfill.ts` (dry run by default; inputs and
  reports are files outside this public repo; `--undo`). The migration that added `range_declared` (`*_weight_classes`)
  marks as guesses only what orrn made up itself: a die a bundle import created and nobody has saved since, and the
  1 to 500000 stand-in. Any other guessed range counts as stated until a person or the backfill says otherwise, so
  deploy both together on a plant whose section ranges were guessed by an import.
- **A die that has grown heavier (`wasTier`, `lighterTierBefore`).** A die with no picked range that has moved past its own
  range shows no drift, so the screens add one plain line: an earlier reading was in tier N (`seen: "reading"`), or, with
  no such reading, the die's own stated range is tier N (`seen: "range"`; never worded as "was in"). It is never coloured,
  never a warning and blocks nothing. It is null when a range was picked (the drift shows instead).
- A rank (`tier_rank`, 1 = best, set by hand, several copies may share one) changes only through `die_tier_change`:
  `dieInstance.proposeTier` (die.rerank) opens an approval of kind `die_rerank` (subject = the tier
  change id), and `approval.decide` applies it in the decision's own batch through the per-kind hook
  table `APPROVAL_APPLIERS` in `lib/approvalApply.ts`. A later approval kind that needs an effect adds
  its hook there; hook statements must be scoped by company and guarded with `decisionLanded`.
- `kg_per_12ft_milli` is thousandths of a kg, which equals grams per 12 ft, the unit of the section
  range (`die.weight_min_g` / `weight_max_g`). `drift` compares them directly.

## Issue, return, files and drift (W1-DR-S, D13)

- An issue ALWAYS targets a run: `dieInstance.issues.issue({ dieInstanceId, pressLineId, pressRunId,
  note? })`, `pressRunId` required, and the UI makes the die room pick the run (no "oldest queued run" default). The run must be `queued` with no copy, of the copy's section, and
  on the same line when it has one (a run with no line takes the issue's line). One batch: issue row,
  copy `in_use`, `press_run.die_instance_id`, run `die_issued`. There is no issue without a run and
  no "attach later".
- `issues.cancel` (before die-in) and `issues.return` before die-in both put the run back to
  `queued` with `die_instance_id` null in the same batch; return is refused while die-in is set and
  die-out is not; after die-out a finished run keeps its copy. No path may leave a run `die_issued`
  on a copy that is back on the rack (`runIssueClose` asserts it).
- Multi-row die room writes use `dieRoomAbortUnless(db, landedSql)` as the last guard of the batch
  (D1 has no transactions); catch with `isDieRoomAbort` and re-read to give the precise refusal.
- **Back with the party.** `dieInstance.party.giveBack` / `cameBack` (`routers/diePartyReturn.ts`, table `die_party_return`)
  move a customer's die to `returned_to_party` and back to the status it left from. `isDieCopyGone` (retired or returned)
  is the one test for "not here". A phone in use may not know the status, so the server only sends it when asked:
  `dieInstance.list` and `die.get` leave such copies out, and `dieInstance.get` says `retired`, unless the caller sends
  `includeReturned: true` (a status filter also counts as asking). A screen that shows or names dies asks; one that
  picks a die to press does not. A new copy status follows the same rule, and the phone shows a status it does not
  know with a plain label and no action (`isKnownStatus`).
- Copy status by hand: the card (`dieInstance.update`) can only retire a copy from the rack. Nitriding
  moves only through `nitridingOut` / `nitridingBack`, issue through `issues.*`, maker through
  `maker.jobs.*`.
- Files go through a signed PUT, never base64 in a tRPC body: `files.beginUpload({ sectionId? |
  copyId?, kind, name, size, mime, pressDrawing? })` checks limits (image 8 MB, PDF 25 MB, CDR/DWG
  40 MB) and returns `{ uploadId, uploadUrl, method: "PUT", headers, key, fileId, expiresAt }`; the
  client PUTs the raw bytes to `uploadUrl` (Worker route `PUT /files/dies/upload`, streamed into R2,
  Content-Length must equal `size`); then `files.commit({ uploadId })` checks the object and writes
  the row. Reads are `GET /files/dies?key&exp&sig` (10 minutes). Both are HMAC-signed with a key
  derived from `ORRN_MASTER_KEY`; a stage without it refuses (PRECONDITION_FAILED / 503), never an
  empty secret.
- Drift is never stored. Percent, tone, band position and kg/m come from `copyFigures` in
  `lib/dieRoom.ts` on every read (`die.list`, `die.get`, `dieInstance.list`, `dieInstance.get`);
  clients show `latestMilli`, `percentTenths`, `tone`, `position`, `kgPerMetre`, `fit` as given. A copy whose range was
  picked (`band_id`) is judged against that range. With none picked, the section's own stated range is the yardstick only
  until the weight reaches another tier (`ownRangeApplies`; an edge two ranges share belongs to the heavier one): a good die of a heavier tier names its tier and shows no drift.
- Owner gate: `assertDieAllowed` (purpose `press`) on issue for every customer of the run; FORBIDDEN
  carries `meta`, read as `error.data.meta` (`TRPCMetaError`). An approved owner override lasts until
  its `meta.closedAt`.
- Newest-first die room lists (`issues.list`, `maker.jobs.list`) page by `limit` + opaque `cursor`
  and return `{ items, nextCursor }` (null on the last page); `dieInstance.list` and `die.list` page
  by `limit`/`offset` with `total`/`nextOffset`.
- **Issue cap per press line (D29, Q44).** The plant preheats the NEXT die in the die oven while the current one runs, so a press line may hold the RUNNING run's copy plus ONE more issued copy for the next queued run (`die_issue.status = 'issued'`, `LINE_COPY_CAP = 2` in `routers/dieIssue.ts`). A third is refused. The cap is read for the message and re-checked in the issue's own INSERT, so two racing issues cannot both land. A holder whose run is gone, logged, voided or whose die is out no longer counts.

## Die share link (FP-DR-20, backlog 48)

- `die.share.create | list | revoke` (`routers/dieShare.ts`, mounted in `die`; `die.card` OR `masters.publish`, like the file editors) make a read-only link for ONE section's press drawing (`die.drawing_key`; a section with none is refused). Table `die_share` (migration `0037_die_share`, after `0036_foundry`): only the SHA-256 of the token is stored, the 43-character token comes back once at create (`{ token, path, url }`), `expires_at` (default 7 days, 1 to 30), `revoked_at`, `view_count`, `last_viewed_at`, optional `customer_id` (the party) and a private `note`. Audit `die_share.create` (party, file, days, expiry; never the token or its hash) and `die_share.revoke` (a second revoke writes nothing).
- A section owned by a customer is shared with that owner only (`This die belongs to {name}`); a plant-owned one with any party or none. The page names the owner only when the link's party IS the section's owner. `view` re-checks this on every read: a section handed to another customer after the link was made, or a party deleted since, answers the neutral "no longer available". Only the section's owner counts, not a customer-owned copy (the drawing is the section's). The uploaded file name is never sent out (it is free text and can name a party); the page shows the section number only. `die.card` is the widest grant that lets a drawing leave the plant (the spec's die-room actor, every send audited); add a `die.share` action if floor staff must be left out.
- `die.share.view` is the ONE public procedure (`/share/die/$token`, route `share.die.$token.tsx`, its own chunk, no session, `noindex`, `no-referrer`). It returns the section number and name, alloy and temper, the section's weight ranges as tiers in grams per 12 ft (`tiers`; none when nobody stated one), the owner (above), the company name, and the drawing as a signed R2 URL minted per view (10 minutes; the page asks again when the tab is refocused after 8). A revoke is not instant for a tab already open: a URL minted before it works for its 10 minutes (`/files/dies` sends `private, max-age=600`), and none is minted after it. The old best `tier_rank` is no longer sent. Nothing else: no stock, cost, customer, copy or company id field. Unknown, malformed, revoked and expired links, a deleted section and a suspended plant all answer one NOT_FOUND "This link is no longer available". Never add a field to `view` without a test that names it.
- Rate limit like the auth throttle (`auth_throttle`, `lib/dieShare.ts`): 60 reads per 10 minutes per client IP (guesses count; skipped when the platform reports no IP) and 30 per link (only a link that is still open is counted, so a dead link stays "gone"; the old-window sweep runs after a successful read only); the answer is a neutral 429 and the page says to try again later. The counters key on the IP and a hash of the link, never the token.
- Web: a "Share" item on the die card menu and a Share button on the section page open `share-sheet.tsx` (party, days, note, then the link with Copy and the browser's share sheet where it has one; the list of links with Revoke). Phone: `features/dies/share-panel.tsx` makes the 7-day link and opens the system share sheet (`Share.share`); the list and revoke are on the web. Copy lives in `dieRoom.share.*` (en, hi, gu).

## Copy on trial and bulk drawings (W2-DR2)

- Copy on trial (FP-DR-17): `dieInstance.create` and a maker receive put the copy `on_trial` while
  `settings.dieRoom.newCopyOnTrial` is on (default; `company.updateSettings({ dieRoom })`, owner/admin).
  Only a manager (`masters.publish`) may create a copy straight to `available`. `canIssueDie` refuses
  an on_trial copy unless the run's plan purpose is `die_trial` (`lib/dieTrial.ts runPurpose`).
  Nitriding and card status-by-hand refuse it; retire and "send to maker" accept it.
- Trial state lives on the rows, never in `audit_log` (migration `0029_die_trial`): `die_issue.trial`
  (1 when the copy went out `on_trial`, set in the issue insert-select from the copy row) and
  `die_maker_job.from_status` (`available` | `on_trial`; '' on older rows = `available`). Return and
  cancel read `trial`; a maker cancel puts the copy back to `from_status`. The audit meta keeps a copy
  as a log only. A trial issue comes back `on_trial`, unless its run is logged with `trial_result =
  pass`: then the return batch moves it to `available` and writes `die_trial.pass` (`via: "return"`),
  re-checking the pass inside the batch (a reopen meanwhile aborts with CONFLICT).
- `dieInstance.trialPass({ id, pressRunId? , reason? })` (`press.close` or `masters.publish`): with a
  logged `die_trial` run of this copy and result `pass` -> `die_trial.pass`; without a run, only
  `masters.publish` with a reason -> `die_trial.release` (reason in the audit meta). `trialFail`
  (`press.close`, `die.card`, `masters.publish`) writes `die_trial.fail`, optionally retires.
- Press close seam (W2-PR-S): the close records the verdict on the run, then appends
  `applyTrialVerdictOnReturn(ctx, { run, verdict, seq, at, after })` from `lib/dieTrial.ts` to its batch
  (`after` = its own "run logged at seq" SQL). Issue still open on the run: the seam returns it and moves
  the copy (`available`, or `on_trial` for a trial issue without a pass; `die_trial.pass` `via: "close"`
  on a pass). Copy already back `on_trial`: a pass moves it to `available` with `die_trial.pass`. A
  carried-over issue (C43) skips the seam. The contract is at the top of `lib/dieTrial.ts`.
- Bulk attach (FP-DR-19): `files.matchNames({ names })` reads file names (`12170.pdf` -> section by
  section code, `12170-1.cdr` -> copy code, `/` reads as `-`), never writes; two sections with one code
  are `ambiguous`, never guessed. The web then runs `beginUpload` (`pressDrawingIfNone` for a section
  PDF) / PUT / `commit` per file, one at a time. `commit` inserts the PDF as a plain file, sets
  `die.drawing_key` only where it is still null (and no file is flagged), then flags the file only if
  the key is now its own: two commits racing never fail, and the loser stays a plain file.
- Board: `die.list` takes `copyStatus`, `copies`, `profileKind`, `owner`, `sort`; `die.boardCounts`
  feeds the tiles, which count copies. A copy-status tile opens the copies in that status
  (`dieInstance.list({ status })`, so the list total equals the tile); "Dies without copies" lists
  sections. A die import goes in calls of 2,000 rows (`importChunkSize("dies")`), other sheets 500.
- Die copy status +`on_trial` (FP-DR-17): `newCopyStatus(settings)` from
  `settings.dieRoom.newCopyOnTrial` (default on); trial events in `dieCopyNext`; `canIssueDie`
  refuses an on_trial copy (`copy_on_trial`) unless `purpose: "die_trial"`. `maker_die_no`,
  `maker_project_no` on `die_instance`.

## Die room rules that live elsewhere

- Owner gate: `assertDieAllowed` (`lib/dieOwner.ts`) is called for purposes `plan`, `press`, `pack` and `dispatch`; a customer's own die never goes to another party's order, run, bundle or load unless an approved `die_owner_override` exists. A section grant in the portal never overrides another party's ownership (see Customer portal).
- **A customer's die with no name yet** (`owner_unknown` on `die` and `die_instance`): `dieOwnership` in `@orrn/domain` decides whose die it is. Such a die is nobody's until the name is filled in: press, pack and dispatch refuse it for every customer without an approved `die_owner_override`. The refusal meta has `ownerUnknown: true` and `ownerName: null`, and screens say "a customer whose name is not filled in", never "belongs to" with a blank. Customers' dies are counted beside the plant's own, never inside them.
- **Read again after the scan** (`refuseOtherOwnersDies`, `lib/dispatchOwners.ts`): a dispatch's customer change and Complete
  run the scan's own owner rule (`ownedDieBlocks`) over the whole load, always: a name may have been filled in, or an
  exception closed, since the bundle was let on. The write lands only while nothing the check read has changed
  (`dieOwnersStampSql` in its WHERE).
- **No copy named** (`otherCopyOwners`, `lib/copyOwners.ts`): on the plant's own section a bundle with no die copy may have
  come off any copy that is not `retired` or `returned_to_party`, so a copy of another customer (named, or with no name
  yet; `pending` copies too) refuses it for dispatch, hold and reallocate, unless every such copy has a live exception for that customer. Packing
  is never stopped by this: `ownerCheck` (purpose `pack`) answers `unnamedCopyOwner` and the source step warns. Tests:
  `die-owner-dispatch.test.ts`.
- A press run's close reaches the copy through `applyTrialVerdictOnReturn` (see Press); drift on a reading is never stored (above); die life (`life_g` against logged runs) is a report (see Analytics).
- Nitriding: maker send/receive (on trial) and nitriding out/back (server-derived close) are covered by `die-room-flows.spec.ts`.
- Nitriding close is server-derived: the client sends `openG` and `usedG` and the server derives `closeG = open - used` (a `closeG` still sent must equal it; used above open is refused).
- Files (`DIE_FILES` R2 bucket) are committed in two steps (signed PUT, then `files.commit`); an upload that is never committed leaves an orphan object.
- The daily cron purges orphan die-file objects (`lib/dieFilesPurge.ts`, lifecycle note in `docs/R2_BUCKETS.md`).

# 7. Orders and planning

## Sales orders, lines and baki (PL-8)

- Tables `sales_order` + `sales_order_line` (`packages/db/src/schema/sales.ts`); router `orders`
  (`routers/salesOrder.ts`): `create` / `update` need `order.manage` (office, manager, owner); `get`,
  `list`, `balance`, `openLines` are open to every member (lines carry no prices; Pack and Dispatch
  need them, ruling PL8-R1). Numbers `SO-{n}` per FY from `nextDocNumber(.., "so", ..)`; the order stores
  that `period` and the unique key is (company, period, number), so a number repeats every FY: show the
  order date or period beside it. A line's
  section is a `die` row (`sectionId` in the API, `die_id` in SQL); weights are grams (`kgG`),
  `kgPer12ftMilli` = grams per 12 ft, cut length mm, `finish` free text (OI-09).
- Baki maths live only in `lib/orders.ts` (`lineBalances`, `lineBalancePage`, `lineTotals`,
  `orderTotals`, `sumBalances`): ordered = line kg/pcs;
  produced = non-void bundles whose `sales_order_line_id` is the line (set by `createReceipt`; completion
  sets it to the line the dispatch item was linked to, NULL when it left unlinked); dispatched = bundles of
  completed, live dispatches whose `dispatch_item.sales_order_line_id` is the line; baki = ordered −
  dispatched floored at 0, the excess is `overG`. Every subquery is scoped by the outer line's
  company (a forged cross-company id adds nothing); never compute baki anywhere else.
- Rows are never cut silently: `lineBalances` throws `LineLimitError` past 1,000 lines; screens page
  with `lineBalancePage` (`orders.balance` takes `limit`/`offset`, returns `nextOffset`), and report
  totals come from SQL (`lineTotals`, `orderTotals`), never from summing a page. `withBaki` filters
  baki > 0 in SQL before any limit (`openLines`).
- `orders.create` takes an optional `clientRequestId` (unique per company): a retry with the same key
  returns the first order (`replayed: true`) and burns no second SO number; the same key with another
  order (fingerprint of customer, PO, date, status, note and lines in the `order.create` audit meta)
  is a CONFLICT. `orders.update` REQUIRES `serverSeq` (from `orders.get`): a save over a newer
  version answers CONFLICT, read and write time (review round 3).
- **Order status.** booking → confirmed (`orders.confirm`) → dispatching (set by the first completed dispatch) → closed (`orders.close`); booking / confirmed → cancelled (`orders.cancel`). There is no reopen. These moves are the ONLY status moves (D11): `orders.create` makes a booking (a `status` other than booking is refused) and `orders.update` refuses any `status` other than the current one; an edit of a confirmed / dispatching order must still pass the confirm blockers and the owner check (purpose `plan`) on a changed pin.
  - `orders.confirm` is the checked move (`confirmBlockers`): PO number present, at least one line, each line complete (pieces and kg, or kg alone while the die has no known weight, cut length, alloy, temper, a copy or a tier when `dieRequired` is on), owner check on a pinned copy. PO is unique per company + customer among non-cancelled orders (`assertPoFree` at read time, `poRepeatGuard` in the write).
  - `close` needs a reason while baki is left and is guarded by the order's `server_seq` (a kg raise meanwhile fails it); `cancel` needs a reason and nothing packed, planned or dispatched (also in the UPDATE's WHERE).
  - A line that has bundles or dispatch items cannot be removed or change section, and the order's customer cannot change once any line has links; these checks also sit in the UPDATE / DELETE WHERE with a `batchAbortUnless`, so an edit that loses a race fails whole (CONFLICT), never half-applies.
- `dispatch_item.sales_order_line_id` and `bundle.sales_order_line_id` have no foreign key (SQLite
  cannot add one to an existing table): every writer checks company + open order + same section +
  same customer at write time (`dispatch.linkItem`, `bundle.createReceipt`, `addBundles*`).

## Order flow: procedures, line maths, edits (FP-OP)

- Procedures live beside PL-8's on `orders` (`routers/orderFlow.ts`, spread into `salesOrder.ts`)
  and on `plans` (`routers/pressPlan.ts`). Writes: `orders.confirm|close|cancel|repriceWeight`
  need `order.manage`; `orders.reallocate` needs `order.reallocate`; `plans.create|release|cancel|close`
  need `order.plan`. Reads (`get`, `balance`, `quote`, `timeline`, `lineBundles`, `plantStock`,
  `matchStock`, `late`, `suggestLine`, `plans.get|list|candidates`) are open to members; no prices
  in them (`orders.get` adds `ratePaise` only for `order.price` holders with `priceOnSalesOrder`).
- Line maths only on the server (`lib/orderLines.ts`): a line with `qtyBasis` takes the W1 path:
  basis = the pinned copy's latest reading, else the copy `suggestFirstCopy` picks, else band start
  (`die.weight_min_g`) with `basis_note`; `pcs` -> kg via `orderGrams`, kg -> pcs via `orderPieces`
  (`implied_g`), on the company's `lengthUnit` (inch companies use quarter-inch lengths, so 18 ft
  is exactly 18 ft). A die with no known weight range and no reading has NO basis (a guess, a stand-in or 0 is never
  worked with): pieces are refused ("No known weight for X; enter the kg"), a kg line stores null pieces and basis
  and still confirms and plans by kg (`piecesUnknown`), and every later quote, edit, plan and weight refresh reads the
  basis again (`storedBasis` treats the 0 and 1 of older lines as none). A party's own order (`rangeOnly`, every save of a
  `source: portal` order, the office's too) never falls back to a reading, which would show what a hidden copy weighs. Without `qtyBasis` PL-8 figures are stored as typed. Alloy / temper default
  from the die, else `defaultAlloy` / `defaultTemper`.
- Line edits (`orders.update`, `lib/orderLines.ts resolveLineEdits`): a W1 line keeps the basis it was locked with and recomputes the uncommitted side from it (typed kg on a pieces line is ignored); a section, pin or basis-choice change re-bases it like `repriceWeight` and writes `order.weight.refresh` (`via: "order.update"`). kg / pcs / length / section of a line on a released plan are refused (read time and in the line UPDATE's WHERE); a W1 line can't go below its dispatched kg. A line on any press plan can't be removed.
- Price: `ratePaise` exists only on lines whose caller holds `order.price` and only while `priceOnSalesOrder` is on. Rates reach no other surface: not the portal, not the order book unless `withRates`, not the packing list. Accounts stay outside ORRN (O1): a rate is operational data, never a tax invoice. `price_breakup` (XE-PRICE) follows exactly the same gate (`orders.get` `lineDetails[].priceBreakup`). Lead decision (fix round 1 of PR #15, the safe reading; the review leaves the other reading to the owner): every pricing procedure that returns or writes an order-line rate also needs `order.price`, whatever `price.view` / `price.manage` say: `pricing.rates.get` and `rates.history` on a `line` row, `pricing.lines.overrides`, `pricing.lines.requestOverride`, `pricing.proforma.create|list|get` for an order, and the money in the audit rows `price.override.request`, `proforma.create` and `order.rate.correct` (`audit.list` / `forSubject` drop `ratePaise`, `computedPaisePerKg`, `totalPaise`, `fromPaise`, `toPaise` for others; `lib/pricingKit.ts` `assertOrderPrice` / `holdsOrderPrice`). Admin keeps the master screens (`price.view` / `price.manage`) but not order-line rates; see "Pricing" below.
- Dispatch value (`dispatch.getDispatch.value`, FP-OP-14) sums `round(weightG x ratePaise / 1000)` over items whose order line has a rate (unrated items counted in `rateMissing`), only with `order.price` and the switch; the web dispatch detail shows it as a value card, not a tax invoice.

## Balance strip, hold and reallocation

- Balance strip (`lib/orderStrip.ts`, `orders.balance` and `orders.get` -> `strip` per line):
  planned = draft plans + released plans whose run is still live (queued ... counting); logged = good kg of LOGGED runs'
  `press_run_line` rows naming the order line (a run logged without lines shares its good kg over the plan die's lines
  by kg); pressed = max(0, logged − aged − produced) (the press log never reduces baki); aged = theoretical kg still on
  live trolley rows of the line (`agedExpr`, bundle rows excluded), capped at logged − produced (`ageing.forOrder` gives
  the same `agedG`); packed = linked bundles available + reserved; inStock = available only; held = bundles
  held for the line in the yard (`heldG`, `heldBundles`); over = max(0, produced − ordered) per line; planable =
  max(0, ordered − dispatched − packed − held-in-yard − planned − pressed − aged) (`@orrn/domain` `planableG`), the held
  term counting only held bundles on no line so a held bundle on this line is never taken off twice. The strip also
  gives `inStockBundles` / `inStockPcs` (FP-OP-05).
- **Line funnel (BACKLOG 88, `@orrn/domain` `lineFunnel`).** The strip's `pressedG` is "pressed and not yet
  packed" and `packedG` leaves out what has gone out: both are planableG's terms and stay. The screens read
  `strip.pressedAllG` (everything pressed for the line = max(logged, every non-void bundle of the line)) and
  `strip.packedAllG` (every non-void bundle: available + reserved + dispatched), so a line reads
  pressed >= packed (incl. dispatched) >= dispatched; the Pressed and Packed cells use them (web `stripGrams`,
  native `stripGrams`). Planned is plan kg still ahead of the press, not a stage of this chain. A plan die has
  exactly ONE run (unique `press_run.press_plan_die_id`), so plan progress (`plans.phone`, job cards) counts the
  logged run of THAT die; the seed's PR-11 and PR-12 therefore sit on their own plans PP-5 and PP-6.
- **Stock words (BACKLOG 83, 91).** ONE meaning each, from `lib/stockFilters.ts` (`STOCK_STATUS`,
  `stockPosition`): **In stock** = bundles with status `available` (Today's tile, the Stock screen, the stock-age
  chart and report, Top sections; bundles held in the yard for an order are still in stock). **Held** = bundles with status
  `reserved`. A bundle is reserved when its load is held (`dispatch.reserve`, or added to a load that is already
  held) and stays so until the load completes or releases it; the stock page, Today, the stock-age chart and report,
  Orders' held figures and the yard cards all count `bundle.status = 'reserved'` and nothing else (no screen derives
  "held" from a dispatch status). A bundle merely listed on a load that is still being built (status `draft`) is not
  reserved yet: it stays available, so it is still IN STOCK until the load is held. Orders speaks of other scopes and names them: the order book strip says
  **Allocated to orders** (available kg on order lines, the line strip's `inStockG`) and **Held for orders**
  (reserved on a dispatch for a line + held in the yard for a line, so it is Held plus the yard holds); Today's
  tile says **In stock, whole plant** (every available bundle, on an order line or not). Same figures as
  before, different labels (en, hi, gu).
  Correlated subqueries name the outer line as `"sales_order_line"."company_id"` explicitly (a bare
  column in a single-table select would bind to the inner table).
- **Hold for an order line (FP-OP-17, D17).** `lib/orderHold.ts`: `orders.hold` / `orders.release` / `orders.holds` / `orders.matchStock` (`order.manage`) set `bundle.held_for_line_id`; the bundle stays available and stays where it is. Dispatch refuses a bundle held for another customer's open line (`held_for_order`, "Held for SO-n (customer)"); held for this customer it goes on linked to that line and the hold ends when the dispatch completes. Closing or cancelling the order, or voiding the bundle (D17), releases the hold, all audited. An approved count `phantom_void` releases holds the same way, with holds read in chunks before the same decision batch. UI: `/orders/$id` per line "Hold stock" (`orders.matchStock` → bundles on no line or this line, not held, at most 100 → `orders.hold`, length warnings shown from the answer), a "Held" chip (`strip.heldBundles`, `heldG`) and "Held bundles" with Release selected / all. Hold refusals are mapped with every other orders refusal (see i18n).
- Reallocation (`lib/reallocate.ts`): same customer / plant / unassigned -> applied in one batch
  (bundle UPDATE per from-line, append-only `bundle_transfer` rows, a count abort); another
  customer's bundles -> pending `order_reallocate` (subject = batch id, meta bundle + line ids and
  kg only) applied by its APPROVAL_APPLIERS entry. Bundles in a pending request can't be asked again
  and are not offered by `matchStock`. The first move sets `packed_sales_order_line_id` (original SO
  / PO). The stock ledger is never touched. Owner gate (purpose `dispatch`) for a customer target only;
  `dieOwnerApprovalId` names the approved `die_owner_override` (C47) and the applier re-runs the
  gate at the decision (an override closed meanwhile moves nothing). Plant stock remembers the
  customer it came from (`plantOriginCustomerSql`: its latest transfer's from-line), so giving it to
  another customer needs `order_reallocate`. A bundle on a live dispatch can't be reallocated, and a
  bundle in a pending request can't be dispatched: `addBundlesBySerial` reports it
  (`code: "reallocation_pending"`), `addBundle` refuses, `dispatch.complete` refuses (read time and
  in the completing UPDATE). `orders.reallocations.list` / `get` (members) read the requests
  (pending / applied / rejected) with serials, kg, from / to order, PO and customer names.
- `orders.timeline` also lists `bundle.receipt.create` of bundles packed for the order's lines and
  `dispatch.complete` / `dispatch.overdraw.request` of dispatches carrying them.

## Press plans (FP-OP-10..13, 15, 16)

- `plans.release`: window ≤ 24 h, each line ≤ planable without its own plan, owner check on the
  preferred copy (owned section without a pin -> "Pick the die copy"), one `queued` press run per plan
  die (`PR-n`), FP-OP-15 warnings returned. `cancel` voids queued runs (refused once one is issued).
  Planable is checked again inside the batch of `plans.create` and `plans.release`
  (`planOverPlannedSql`, CONFLICT when a pack, dispatch or another plan landed after the read).
  `plans.update({ id, serverSeq?, add: [{ salesOrderLineId, kgG?, pcs? }], remove: [salesOrderLineId] })`
  edits a DRAFT plan only (added lines go under their die, a new plan die when needed; an emptied
  die goes; owner gate refuses another party's line on an owned die; planable re-checked in the
  batch; audit `plan.update`). `plans.openLinesForDies({ dieIds, planId?, excludeLineIds? })` lists
  every open line on those dies with planable kg (party, SO number + period, PO, length, planable
  kg / pcs, `ownerBlocked` + `ownerName`); release warnings carry the same fields.
  `plans.pressLines` (members) lists active press lines for the plan's press pick.
  `plans.list` subqueries name the outer plan as `"press_plan"."id"` (a bare column binds inside).
  `orders.quote({ …, lineId })` quotes a saved line on its locked basis (`locked: true`) unless the
  section, pin or basis choice changed; `orders.get` / `orders.list` return `lateDays` (late rule).
  Queued runs are inserted with `pressRunInserts` (every bound column explicit: drizzle binds a JS
  default such as `time_unconfirmed` / `source` when a row leaves it out, which broke the 100-param
  chunking at 7 dies).
- An owned die is never planned for another party: `plans.create` / `update` / `release` run the owner gate (purpose `plan`) on every line, and a line whose die belongs to someone else shows `ownerBlocked` + `ownerName` in `plans.openLinesForDies`. `plans.update` also respects `plan.purpose` (BACKLOG 41: order lines on a die_trial plan are refused; trial and sample plans carry no order line).
- A plan's window defaults from `plans.defaultWindow` in the company time zone and production day (`productionDayWindow`), never the browser's zone (BACKLOG 51). The plan board is desktop and 11-inch only.
- Under 820 px the plan is a read-only phone view (`plans.phone`, FP-OP-21; `reports.read` or `order.plan`): released plans with per-die cut lengths, planned vs pressed from logged runs only (`planDieView` in `@orrn/domain`), a run-state chip and the day summary. No rates, no 17-column grid.

## Order book (FP-OP-18..20)

- The order book (`orders.list`, FP-OP-20) and its header strip (`totals` of the same answer,
  `orders.bookTotals`) come from ONE SQL text (`lib/orderBook.ts`): per line, segments are taken in
  order and capped so they add up to the ordered kg: dispatched, in stock (AVAILABLE on the line
  only, the D-3B rule, the same set as the detail strip's `inStockG`; `inStockBundles` counts the
  same set), held (reserved on a dispatch + held in the yard for the line; `heldBundles`), pressed
  not packed, planned, rest (not planned); `over` is its own figure. Stage filter `held` exists. Every filter
  (party, `city` = the customer's billing address city, status, `late`, order-date range, `stage`,
  search) narrows rows and strip together. The strip is the sum of the grid by construction; a test
  holds it. Never sum bars on a client. `orders.bookCities` lists the city options.
- Book labels = line strip figures (BACKLOG 52): `bar.inStockG` / `totals.inStockG` = Σ AVAILABLE
  bundle kg on the order's lines (= Σ strip `inStockG`, never capped at the baki); `overG` = Σ
  max(0, produced − ordered) per line (= Σ strip `overG`; planned, pressed or held kg never make an
  order "over"). The drawn in-stock segment is `inStockBarG` (capped so the segments add up to
  ordered); the web draws widths from it and names kg from `inStockG`. Header = Σ rows = Σ line
  strips for the same filter (`orders-w4-book-strip.test.ts`).
- Late (FP-OP-18, Q7 A): confirmed / dispatching, baki left, and the expected date passed; with no
  expected date, ordered more than 15 days ago (`lateOf` in `lib/orderStrip.ts`, the same rule in
  SQL in `orderBook.ts` and `LineFilter.late`). `lateRule` says which date fired. `expectedDate`
  is stored as typed (`orders.create|update`, null clears it); the server does not default it. The
  new-order form starts it at order date + `settings.orderLeadDays` (default 15, Q8). The late
  fallback for an order with NO expected date stays a fixed 15 days (`LATE_AFTER_DAYS`); it is not
  tied to `orderLeadDays` (a plant that changes its lead days changes only the form's prefill).
  `orderLeadDays` has no settings screen yet (set with `company.updateSettings`).
- No client arithmetic on kg / pcs / % (review r1 I-1): the new-order form's row quotes, die-block
  and order totals and each row's share (`shareBp`, shown with `bpPercent1`) come from
  `orders.quoteMany` (a read sent as POST because a long order's rows do not fit a GET URL);
  `orders.get` returns `dieTotals` and, for `lineFilter` (die, cut length, stage, has baki), `shown`
  = the kept `lineIds` with their ordered kg / pieces (`pcsMissing` counts lines with no pieces).
  Bars are drawn with `flex-grow: grams`, never a computed width.
- `orders.stockOn` (FP-OP-19) is the in-yard bundles of an order by line from
  `bundle.sales_order_line_id`; the print, PDF and Excel are made on the client from it
  (`@orrn/documents/stock-on-order`). No rate in it.
- Print and Excel (FP-OP-19, `@orrn/documents` order-sheet): the order sheet (rate column only when the server sent rates), the plan's shift die list (never a rate) and the order book export (up to 2,000 orders, current filter) are built on the client from server rows and load on click only. Documents are never generated in the Worker.

# 8. Press

## Press runs, close and the ledger (FP-PR)

- Press run children (`schema/press.ts`): `press_run_line` (cut length, pcs, good_g; optional plan /
  order line), `press_billet_use` (cast, length, count, kg; at most `MAX_BILLET_ROWS` = 10),
  `qc_entry` (reason_code kind `qc_reject`; a zero row = "no rejects"), `press_downtime` (reason_code
  kind `downtime`, server start/stop; partial unique = one open downtime per line), `press_remark` /
  `die_remark` (bound to run AND copy; `press_run.press_remark/die_remark` stay as the latest-text
  snapshot). Run shift = `production_day` + `shift_seq` + `shift_id` (never letters; there is no
  separate shift_date). Tap times = `tapped_start_at` / `tapped_stop_at`.
- `press_run` adds `late_entry` + `late_entry_approval_id` (FP-PR-24, approval `press_late_entry`:
  owner, supervisor, manager; never the requester), `client_mutation_id` (unique per company),
  `queue_pos` (FP-PR-25; action `press.queue` = supervisor, office, manager), `trial_result`
  (pass|fail). `press_plan.purpose` production|die_trial|sample|other (FP-PR-23; non-production
  needs no order line, never moves baki).
- Close arithmetic and gates live in `@orrn/domain` (`closeGates`, `closeFigures`, `recoveryBp`,
  `balanceG`, `theoreticalHintG`, `skewUnconfirmed`, `bpPercent1`); the server never trusts a client
  figure. Ledger on close only: voucher `press_run` (−input_g `billet` item_ref = cast id at the
  BILLET `billet_store`; +discard to stream DISCARD, +ends/+rejects to PLANT-SCRAP, D23), reopen posts
  `press_run_reopen` reversals.
- D22 (0030_press_fixes): `input_g` is the WEIGHED billet kg; recovery and balance use it. When the
  cast's billets on hand are less, the close needs `billet_short_reason`, still debits the full kg
  (BILLET may go negative), and writes `press_run.billet_short_g`; the cast shows Σ of its logged
  runs as `billetsShortG` (`foundry.casts.list` / `get().closeout`). The billet row's write-time guard
  is "on hand ≥ min(input, on hand as read)".
- Run lines on a production run whose plan die has lines must each name a `pressPlanLineId`; a row
  without one takes the plan's single line of that cut length, else "Pick the order line for N mm".
  Rows with no order line only on trial / sample runs (or a run with no plan lines). A die trial's
  verdict (and the issue return) reaches the copy through lib/dieTrial `applyTrialVerdictOnReturn`
  (skipped when C43 carries the issue on); a reopen puts a copy its pass racked back `on_trial`
  (`die_trial.reopen`).
- Reopen blockers: `lib/press/reopenBlockers.ts` `registerReopenBlocker((db, companyId, runId) =>
  Promise<string | null>)`; `press.runs.reopen` calls `reopenBlockers` and refuses with CONFLICT and
  the first reason. The ageing lane registers its check there (a non-void `ageing_row` pointing at
  the run); it is registered at module load of both the ageing router and `routers/pressRun.ts` (routers
  load lazily, so a module-load registration must live in the router that reads it). Late entry checks the copy with
  `assertLateEntryCopy` (issue words, owner gate) and refuses retired lines and runs > 7 days old.
  The late-entry sheet's queued-run path names the copy when the run has none issued (BACKLOG 50):
  a searchable picker of the run's die only, `available` copies (+ `on_trial` for a die trial run).
- **Trial, sample and other runs.** `press_plan.purpose` is production | die_trial | sample | other. A non-production run needs no order line and never moves baki (Q12 A: its good pieces are packed as plant stock). The trial verdict (`trial_result` pass | fail) reaches the die copy through `applyTrialVerdictOnReturn` (see Die room). Trial, sample and other runs are counted apart in the day summary (`trialKgG`, `trialRuns`). KNOWN GAP: no screen creates a non-production plan (the plan board's `plans.create` call sends no `purpose`; only the API and the e2e helper `ownPress` do), so on a real plant a die trial run is set up through the API until a plan-purpose picker exists.
- Press summary and Today's tile, ONE rule (BACKLOG 53b; `lib/pressReport.ts` `dayFigures`):
  `press.summary` / `dashboard.today.pressedToday` `kgG`, `inputG`, `pcs` and `recoveryBp` count
  PRODUCTION runs only (pressed kg and its recovery share one base); die trial, sample and other runs
  are `trialKgG` / `trialRuns` and the screens say them apart ("Pressed 710.4 kg · trials 13.8 kg").
  `runs`, scrap, downtime and the late share count every run. The press report keeps every run as a
  row and its `totals.productionGoodG` / `productionInputG` are the same production figures. Today's
  tile reads `today.press.*` (a gu floor namespace, BACKLOG 54), never `press.summary.*`.

## The press station on the web (FP-PR-02..15, W2-PR-W)

- Routes: `/press` (board), `/press/lines` (press master), `/press/lines/$id` (queue), `/press/runs/$id` (the station), `/press/report`, `/press/summary`. The station is for an 11-inch tablet; the phone gets a read-only Press tab (see Native rules).
- The server owns time: Start, Stop, Resume and Undo start take the server clock, not the tablet's. A tablet clock more than 2 minutes off marks the times unconfirmed (`skewUnconfirmed`) and a supervisor confirms them through an approval (`press_time`). Start stays locked until the die room has issued a copy to this run (FP-PR-04); one running run per line.
- Counting is a stepper (billets, pieces, butt and ends, rejects, remark and reading). What the operator has typed lives in the screen state and `sessionStorage` (`count-draft.ts`), starts from what the server holds, carries a fingerprint of the saved rows it started against (a different base means another device saved newer figures), and a failed save never clears it. Close figures (balance, recovery, theoretical hint, gate list) are only ever the server's: the close preview calls the same `closeGates` / `closeFigures` as the close.
- Gates: the 24 `CLOSE_GATE_CODES` equal the server's `GATE_TEXT` (`features/press/errors.test.ts` compares them) and each has `press.console.gates.*` in en, hi and gu. Rejects take a `qc_reject` reason code and a zero row means "checked, none"; a blank is not a check. An open downtime blocks the close.
- Roles on the buttons: `press.run` (press, supervisor) runs the station; Log run, reopen and confirm-times are `press.close` holders and appear through the `STATION_ACTION` map wrapped in `<Can>`. Only the run's supervisor can log it. A reopen is an approval (`press_reopen`) and refuses while any `registerReopenBlocker` check names the run.
- Every refusal sentence a press router can raise is mapped in `features/press/errors.ts` to `press.console.errors.*` (en, hi, gu); `errors.test.ts` fails on any plain `bad()` in the press routers that has no mapping. Never show `error.message` on the tablet.
- **On the line (BACKLOG 82, `features/press/model.ts splitQueue`).** ONE rule for the queue header, the /press card, the line board (`leadOnLine`) and the phone's line screen (`apps/native/features/press/press-model.ts splitQueue`, same statuses): ON THE LINE is the run that is `running` (a press has one); CLOSING (worded "To log" in English, "दर्ज होना बाकी" in Hindi) is a `stopped` or `counting` run waiting to be logged (own count in the queue header, own list, "Closing: PR-9" on the card); WAITING is `queued` / `die_issued`. A counting run never makes the line busy.
- Queue (FP-PR-02, 25): `press.queue.list` filters by section, order and copy; `press.queue.move` / `urgent` / `pullBack` (action `press.queue` = supervisor, office, manager, Q15) reorder queued and die_issued runs, put an urgent run first and take one cut length back to planable, each audited. Downtime (FP-PR-12): reason code kind `downtime`, server start and stop, one open per line (partial unique index). Handover names a relief operator and keeps the start time. A run's remark is bound to the run AND the die copy (`press_remark`, `die_remark`).
- Report and summary (FP-PR-17, 18): `press.report` is the 17-column grid plus CSV; `press.summary` (`pressedToday`, recovery, downtime, by line and shift, late share) is the Today tile's source. The production day starts with shift 1, never at midnight.
- Late entry (FP-PR-24, Q17 A): supervisor only, flagged `late_entry`, the start at most `LATE_ENTRY_MAX_DAYS` (7) days back, the stop already past, approval `press_late_entry` (never the requester); billets still debit the cast. With no supervisor named the logger becomes the supervisor (Q23).
- Offline outbox (FP-PR-19): while the tablet reports offline, a station write (start, stop, count, resume, undo start, billets, pieces and kg, butt and ends, rejects, log run) waits in a per-plant outbox in localStorage and is sent in order with the same `clientMutationId` when the link is back; later writes of a run queue behind earlier ones; a refused write stays as a conflict with its own message and other runs carry on. Station mutations use `networkMode: "always"` so an offline tap reaches the outbox instead of pausing in React Query. Remarks and the die reading carry no key and are not queued (an offline Log run asks to clear them first). The queue is keyed by plant: one user's writes are never sent as another's.

## Collectors: press frames, alerts, spectro inbox (FP-PR-21, 22, FP-FD-12, W4-COLLECTORS)

- Contract documents live in orrn-spool (`docs/press-collector.md`, `docs/spectro-watcher.md`, branch `fp/collectors`). Only simulators run today (`--press-sim`, `--spectro-sim`); real PLC and spectrometer bring-up is owner-only (Q46, Q47) and nothing is faked as done. A simulated frame or file says `simulated: true` all the way through and is never upgraded to a device reading.
- Endpoints are called by an orrn-spool node, never by a person: `POST /collector/press/frames` (at most 100 frames), `POST /collector/spectro/ingest` and `PUT /collector/spectro/upload` (`apps/server/src/collector-routes.ts`, `lib/collectorNode.ts`). The request carries `Authorization: Bearer v1:<ts>:<hmac>` over `METHOD|path|ts|sha256(body)` with the node's shared secret (the heartbeat's token; vectors in `test/fixtures/spool-hmac-vectors.json`). There is no unsigned fallback and no session path. Bodies are capped (256 KB) before they are read.
- Read-only towards the press: the collector never writes the PLC and `lib/pressCollector.ts` never writes a press run's figures. It stores frames (idempotent on node + seq), keeps one annotation row per run (`press_run_collector`) and opens, extends and ends alerts (`press_alert`, limits in `press_alert_threshold`, an alert ends after 5 minutes without an out-of-band frame). Q-09: collector billet kg within 2 % of the run's typed input is accepted; beyond it the annotation says `collector_variance` and the run is untouched.
- A frame belongs to the run that was on its line when it was sampled; the rule is applied when a run is evaluated (on ingest, by the sweep of recently changed runs, and on every `runSummary` read), so a late-entered, re-timed or voided run is still right. `press_run_id` on a frame is only a cache of that rule. A frame sampled more than 5 minutes ahead of ORRN's clock is refused.
- Retention: simulated frames 24 h, real frames 90 days (the real period is an owner decision), purged by the daily cron; run annotations outlive their frames.
- Spectro: the file is hashed before it is stored (R2 `{companyId}/spectro/{inboxId}`, at most 5 MB, ticketed 10-minute PUT), idempotent on (company, sha256). A person with `cast.enter` attaches it to a melt of an existing cast or dismisses it; nothing is attached automatically (the sample label is free text) and a simulated file can only be dismissed.
- **Open alert (BACKLOG 81, `alertOpenSql`).** ONE definition: an alert is open until it is acknowledged, whether its reading has ended or not. The Today chip (`dashboard.today.pressAlerts.open`), `press.collector.alerts({ openOnly })`, `openAlertCount` ({ open, all }, the page's tab counts) and the "No open alerts" empty state all use it. Whether the reading is still out of band is a separate fact on the row ("Ongoing" or "Ended", `alertEndedAt`). "Alerts today" counts alerts that started since the production day began. `press.collector.acknowledgeEndedAlerts` (`press.close`) acknowledges up to 2,000 ended alerts per call and returns `{ acknowledged, more }` so the caller repeats while needed. A call that acknowledges any alerts writes one audit row in the same batch. A call that finds none writes no audit. Alerts are never purged.
- Screens: `/press/alerts` (list + acknowledge, `press.close`), Settings > Standards "Collectors" card (`CollectorsCard` in `standards-tab.tsx`: limits per press and reading; the Standards tab has no `requires`, the card gates its own edits with `masters.publish` (`<Can>` in `collectors-card.tsx`); the Devices tab needs users.manage and does not hold it) and `/casts/inbox` (attach / dismiss, `cast.enter`). The Today alerts chip links to the list.

# 9. Purchase, store and foundry

## Scrap purchase (vendors, lots, D/C notes)

- Tables in `packages/db/src/schema/purchase.ts`; routers `vendor` (`routers/vendor.ts`) and
  `purchase` (`routers/purchase.ts`: `scrapItems`, `scrapGrades`, `lots`, `dcNotes`, `register`,
  `scrapStock`, `seedScrapDefaults`). Weights grams, money paise, percentages basis points.
- Vendors resolve by `nameKey` (letters/digits, lower case) of the name or any alias; one key belongs
  to one live vendor. masters.publish creates active vendors; purchase.receipt / masters.draft holders
  create `draft` vendors inline that a masters.publish holder confirms. `vendor.merge` moves lots and
  aliases to the keeper and turns the merged names into aliases; merged rows stay (`merged_into_id`).
  Brokers (dalal, "K" in a party name) are never vendors.
- Lots: `booking → unload → ok` (booking → ok allowed), `cancelled`. Review Focus 2: OK is refused
  when party − FC > party × `settings.dcTolerancePct` / 10 000 (basis points despite the name, default
  50 = 0.5 %) unless the lot's live weight debit notes (pending or approved) cover the shortfall beyond
  tolerance: Σ kg_diff_g ≥ (party − FC) − floor(party × bp / 10 000) (ruling RP8). The rule sits in
  the OK UPDATE's WHERE (not only in a read before it); keep it there.
- Ledger: OK posts `purchase_lot` (+ FC kg − approved bori) at the scrap store, item_kind
  `scrap_grade`, item_ref `{scrapItemId}:{scrapGradeId}` (`lib/purchase.ts scrapItemRef`), voucher =
  lot id. A note approved after OK posts `dc_note` (− bori) from the `dc_note` approval hook. Cancelling
  an OK lot (masters.publish) posts `purchase_lot_cancel` reversals and is refused if the item+grade at
  that store holds less than the lot put there; when melts record the lot they draw from, tighten
  `lotCancelLeavesStockNonNegative` to "no draw on this lot".
- After OK the stock fields (item, grade, party/FC kg) are locked; rate, bill no, dross stay editable.
  Weights are locked while a weight note or any note with bori is pending or approved.
- Bori is allowed only on debit notes and needs FC kg; Σ live bori (pending + approved + new) < FC kg
  is checked inside the note INSERT, and OK also requires FC − Σ approved bori > 0. On an OK lot the
  bori may take at most the lot's remaining kg (`lotRemainingSql`: postings − pending bori − live
  melt draws), on read and inside the note INSERT; the bori of a pending note is held back from the
  foundry (lots.available and every melt line subtract it), and the `dc_note` approval aborts if
  the deduction would still leave the lot below zero. A note without bori (kg diff, amount) is never
  limited by melts. Caps: lot weights
  ≤ 100 t (1e8 g), rate ≤ ₹10,000/kg (1e6 paise), kg diff ≤ party kg.
- `approval.list` is readable by every role, so a dc_note approval's `meta` carries only number, lot
  and type/reason — never weights or money (rate = amount ÷ kg); `approval.list` also strips other
  keys and the request note for callers without purchase read access. Approvers read the figures
  from `purchase.dcNotes.get`. Merging needs a confirmed (active) keeper.

## Central store (items, GRN, MRS)

- Tables `store_item` and `store_txn` in `packages/db/src/schema/store.ts`; router `store`
  (`routers/store.ts`, builders and shared checks in `lib/store.ts`): `items.list` (any member),
  `items.create` / `items.update` (store.txn OR masters.publish), `receive` (GRN), `issue` (MRS),
  `exchange` (old for new), `cancel` (all store.txn = storekeeper, owner), `balances` and `txns`
  (store.txn OR masters.publish = storekeeper, manager, admin, owner).
- Quantities are integer milli-units of the item's unit (`qtyMilli`, `qty_milli`; 1000 = 1 kg, 1 litre
  or 1 piece), capped at 100,000 units; piece/set/box/bag take whole units. The ledger carries the
  same number in `qty_g` for item_kind `store_item`. Because of that, `stock.balance` and
  `stock.byLocation` return `qtyG: null` for store rows, with `qtyMilli` + `unit` (balance) or
  `byUnit[]` (byLocation); never add grams and milli-units. They also leave store rows out for callers
  without store.txn, masters.publish or analytics.view. The unit is locked once an item has a movement.
  An item can be retired only at balance 0; the name is unique among items with `retired_at` null.
- A GRN or MRS is one `store_txn` row + one ledger row (`store_grn` / `store_mrs`, voucher = the txn
  id, at the active `store` location, never created implicitly: no store location, no posting) + audit
  row in one `atomicBatch`. The ledger and audit rows are `INSERT … SELECT … FROM store_txn`, so they
  land exactly when the document did. An issue's document INSERT holds the balance check
  (`sum(stock_ledger) >= qty`) in its WHERE, so racing issues cannot overdraw; keep it there.
  `lib/store.ts resolveStoreLocation` is the one location resolver for reads and writes.
- Numbers `GRN-{n}` / `MRS-{n}` per financial year (`doc_series`, unique per company, kind, period).
  An exchange takes one MRS (the old out, purpose `exchange`) and one GRN (the new in), linked by
  `exchange_id`. Numbers allocated before a write that then loses a race leave a gap.
- `store.cancel` (RP15): the entry keeps its number and gets `cancelled_at/by/reason`; reversal rows
  (`store_grn_cancel` / `store_mrs_cancel`, same voucher id, `reversal_of` = the original row) are
  inserted first, guarded at write time by "balance minus what the group added stays >= 0",
  `cancelled_at is null`, the item still active and the entry's location still an active `store`
  location (a cancel never puts stock onto a retired item or location: reactivate it first), then the
  mark UPDATE keys on those rows. Either leg cancels both legs. No new number. A second concurrent
  cancel inserts nothing. `diagnoseStoreCancel(db, companyId, txnId)` says why a reversal did not land.
  Who may cancel: store.txn only (storekeeper, owner), any entry, with a reason (ruling PL7RR).
- `clientRequestId` (RP18, max 64) on receive/issue/exchange: unique per company; looked up before a
  number is taken; a unique-index race returns the original; the same id with a different entry
  (kind, item, quantity, purpose, exchange in-quantity) is a CONFLICT. An exchange keeps it on its MRS
  leg. Results carry `replayed` and `cancelled` (a retry of an entry cancelled since must not show it as
  saved stock).
- Other documents that consume store items (a melt's chemicals, LDO; a nitriding log's gas) call
  `prepareStoreDraws` (lib/store.ts) and put its `statements` in their own batch. The last statement
  aborts the whole batch (NOT NULL on `store_txn.id`) unless every draw landed, so the melt cannot
  land without its consumables; catch with `isStoreDrawAbort(e)` and `await prepared.explain()`.
  Use purpose `melt` and `refId` = the cast id, and pass `source: { type: "melt", id: meltId }`.
  At most 40 draws (the abort binds one id each; 40 bind 43 parameters); refId ≤ 64, note ≤ 500;
  skip the call when nothing is drawn (an empty list throws). `ref_id` / `source_id` are opaque ids,
  not foreign keys.
- Draws are marked: `store_txn.source_type` / `source_id` name the drawing document (default: the
  draw's purpose and refId); store-screen entries have NULL. `store.cancel` refuses a marked entry
  ("MRS-12 belongs to a melt; cancel the melt instead"), so a melt's consumption and the store
  register cannot drift apart. The document's own cancel reverses its draws in its batch with
  `storeCancelRows` + `storeCancelMark` per draw (they ignore `source_type`) plus its own "every draw
  reversed" abort, and explains a refusal with `diagnoseStoreCancel`. `store.txns` returns the marker
  so the screen offers "open the melt" instead of Cancel.

## Store buying: indents, purchase orders, GRN against PO, valuation (XE store rows 69 to 73)

- Migration `0061_xe_store`. Tables `store_indent` / `store_indent_line` / `store_po` / `store_po_line`
  / `store_opening_rate` in `packages/db/src/schema/storeBuy.ts`; `store_item.min_milli` / `reorder_milli`;
  `store_txn` gains `rate_paise` (nullable), `value_paise` and `rated_milli` (not null, default 0),
  `rate_pending` (boolean, default false), `po_line_id`, `rejected_milli`.
  Doc types `indent` (`IND-{n}`) and `store_po` (`PO-{n}`) through `nextDocNumber`.
- Routers nest under `store` (so the store module gate applies): `store.indents` (`routers/storeIndent.ts`),
  `store.po` (`routers/storePo.ts`), `store.valuation` / `store.settings` / `store.belowMinimum`
  (`routers/storeValuation.ts`). Pure rules live in `packages/domain/src/store.ts`.
- Actions: `indent.raise` (department heads, store, office, manager, admin), `indent.approve` (manager,
  admin), `po.view` (+ accountant, storekeeper), `po.manage` (office, manager, admin), `store.value`
  (office, manager, admin, accountant), `store.rate` (office, manager, admin, accountant: the rate is
  settled by the bill, not at the gate). Indent: open -> approved | rejected (note required) ->
  ordered (a PO made from it) | cancelled. PO: draft (editable) -> issued -> part_received -> closed;
  cancel only with no live GRN that took goods in (the indent goes back to approved); close short by hand.
  `store.indents.fromReorder` holds "no live indent with this item" in the header INSERT's WHERE plus
  `abortBatchUnlessChanged`, so two clicks give one indent (the loser gets the live one back, `existing`).
  "Live" is `indentCoversItemSql` (`lib/storeBuy.ts`), shared with `store.belowMinimum`: open or approved
  with the item, or ordered while its PO is draft, issued or part received AND that PO has a line for the
  item (an item the PO left out stays reorderable; a PO with no indent does not suppress reorder). The same
  INSERT also holds the stock, unit and levels the quantity came from; on a lost write it re-reads (live
  indent, then "not below its minimum") and tries once more, then CONFLICT. An indent decision reads its
  outcome from the batch (`abortBatchUnlessChanged` right after the UPDATE), never from a later re-read.
  `store.po.issue` holds "vendor still active" in its UPDATE. `items.update` holds the unit and any level
  it validated from the row it read (CONFLICT "… changed; open it again" when they moved).
- Lists page by `limit` + opaque `cursor` and return `{ items, nextCursor }`: `store.indents.list`,
  `store.po.list` (newest first), `store.po.openLines` (oldest order first, cursor `poId/line`),
  `store.valuation.pending`. The web shows "Show more" on the indents, orders and rate-pending lists and in
  the GRN form's order-line picker; a picked line is "gone" only once every page is loaded.
- GRN against PO: `store.receive` takes `poLineId`, `ratePaise` and `rejectedMilli`. The room check
  (`poLineReceiveGuard`, ordered x (1 + tolerance) minus live GRNs) is in the document INSERT's WHERE, so
  racing GRNs cannot overrun; `poStatusSync` runs in the same batch, and again on `store.cancel`. An order
  a full delivery closed still takes a top-up within the tolerance (`poTakesDeliveries`,
  `poTakesDeliveriesSql`); one closed short by hand takes none. "By hand" is `poClosedByHandSql`:
  `close_note` set (only `store.po.close` writes it, always non-empty), or `closed_by` set; never
  `closed_by` alone, because deleting the person nulls it. A GRN replay key reused with another
  `poLineId` or `rejectedMilli` is CONFLICT; an exact resend replays even after the PO closed. Tolerance:
  `company.settings.storePoOverReceiptBp` (default 500 = 5 %, max 5000), written with `settingsPatchSql`.
  `qtyMilli` may be 0 when `rejectedMilli` > 0: a fully rejected delivery is recorded (vendor history) with
  no stock and no value, and does not count as goods in on the order.
- Rates: against a PO line the line's rate holds; a different rate, or any rate on a GRN with no PO,
  needs `store.rate` (FORBIDDEN otherwise; the audit keeps `ratePaise` and `poRatePaise`). With no rate the
  GRN is `rate_pending`: valued at the item's average when it lands (the average does not move), or unrated
  at 0 when nothing rated is held. `store.valuation.setGrnRate` (store.rate) sets it later, only while no
  live MRS of the item was written after the GRN (`storeOutSinceSql`, in the UPDATE's WHERE too).
- Valuation (weighted average, `lib/storeValue.ts`): every `store_txn.value_paise` and `rated_milli` is
  frozen at write. The average is held value over RATED held quantity, so stock with no rate never pulls it
  down. MRS: takes rated stock first, valued at value x part / rated, computed in SQL inside
  `storeTxnInsert` (`issueTakeSql`); the issue that takes all rated stock takes all the value. Old GRNs from
  before 0061 are unrated (shown as "rate not set"); `store.valuation.setOpeningRate` (store.rate) inserts a
  `store_opening_rate` row that rates the unrated quantity held at that moment (computed in the INSERT) and
  closes any pending GRN it covered. Held qty/value/rated sum live txns plus opening rates; nothing is
  clamped and the month report adds up (opening + in - out + rated = closing).
- Cancel keeps values exact: `storeCancelRows` also requires, group-wide, that no live MRS of the item was
  written after a group GRN that carries a rate or a value (commit order by `rowid`: `created_at` and
  `server_seq` are read before the batch), and that the unrated quantity held stays >= 0 (an opening rate
  already rated it). An unrated GRN (every GRN from before 0062, a pending one with no average to borrow)
  holds no money, so it still cancels after later issues. Refusal, read time and after a lost write
  (`diagnoseStoreCancel`): "Stock from this delivery has already been issued. Record a return to the vendor
  instead." A GRN that accepted 0 is never blocked. The rowid order survives a backup restore because
  `exportCompanyPayload` reads every table `order by rowid` and the restore inserts in payload order.
- Exchange: value follows units (`exchangeInTake` = `issueTake` over the old leg): the new leg carries the
  old leg's money on as many units as came back; with fewer in than out the rest is spent, so the average
  does not move.
- GRN rate from someone without `store.rate`: `ratePaise: null` is the same as omitted (pending with no PO,
  the order's rate against a PO line); any other rate that differs from the PO line is FORBIDDEN.
- MAINT and others read an issue's value with `storeIssueValuePaise(db, companyId, storeTxnId)` (a number;
  0 for a non-MRS, cancelled, missing or other plant's entry). Issues take rated stock first, so an issue
  bigger than the rated stock is only partly valued (the unrated part counts at 0). Pass `{ detail: true }`
  as a 4th argument for `{ valuePaise, qtyMilli, ratedMilli, fullyRated }`; show a spares cost as complete
  only when `fullyRated`. Rates are always per store unit (per kg, never converted to the plant's weight
  unit).
- Web: `/store/buy` (tabs indents, orders, value: rate not set, deliveries waiting for a rate, opening
  rate), `/store/po/new`, `/store/po/$id` (+ `edit`, lazy A4 `print`), reorder levels on the item page, PO
  line / rate (read-only without store.rate) / rejected on the GRN form, Today tile `TodayStoreLowTile`
  (store.txn, store module on) with one-click `store.indents.fromReorder`. Strings in i18n `store2`.

## Foundry (casts, melts, spectro, close-out)

**Foundry web (W2-FD-W):** `/casts` (list, trace box), `/casts/new`, `/casts/$id` (tail panel, melts, trace tab, cost card for purchase readers, close and cancel), `/casts/$id/melt/$meltId` (the stepper; `$meltId` is a draft, a locked melt as a read-only sheet with the correction request, or `new`), `/casts/$id/certificate` (staff copy), `/casts/inbox`, `/foundry/stock`, `/masters/furnaces`, `/masters/alloys`, `/reports/foundry-yield`, the Today Foundry tile and the Foundry nav entry. A chemical that is not in the store is typed with one of the store's units (`CHEMICAL_UNITS` in `melt-form.ts`, equal to `storeUnits`; the server refuses g, l, ml and pcs; BACKLOG 78). Rules the tests hold: `@orrn/i18n/refusal-foundry` is imported in `features/foundry/errors.ts` (every foundry screen reaches it through `foundryError` / `ErrorLine`; never show `error.message`) and in `features/approvals/review-sheet.tsx` (the approvals sheet shows foundry refusals without loading a foundry screen); any other module that shows a foundry refusal imports it the same way, the lock gates come from the server's `melts.preview` of the SAVED draft (a spectro result or a save refreshes it) and are said through `GATE_KEY`, every figure stored (burn, yield, verdict, tail) is the server's (`melt-form.ts` only previews while typing and never sends one), selects inside a `Field` use `FieldSelect` (a bare `NativeSelect` has no accessible name), search parsers live in the no-import `features/foundry/search.ts`, and `foundry.*` is a lazy dictionary (the floor parts carry gu: `GU_FLOOR_NAMESPACES`; the certificate, masters and yield report read English in gu). `@orrn/domain` declares `sideEffects: false` so its foundry maths used by lazy screens does not enter the `/` closure. The `/preview/foundry*` URLs redirect to the real screens; the fixture components are gone.

- Tables in `packages/db/src/schema/foundry.ts` (`return_stream`, `cast`, `melt`, `melt_input`,
  `melt_output`, `melt_chemical`, `spectro_result`); router `foundry` (`routers/foundry.ts`), shared
  SQL in `lib/foundry.ts`, maths in `@orrn/domain` (`meltBalance`, `castTail`, `CAST_ALLOYS`).
- Return streams: the foundry sheet's 9 `charge` streams (INGOT, PLANT-SCRAP, DISCARD, DROSS-INGOT,
  BEND-LOG, HILL-METAL, PIT-METAL, TENDIS, DROSS-METAL) plus 2 `byproduct` streams (DROSS, FE).
  Codes are stable keys other modules post to (press discard → DISCARD, ends / QC rejects →
  PLANT-SCRAP); code and kind never change after create. They sit at the plant-scrap (`wip`)
  location. `seedDefaults` (masters.publish or cast.enter) and every `casts.open` add missing ones. `returnStreams.opening` (masters.publish, W2-FD-W) posts a stream's go-live balance once (an `opening` ledger row at plant scrap, voucher = the stream), from the Return streams panel on `/foundry/stock`; without it a fresh plant's first melt cannot take metal from a stream.
  A melt may not take more from a stream than its balance at plant scrap: the net kg (charged minus
  returned to the same stream) above the balance is refused "Only N kg of <stream> is in stock", checked on read
  and again inside the batch. A fresh plant has no balances, so the owner enters one opening entry per stream
  (`returnStreams.opening`, once per stream) before the first melt can take metal from it.
- A cast is a campaign: `casts.open` (cast.enter) takes its number from the doc series (`K31`, month
  letter + monthly seq, year stored). Status `open → closing → closed` (`closing` = waiting on a
  `cast_close` approval; rejected → `open`). Never use `cast` unquoted in raw SQL (it is a keyword):
  interpolate `${cast}` or `sql.identifier("cast")`.
- **Legacy `melts.create`** (cast.enter) still exists (the e2e chain, the portal tests and about 170 server tests use it) and
  posts on create, but it now runs `meltLockGates` too: no logs, a balance beyond 3 % without `balanceNote`, a spectro reason
  (optional `spectroReason`; create has no result) and the active furnace's capacity refuse with the gate sentence and
  `meta.gates`. No web or phone screen calls it; the stepper's `melts.save` then `melts.lock` is the way. It is ONE batch: cast `melt_count + 1` (guarded: still open, billet store
  and plant scrap still active, output streams still active) → melt row (INSERT … SELECT from that
  cast) → one guarded INSERT … SELECT per input line (lot still OK with remaining ≥ kg; stream still active and
  `charge`) → `foundryAbort` (NOT NULL on `melt_input.id`) unless every line landed → outputs,
  ledger rows (VALUES; the abort makes them safe) → `prepareStoreDraws` statements for store chemicals
  (ruling RP17, purpose `melt`, refId = cast id, `source` = the melt; its own abort) → chemical
  lines (each with its MRS id in `store_txn_id`) → audit. Catch
  `isFoundryAbort` / `isStoreDrawAbort` and explain from current state.
- Ledger of a melt (voucher `melt`, line = melt_input / melt_output line): − `scrap_grade`
  `{item}:{grade}` at the lot's scrap store per lot line, − `return_stream` at plant scrap, + `billet`
  item_ref = cast id at the billet store, + DROSS / FE / returned charge streams at plant scrap.
  A lot's remaining kg = its ledger postings (OK, D/C deductions, cancel) − Σ kg of live melt lines on
  it − the bori of a pending D/C note (`lotRemainingSql`; the postings are read by voucher on the voucher-line unique
  index, never by item_kind, or every scrap row is scanned per lot); `lotCancelLeavesStockNonNegative`
  refuses cancelling an OK lot any live melt has drawn from.
- Balance (spec P15): `meltBalance` — loss above 3 % of the input (`lossG × 10000 > inputG × 300`) or
  any output above input warns; warnings are returned and stored on the melt (`melt.warnings`), never
  block. Burn loss up to 3 % per melt (`allowed_burn_g`) counts as explained at close-out.
- Close-out (spec E4, Q59-A, cast.close: supervisor, manager, admin, owner; `casts.close` and `casts.closePreview`). The
  foundry **counts the billets physically** (`billetsOnHand: { count, kgG }`, pieces and grams weighed together) and the
  server finds the tail: produced (Σ logs of LOCKED live melts) − billets the press used (`castPressReturnsSql`: −Σ billet
  rows with voucher_type press_run / press_run_reopen, per cast) = ledger on hand; **tail = ledger on hand − counted**; the
  adjustment = counted − ledger. Clients never send a tail or a verdict. Furnace burn and bundles are shown beside the tail,
  never in it. Any non-zero tail needs a `cast_tail` reason code (three refusals: the press used X kg more than the store
  held, X kg is not explained, the count finds X kg more than the ledger). **The 3 % rule:** |tail| above 3 % of produced,
  or billets short (on hand below 0, D22), also sends the cast to `closing` and an approval `cast_close` (never the
  requester; applied by `lib/approvalApply.ts`, which posts one `cast_tail` ledger row of the frozen adjustment on approve and
  nothing on reject; a retired billet store refuses the approval until it is reactivated or the close is rejected). Otherwise
  the cast is `closed` and the same batch posts the `cast_tail` row when the adjustment is not 0. **The counted billets stay
  in stock** under the cast and a later press run may use a closed cast. A draft melt blocks the close. The close UPDATE is
  guarded by the cast's `server_seq`, `melt_count`, draft count = 0 and the on-hand read at write time; replay by
  `clientMutationId` ("cast.close"). While a cast is `closing` the press's on hand for it is the ledger plus the frozen
  adjustment (counted − used since the count), so the D22 short and the write-time guard agree. BACKLOG 55
  (`castPressReturnsSql` returned 0) is FIXED: a cast whose billets went to logged runs closes with no reason.
- **Per-cast billets on the press (I-1c).** `press.runs.billets` rows may each name a `castId` (the run's own cast must appear
  on at least one row, gate `billet_cast_mismatch` = "no row of the run's cast"). A row naming another cast is refused when
  that cast's alloy is not the run's ("Billets of K are 6061; this run is 6063"); another cast of the same alloy is allowed.
  `press.runs.close` posts ONE billet ledger row per cast, each guarded on that cast's own stock, and billets-short is per
  cast. `casts.trace` lists every non-void run with a billet row of the cast, marking `mixed` runs (bundles carry the run's
  own cast).
- Melt stepper (W2-FD-S, `routers/foundryMelt.ts`, melt.enter: foundry, supervisor, owner): `melts.save`
  writes a DRAFT (no ledger, no MRS, lots keep their kg; every sum counts status = 'locked' only);
  `melts.lock` checks the gates (`meltLockGates`: times in sheet order, input and logs present, capacity,
  more out than in needs a balance note, spectro not passed needs a reason, alloy other than the cast's
  needs a reason) then posts ledger + MRS in one atomicBatch (≤ 100 params per statement, per-lot abort
  on remaining < 0); replay "melt.lock". `melts.discard` drops a draft. No edit after lock: `requestCorrection`
  (melt.correct, reason kind `melt_correct`) → approval `melt_correct` → `correct` reverses the locked melt
  and opens a draft copy (`corrects_melt_id`). Spectro: `spectro.enter` (typed, reason), `spectro.void`
  (draft only), every result judged against the alloy limits (`spectroJudge`). Masters:
  `foundry.furnaces.*`, `foundry.alloys.*` (masters.publish). Reads: `casts.trace`, `casts.traceBundle`,
  `casts.cost` (purchase readers), `stock.billets`, `analytics.foundryYield`. Furnace readings:
  `readings.add` (typed), `readings.simulate` only with FOUNDRY_SIMULATOR=1 (owner-only bring-up, Q46/Q47).
- **Lock posts, a draft does not.** Every sum counts `status = 'locked'` and not `cancelled_at`. Melt status is `draft | locked |
  cancelled | corrected` (a discarded draft is `cancelled` with `locked_at` null; `melts.correct` marks the original
  `corrected`, and its copy names it in `corrects_melt_id` and copies the latest live spectro result so the copy locks without a
  new sample). The lock re-reads the latest live spectro result at write time and refuses "The spectro result changed; check
  it and lock again" if a void or a newer attach slipped in. A result judged for another alloy (the limits snapshot's alloy is
  not the melt's) makes `spectroVerdict` null and `spectroNeedsNewSample` true: the gate asks for a reason or a new sample.
  **Deciding spectro result:** `decidingSpectro` in `@orrn/domain` and the server's `latestSpectro` take the latest live result
  that **has values** (`spectroHasValues`: `values_ppm` has keys; ties by `server_seq`); a photo-only result never replaces typed
  numbers, and the certificate, the lock gate and the phone all use that one rule. Spectro attach with an empty file and typed
  numbers needs `entryReason` (stored as `source: "typed"`).
- `melts.cancel` (cast.close only since W2-FD-S, open casts only): moves the cast's `server_seq` (so a close
  that read the figures before refuses), marks the melt, reverses every melt ledger row
  (`melt_cancel`, `reversal_of`), cancels its MRS draws through `storeCancelRows/Mark`;
  refused when the cast's billets on hand are below the melt's logs (the press used them), or while a
  drawn store item or the store location is retired (reactivate first; `storeCancelRows` holds the
  same rule at write time and the cancel's "every draw reversed" abort fails the batch).
- `lots.available` (RP9) is the foundry's lot list: remaining kg by lot and by item + grade, never
  rates, party kg, vendor, bill or D/C figures (a pending bori is folded into `stockG`, never shown on
  its own). Readable by cast.enter, cast.close and purchase readers. `casts.list` `meltCount` = live
  melts; `casts.get().cast.meltCount` = every melt ever added (cancelled included).
- Melt inputs: output streams (returned charge streams, DROSS / FE) are re-checked active (and of
  their kind) inside the melt's first UPDATE; melt times may start at most 7 days before the cast
  was opened. The demo seed reset (`apps/server/src/dev-seed.ts`) deletes the foundry and store
  rows before the lots and locations they point at; a new table with a RESTRICT FK to a demo row
  must be added there too.
- `spectro.attach` (cast.enter): file as base64 text ≤ 1 MB decoded (image/jpeg|png|webp, pdf, csv,
  text) and/or values in percent stored as integer ppm (`values_ppm`); `casts.get` lists results
  without the file, `spectro.file` returns it. Moves to R2 later.
- `clientRequestId` on `casts.open` and `melts.create`: a repeat returns the first; the same id for
  another cast (or alloy) is a CONFLICT.

### Foundry and press contracts from migration 0028 (FP-W2)

- Foundry: `furnace`, `alloy`, `alloy_limit` (ppm min/max per element), cast `alloy_id` + cancel
  columns (status +`cancelled`), melt `status` draft|locked|cancelled|corrected (SQL default `locked`: the PL5
  create path posts on create), nullable times/dips for drafts, `furnace_id`, `alloy_id`, `yield_bp`,
  `spectro_reason`, `locked_at/by`. Spec names map onto PL5 columns: metal_in_g = `input_g`, burn_g =
  `loss_g`, balance_bp = `loss_bp`, balance_reason = `balance_note`. Spectro typed ppm columns +
  `verdict` + `limits_snapshot` + `al_source` + `file_key` + void columns (migration `0036_foundry` adds `melt_reading`, the melt
  alloy reason and correction link, billet length and diameter on outputs, spectro source / entry reason and the cast tail reason). Maths: `meltBalance`
  (lock shape `{lotsG, streamsG, logsG, drossG, feG}`), `castTail({producedG, onHandG, creditedG})`
  (3 %), `spectroCheck` / `spectroVerdict`, `meltLockGates`, `furnaceLoad`, `ALLOY_LIMIT_SEEDS`.
- A draft melt must not count against a lot or post anything: readers that sum melt lines filter
  `melt.status = 'locked'` (W2-FD-S). 0028 rebuilds `melt` and refuses to run (NOT NULL failure on
  `__w2_melt_guard`) when melts already exist, rather than cascading their lines away.
- Cast numbers: `castSeriesStart` {period, start} now feeds `allocateDocNumbers` for type `cast`
  (the month's first seq); `castNumberParts`, `parseCastCode`, `isSeriesCastCode` in `@orrn/domain`.
  FINAL-FIXES-4 (FP-FD-02): Settings > Standards > Cast numbers ("Cast number series starts at", `settings/cast-book-card.tsx`)
  writes it through `foundry.casts.setSeriesStart` (masters.publish; the UPDATE itself refuses a month that already has a
  cast; audit `foundry.castSeries.set`). `casts.open` takes an optional `legacyCode` (migration `0042_cast_legacy_code`,
  `cast.legacy_code`, upper case, single spaces, up to 20 of letters, digits, space and `- / . _`, unique per plant by a
  partial index): shown beside the series number on `/casts`, the cast page and the certificate, returned by `casts.get`
  / `list` / `trace`, and found by `casts.list` `number` (series code OR legacy code) so the trace box finds an imported
  old cast by its paper code.
- FINAL-FIXES-4 (FP-FD-11): a spectro result with stored bytes reports `hasFile` (`casts.get`), and `casts.trace` melts
  carry `spectroFile` ({ id, fileName }, newest live result with a file). Web: **View file** (`spectro-file-link.tsx`)
  on the stepper, the locked melt sheet, the trace tab and the certificate (screen only) fetches `foundry.spectro.file`
  (any member of the plant; the bytes sit in D1, not R2, so there is no signed URL) and opens a blob in a new tab.
  Phone: the locked melt sheet and the draft's spectro show **Open the file on the web** (`meltWebPath`).
- FINAL-FIXES-4 (FP-FD-19, BACKLOG 75): `analytics.foundryYield` adds `byStream` (kg charged from each return stream
  across the range, biggest first), and `lotsG` / `streamsG` on every row and in the total; the report shows
  "Metal in by source" and the CSV carries "From lots kg" / "From return streams kg".

## Foundry depth (XE parity lane FOUNDRY, rows 41-47 and 50; migration 0063)

Rides the `foundry` module (no new module key; ROUTER_MODULE `foundry` gates every mutation). Tables in
`packages/db/src/schema/foundryDepth.ts`, routers `routers/foundryDepth.ts` (`foundry.homog`, `foundry.logs`,
`foundry.billets`, `foundry.rejects`) and `routers/foundryPlan.ts` (`foundry.chargeMix`, `foundry.casts.dataSheet`),
shared SQL in `lib/foundryDepth.ts`, pure rules in `@orrn/domain` `foundryDepth.ts`. Actions (append-only in
PLANT_ACTIONS): `foundry.homog`, `foundry.homogRelease`, `foundry.logs`, `foundry.billets`, `foundry.reject`, `foundry.plan`.

- **Logs vs billets are told apart by location kind**, not by item: the `billet` item (item_ref = cast id) sits at
  `billet_store` (logs as cast), `billet_rack` (cut billets) or `press_floor` (one press's billets; `location.press_line_id`
  is required for that kind, another plant's press is Not found). Voucher types `log_receipt`, `billet_cut`, `billet_issue`,
  `foundry_reject`. A cut debits the store and credits the rack (billets) and the end-cut stream (scrap, default PLANT-SCRAP);
  an issue moves rack to a press floor; a reject debits a place and credits a return stream (scrap).
- **Cast tail** = melt logs + bought-in receipts - on hand - press credited - foundry out (`castFoundryOutSql`: the net of
  `billet_cut` and `foundry_reject` billet rows). `castCloseCheck` counts foundry out as credited. Never post a cut or a
  reject without its paired credit, or the tail drifts.
- **Press close draws where the billets are** (`pressDraws`): from the run's press floor when an active `press_floor`
  exists for the line, whatever it holds (floor reality wins: a short floor goes negative, `press.runs.preview` and `close`
  return `floorShort` and the screen warns, never blocks; a count corrects it). With no floor: the cast's kg on the active
  racks first (each rack row guards its own kg at write time), then the billet store for the rest; a plant with no rack
  stock of the cast draws everything from the store as before. No setting: making a press floor is the switch. A floor that
  holds any cast (negative included) cannot move to another press (`stock.locations.update`).
- **Melt cancel and correction** reverse the melt's logs at the billet store, so they also need the store (not only the cast
  total) to hold the melt's logs after cuts or issues (`meltLogsPlace`, read and in the UPDATE).
- **Bought-in logs (#42):** `logs.receive` makes a closed `cast` with `source = 'bought_in'` (number = the receipt number `OL-n`,
  doc type `log_receipt`), the `log_receipt` row and a + ledger row at the billet store, in one batch. Melts, close and cancel
  refuse it because it is closed. The mill test certificate rides the die-files R2 bucket ticket flow
  (`{co}/dies/mtc-{receiptId}/{fileId}`, purged with the plant by `dieFilesPurge.ts`); `mtcUrl` mints the signed link.
- **Homogenizing (#41):** `homog_batch` (doc type `homog`, `HB-n`) on a furnace of `kind = 'homogenizing'` (melts refuse that
  kind; `seedDefaults` only checks melting furnaces). One `in_furnace` batch per furnace (partial unique index). Soak is ageing's
  `soakCompliance` with a 60 min reading hold and 30 min over-temperature grace (`homogSoak`). `out` freezes the verdict;
  `release` passes an ok soak, holds a failed one unless a note is given. No ledger rows. Plant setting
  `settings.foundry.requireHomogenizing` (default off; off is fully off): one allowance per cast for every way logs leave the
  billet store. Pieces: a cut and a whole-log issue from the store use released pieces (`homogPcsUsedSql`, re-checked in the
  batch by `homogPcsAbort`). Kg: a press with no floor taking logs from the store is the close gate `billets_not_homogenized`
  (released kg + `homogToleranceBp` of it, default 200 = 2 %, ≥ kg used by cuts, store issues and store press draws;
  re-checked in the close batch). Switching the setting on stamps `requireHomogenizingSince` (epoch ms,
  `applyFoundrySettingsEdit`): only cuts, issues and press draws from then on count as used (a reopen counts by the time of the
  row it reverses); null = count everything. Released pieces and kg have no time bound (lenient). The way out of a wrong batch
  (`settings.update`, owner/admin): switch the setting off and on (forgets earlier use, not a too-light released kg), turn it off for
  the close, or raise `homogToleranceBp` (API only, no field on the card yet). 6xxx = a code that starts
  with four digits from 6, optionally behind `AA`, `AW` or `EN AW` (`alloyNeedsHomogenizing`; the alloy master has no series).
  A load re-checks pieces on batches against the cast's logs in its batch.
- **Reject registers (#43):** reason kinds `log_reject`, `billet_reject` (seeded per plant; "other" needs a note).
- **Charge mix (#47):** `suggestChargeMix` is a two-phase simplex (`solveLp`) on typical chemistry per scrap item and per
  return stream (`charge_chemistry`, edited with masters.publish at `/foundry/chemistry`). It never writes a melt; the web
  panel on the charge step is display only. Cost (lot rates; streams cost 0) is sent only to reports.read or purchase.receipt.
- **Casting plan (#46):** `routers/foundryCastPlan.ts` (`foundry.castPlan`). `propose` sums REG's `planBilletNeed` per
  production press plan (draft or released, window starting in the range, at most 40 plans and 31 days) on the plan's first
  plant day, less the billets the plan's logged runs already used (they left the stock too), then `castingPlan` takes off
  billet-item stock by alloy and metal to come (accepted lines in full; an opened line less what its cast MADE: billet rows of
  voucher `melt`, `melt_cancel`, `log_receipt`, never cuts or issues, which only move billets). Cast size = the largest active melting furnace. `accept`/`update`/`drop` are
  `foundry.plan` (`accept` takes a `clientRequestId`); `open` is `cast.enter` and opens the cast (doc series, return streams, `cast.open` audit) in the batch that
  marks the line opened, aborting if the line is no longer accepted. Lines with no alloy are reported, never planned.
- **Replay keys:** `logs.receive`, `billets.cut`, `billets.issue`, `rejects.create` and `castPlan.accept` take a
  `clientRequestId` (audit-row record, `openFloorReplay` before any check or doc number, `keyedBatch` answers the first result
  even when a duplicate trips a stock abort). The web forms send `useRequestKey` keys (`features/foundry/request-key.ts`). A
  bought-in cast (`source = 'bought_in'`) never blocks the cast book's start for its month.
- **Buddy:** every foundry-depth write is a `paths` deny in `lib/buddy/decisions.ts` until reviewed for drafts.
- **Web:** `/foundry/homog`, `/foundry/homog/$id`, `/foundry/logs`, `/foundry/billets` (`tab=stock|cut|issue`),
  `/foundry/rejects` (`kind=log|billet`, `from`, `to`), `/foundry/chemistry`, `/casts/$id/sheet` (A4 data sheet, a paper:
  `paper-guard.test.ts`), linked from the `/casts` header. Strings in the `fdy2` namespace (`packages/i18n/src/fdy2`, en+hi).
  Refusals go through `ErrorLine` and `@orrn/i18n/refusal-foundry` like every foundry screen.

## Ageing (contracts W3-AG-C, server W3-AG-S, web W3-AG-W)

D31 brought the lane back to the hub. The satellite pushed `wt/W3-AG-C-omafranky` @1ebdd0d7 (and `wt/W2-FD-S-omafranky` @ddf3bd9c for the foundry); both are superseded, not merged (D32: the hub's lanes win; 8 satellite test cases were ported into W2-FD-S). Cheat-sheets: `.fp-build/reports/W3-AG-C-cheatsheet.md` (contracts) and `.fp-build/reports/W3-AG-S-cheatsheet.md` (procedures, inputs, outputs, permissions, refusals for the web and native lanes).

- Flow (spec `2026-10-24-orrn-fp-ageing-design.md`): press log → trolley (`ageing_row` from a logged press-run line, a typed line, or a whole packed bundle) → oven cycle on a recipe → readings → hardness → release → pack draws pieces from released rows (`bundle.ageing_row_id`). No stock-ledger row anywhere in ageing; the oven is not a location; trolley kg are theoretical.
- Tables (`schema/ageing.ts`, migration `0039_ageing`): `ageing_oven`, `trolley`, `ageing_recipe` (one active per alloy + temper + kind), `ageing_batch` (`AG-n`, one unfinished per trolley, one `in_oven` per oven, recipe snapshot copied at start), `ageing_row` (pack reads `die_id`, `length_mm`, `pcs`, `packed_pcs`, `scrap_pcs`, `rework_pcs`), `ageing_temp_log` (typed / telemetry / simulator; feed rows unique on batch + source + at), `ageing_hardness`. ×10 integers for °C and hardness.
- Statuses: batch `loading → in_oven → out → released | held → closed`, `void`; the board phase splits `in_oven` into heating / soaking (derived). Row `pending | held | released | closed | void`. Rules are pure in `@orrn/domain` `ageing.ts` (`soakCompliance`, `hardnessSummary`, `ageingReleasePlan`, gates, `bundleAgeingState`, `dispatchAgeingRefusal`).
- `bundle.status` keeps its four values. A bundle's ageing state is derived (`not_aged | in_ageing | held | aged`); dispatch refuses `in_ageing` and `held` always and `not_aged` only with `settings.ageing.requireAgeing` (default off; bundles packed before `requireAgeingSince` stay dispatchable).
- **Soak (Q56-A, Q57-A).** `soakCompliance` counts minutes at the recipe temperature within tolerance, and **each reading counts for at most 15 minutes**: a longer gap is `unknownMin`, so the operator logs a reading at least every 15 minutes or the soak comes up short. A reading above the band gets 15 minutes of grace before it counts as over-aged. A batch releases the lines that passed and holds the rest; `qcVerdict` turns to `pass` when a retest clears the last held line. Approving an override never releases by itself.
- **Chunking.** A trolley of any number of whole bundles releases: the bundle UPDATE is chunked at **45 ids** (each id binds twice, D1's 100-parameter limit). Any new statement that lists bundle ids in an ageing batch follows the same chunk.
- Defaults the owner may change (Q53 to Q58, all "as built"): ageing sits between press and pack and gives `bundle.status` no new value; press, supervisor and operator load and record; supervisor or manager releases; a trolley is free again when its batch closes.
- Actions: `ageing.load` / `ageing.record` (press, supervisor, operator), `ageing.release` (supervisor, manager), `ageing.view` (+ operator). `ageing.enter` stays as the station umbrella key. Override: approval `ageing_override` (owner, admin, manager); the requester never approves.
- Reason kinds: `ageing_hold`, `ageing_rework`, `ageing_scrap`, `ageing_abort` (void / abort), `ageing_reject` (the QC verdict release writes on a failed line: under_aged, over_aged, no_readings, hardness_low, too_few_samples).
- Refusals: the router throws `ageingRefusal(code, vars)` (`lib/ageingRefusals.ts`); every sentence maps to `ageing.refusal.*` in en, hi and gu. The table is `@orrn/i18n/refusal-ageing` (`AGEING_REFUSALS`), NOT in the shared `SERVER_REFUSALS`: it registers itself on import (`registerRefusals`, as `refusal-foundry` does), so an ageing screen (web route chunk or native screen) imports it once, and so does every screen that can show an ageing refusal from another module: the bundle restore / void screen (a restore can refuse with `not_released` or `draw_over`), the pack screen, dispatch; the `/` entry never carries it (`check-route-budget.ts` fails on `ageing.refusal.` in the `/` closure). `refusal-ageing.test.ts` checks it against `refusal-sentences.ts` `ageingSentences()`. `ageing` is a whole floor namespace in `GU_FLOOR_NAMESPACES`.
- `OVEN_SIMULATOR=1` (+ optional `OVEN_SIMULATOR_PROFILE=normal|under|over|dip`) (set in `apps/server/wrangler.local.jsonc` vars for local dev and e2e) lets `ageing.batches.simulate` post a simulated curve (`lib/ageingSimulator.ts`), local only, refused in production, labelled simulated.
- Server (W3-AG-S): `routers/ageing.ts` (masters, batches load → start → temp → out → hardness → release / hold / unhold / requestOverride / rework / discardRemaining / split / void / simulate, `packSource`, `bundleTrace`, `forOrder`), `reports.ageing`, `POST /collector/ageing/readings` (`lib/ageingCollector.ts`, node-signed, per `device_id`), pack's draw guarded inside its batch (`drawAgeingRowStatements`: released, non-bundle rows only; audited `ageing.draw`). A bundle void (Q60-A): while the row's batch is released/held the pieces go back on the row (`ageing.restore`); once the batch is closed nothing reopens, the pieces are written off as loose aged stock (the bundle's ledger void + `ageing.writeOff`), and a restore of that bundle undoes the write-off without drawing the row (`ageing.writeOffUndo`), dispatch's `assertDispatchAgeing` (scan, add, reserve, complete), `agedG` on the strip, Today's `ageing` tile (`inOven`, `held`, `out`) for `ageing.view`, `settings.ageing` via `company.updateSettings` (`requireAgeing` with no day starts today). Whole-bundle rows load with packed 0, are marked aged at release (`bundle.ageing_row_id` = its own row, row closed) and never feed pack. Rework moves held pieces once; press-line loaded pieces count in the line's cut length (round(Σ (pcs − rework_pcs) × length_mm / cut_length_mm), so a split keeps the count). A batch with rework or discard is never voided; a rework successor only while still `loading` (ageing.release), which undoes the rework. Migrations `0040_ageing_2` (indexes, `ageing_temp_log.device_id`) and `0041_ageing_3` (`ageing_hardness.pass` nullable: null = a sample of the other method, not deciding). Dev seed: PR-8's line on AG-1 (T-1, released on an approved override) and AG-2 (T-2, in OV-1, simulator curve); 10 pcs left to load.
- Web (W3-AG-W, `apps/web/src/features/ageing`): `/ageing` (ovens with the batch, stage timer and a line of readings; trolleys; held batches; polls every 30 s), `/ageing/load`, `/ageing/batch/$id` (stage stepper; the one primary action is `nextAction` in `model.ts`; sheets in `batch-sheets.tsx`), `/ageing/history`, `/reports/ageing` (server paged, CSV walks every page), `/masters/ovens|trolleys|recipes` (`masters-pages.tsx`), Settings → Standards card (`settings-card.tsx`), Today's tile (`today.oven.*`, not `today.ageing.*`, which is stock age), nav "Ageing" (More, `ageing.view | ageing.enter`, module `ageing`), the approvals sheet's figures (`approval-figures.tsx`), the bundle page's badge (`bundle-trace.tsx`, with the void sheet's outcome: pieces go back while the batch is open, written off once it is closed), the order line's piece breakdown (FINAL-FIXES-4, FP-AG-15: `order-aged.tsx` under the balance strip, loaded / in the oven / out not tested / held / released to pack / packed from `ageing.forOrder`; hidden for a line that never went to a trolley), the pack Source step's trolley picker (`ageing.packSource`; picking a line sets its cast and copy and fills an empty cut length; `ageingRowId` goes into the receipt and the draft; `requireForPack` blocks Next). Route files carry no `validateSearch` for ageing (the pages parse their own query in the lazy chunk; nine new routes still cost the `/` entry about 0.9 kB gzip). The feature root (`hooks.ts`) imports `@orrn/i18n/refusal-ageing`; dispatch refusals of a bundle in ageing are matched locally in `scan/scan-outcome.ts` (`ageingDispatchRefusal`) so the scan screens do not load the table. Never show `error.message`: `RefusalNote` / `serverRefusal`. The `ageing` namespace is split into `ageing.en.ts` (base) and `ageing.web.en.ts` (screens), gu in `gu-more/ageing.ts` and `gu-more/ageing-web.ts`.
- Specs: `ageing.spec.ts` (board, load, batch, release, hold, override with the manager's approval, rework and void, bundle badge and void note, history, report, Today, viewer) and `ageing-masters.spec.ts`, 375 / 820 / 1280, group C. Not built: typed (manual) trolley lines on the load screen, a device screen for the collector. The phone station is described under Native rules (Ageing on the phone).

## Quality (XE parity lane QA, module `qa`, migration 0058)

- Shape: about seven checkpoints on documents orrn already has, not one table per paper. One table `qa_check` (`schema/qa.ts`, `0058_xe_qa.sql`) holds every check: `incoming` (scrap lot or store GRN, row 22), `first_piece` and `in_process` (press run, 24 and 39), `clearance` for the next stage (lot, run, ageing batch, cast; 23), `dimension` (25), `mechanical` (26) and `ultrasonic` (27). Which document a kind takes is `QA_KIND_SUBJECTS` (`@orrn/domain` `qa.ts`). Each "register" is `qa.checks.list` filtered by kind (and stage for clearances); never add a register table.
- The server computes every verdict: `dimensionVerdict` (nominal plus or minus tolerance, in µm) and `mechanicalVerdict` (against the temper picked, else the section's quality plan temper; hardness falls back to the ageing batch's lowest deciding sample on the temper's scale). Hardness is compared only on the temper's own scale (`hardness_method`, Webster or HB; the sheet sends `hardnessMethod`, omitted = the temper's): another scale leaves hardness in `flags.unchecked`, neither pass nor fail. A mechanical test with no temper, or where nothing with a minimum was compared, is result `unchecked` ("Not checked"), never `pass`. The client sends readings only. Other kinds take the person's pass or fail.
- Quality hold (row 29): `qa_hold`, separate from the sales hold `bundleHold`; one open hold per bundle (partial unique index), the row stays as the log after `qa.holds.release` (note required). Only stock (`available`) that is on no open dispatch (draft or reserved) goes on hold, like the sales hold: "take it off the load first". A held bundle never leaves: `assertNoQaHold` (`lib/qa.ts`) runs next to `assertDispatchAgeing` in every dispatch load path of `routers/dispatch.ts` (scan and add by serial, `addBundle`, `reserve`, `complete`, so late entry and the phone too), and `qaHoldGuardStatements` puts the same rule inside each write (an abort into `qa_hold`, `isQaAbort`; the catch reads again and refuses by name), so a hold placed between the read and the write still stops it. The refusal is "Bundle X is on quality hold" (`qa.refusal.bundleOnHold`; web matches it in `scan/scan-outcome.ts` like the ageing words).
- Gates, all no-ops with the module off, each starting on the day it is switched on (`firstPieceSince`, `lotInspectionSince` in `company.settings.qa`, `applyQaSettingsEdit`): pack waits for the run's first piece (`assertFirstPiece` in `bundle.ts`, default off; the run is the trolley row's, else the copy's newest started run, else the section's newest started run when the pack names no copy); a melt refuses a lot waiting for inspection or failed (`assertLotsInspected` in `foundry.ts` and `foundryMelt.ts`, and `lotsInspectedGuardStatements` inside the melt write; on for plants created after 0058 through `newPlantQaSettings` in the waitlist approvals, off for existing plants); in-process checks every N bundles or N minutes (plan value wins over the plant value; `inProcessDue`).
- Masters (`routers/qaMasters.ts`, spread into `qa`): tempers (35; the line and die `temper` stay free text, the order line's temper box offers the plant's codes as a datalist; recipes link by temper code), quality plan per section or die copy (28; process limits as x10 integers, test frequency, dimensions; press readings out of limits come back as `breaches` on `qa.run` and flag the press station), inspection points (36; `qa_place` puts a waiting lot or run at one, `qa.waiting.list` per stage), alloy substitutes per alloy and optionally per party (37; `qa.substitutes.forLine` says short when billets on hand are below the kg left to press), instruments with calibration (38; certificate in the die-files bucket under section `qa-<instrumentId>`, which the die-files orphan purge keeps while an instrument references it; `calibrationState`, Today shows overdue and due within 7 days).
- Actions: `qa.check` (press, supervisor, manager, foundry, storekeeper; also calibrations and placing at a point), `qa.hold` and `qa.release` (supervisor, manager), `qa.masters` (manager, admin; also the quality switches). `qc.enter` stays for the ageing QC verdict. Reads are open to members.
- Refusals: `qaRefusal(code)` (`lib/qaRefusals.ts`); the table is `@orrn/i18n/refusal-qa` (registers on import, not in `SERVER_REFUSALS`), checked by `refusal-qa.test.ts`. The quality screens (`features/qa/hooks.ts`), pack (`use-pack-server.ts`) and the foundry (`foundry/errors.ts`) import it. `qa.refusal` is in `GU_FLOOR_NAMESPACES`; the rest of `qa` is office words (en and hi).
- Web (`apps/web/src/features/qa`): `/qa?tab=waiting|holds|checks|instruments|lists|settings` (`search.ts`, plain parser), nav "Quality" (More, module `qa`). Flags on other screens render nothing and ask nothing without the module or a `qa.*` action (`flags.tsx`): Today tile, the press station line, the order line's alloy short note. Phone: not built (the phone hold screen is the sales hold).
- Not built here: complaints (REG), test certificate print changes (the MTC is unchanged).

## Maintenance (XE parity lane MAINT, rows 63 to 68)

- Module key `maintenance` (`ROUTER_MODULE.maint`), router `maint`, migration `0062_xe_maint`, namespace `maint` (en + hi; gu has only `nav.maintenance` in `gu-more/maint.ts`). Pure rules in `@orrn/domain` `maintenance.ts` (`maintWoNext`, `pmDue`, `readingFlag`, `reliability`, `labourPaise`, `monthRange`).
- Tables (`schema/maintenance.ts`): `maint_asset` (code unique per plant, case-insensitive; optional link `link_kind` press | furnace | oven + `link_id` to the existing master, one asset per master; never a copy of the master), `maint_plan` (days and/or run hours, `base_at` is when the plan last counted from), `maint_work_order` (kind breakdown | preventive | condition; a work order from an out-of-limit reading is `condition`, never a breakdown. `WO-n` per financial year, doc type `maint_wo`, reserved inside the insert batch with `docNumberInBatch` so a lost race leaves no gap; one not-cancelled work order per downtime entry and per reading, and one live per plan, all partial unique indexes, so a second tap returns the first with `replayed: true`; a cancelled one frees its source and clears the reading's `work_order_id`), `maint_wo_spare` (MAINT's own link to `store_txn`, one work order per store entry; `store.ts` is never edited), `maint_reading_kind` (limits in thousandths), `maint_reading` (limits snapshot + flag; `source` hand | device), `maint_setting` (labour rate, paise per hour).
- Actions: `maint.view` (admin, manager, supervisor, office, storekeeper, operator, press, foundry), `maint.manage` (admin, manager, supervisor: register, plans, limits, labour rate, money on the report), `maint.workorder` (admin, manager, supervisor, operator, press, foundry: raise, edit, move, link spares, take readings). Reads call `assertModule(ctx, "maintenance")` themselves; `<Can>` knows nothing of modules, so a query on a shared screen (Today, the press station) is enabled only through `maintReady(me, actions)` in `features/maintenance/model.ts`.
- Run hours are real, from `base_at` (`lib/maintenance.ts planUsageMinutes`): press runs (not void) minus each run's cuts, furnace melts (`locked`, preheat or charging start to casting end), ageing batches (in to out, not void). A press run's cuts are its downtime entries and its stop-to-resume pauses, each clipped to the run's own span (a downtime logged after the run stopped takes nothing off) and merged so overlaps count once (`mergedMinutes`). There is no pause table: a pause runs from the run's latest `press_run.stop` audit row to each `press_run.resume` audit row (server times, the same clock as `stopped_at`); a resume with no stop row before it takes nothing off, so a plan can only come due earlier. The press queries (`pressUsageSql`) fix their join order by hand because prod D1 has no ANALYZE stats: `maint_plan CROSS JOIN maint_asset CROSS JOIN press_run CROSS JOIN` downtime or audit_log; press_run is read as a range on `press_run_company_line_end_idx` with `coalesce(r.stopped_at, 9007199254740991) > +p.base_at` (the `+` drops affinity, or SQLite skips the expression index), audit_log per run on `audit_subject_idx` with `+` on `at`; a test pins the plans with EXPLAIN QUERY PLAN. Due days are plant calendar days in the company timezone (`pmDue` with `dayOf`: the base's plant day plus the interval, so a clock change never moves it): due today on the due day, overdue from the next plant day; run hours left round up while time is left. An hours plan needs a linked asset whose kind matches the link (press asset to a press, and so on); while an active one exists the link cannot be removed or pointed at another master (no carry-over of hours). Write-time guards (`batchAbortUnlessOn`, refused with no audit row): the asset update re-checks for an active hours plan, an hours plan create/update re-checks the asset still has the link it was checked against, a unit change re-checks for readings, `readings.record` lands only while its kind is still on with the same unit and limits (else `kindOff` or `READING_KIND_CHANGED`), and `spares.link`/`unlink` only while the work order is not cancelled. `plans.due` and `plansDue` have no row cap; `assets.get` takes due figures from the plan rows it returns (`dueOfPlan`). `assets.list` returns at most 500 (`ASSET_LIST_CAP`) and takes `q` (code or name contains, server side). `addFromMasters` leaves out masters already linked before its limit. Asset dates and a plan's `startOn` must be real calendar days. A preventive work order marked done resets its plan's `base_at` in the same batch, guarded on the move landing; editing the finish time of the plan's last done work order moves `base_at` too (the audit row says `planReset` only when the plan really moved). A move to in progress or done refuses effective times that run backwards (start after finish). Start and finish times may not be in the future (5 minutes of clock skew allowed); a done work order cannot clear them. `plans.update` carries `serverSeq`; switching a plan back on restarts `base_at` from now and clears `last_work_order_id`. A reading kind's unit is fixed once it has readings. Status moves only through `maintWoNext`; done needs the work done, cancel a reason; every edit carries `serverSeq` (CONFLICT, no audit row, on a stale save).
- Spares: the work order screen issues through the existing `store.issue` (purpose `maintenance`, `refId` = work order id, its own `clientRequestId`) and then calls `maint.spares.link`. A storekeeper holds `store.txn` but not `maint.workorder`, so maintenance links it later from the candidates list. A cancelled store entry stays linked and shows as cancelled. Spares value is not counted yet (`valuePaise` null, `TODO(xe-store2)` until `storeIssueValuePaise` exists); the report shows quantity and entries only.
- Report (`maint.reports.summary`, months bucketed on the plant clock, at most 12): a breakdown is one event, either a press downtime entry with reason `breakdown` on a linked press or a breakdown work order not made from one (never both); condition work orders are not breakdowns. Only closed breakdowns count (downtime stopped, work order done); open ones are listed per asset as `stillOpen` with their age and left out of every figure, their labour and spares entries too (a breakdown work order counts its labour and spares once done and, when made from a downtime entry, once that entry is stopped). Overlapping breakdowns are down time once (`reliability` merges the clipped spans). A breakdown counts wholly in the month it started (failures, MTTR = full repair length / failures); each month's downtime is clipped to the month; MTBF = (minutes in the month minus that downtime) / failures. Each source, the asset list too, reads at most 5,000 rows; past that `truncated` is true and the screen asks for fewer months. Labour cost only for `maint.manage`.
- Device readings (row 68) are built, not live: `lib/maintDevice.ts` fixes the message shape and the pure mapping; no route writes `source: "device"` yet.
- Web (`features/maintenance`): `/maintenance` (due plans, open work orders, breakdowns without a work order, readings outside limits), `/maintenance/assets`, `/maintenance/assets/$id` (details, plans, readings, history, spares), `/maintenance/work-orders` (`?status=&asset=`), `/maintenance/work-orders/$id` (moves, edit, spares), `/maintenance/report`. Today's tile (`today-tile.tsx`) and the press station's "Make work order" on a breakdown downtime entry (`station-breakdown.tsx`, online only, never in the outbox). Both show only once the plant has at least one maintenance asset (`maint.today` returns null and `workOrders.breakdowns` returns `hasAssets: false` while the register is empty), so a plant on the default "empty list = every module on" sees nothing new until someone sets maintenance up. Selects and text areas inside a `Field` use `field-controls.tsx` so the label is tied to the control. The demo reseed deletes every maintenance row before `doc_series`, or the next work order reuses WO-1. Spec `maintenance.spec.ts`, group A.

# 10. Pack, stock and dispatch

## Pack (FP-PK-01..05, 07, 10, 14)

- **One band rule (D15).** `lib/bundleBand.ts`: a bundle is judged against its die copy's range when the copy has one
  picked (`band_id`), else against the section's own stated range until the weight reaches another tier, else it only
  names the tier it matches, with no drift (`source: "tier"`; see Die room, tiers). `fit` says the tier(s) or the gap;
  no known range means no verdict and never stops the bundle. The billed Range /12' on packing lists is separate and
  does not read any of this. `bandVerdict` gives `position` (below/in/above) and the drift `tone`
  from `driftTone` with the plant's `drift` settings. `bundle.previewLine`, `bundle.getBySerial`
  (`/b/$serial`), the pack session and the stock views all call it; never compute a tone elsewhere.
  Drift limits are the plant's (Settings > Standards > Thresholds), default green 800 bp, amber 1000.
- **Weight.** Server derives kg per 12 ft; a typed weight needs a reason whenever the plant's edge
  node reports a scale (`weightNeedsReason`); `weight_source` is `scale` or `manual`, and `scale` with
  no scale on the node is refused. Pack rejects take a `qc_reject` reason code (`rejectReasons`).
- **Numbers.** Company serial: plant style (`26I4086`, monthly `bundle` series) or legacy
  `BG-000001-B001` by `bundleNumbering`. Party number (C25): a customer with a bundle-number policy
  (`monthly` `26J12`, `fy` `2026-27/12`, `lifelong` `4086`) gets its own `party_bundle` series per
  customer (`allocatePartyBundleNumbers`); without a policy the party number is the serial. The PL
  shows the party column only when a party number differs from the serial. A reallocation renumbers
  (`lib/reallocate.ts`): bundles that go to another customer's line take that customer's next numbers
  (its series under a policy, else the serial); bundles that go to plant stock take their serial back, so
  no customer's number travels into plant stock and onto another customer's load. The `order.reallocate`
  audit row keeps `partyNos` (`{ bundleId, serial, from, to }` per bundle that really moved). Every
  renumber sets `bundle.sticker_stale`: the printed sticker still carries the old number until the label
  is printed again (the label printer clears it when the spool takes the job; the label sheet's Print
  calls `bundle.labelsPrinted`, `bundle.pack`). Web and native show "Sticker needs reprint"
  (`pack.stickerStale`) on the bundle page, the stock list and the pack session. A typed old party number
  no longer resolves; the QR carries the serial and still does.
- **One bundle at a time (web `/pack/new`).** Every bundle goes through the popup (`confirm-bundle.tsx`), is saved at
  once and its label prints at once; "Finish session" only saves the rejects and closes the draft. The first bundle is
  `bundle.createReceipt` (opens the group), the next ones `bundle.addToReceipt` on that group; both run `packReceipt`, so
  casts, trolley lines, scale weights, pins and the 200-bundle limit have one rule. The draft keeps the request key of
  the bundle being saved (`pending`), so a lost reply or a reload sends the same save again (`use-pack-each.ts`). A label
  is asked for only once the bundle has its id, in the order saved, and a printer problem never blocks the next bundle.
  `bundle.correct` (`bundle.pack`) changes weight, pieces or length of a bundle still free in stock, with its ledger rows,
  and marks the sticker stale; the next print of it is a new label. It takes no request key: the same figures sent twice
  change nothing the second time. Only the person who packed it or a `bundle.restore` holder may change it. A bundle that
  left on a completed dispatch and came back is refused (read and write): its figures are what that dispatch and its
  packing list read, so it is voided and packed again. Removing one is the ordinary void (`bundle.void`).
- **What a failed pack save means (`sendSave`, `mayBeSaved` in `save-error.ts`).** No answer and a 5xx both leave the save
  open ("may be saved", only the same save may follow); only a refusal of the pack itself settles it, never a refusal at
  the door (signed out, no access). A draft from before saves were one by one whose Save was tapped (`sessionKey`, no
  session yet) is sent first as the one request it was, under its old key (`resumeWholeSave`); nothing can be typed
  in that draft until orrn answers. The packer is never stuck (`ways-out.tsx`): a failed retry also offers the bundle
  list and a new session, which first warns that the bundles may be saved and then forgets the draft, and a session
  can finish without rejects that got no clear answer. "Request id was already used" counts as may be saved.
- **Plant stock (D20).** `createReceipt` with source Plant stock writes a `bundle_transfer` to plant
  and no ledger row, so the floor can scan it onto any load under D12's office rule. Imported legacy
  bundles stay unassigned until the office acts.
- **Pinned copy and cast.** An order line that pins a die copy packs on that copy (D15); another copy
  is refused unless an `order.manage` holder sends `overridePin` (audited `bundle.receipt.pin_override`).
  `receiptCast` accepts only a cast with a locked melt (a draft melt has made no billets).
- **Pack Source pre-pick (BACKLOG 99).** When a section has exactly one open order line it is picked, a line's pinned copy comes with it, and the one copy on the press (else the one packable copy) is picked (`preselectSource`, once per section; a draft that already carries a source is left alone). Several lines or copies stay the packer's choice. Copies at the maker or retired are not offered, because the server refuses them (`bundle.ts`); a copy at nitriding IS offered on the web and the phone with a status chip (Q63 A: it may have pressed the run packed later, and the server accepts it). `packableCopy` is the same on both.
- **Pack cast and ageing.** `createReceipt` takes the die copy, the cast (`receiptCast`, locked melts only), the source (order line, Plant stock) and the rejects with `qc_reject` reason codes. Pack takes an optional `ageingRowId` (a released trolley line): its pieces and rejects are drawn from the row inside the receipt's batch; `settings.ageing.requireForPack` refuses a hand pack of a section that has released trolley pieces (see Ageing). `requireCastOnBundle` turns on automatically after the first locked melt (`castAuto`); a plant with no foundry module keeps it off.
- **Void holders (Q29).** `bundle.void` (and the legacy `bundle.transition`) = packer, supervisor,
  manager, admin (and owner); the floor operator does not void. The packer must give a reason and cannot
  restore (`bundle.restore` = supervisor, manager, admin, owner). Owner decision 2026-12-17.
- **Label contract (Q31, BACKLOG 54).** Frozen in `@orrn/domain` (`labelContract.ts` + its test): the
  QR holds the bundle number only (`{origin}/b/{number}?c={slug}`; `{tenant}.orrn.in/b/{number}`, bare,
  month-only, cuid and BG forms keep resolving), and template variables are exactly `LABEL_VARIABLES`
  (no `uuid` or other id). Changing either needs a decision and a plan for labels already in the yard.
- **Labels and printing.** The Queue tab warns when labels wait and no print computer reports in (`printComputerBanner`: "never connected", else "offline since"; offline = 5 minutes without a report, the spool beats every 60 s; the tab re-asks and re-reads the clock every 30 s; BACKLOG 102). No printer node configured: the saved session shows the A4 sticker-sheet fallback with an honest message instead of a dead print button (BACKLOG 13). Print attempts are always logged, success or failure (`print_log`). No label is made for a void bundle: `spool.printBundleLabel`, `createJob` and `retryJob` refuse it (CONFLICT, `meta.reason` `BUNDLE_VOID`, nothing logged or sent); a run of several labels prints the others, and Pack drops the row, says so and carries on. A label still waiting when its bundle is made void (`lib/edge-v1.ts`): `pollEdgeCommands` cancels it instead of handing it over; one the print computer already holds gets a `cancel_job` (`cancelVoidedLabels`, after the void or the approved `phantom_void`, never failing it), which helps only until it goes to the printer. A cancelled attempt is never reused, so a restored bundle prints under the next one. The label template variables are `LABEL_VARIABLES`; a cast label variable exists in `lib/bundle-label.ts`.

## Replay-safe floor writes (BACKLOG 50, 47)

- Floor writes that a bad network retries take an optional
  `clientRequestId` (`clientRequestIdSchema`): `bundle.createReceipt`, `bundle.addToReceipt`, `dispatch.scan`,
  `dispatch.addBundlesBySerial`, `stock.move`, `orders.create`, `count.start`, the store's receive / issue / exchange, the
  foundry's `logs.receive`, `billets.cut`, `billets.issue`, `rejects.create` and `castPlan.accept` (XE FOUNDRY), and the
  `dispatch.create` / `dieInstance.addReading` pair below. The write's own audit row is the record
  (`lib/requestReplay.ts`): its id comes from (company, kind, key), its meta carries the request
  fingerprint and the first answer. A repeat answers the first result with `replayed: true` and writes
  nothing (no second serial, bundle, label, item or ledger row); the same key with other content is a
  CONFLICT; two identical calls racing end on the audit primary key and both answer the first result.
  Web pack keeps one key per session + payload in the draft (`receiptRequestKey`); the dispatch scan /
  paste / search sheets send one key per call and resend it once on no reply
  (`features/dispatch/request-key.ts`: `newRequestKey`, `sendOnce`).
  Native sends the same keys through `replayKey` + `sendOnce` (`apps/native/lib/replay-key.ts`; see Native rules). Retry-prone
  imports use `lib/importReplay.ts` (row ids derive from the request id; same id with other rows is a
  CONFLICT); the store and stock count sessions have their own request ids. A new floor write that can
  be retried follows the same rule.
- `dispatch.create` and `dieInstance.addReading` take the same `clientRequestId` (the write's own audit row id derives from the key, `meta` holds the fingerprint; a repeat answers the first result with `replayed: true`, other content is CONFLICT); the web sends them from `dispatch/request-key.ts` `requestIdFor` (the same content keeps the key, a landed write clears it). A new floor write that can be retried follows the same rule, and `apps/native/__tests__/replay-audit.test.ts` fails until the phone's side of it is listed.
- The press station has its own key, `client_mutation_id` on `press_run` (unique per company), and the outbox reuses it (see Press).

## Dispatch (FP-PK-10..17)

- **Add paths (D12).** Every way onto a dispatch classifies a code in ONE place, `lib/scan.ts`
  (`classifyScan`), in a fixed order: not_found, ambiguous, void, dispatched, held, held_for_order,
  reallocation_pending, unassigned, wrong_customer, owned_die, already_on_dispatch, added. The paths
  are `dispatch.scan` (floor, `dispatch.scan`), `dispatch.addBundlesBySerial` and `dispatch.addBundle`
  (office, `dispatch.addBundle`). Scan codes look up serial AND party number; two different bundles
  matching is `ambiguous`, never a silent pick. `allowUnassigned: true` (office paths only, needs
  `order.manage`, audited `dispatch.add_unassigned`) lifts ONLY the unassigned block, because legacy
  stock has no order line; the scan path never lifts it. `wrong_customer` always blocks: moving a
  bundle to another customer is `orders.reallocate`, not a dispatch add. `dispatch.scan` and
  `addBundlesBySerial` answer the same whole report: `results` has one outcome per code sent (a screen may send a
  bundle id, so `added`, which lists numbers, is not enough) and `refused` names shared numbers. Refusals reach clients as
  `ScanRefusal` (`lib/scanRefusal.ts`) with a code the web maps to its own words.
- Scanning a bundle onto a dispatch links it (`lib/orders.ts suggestLines`): the line it was packed
  for if that line is open for this customer and section, else the oldest open line of this customer
  and section with baki left after what is already on this dispatch, else the NEWEST open line of that
  customer and section (so kg beyond the order meets the overdraw rule), else (no open line for the
  section) unlinked. The add reports return `linked[]`. Unlinking (`linkItem` null) a bundle whose
  section has an open line of the dispatch's customer needs `order.manage` (read and write time):
  the floor cannot take kg off the order to skip the override (ruling PL8-R15).
- The link is decided again where its premise changes (fix round 2, spec S-2): a customer change in
  `dispatch.update` clears every unlink mark and re-suggests every item for the new customer in the
  same batch; `dispatch.complete` re-suggests every item left unlinked by nobody before the overdraw
  read (`relinkOpen`, audited `dispatch.relink`), and its completing UPDATE also requires that no
  such item has an open line of the customer for its section (`noUnlinkedWithOpenLine`; an order
  saved in between answers CONFLICT, and the message says an order for this customer was saved).
  `linkItem(null)` stores the user in `dispatch_item.unlinked_by` (unlinked on purpose, never
  re-suggested) only when an `order.manage` holder unlinks an item that was linked at write time; a
  no-op unlink of a never-linked item and any floor unlink leave the mark as it was, so completion
  still relinks it (review round 3 I-1). A link clears it. `dispatch.relink` audit rows list only the
  links that landed (read back after the batch).
- Review Focus 5: `dispatch.complete` refuses (PRECONDITION_FAILED) when a linked line's dispatched
  total would pass ordered + tolerance (`customer.kg_tolerance_bp`, else `settings.orderToleranceBp`,
  else 500 bp = 5 %) and opens one `dispatch_overdraw` approval (meta = per-line kg, no money);
  nothing moves and no PL number is taken. An approval covers only the line totals it was asked for.
  A pending request is never rewritten: the same figures leave it as it is; new figures withdraw it
  ("Withdrawn: asked again with new figures.") and open a new one requested by whoever pressed
  Complete (an approver approves only what they saw; nobody approves their own figures). The same rule is in the completing UPDATE's WHERE (`overdrawGuard`), followed by a
  `batchAbortUnless`, so a concurrent completion or a late link cannot slip through. A request left
  open becomes `rejected` with note "Withdrawn: …" when the dispatch completes within limits, is
  cancelled or is deleted (ruling PL8-R6).
- **Tolerance at scan (pl-flow 61).** Every add path (scan, paste, search, one bundle) reads the
  overdraw after its batch lands: a line this add linked to that is now past ordered + tolerance with no
  approval is reported as `overTolerance[]` (`{ lineId, orderNumber, lineNo, toleranceBp, limitG,
  totalG, overG }`; web and phone say "Over +5% on SO-n line n" in amber) and the `dispatch_overdraw`
  request is opened then (`askOverdraw`, the same figures Complete would ask for, requested by whoever
  added; no "asked again" audit row from a scan). A replay re-reads `overTolerance` and asks nothing.
  Complete with the same figures leaves that request as it is; its `overdrawNote` (the web Complete
  sheet's "Why send more than the order?") fills the request's note only while it has none, never
  replacing one.
- **Late packing list (arch 52, Q30).** When the line or the internet was down, `dispatch.complete`
  takes `occurredAt` (epoch ms, the time the truck left) and `lateReason`: at most 72 h back, never in
  the future (2 min skew), a reason of 3 to 500 characters (`lateDispatchGate` in
  `packages/domain/src/dispatchLate.ts`, the same check in the web and phone Complete sheets). The first
  press opens a `dispatch_late_entry` request (subject = the dispatch, meta `{ dispatchId, dispatchCode,
  occurredAt, reason }`, note = the reason, audit `dispatch.late_entry.request`) and refuses
  PRECONDITION_FAILED "Entered late: ..."; nothing is held or posted. An approval covers only the exact
  `occurredAt` it was asked for and the load in its meta (`bundles`, `weightG`, review 7); another time
  withdraws a waiting ask ("Withdrawn: asked again with another time.") and asks again, and so does a
  changed load ("Withdrawn: the bundles on the dispatch changed."). The 72 h window is measured only
  when a new request would open: an approved time stands after the 72 hours (review 1); past them only
  a time this dispatch already asked for (approved or waiting) may be asked again, so a manager can
  approve a corrected load for that same time (check N1). The load is the bundle count, grams and a
  SHA-256 of the sorted bundle ids (`bundlesHash`, check N7). An approval is used for 7 days after `decided_at` (check N3,
  `LATE_APPROVAL_LIFE_MS`, read and write); after that Complete asks again for the same time, and
  `lateEntry.status` is `expired`. The PL number comes from the series of `completed_at` (the time the
  truck left), so a truck that left on 31 March and was entered in April takes the old year's series. The
  dispatch stores the approved request's reason, never the one typed on the second press (review 4).
  `getDispatch` returns `lateEntry` `{ status: pending|approved|changed, occurredAt, reason,
  approvalId }` for a building or held dispatch, and both Complete sheets fill and lock the time and
  reason from it until "Use another time" (review 5). Once approved, Complete writes `completed_at` = `occurredAt`, the
  ledger `posted_at` = `occurredAt` (still clamped to just after the bundle's last ledger row, so a
  bundle packed after that time posts just after its pack), sets `late_entry`, `late_entry_reason` and
  `late_entry_approval_id` (migration `0047_dispatch_late_entry`), guards the UPDATE on the approval
  still being approved, and puts `lateEntry` in the `dispatch.complete` audit meta. Cancel or delete
  withdraws a waiting ask. The completed dispatch shows "Entered late" with the time and reason; the
  approvals review sheet shows the time the truck left, how many hours later it was asked and the
  bundles and kg it was asked for. Guide "When the internet is down" (`internet-down`) in en, hi and gu.
  Known split (review 8, by design): when the packing was also entered late, the ledger clamps each
  dispatch row to just after its pack row (entry time), while `dispatchShipDay` reads `completed_at`
  (the late time). The dispatch register then shows the load on day D and stock at the end of D still
  holds it; from D+1 they agree, nothing is counted twice and the ledger stays balanced per bundle. The
  guide says so ("Stock for that day still shows the bundles").
- Dispatch header: `vehicleNo` (normalised GJ05AB1234), `driverName`, `driverPhone`, `transporter`
  via `dispatch.update` until cancelled (after completion only `dispatch.complete` holders, and the
  stored v2 PL header follows with `json_set`, same number and rows); `invoiceNumber`, `invoiceDate`
  (Tally, P12) need `invoice.link`. `dispatch.update` answers CONFLICT when its write lost a race.
- **Capacity override.** `dispatch.create|update` store `vehicleCapacityG` (warn only while loading,
  `capacityCheck`). `dispatch.complete` over capacity needs `capacityOverrideReason` (audit
  `dispatch.capacity_override`); the completing UPDATE re-checks capacity in SQL, so a capacity
  lowered after the read cannot slip through without a reason.
- **Dispatch figures (BACKLOG 80, `lib/dispatchFigures.ts`).** The list (`listDispatches`), the detail (`getDispatch`) and the packing list header read ONE ship day and ONE kg. Ship day (`shipDay` = `{ ymd, kind }`, `dispatchShipDay`): a COMPLETED load reads the day it left (`completedAt`, kind `dispatched`) whatever date was planned; a load still being built or held reads the ship date somebody entered (`shipDate`, kind `ship`); else none. Always the company calendar day (`settings.timezone`), never the UTC date of an instant, except that a date typed as a day (UTC midnight, how the web form and the phone store it) is that same day in every zone (`shipDateYmd`). Every screen reads the server's `shipDay` and never re-derives it from `shipDate` or `completedAt`: the dispatch list and detail, the customer page (web and phone), the phone's list and header (`shipDayLine`), the party portal (`portal.dispatches.list|get`, `portal.today.lastDispatch`, shown with `portalDispatchDay`) and the Edit details form (`shipDatePrefill`). The packing list header carries the ENTERED ship date only (`enteredShipYmd`; null when none was entered): it prints its own issue date, so the day the load left is never printed as a "ship date". Kg: the sum of the dispatch items' bundle weights, grams (`totalWeightG` on the list, `totals.weightG` on the detail, whole load, not capped at the 500 rows read); a packing list's `summary.weightG` is that sum taken at issue, so the current revision of a completed dispatch equals it. Every dispatch total prints to the 10 g (`dispatchKgText`, 809.76 kg), and so does the v2 packing list on screen, as PDF and as HTML (`formatPlKg`, the PDF's `kgText`, the snapshot's `summary.text`); the Excel keeps the exact gram as a number (so a sum stays a sum) and displays it with a `#,##0.00` format. kg/12ft and kg/pc stay at the gram (they are rates).
- **Packing list not yet issued (BACKLOG 85).** A building or held dispatch has no packing list: its detail says "The packing list is issued when the dispatch completes" with a link to the (reserved) bundles; a completed one embeds the packing list.
- **Dispatch header and ship-to.** Vehicle, driver, transporter and capacity are entered on the dispatch detail ("Edit details"); the Complete sheet (web `complete-sheet.tsx`, native dispatch screen) asks for a vehicle number first (`vehicleGate`, `normaliseVehicleNo` in `@orrn/domain`) and cannot be skipped there. The server refuses `dispatch.complete` without one too (BACKLOG 70): PRECONDITION_FAILED "No vehicle number: add it before this dispatch can complete." on the read, and the completing UPDATE is guarded on a non-blank `vehicle_no` (a header cleared meanwhile is said the same way). Test fixtures give their dispatches a vehicle number. The vehicle number and driver print on the packing list when set. A ship-to address per dispatch ("Same as bill-to" or a second address) is not built (BACKLOG 63); the PL prints the customer's billing address.
- Dispatch from a sales order (FP-PK-17, migration 0031 `dispatch.sales_order_id` + `truck_id`):
  `dispatch.create({ salesOrderId })` takes the order's customer (a different `customerId` is
  refused; the order must be open); `dispatch.update` cannot move such a dispatch to another
  customer. `getDispatch.salesOrder.progress` is the order's live baki against this load, per line
  (`lib/dispatchOrder.ts orderProgress`). Line pick for a bundle on no line (`suggestLines`, spec
  §E2): a line of the same die AND cut length with baki, the caller's `preferLineIds` first (the
  suggest sheet sends the lines it showed), then the dispatch's own order (`preferOrderId`), then
  the oldest; only then the oldest line of the die in another length, then the newest (overdraw).
  A bundle packed for another order of the party keeps that link. `suggestBundles` names the same
  line the add will pick (a test holds it with two lengths of one die). `dispatch.suggestBundles` (action `dispatch.addBundle`) lists the order's own yard
  stock (on its lines or held for them) first, then plant stock (moved to plant stock; never
  legacy stock on no line) of the same die and cut length; every candidate passes the scan's own
  classifier, bundles held for another order's line are left out, and `fits` marks what stays
  within the baki in the order listed.
- Packing list scope (Q37, `settings.packingList.scope`, `company.updateSettings` only):
  `one_customer` (default) one customer's lines from several of their orders; `one_so` a dispatch
  must start from a sales order and carries that order only: the classifier refuses
  `outside_order` ("This packing list is for SO-n only") for a bundle on another order or of a die
  the order lacks, and after the line picks (`refuseOutsideOrder`) for plant stock once the
  order's line of that die and length has no baki left; `suggestLines({ onlyOrderId, strict })`
  never links to another order of the party (complete's relink too); `per_truck` several
  customers on one truck: `dispatch.create({ truckOf })` makes a sibling dispatch sharing
  `truck_id` (the first dispatch's id), vehicle, driver, transporter and capacity (its own
  `transporterId` / `vehicleCapacityG` are ignored); one customer once per truck (read check +
  write-time `batchAbortUnless`; `update` cannot switch a sibling to a customer already on the
  truck); capacity counts the whole truck (`truckDispatchIds`); each customer gets its own PL
  number.
- Q36 (decided: needs approval, Q40 approvers; `lib/dispatchOffBand.ts`): a bundle whose kg/12ft is
  more than 0.100 (100 milli, exclusive, domain `offLineBand`) off its order line's `kg_per_12ft_milli`
  goes on in a needs-approval state. Every add path (scan, paste, search, one bundle) reports
  `warnings[]` (`{ serial, orderNumber, lineNo, bundleMilli, lineMilli, diffMilli }`) and opens one
  `dispatch_off_band` request per row in the add's own batch (subject = the item; meta ids, serial,
  order and line numbers, kg/12ft; guarded on the item still linked to that line). `linkItem` asks again
  when the new line is off and withdraws a waiting request asked for another line (or for none);
  `removeBundle`, cancel and delete withdraw ("Withdrawn: ..."). `dispatch.complete` refuses
  (PRECONDITION_FAILED, before the overdraw check) while a row is not approved for the line it is on
  NOW: waiting, rejected (take it off or link it to a line that fits), or not asked yet (a relink or a
  customer change made it off band: complete asks then, once). The completing UPDATE carries
  `noPendingOffBandSql`. `getDispatch` items carry `offBand`, `lineKgPer12ftMilli`, `offBandDiffMilli`,
  `offBandStatus` (`pending|approved|rejected|none`, null when in band) and `offBandApprovalId`, plus a
  top-level `offBand` `{ pending, rejected, unasked, approved, blocked }`; web and phone hold Dispatch
  (not Hold stock) while `blocked` and say why. `approval.facts` shows the row as it is now (gone, moved,
  or the line and both weights). A bundle with no line has nothing to compare with. Pack's D15 band is
  separate and untouched. Review fixes (2026-11-10): an approval counts only while the bundle's and the
  line's kg/12ft equal the figures in its meta (`sameFigures` in `offBandStates`), so a line edited after
  it asks again; the completing UPDATE also requires the linked lines' newest `server_seq` unchanged
  since the off-band read (`linkedLinesSeqSql`), so a line edited during Complete fails the write and
  the abort asks; `linkItem` back to a line already approved with the same figures asks nothing; and
  `getDispatch`'s `offBand` counts cover every item even past the 500 rows it lists.
- "Add all that fit" sends ≤ 100 serials per call, one call after another, with progress
  (`addInChunks`); a failed call stops the run and says how many went on.
- The off-band chip and the capacity fill are computed by the server on every read (`getDispatch`); the web draws them and sums nothing.

## Bundles back from a completed dispatch (`dispatch.returns`, migration 0072)

- `routers/dispatchReturn.ts`: `match` (read; sorts scanned codes against ONE dispatch), `create({ dispatchId, bundleIds, returnedOn, reason, locationId?, clientRequestId? })`, `undo({ returnId, bundleIds?, reason })`. Action `dispatch.return` = supervisor, manager, admin (and owner). A completed dispatch is never reopened or cancelled.
- One `dispatch_return` row per return; the items that came back carry `dispatch_item.return_id` (the ONE fact "this bundle is no longer dispatched here"). In one batch: the bundle goes `dispatched` to `available` at its own yard (a yard is asked for when that one is retired), a `dispatch_return` ledger row (+kg, posted on the return day, never before the dispatch row), a status event with the reason, the audit row. Undo posts `dispatch_return_undo` (`reversal_of` = the return's row), clears `return_id` and stamps who undid it; it is refused once a bundle is on another load or was returned again, voided or moved on. Nothing is ever deleted. With no yard in use the bundle is put back without a place, never in a retired yard. The return's and undo's audit meta carries `byOrder` (bundles and kg per order), and an order's timeline shows only its own share.
- **Net everywhere a figure says dispatched**: every sum over `dispatch_item` of completed dispatches adds `return_id is null`: the order strip, baki and the order book, the dispatch list and detail (`totals` is net, `sent` is what left, `returned` is what came back), Today, customer page and leaderboard, trends and volume, month and morning reports, stock of a past day, the edge snapshots, the party portal. A new query that counts dispatched kg adds the same condition (`dispatch-returns.test.ts` `figures()` compares the screens; add it there). Figures drop on the day the load LEFT; the ledger moves on the day the goods came back. The number of dispatches does not change, and a closed order stays closed.
- **Gross on purpose** (they say what left on the truck): the packing list and its regenerated revisions, the test certificate, invoices and e-way bills, complaints, vehicle capacity. Combining a packing list whose dispatch has a live return is refused.
- Invoices and GST never change with a return; the sheet says the credit note is made separately. The sales register adds its return columns only in a month that has a return. The buddy cannot draft a return, and the owner MCP and the WhatsApp bot cannot record or undo one (`dispatch.returns.create` and `undo` are denied in both decision lists; `match` stays a read). The bot's `bundle.correct` runs the same procedure, so a bundle that came back or is void is refused in the same words. The phone shows returns and never makes one.
- Web: `features/dispatch/returns-section.tsx` and `return-sheet.tsx` on a completed dispatch; rules in `returns.ts` (`returns.test.ts` fails on a server refusal with no words).

## Packing list v2 (C24, FP-PK-13)

- **Packing list v2 (C24).** A PL number is issued once, at first issue, from the `pl` series.
  `packingList.regenerate` (`dispatch.complete`) writes a NEW revision under the same number
  (`supersedes_id`, `revision + 1`), keeps the sent one readable, and never advances the number;
  `revisions` returns each revision with `diffPackingListRevisions` against the one before.
  `packingList.combine` (supervisor, office, manager, admin) folds current, uncombined lists of ONE
  customer over completed dispatches into a new PL number; each folded list keeps its own number and
  gets `combined_into_id`. A combined list cannot be regenerated by its parts. Snapshots come only from
  `buildPlSnapshotV2`; the client never sends figures.
- `dispatch.pl_number` is taken from the PL book series (`settings.plSeries`) at completion, once;
  `packingList.regenerate` and a manual `packingList.create` reuse it. The snapshot is v2
  (`lib/packingListSnapshot.ts`, zod `plSnapshotV2Schema`): `header` (letterhead from
  `settings.letterhead`, bill-to/ship-to, PL no, date, vehicle, driver, PO and invoice numbers),
  `columns` (11), `groups` by order line else section with subtotals, `summary.text` "N bundles ·
  X kg", plus every v1 key with its old meaning so v1 renderers keep working. Range /12' is the
  plant's Excel formula `floor((kg12 + 0.01) × 10) / 10` on the RAW kg/12ft (weight, pcs, length;
  what the customer is billed on), evaluated exactly on integers (`weightRange12ftOf`): raw 2.0895 →
  2.0 although the kg/12ft column prints 2.090; raw 2.090 → 2.1. Only a bundle without pcs or length
  uses the stored thousandths (`weightRange12ftFromMilli`). `header.shipDate` is the ENTERED ship date as the
  company's calendar day (`settings.timezone`), printed by hand (`plShipDateText`); none entered prints "not set"
  (the PL prints its own issue date; the day the load left is not a ship date, BACKLOG 80 review round 1). A group carries
  `orderPeriod`; `plGroupTitle(g, groups)` prints it when two groups share an SO number. The v2 print
  and xlsx carry the dispatch notes and ship date; "1 bundle" everywhere (`bundlesText`). The overdraw
  approval meta names each line's `orderPeriod`; a repeat Complete with the same figures leaves the
  request alone and writes a `dispatch.overdraw.request` audit row (`repeat: true`, with its note).
- Packing list: `settings.packingList.kgPerPiece` (default off, `company.updateSettings`,
  `settings.update`) adds a "kg/pc" column to the screen, the PDF, the v2 print and the Excel
  sheet (render-time option `kgPerPiece`; stored snapshots do not change). One rounding rule:
  grams per piece half up (`kgPerPieceG`).
- What a packing list prints: staff may leave parts off (`PL_PARTS` in `packages/domain/src/packingListParts.ts`): company
  details, transit insurance policy, notes, transport, PO numbers, our dispatch number, our order and invoice numbers,
  and the letters before the PL number. The choice is saved as the parts left OUT, JSON text `pl_hide` (migration
  `0073_packing_list_parts`). NULL means nobody chose; an empty list means "print everything", even over a client default.
  - **A list keeps what applied when it was made** (owner review 2026-12-17). `packingListWriteBatch` writes
    `packing_list.pl_hide` in the same statement as the list: the dispatch's own choice, else the client's default, else
    `[]` (`plHideAtIssue`; `plHideFor` is the same order for the preview before there is a list). Changing a client's
    default later never changes a list already made, on a reprint or in the portal. A list with NULL (made before this)
    prints everything. A regenerate carries the choice over; a combined list starts with every part hidden on ANY of
    its lists (`plHideOfAny`). Snapshots are never changed.
  - `packingList.printParts` / `setPrintParts` (`dispatch.update`) take a `dispatchId` or a `listId`: before the list is
    made the choice is saved on the dispatch, after that on the list (that revision only). `hide: null` on a list copies
    the client's default of that moment. Moving a dispatch to another client drops its choice.
    `customer.setPackingListParts` (`masters.publish`) saves a client's defaults. Both are audited. People without
    `dispatch.update` may choose for the copy in hand, which is not saved.
    The owner MCP and the WhatsApp bot call the same procedures (confirm first). A `dispatchId` and a `listId` together are
    refused ("not both"). Every summary a person says yes to (WhatsApp, the owner MCP, the buddy's card) says the choice in
    words from `lib/plPartsWords.ts` (the web card from `plPartsWords` in `features/buddy/draft-card-fields.ts`, en, hi,
    gu): an empty list is "print every part", null on a dispatch or list is "the client's default", null on a client is
    "no default", and our company details say the insurance policy goes with them.
  - Without the company details the insurance policy always goes too (owner decision 2026-12-17, `plHidden`). PO numbers off
    takes the header line, the PO column, the group heading's PO and PO date.
  - The render option is `hide`. Every renderer works from `plCopy(snapshot, hide)` and `plCopyCode(code, hide)`, the ONE
    place parts are taken off, so nothing is left in the header, footer, title, file name or PDF metadata; a part that is
    gone takes its label with it. A new renderer, or a new snapshot field that names the plant or a PO, goes through them too
    (`parts.test.ts`, `packingListPdf.test.ts`, the phone's `packing-list-parts.test.ts`).
  - Screens draw the switches from `plPartChoices` (a part the list does not have shows "Not on this copy") and save through
    `plSaveHide`, so an untouched popup never turns a client's default into the list's own choice. Nothing is shown, printed
    or shared before the saved choice is read. The popup opens from the three-dot menu of the dispatch or the packing list;
    defaults are on the client's page, which the Masters hub links to.
  - The shortened PL number is print only: the stored number stays, and the dispatch search finds it by any part of it. The
    party portal follows the list's choice: the server takes the parts off before it answers (`plCopy` in `@orrn/domain`,
    `partyDispatchFigures` for the dispatch number, invoice and vehicle beside the list), so nothing hidden is in the
    response (`portal-w3-docs.test.ts`). The party's own orders and its test certificates are separate papers and do not follow it.
  - The phone's PDF and Excel are the web's layout, under the PL number (`toPlSnapshot` keeps the v2 blocks); a list from
    before v2 prints the simpler layout.
- Several POs on one load: a PO lives on the sales order, so a client's second PO is a second order, and one dispatch takes
  bundles of both (unless `settings.packingList.scope` is `one_so`). `dispatch.getDispatch` gives `pos` (bundles and kg per
  PO) and each item's `poNumber`; the packing list prints the PO on every row and group.
- `reports.salesRegisterCsv({ month })` (reports.read or export.accounts): one CSV row per completed
  dispatch in the company calendar month, cells guarded against spreadsheet formulas.
- Packing list print (BACKLOG 65, done): PDF and HTML print stay English. Both carry the tax and revision footer and "Page x of y", with HTML footers in `@page` margin boxes. The grand total stays with four signature lines: Packed by, Checked by, Driver, Receiver's signature. PDF footers keep the legal company name. Print-only group headings read optional ordered kg/12ft and PO date. PDF and HTML titles use the safe PL number and customer filename.
- Not built (BACKLOG 61, 63, 64, 66, 68-70, still open; 67, the refusal wording, is partly done): per-dispatch ship-to, dispatch labels (Q38), the rejected-scan log, the weak-link device scan queue (Q41), and the "scan to verify" QR.

## Stock count (phantom report)

- Tables in `packages/db/src/schema/count.ts`: `count_session` (`CNT-{n}` per financial year,
  open → closed | cancelled), `count_location` (the yards a count covers; partial unique index = one
  open count per location), `count_seen` (scans; repeat code or bundle ignored, unknown codes kept),
  `count_line` (the report frozen at close), `count_tally` (variance per yard and section, frozen at
  close; unique per (count, yard, section) with NULL yard / NULL section as keys). Router `count` (`routers/count.ts`), SQL in `lib/count.ts`. Mutations need `stock.count`; `list`, `get`, `phantomSummary` are open to members.
- Replay-safe (review round 1 m-3): `count.start` takes an optional `clientRequestId` (unique per
  company, `count_session.client_request_id`); a retry returns the first count (`replayed: true`),
  the same key for other yards is a CONFLICT. `count.cancel` repeated by the same user with the same
  reason on the count it cancelled answers success again (no second audit row); anyone else's cancel
  of a cancelled count stays BAD_REQUEST.
- One classification for the open-count preview (`count.get`, the "missing list before close") and
  the frozen close: phantom = in stock at a counted yard, not seen, and no ledger row after the
  count's `start_seq` (bundles packed or moved in during the count and not scanned are `changed`,
  never phantom; a bundle with no ledger rows at all, legacy stock not yet taken on, counts as
  changed when its own `server_seq` is past `start_seq`, since its moves post no row); moved =
  seen at a counted yard, system has it at another counted yard; found = seen but unknown/ambiguous
  code, not in stock, or in stock outside the count (or place unknown).
  A scan with a newer ledger row than the scan (`server_seq` compare) is superseded (matched).
- A bundle is a phantom only if NO count saw it: one scanned by another count (any company count,
  cancelled ones too) after this count's `start_seq` is `seenElsewhere` (summary total, column
  `seen_elsewhere_count`), never a phantom. An older sighting in another count that is still
  pending there (its count is open, or its found/moved line is open, and no ledger row since the
  scan) does not change the frozen report but flags the phantom (`CountReportBundle.seenElsewhere`:
  count, yard, `countOpen`, `resolveThere`), makes `void_phantom` refuse it ("Not missing: … seen at
  Y1 in CNT-1 …": move it from that count instead) and keeps it out of "still missing". Yards
  counted as separate counts (at once or one after another) therefore never void real stock that
  another yard's count saw. `sightingsOf` / `sightingClears` in `lib/count.ts` hold the rule.
- Bundles with no location (legacy stock taken on by `stock.openingBalance`) are expected only by a
  count with `include_unplaced` (start input `includeUnplaced`; default on when the count covers
  every active yard, refused otherwise): unseen they are phantoms with `system_location_id` NULL,
  seen they are found (move_found places them). Pass the session's `CountScope`
  (`{ id, startSeq, includeUnplaced }`) to `phantomWhere` / `changedWhere` / `closeStatements`.
- Close posts NO kg rows (spec §5); the closed session is the checkpoint. Close is idempotent and
  every statement after the session UPDATE is guarded by `close_seq`. A counted yard with no scan
  that would report phantoms (or a count with no scan and unplaced phantoms) makes close answer
  PRECONDITION_FAILED until the caller sends `confirmUnscanned: true` (close is final).
- `count.resolve` `void_phantom` stamps the lines `void_requested` and opens ONE `phantom_void`
  approval per count (subject = session id). On approval the hook voids only bundles still
  available at the expected location, with no ledger row since close and no later scan; it posts
  `void` reversal rows (voucher = the count line, `reversal_of` = pack/opening/restore row) and
  status events; the rest become `cleared`. That "still a phantom" rule is ONE SQL fragment,
  `stillPhantomOfLine` in `lib/count.ts`, shared by the hook and `phantomSummary().open` (the 7 am
  "phantoms still missing" number); change it there, never in one caller. It compares other
  counts' scans with the line's count `start_seq` (not its close) and includes pending older
  sightings, so the hook clears what the void request would now refuse. `move_found` moves moved/found bundles to the seen yard
  with ordinary `move` rows, guarded by "still where the count saw the system have it".
- Variance per yard and per section = expected − counted (bundles and kg; positive short, negative
  extra): `count_tally`, one row per (yard, section), written by the close batch from `tallySource`
  (the live tally of an open count is the same SQL), never updated. Expected = the summary's
  expected set at its system location; counted = this count's scans at the scanned yard, except a
  scan superseded by a later ledger row: counted where the system now has the bundle if it is still
  expected, else nowhere (moved out of the count or dispatched). Unknown codes count with die NULL
  and 0 kg; `location_id` NULL = unplaced bundles. Read as `report.variance.{ byLocation, bySection }`;
  "section" is `bundle.die_id` (the `die` catalogue row), not a physical die copy (`die_instance`).
  The adjustments themselves stay ledger rows: phantom void = `void` reversal rows (reason
  "Phantom at count CNT-n", voucher = the count line), move_found = `move` rows (reason "Found at
  count CNT-n"); nothing on the ledger is ever edited.
- `phantomSummary()` = `{ lastCount (with its `locationCodes`), lastDay, open }`: `lastDay` sums
  every count closed on the last count's company calendar day (yards counted one by one in an
  evening read as one full count, owner measure M1); a count whose yards a later count that day
  ALL counted again is left out of the sums and listed in `lastDay.recounted` (a partial overlap
  stays in, so its shared yard counts twice).
- The dev-seed reset (`apps/server/src/dev-seed.ts`) deletes the demo company's count tables (with
  `count_tally`) before `bundle` and `location` (RESTRICT keys) and `doc_series` (CNT-n restarts); a new table with a
  RESTRICT key to location/bundle/purchase_lot must be added to that reset too.

# 11. Analytics and reports

## Pricing: price master, quotes, proforma, works order, enquiries (XE-PRICE)

- Module `pricing` (`COMPANY_MODULES`), router `pricing` (`routers/pricing.ts`, documents in `routers/pricingDocs.ts`, server helpers `lib/pricing.ts`, `lib/pricingKit.ts`), migration `0059_xe_price`. Mutations are gated at the router level; every read calls `pricingOn` (`assertModule`) itself. Actions: `price.view` (admin, office, manager, accountant) reads the master, quotes, proformas and breakdowns; `price.manage` (admin, office, manager) proposes rates and terms, asks for line overrides and sets `company.settings.pricing` (`metalSource` nalco | lme | manual, `estimatedGstBp`, `quoteValidDays`; `readPricingSettings`); `quote.manage` (office, manager) quotes and proformas; `enquiry.manage` (office, manager) enquiries. `order.price` still gates rates on order lines, including line overrides, order proformas and their audit money (see the C23 price rule). Changing `metalSource` needs a `price_change` approver (owner, admin, manager) as well; office keeps GST and quote days.
- Pure rules in `packages/domain/src/pricing.ts`: `PriceBreakup` (shape `v: 1`), `resolveRate` (the active row of a (kind, key) with the latest `effective_from` on or before the date; pending and rejected never apply), `computeLineRate` (metal + conversion + alloy surcharge + finish + add-ons per kg - discount, floored at 0; a customer's fixed rate replaces the sum; an override is the final rate with the computed one kept), `lmePaisePerKg` (USD/t cents x Rs/USD paise / 100000 + premium), `spreadByWeight` (a per-order add-on spread over lines, parts add up exactly), `proformaTotals`, `estimateGstPaise`. Money is integer paise, rates per kg (add-ons per piece or per order).
- One table `price_rate` for every kind (metal key nalco | lme | manual; conversion key `default` | `series:<series>` | `die:<sectionId>`; alloy and finish keys lower case; component key a slug with `detail { label, basis, always }`; customer key `<customerId>:<conversion|discount|fixed>`; line key = the order line id). Figures are never edited: a change is a new `pending` row with a `price_change` approval in the same batch (the INSERT itself refuses a second pending row of the same kind and key). Conversion order: customer term, section, section series, plant default. No live fetch of NALCO or LME: the office types the rate (auto-fetch is not built).
- **Freeze at confirm.** `confirmOrder` calls `planConfirmFreeze`: only when the module is on, `priceOnSalesOrder` is on, the order is not an Infinity Portal import, and the plant has an active metal rate of its `metalSource` and an active plant default conversion on the confirm date (company wall clock). Then each line without a breakdown gets `rate_paise` and `price_breakup` in the confirm batch, guarded by "the order landed at this seq"; an active line override wins only if it was approved or is at or above that day's computed rate (an unapproved one below it is dropped, audit meta `overridesDropped`). A line that already has a breakdown (it came from a quote) keeps it as is. Otherwise confirm changes nothing (plants without a master confirm as before; existing orders are never touched). `orders.update` (`planOrderEditPricing`), while the module and `priceOnSalesOrder` are on: a different `ratePaise` on a line with a breakdown is refused (`FROZEN_RATE_MESSAGE`; a rate change goes through `pricing.lines.requestOverride`: at or above the computed rate it applies at once, below it waits for `price_change`); a section, alloy or finish change on such a line is refused on a confirmed order (`FROZEN_PRODUCT_MESSAGE`) and clears the breakdown on a booking (confirm prices the new product); a line added to a confirmed order is priced from the master on today's date and frozen on add (a typed rate is replaced; per-order add-ons are not charged again), and refused (`ADDED_LINE_UNPRICED`) when the master can't price it and the order already has a frozen line. With the module or `priceOnSalesOrder` off, an `order.price` holder may change a frozen line's rate on the order: the breakdown takes it as an override and `order.rate.correct` is audited; a section, alloy or finish change then clears the breakdown. At confirm, a per-order add-on already carried by a quoted line is not charged again on the other lines. `requestOverride` refuses a confirmed line that has no breakdown (`UNFROZEN_CONFIRMED`; its rate is edited on the order).
- Quotes `Q-{n}`, proformas `PI-{n}`, works orders `WO-{n}` per FY (doc types `quote`, `proforma`, `works_order`). A quote line may not go below the master (`BELOW_MASTER`); `quotes.convert` makes a booking order through `createSalesOrder` with replay key `quote:<id>` (one order per quote); when rates go on orders each line takes its quote line's rate and breakdown (with `quote: { id, number, lineNo }`, picked add-ons included) in the convert batch, and confirm keeps it, even after the master moved or the quote's validity date passed (convert checked validity; the order is the agreement). A proforma is a numbered print with a frozen snapshot (not a tax invoice, not a ledger document; GST shown as an estimate; bank line null until ADM's `getPlantBankForPrint`, marked `TODO(xe-adm)`). `pricing.worksOrder.get` is open to every member and never selects a price column. Enquiries: open, quoted, won, lost, dropped; the Today tile `enquiries` (owner, admin, manager, office; module `pricing`) counts open ones whose follow-up date is before today. Tested in `packages/server/test/pricing-xe.test.ts` and `packages/domain/src/pricing.test.ts`.

## Costing: cost per kg, margins, capacity, forecast, dies due (XE COST)

- Module `costing` (`COMPANY_MODULES`), **opt-in**: on only when the plant's module list names it; an empty list leaves it off (it is in `OPT_IN_MODULES`; `costingOn` = `isModuleOn(modules, "costing")`). The router-level gate (`ROUTER_MODULE.costing`) covers mutations; every procedure, reads included, also calls `assertCostingOn` (`lib/costing.ts`). The nav hides it unless named, and the order screen's cost panel fires no query unless the module is on and the caller holds `cost.view`. Router `costing` (`routers/costing.ts`, lazy), server reads in `lib/costing.ts`, no migration (settings live in `company.settings.costing`, `readCostingSettings`).
- Actions: `cost.view` (owner, admin, manager, accountant) reads; `cost.manage` (owner, admin, manager) writes the settings (audit `cost.settings.update`; buddy denied by name). Every save carries `rev`, the counter in `company.settings.costing.rev` it read; the UPDATE's WHERE matches that counter and a `changes() > 0` abort follows it, so a stale save is CONFLICT with no audit row (the web says the settings changed and reloads them). `runs` never returns a `nextOffset` past its input maximum (`nextPageOffset`; `capped` instead). A rate or a margin is shown only with `order.price` AND `priceOnSalesOrder` (`ratesAllowed`, the C23 rule): `orderLines` leaves `ratePaise`, `frozen` and `margin` out for anyone else and `profitability` is FORBIDDEN. Admin reads cost, never a margin.
- Row 16, cost per good kg of a logged PRODUCTION run (`runCost`): metal = billet metal per kg × input ÷ good. Billet metal is the cast's own cost (Σ bought lot kg × lot rate ÷ billets produced, the FP-FD-20 figure; a run's billets from several casts are kg-weighted from `press_billet_use`). Return streams enter a cast at no cost, so press scrap is never credited again. A run without a cast cost takes the price master's metal rate of its day (`metalSource`) × the plant's bought share of the melt charge ÷ its melt yield (last year of locked melts; both 100 % without foundry data). Stage rates (casting, extrusion, ageing, finishing, packing; per kg or per hour) are effective-dated versions; a run takes the version of its production day. Costs are computed at read time, so a version dated after a run's day leaves that run unchanged, but removing a version (`removeRateFrom`) or adding one dated on or before a past run's day re-prices that run (the settings screen says so). Casting per kg is per billet kg (× input ÷ good); an hourly extrusion rate uses the run's trusted press minutes with their fraction (tapped times first; `time_unconfirmed` runs fall back to the section's kg per hour, then the plant's, then the stage's typed kg per hour; a speed that rounds to 0 is no speed); other hourly stages need a typed kg per hour. A stage with no rate counts as zero and is listed in `missing` (a section or plant rollup counts it as zero too once any run of the group has a figure for that stage); an unknown metal cost gives a null total, never zero. Every answer lists its inputs (metal basis, casts, rate date, melt yield, bought share, losses, rate version).
- Row 17: `marginOf` (rate − cost per kg, share of the rate in bp, `low` below `lowMarginBp`; null when either side is unknown). A line's cost: its own runs (good-weighted through `press_run_line`), else its section's last 90 days, else the plant's (`pickCost`). `profitability` (by section, customer or month of the order date): revenue = ordered kg × line rate for every rated line, costed or not; cost = the section's cost in that month, else the section's, else the plant's month, else the plant's, from runs pressed inside the window only (`costBasisKgG` says how much kg each basis carried). Margin compares only the costed lines (`costedRevenuePaise` − `costPaise`); `costPaise`, `marginPaise` and `marginBp` are null when no line has a cost.
- Row 51 `capacity`: open lines' kg still to press (ordered − the larger of good kg pressed for the line on logged runs and packed kg; pressed kg waiting in ageing is not press load, and a line filled from stock has bundles but no press rows), due on the expected date (else order date + `leadDays`; late work lands in this week), turned into minutes at the section's kg per hour from its trusted runs of the last 180 days (else the plant's, else `defaultKgPerHour`), on the press that ran the section most (else the only press). Available = press days × hours − planned stops (per press override). Optional forecast top-up (expected orders above what is booked) and a what-if percent per customer. TODO(xe-maint): planned maintenance stops.
- Row 52 `forecast`: booked kg per month (cancelled orders left out), average of the last three full months, with a seasonal index per calendar month once 24 months exist; a backtest and its error are returned. No outside service.
- Row 61 `dies`: every live copy is estimated, then the list is picked (`attention` or `all`), ranked (urgency, code, id) and paged (`offset` / `nextOffset`, web "Show more"); per live copy, nitriding and correction (die work `correct`, maker jobs `correction` / `repair` received) due from the median kg between the copy's own past treatments (2+ intervals), else its section's, else the plant's (3+), else the setting; days left at its last 60 days' pace. Drift: a straight line through up to 20 readings since the last correction, against the section band; needs 3 readings over 2 t of pressing (`driftProjection`).
- Row 92: the web Outlook tab composes `dies`, `capacity`, `forecast` and (only when `ratesAllowed`) `profitability`; there is no combined procedure, so each keeps its own gate. Tested in `packages/server/test/costing-xe.test.ts` and `packages/domain/src/costing.test.ts`.

## Analytics (charts, customer numbers, office reports)

- Router `analytics` (`routers/analytics.ts`, spec
  `docs/superpowers/specs/2026-10-03-orrn-analytics-addendum.md` §3): `customerSummary`,
  `customerLeaderboard`, `customerKg` (the customers list kg column), `trends`, `stockAgeing`, `dispatchVolume`. All read-only and guarded by
  `actionProcedure("analytics.view")` = owner, admin, manager, office, accountant. Floor roles and
  viewer get FORBIDDEN; on the client gate every chart with `<Can do="analytics.view">`.
- Volume counts completed dispatches only (`status = 'completed'`, not soft-deleted), dated by
  `completed_at` and weighed as the sum of their bundles' `weight_g`. Weights return as integer grams.
  One join rule everywhere: dispatch LEFT JOIN item LEFT JOIN bundle, every join scoped by
  `company_id` (a foreign key does not check the company; the cross-wired tenant test in
  `plant-analytics.test.ts` fails if any join filter goes). A completed dispatch with no items is a
  dispatch of 0 kg.
- Buckets use the company timezone (`settings.timezone`, IST default). Dates are company-local
  `YYYY-MM-DD`; `from` and `to` are both inclusive days (ruling RP10, as `purchase.register`), so
  `from == to` is one day and the query ends at the local midnight after `to`. The previous period
  is the same number of days ending the day before `from`. `lib/zonedBuckets.ts` shifts timestamps
  by the zone's offset inside SQL; the offset segments are inlined integer literals, so bucketing
  binds no parameters. Aggregate with GROUP BY and never bind id lists.
- Leaderboard: competition ranks (equal kg → equal rank, 1, 1, 3), ties listed by lower(name) then
  id, previous ranks the same way. Soft-deleted or unmatched customers are never rows; their kg stays
  in `otherKgG`/`totalKgG`. Shares use the largest-remainder method (rows + Other = 100.0).
- Stock ageing counts available + reserved bundles by company calendar days from the pack date
  (`bundle.created_at`) to today. Section breakdowns are the top 8 plus an `Other` row
  (`sectionId: null`). `openOrders` sums the customer's open order lines (`lib/orders.ts`); null when
  the customer has no open order line.
- Indexes `dispatch(company_id, completed_at)` and `bundle(company_id, created_at)` (migration 0016)
  serve the range filters.
- Office reports (W4-ANALYTICS, `routers/analyticsReports.ts` + `lib/reportsAnalytics.ts`, mounted on
  `analytics`): `recovery({from,to,groupBy die|copy|press|shift, shiftSeq?, pressLineId?, planId?})`,
  `stockAge({customerId?|plantOnly?})`, `orders({...orders.list filters, groupBy customer|month, withRates})`
  are `reports.read` (viewer and supervisor included); `dieLife` is `reports.read` OR `die.card` OR
  `die.reading` (the die card's Runs header). Recovery = Σ good ÷ Σ input of logged PRODUCTION runs
  (plan purpose production or no plan), `recoveryPct` = `bpPercent1`; never an average of percents.
  Die life = `life_g` vs Σ `good_g` of the copy's logged runs, `usedBp` half up, `near` from 90 %,
  `reached` at 100 % (warn only). Stock age (FP-PK-16) counts AVAILABLE bundles only (held on a truck is
  not lying in the yard), buckets 0-7 / 8-30 / 31-90 / 90+ company calendar days; party = the order of
  `bundle.sales_order_line_id`, no line = plant stock; Today's "older than 90 days" tile is `over90`
  (shown inside the `analytics.view` block). `analytics.stockAgeing` (0-15/16-30/31-60/60+, available +
  reserved, analytics.view) is unchanged for the Stock and Today charts. The order summary uses
  `lib/orderBook.ts` `bookSummary` on the SAME `fo` CTE as the grid, so each row is the sum of its book
  rows and `totals` is `bookTotals`; dispatched kg is counted up to ordered per line (the bar's and the strip's
  figure, so ordered - dispatched = baki; the excess is `excessG`), and `sum` is the rows added up, equal to the
  strip unless `truncated` (more than 500 groups), when `sum` is the strip. The page asks for OPEN orders by
  default (`ordersFilterInput`) and has a status select (open / closed / cancelled / all); `today` is the
  company's day for the months chart. Rupee `dispatched` value is `round(min(dispatched, ordered) x rate)` per
  line, so it can differ by paise from the dispatch's per-weight sum. Stock age: a bundle held for a line
  (`held_for_line_id`) but not packed on one is plant stock until packed on the line. Recovery by shift groups
  by the stable `shift_id` (key = shift id, `seq:N` for a run with none).
  Rupee columns (`bookCte(..., {rates})`) exist only when `withRates` is sent, which is FORBIDDEN unless
  the caller holds `order.price` AND `priceOnSalesOrder` is on; the plain answer has no rupee field
  (`ratesAllowed` tells the page whether to offer the toggle). Pages `/reports`, `/reports/production`
  (mounts `press/report-view` `ReportScreen` with `title/back/children`), `/reports/die-life`,
  `/reports/stock-age`, `/reports/orders`; print CSS via `ReportPrintStyle` (`data-report-print`,
  `.report-no-print`; `ReportPrintContext` prints the filters); CSV written on the client from the server rows
  (`features/reports/model.ts`) and saved with the shared `downloadCsv` (UTF-8 BOM, so Excel reads Hindi);
  a text cell starting with = + - @ gets a leading `'`;
  charts lazy (`report-charts.tsx`) behind `<Can do="analytics.view">`, tables for every reader.

# 12. Platform

## Modules, shifts, thresholds, releases, backups, reason codes

- **Modules (FP-PF-07, D14).** `company.modules` is the bought-module list; `[]` means every module
  is on, except the opt-in modules below. Migration 0026 turned the old Godseye default `[customers, dies, bundles, dispatches]` into
  `[]`. The gate is in `companyProcedure` (`packages/server/src/index.ts`) and covers mutations
  only: reads stay open (a packer picks a die inside pack with `dies` off) and the nav hides what is
  off. Register every new router in `ROUTER_MODULE` (`lib/moduleGate.ts`), for example press,
  ageing, plans and dieRoom, in the same change that adds the router. A single procedure of an
  ungated router goes in `PROCEDURE_MODULE` (`stock.move`, `stock.openingBalance`). A new approval
  kind goes in `APPROVAL_KIND_MODULE`; it is typed over every kind, so it will not compile until
  you add it. When a mutation writes another module's rows, also call `assertModule(ctx, module)`
  inside it. Godseye `platform.updatePlanAndModules` refuses unknown keys and writes the audit row.
- **Opt-in modules (XE CONTRACTS).** `OPT_IN_MODULES` (`billing`, `einvoice`, `payroll`, `costing`) are on only when
  named: `[]` still means every STANDARD module on, but no opt-in one. A list that names only opt-in keys
  keeps every standard module on (`isModuleOn` in `@orrn/domain` is the one rule; web nav, settings and
  Godseye all call it). Opt-in routers also gate their READS (`lib/billing/gate.ts`), since they carry money.
  Clients get the EFFECTIVE list (`effectiveModules`: every module that is on, spelled out) from `auth.me` and
  `company.getSettings`, so a stored `["billing"]` reaches an old phone as every floor module plus billing.
  Only Godseye (`platform.companies`) and backups read the stored list. Client code checks modules with
  `isModuleOn` / `anyModuleOn`, never its own "empty = all on" test (`apps/web/src/shell/modules-rule.test.ts`
  greps web and native for it). Godseye refuses a save with no standard box ticked.
- **Shifts and the production day (FP-PF-05).** Shifts live in `company.settings.shifts` (1 to 4
  of them, they cover 24 h with no gap or overlap, and ids stay the same on rename). Never compute
  "today" for the floor by calendar date. Use `productionDayWindowFor(db, companyId, at?)`
  (`lib/productionDay.ts`): before shift 1 starts, the time belongs to the previous day. It reads
  the settings fresh and never rewrites past rows (`press_run.shift_id` keeps its old id; you
  cannot delete a shift that a press run cites).
- **Setting up (`company.settings.settingUp`, owner and admin, Settings > Modules, default off).** For a plant whose
  old data is still being brought in: a block caused ONLY by missing, imported or unreviewed master data becomes a
  note and the work goes through; off, every check is exactly as before. What was skipped is kept in the audit row
  (`setupSkipped` on `bundle.receipt.create` and `bundle.receipt.add`: both run `packReceipt`). Let through: packing on a die copy that is `pending` (named or pinned;
  the Pack page offers it with a chip and never picks it by itself); packing a customer's die with no copy named when
  none is ready (`setupDieOwner` in `@orrn/domain`, after the strict gate refused; purposes `pack` and `dispatch` only).
  A known owner's material never passes for another customer: the section or copy keeps the owner, and the dispatch
  check reads it. A copy of another known owner must be named. An order line may pin a `pending` copy (`sectionCopies`);
  one is never suggested. Also let through: packing a known customer's die with no order (the owner stays on the bundle's
  die, so only that customer's dispatch takes it); order confirm with no copy or tier picked; the cast, when it is asked
  for only because a melt is locked (a plant that set `requireCastOnBundle` itself keeps it); a bundle on no order on the
  scan path, which stays on no order (`unlinked_by` = the person), so no order's baki moves, never under `one_so`; an
  off-band row against an order line whose weight was a fallback guess (`guessedLines`: `band_start` with a `basis_note`).
  A die whose owner has no name yet (`owner_unknown`) packs, holds and confirms with a note; a dispatch refuses it with
  `confirmFor` (the customer) and takes it only with `confirmUnknownOwner: true`, one tap by anyone who may add. The same
  goes for a bundle with no copy named on the plant's own section when another copy of it has such an owner (a copy of a
  named other customer still refuses it). It is asked at the add, at a customer change (`dispatch.update`) and at
  `dispatch.complete` (`meta.confirmFor`, `meta.serials`), once per bundle and customer; each yes is a
  `dispatch.add_owner_unknown` audit row (`setupSkipped`, `askedAt` add | customer | complete) in the write's own batch.
  The dies to name are `/dies?owner=unnamed` ("Owner to fill in"). Press planning and die issue stay strict. Tests: `setting-up.test.ts`.
- **Releases and devices (FP-PF-11, D8).** `release.check` is public and returns no company data,
  only the gate, the latest version and the APK url. Lookups by install use `device_install_idx`.
  A build is Blocked below the effective `minBuild` (mandatory floors raise it) or when every plant
  that knows the install has revoked it. Offline, the last Open answer holds for 24 h, and an OTA
  update cannot clear a block. `device.register` stores the session that registered
  (`device.auth_session_id`). `device.revoke` ends that session (and only that one), a revoked
  install's register is refused and ends the session that asked, and restore lets it register
  again. Dev seed floors are `minBuild: 1` because apps/native sets no versionCode or buildNumber. The native gate reads the build from `expo-application` (`nativeBuildVersion`; an unreadable build is blocked, `UNREADABLE_BUILD`), re-checks on a 30 s tick and on foreground, and a revoked device gets the `device_revoked` meta code.
- **Magic links (FP-PF-08, D14).** `disableSignUp: true`. Accounts come only from an approved
  access request or an invite. The public `POST /sign-in/magic-link` is refused. Godseye writes
  owner links straight into `verification`. A link never signs in an account that has a password,
  a passkey, a linked Google account or 2FA (`packages/auth/src/magic-link-guard.ts`, through
  `signInMethodsFor`); Godseye issues no link to such an owner and drops them from "Waiting to sign
  in". The guard finds tokens stored plain or hashed; never configure a custom token hasher.
- **No public sign-up (security review 2026-11-04, HIGH 3).** Over HTTP, `/sign-up/email` needs `inviteToken`, the token
  of a live invite (not accepted, revoked or expired) for exactly that email (`packages/auth/src/sign-up-guard.ts`); the
  web and native invite pages send it, and e2e makes accounts from `/dev/invite` tokens. In-process
  `auth.api.signUpEmail` (Godseye staff, the dev seed) carries no request and passes. An invite sign-up is
  `emailVerified: false`. Waitlist approval gives `owner` only to a proven mailbox: an existing account with
  `emailVerified: false` is refused with CONFLICT and nothing is written. A finished password reset (`onPasswordReset`)
  or Godseye's own sign-in link proves the mailbox (`packages/server/test/auth-signup-invite.test.ts`).
  Google (plan 2026-11-18, `packages/auth/src/google-guard.ts`) never creates an account for an email without a live
  invite (`GOOGLE_NOT_INVITED`), accepts every live invite when it does, is refused for Godseye staff
  (`GOOGLE_NOT_FOR_STAFF`), and proves the mailbox; each link writes `auth.google.link` (`auth-google.test.ts`).
  A different Google account that started from a live member invite link is refused as well (`GOOGLE_INVITE_WAITING`,
  no account made), but its verified email is noted on the invite (`invite.claim_email`, browser flow only). Nothing is noted when that
  email already has an orrn account (it is signed in to it, and Join says the invite is for a different email). An admin
  confirms it in Settings > Team (`invite.confirmEmail`, audit `member.invite.confirmEmail`), which moves the invite to
  that email; only `invite.email` ever lets anyone in. The first mailbox still holds the link, so a confirmed invite
  (`claim_confirmed_at`) makes no password account and needs a proven email to accept, until a resend replaces the link
  (`invite-google-mismatch.test.ts`).
  Council round 1: Google never links itself at sign-in to an account found by email that has a passkey or the
  authenticator app on (`GOOGLE_LINK_FROM_SETTINGS`, A6); linking from Settings with `linkSocial` while signed in
  stays allowed, and only for the signed-in person's own account (the redirect's OAuth state carries
  `link.userId`; an id token sent to `/link-social` is noted by the before-hook with the user id of the request's
  own session, nothing without one). A password-only account and a new invitee keep one-tap Google. `/expo-authorization-proxy`
  follows only an `https://accounts.google.com` URL and refuses `oauthState` (`EXPO_PROXY_REFUSED`,
  `expo-proxy-guard.ts`, A5). The public `/passkey/generate-authenticate-options` is limited to 120 per 10
  minutes per IP (`passkey-throttle.ts`, A10; no readable IP, no limit). Auth log masking catches invite and
  reset tokens and addresses at any depth of percent-encoding (`logger.ts`, A8).
- **Backups (FP-PF-12).** Every table that has `company_id` is exported unless it is in
  `EXCLUDED_TABLES`, and any column matching `isSecretColumn` is dropped (`lib/backup.ts`). Give a
  new credential column a name ending `*_wrapped` or `*_hash`, or one containing token, secret or
  password, or list it there; the backup test checks every schema table against this.
  Export and drill write an audit row (`backup.export` / `backup.drill`, `meta.ok`) whether they
  succeed or fail. A drill restores into a suspended `restore-drill-{date}` company. The daily cron
  (`30 21 * * *` UTC) exports each active plant once per IST day, then removes drill scratch
  companies older than `DRILL_SCRATCH_KEEP_DAYS` (7), children first, and logs
  `backup.drill.discard`. The same cron removes expired `verification` rows (passkey challenges from the
  public `generate-authenticate-options`, old auth tokens) in bounded batches (`lib/verificationPurge.ts`).
  Runbook: `docs/RESTORE_DRILL.md`.
- **Audit words and subjects (BACKLOG 84, 100; final explore M5).** A person never reads a raw action key or an id. Words for an action are the dictionary keys `audit.actions.<code with "." written "__">`; the set of actions that HAVE words is `AUDIT_ACTION_WORDS` in `features/audit/action-words.ts` (about 190 codes: foundry, ageing, share link, approvals, die room, press, pack, dispatch, platform), and an action the server writes later that is not listed still shows, as its code, until it is added with its en and hi words (`audit/model.test.ts` reads the server source: it fails when the server writes an action literal that is not listed, and when a listed one lacks en or hi words). Subject types have words (`audit.subjectTypes.<type>`) and a screen to open (`features/audit/subject-words.ts`, `SUBJECT_PATHS`: orders, dispatches, packing lists, press runs and plans, die and copy, customer, vendor, bundle, cast, purchase lot, count). Both modules are separate files on purpose: the audit route's `validateSearch` imports `model.ts`, and `scripts/route-imports.test.ts` fails if the ~190 strings or the paths ride into the app entry. The server adds `subjectLabel` to every row (`lib/auditSubjects.ts`: the number, code or name of the subject, this plant only, resolved in chunks); a new audited subject type adds its label there and its path/words on the web. The approvals inbox filter (`features/approvals/approval-filter.ts`, kinds and statuses) is its own module for the same reason, and its kind list mirrors the db `approvalKinds` (the db package stays out of the web bundle), so a new approval kind is added there too.
- **Settings tabs, Today, audit, forgot password (W1-PF-W).** `/settings` tabs live in
  `features/settings/sections.tsx` (`requires` hides a tab from roles without the action; the
  server still judges). Shifts, standards, letterhead and the commercial switches all save through
  `company.updateSettings`; a refused shift save shows the server's message. `/today` reads
  `dashboard.today.kpis` and shows the rate slice only when `value` is non-null; a viewer's
  `scope: "kpis"` answer hides the lists. `/audit` is `audit.list` (cursor paging, filters in the
  URL; each row carries `subjectLabel`, the number, code or name of its subject from `lib/auditSubjects.ts`, this plant only, and the
  web shows "Packing list PL/2026-27/5" with a link to it and "Only this" (named with the subject for screen readers) for the filter, never the raw id: BACKLOG 100. Rule: only a hard-deleted subject has no label; a soft-deleted or archived one keeps its label and link, which is right for a log. A vendor or purchase lot link may lead to a page a non-purchase reader cannot open; that page refuses them); Godseye's company Audit tab uses `platform.companiesAudit` and shows the labels as plain text (`AuditRows linkSubjects={false}`): those screens would open the staff member's own plant, not the plant being audited. Forgot password is Better Auth's
  `requestPasswordReset` / `resetPassword` (`sendResetPassword` in packages/auth). Auth and invitation
  emails share `@orrn/auth/email-delivery`: optional real `EMAIL` binding first, otherwise Resend; a
  provider failure is never retried through another provider. Missing providers throw (no mock
  success); only an unconfigured development stack previews the unsent body. Production logs never
  include link bodies or provider response bodies. Auth instances are cached by environment object,
  with callbacks bound to that environment, not a shared mutable current-request variable.
  `docs/DEPLOY_PROMOTION.md` records why Alchemy leaves Cloudflare Sending disabled. The magic-link guard redirects a refused
  link to `errorCallbackURL?error=ACCOUNT_USES_PASSWORD` when that URL is on a trusted origin
  (/continue shows the password message), else it answers 403. `gu` loads English with it, so a
  key gu lacks falls back to English instead of printing the key.
- **Reason codes and thresholds (W2-PF2).** `reason_code` rows are ensured, never migrated: a
  company approved from the waiting list gets `defaultReasonCodeRows()`; `ensureDefaultReasonCodes`
  (`lib/reasonCodes.ts`) adds only the missing (kind, code) pairs on the first `press.reasons` read,
  reallocate or pack reject, so a renamed or retired code is never recreated. Labels for seeded codes
  are `t("reasons.{kind}.{code}")` (en, hi, gu); a plant-added code shows its stored `label`. Drift
  bands, recovery bands and `press.balanceWarnBp` are set in Settings > Standards > Thresholds through
  `company.updateSettings` (`driftGreenMaxBp`, `driftAmberMaxBp`, `recoveryBands`, `pressBalanceWarnBp`;
  basis points, green below amber, 0 to 100 %; `validateThresholds` is shared with the form).
- **Support (FP-PF-14).** Status goes Open → Answered → Closed, or Open → Closed. A staff reply or
  close lands only if the request is unchanged since it was read; otherwise it is a CONFLICT and no
  audit row is written.
- **Sign-in facts (T17 rulings, BACKLOG 6; passkeys and Google, plan 2026-11-18).** `auth.me.user.hasPassword` (the account has a credential), `hasPasskey`, `hasGoogle` and `twoFactorEnabled` are what the welcome steps and the sign-in guard read, all from `signInMethodsFor` (`packages/auth/src/sign-in-methods.ts`; `auth.signInMethods` lists them for Settings > Sign-in, passkeys without credential id or public key). A way in is a password, a passkey or Google: `needsPassword` asks for a password only when there is none of the three. Two-factor is opt-in for everyone, owners included (owner amendment 2026-11-18; it replaced Q2 A), unless the plant requires it: Settings > Security "Require secure sign-in" (`company.settings.requireStrongSignIn`, default off; `company.updateSettings({ requireStrongSignIn })` is the owner's alone, an admin is refused, audit `company.security.update` only when the value changes; `auth.me.company.requireStrongSignIn`). An impersonating platform admin acts as owner and may toggle it (ruling 2026-11-18: support may need to unlock a locked-out plant; the row carries `impersonatorId`). Under it every member must keep a strong method (passkey, authenticator app or Google, `hasStrongMethod` in `@orrn/server/lib/permissions`, shared by web and native); one without is sent to the mandatory "Secure your sign-in" welcome step (`secureSignIn`, `SecureSignInStep`) whenever they enter that plant (the tenant guard; the header plant switch re-checks with the new plant's `me`), other plants unaffected, never while impersonating. Better Auth's before-hook refuses a passkey delete, `/two-factor/disable` or `/unlink-account` that would leave no way in (`LAST_SIGN_IN_METHOD`) or leave a member of an active plant that requires secure sign-in with no strong method (`COMPANY_REQUIRES_STRONG_METHOD`; `auth.signInMethods.requiredByPlant` says when it applies). Tested in `auth-plant-policy.test.ts`. The rules hold AT the write (council round 2, GPT I1; it replaced the round 1 lock): `signInRemovalBody` (`packages/auth/src/sign-in-removal.ts`) does the removal itself in the before-hook as ONE conditional statement (passkey delete and unlink: a `DELETE` whose WHERE requires another way in and, in a strict plant, another strong method; 2FA off: the plugin's password check, then a conditional `UPDATE user` plus the `two_factor` delete in one batch, a new session carried over from the old one and the trust-device cookie cleared, as the plugin does) and answers with the endpoint's own body, so the plugin's write never runs. 0 rows changed means the rows moved: the refusal is worked out again from the rows as they are now (retried once, then `SIGN_IN_CHANGE_BUSY`, 409, `settings.signIn.busy`). A foreign or unknown passkey and other providers fall through to the plugin. Audit rows are as before (`sign-in-method-removal-race.test.ts`: pause one removal at its write, let a second land, resume the first, for no-way-in and strict-plant across passkey, Google and 2FA). **Enrolment (council round 2, N-C1).** In a plant that requires secure sign-in, a session that is not strong may not add a strong method when the account already has one (`enrolment-guard.ts`: `/two-factor/enable|verify-totp|get-totp-uri|generate-backup-codes`, `/passkey/generate-register-options|verify-registration`, `/link-social`, and a redirect Google link at the callback through `account.create.before`), refused FORBIDDEN `STRONG_SIGN_IN_NEEDED` ("Sign in with one of them, then add this", `auth.login.strongSignInNeededPlant` on the web); otherwise a phished password would turn itself into a strong session. The same rule holds for REMOVING a strong method (council round 3, M1): `signInRemovalBody` calls `assertEnrolmentAllowed` (with `removing: true`, the session method read from the live `session` row) before a passkey delete, a Google unlink or `/two-factor/disable`, so a weak session of a person who has a strong method, in a strict plant, gets the same `STRONG_SIGN_IN_NEEDED` (web `signInChangeErrorKey` and native `passkey-flow.ts` show `auth.login.strongSignInNeededPlant`); a password unlink, a strong session and a plant without the policy are unaffected (`auth-sign-in-methods.test.ts`). A person's FIRST strong method is still allowed from a password session (the "Secure your sign-in" step needs it). A redirect Google link keeps the session that started it and upgrades it to `google`, also when the account's email was unconfirmed (council round 2, Gemini). `auth.completeOnboarding` writes the plant keys only when the session is strong, the plant is not strict, or the person has no strong method yet; otherwise it only marks the step done (N-M1). **Enforcement (council round 1, A4; spec Amendment 2).** Every session records how it was made in `session.sign_in_method` (migration 0052, additive; `packages/auth/src/session-method.ts`): `passkey`, `google`, `totp` (the authenticator code or a backup code, and a trusted device after the code), `password`, `magicLink` or `other`; the path that made it decides, else the value Better Auth carried from the session it replaced. Adding a passkey or linking Google in a session upgrades it. In a plant with `requireStrongSignIn` on, `companyProcedure` refuses every tenant call from a session not made with a passkey, Google or the code (FORBIDDEN, `data.meta.reason` `STRONG_SIGN_IN_NEEDED` when the person has a strong method, `STRONG_METHOD_NEEDED` when not, `meta.plant` the plant's name); `auth.*` stays open so the person can add one, and impersonation is never refused. Web (`shared/lib/strong-sign-in.ts`) and native (`lib/session.ts`, `lib/sign-in-notice.ts`) sign out on `STRONG_SIGN_IN_NEEDED` and show "<Plant> needs a passkey, Google or your authenticator code" on the sign-in page (the phone, when it offers no passkey or Google button, says to sign in on the web with the passkey or Google and turn on the authenticator app there: `strongNoticeText`, `auth.login.strongSignInNeededPhone[Plant]`, council round 2 N-M2), and on `STRONG_METHOD_NEEDED` read `auth.me` again and go to "Secure your sign-in". An owner who turns the policy on from a password session is refused on the next tenant call like anyone else (`strong-sign-in-enforcement.test.ts`). `company.updateSettings` writes only the keys it was given with one `json_set` (`settingsPatchSql`), and the security audit row lands only when the value really changed (A3, `settings-patch-race.test.ts`). Accepting an invite claims it first in the same D1 batch (`accepted_at` set only while it is open and the token unchanged), so a revoke, resend or expiry that wins the race leaves no membership (A1, `invite-accept-race.test.ts`); a failed batch whose abort text is not recognised is checked against the row (`claimLost`), so a lost claim still answers as one, never a 500 (council round 2, N-M3). A passkey added or removed and a Google link write user-level audit rows (`auth.passkey.add|remove`, `auth.google.link`, `company_id` null, ids only). Tested in `packages/server/test/auth-sign-in-methods.test.ts`. The web sign-in page (`SignInForm` with `alternatives`, `features/auth/alt-sign-in.tsx`) shows the email + password form, then "or", then "Sign in with a passkey" (only when `passkeySupport().available`) and "Continue with Google" (only when `auth.methods.google`), all three the same size and style (owner ruling R5); the email field is `autocomplete="username webauthn"` and offers saved passkeys (conditional mediation, aborted on unmount). Google returns to `/login?via=google&next=`, which runs `useFinishSignIn`; a refusal returns to `/login?error=CODE` (Better Auth's `/api/auth/error` forwards there too), and `loginErrorKey` maps only the Google codes to their words, any other code to the generic one, never the URL text (`sign-in-methods.spec.ts`). `POST /dev/invite` and `POST /dev/magic-link` (`apps/server/src/index.ts`) hand an invite token or a magic link to front-door e2e that otherwise only leave the server by email; they sit behind the same gate as `/dev/seed` (404 unless the local-only `ORRN_LOCAL_PASSWORD` binding is set and the host is loopback). Links are logged only on a development stack.
- **Today and its tiles (FP-PF-15, `lib/todayTiles.ts`).** `dashboard.today` sends the role's KPIs (four, on the production day) and role tiles: owner, admin and manager see every tile; office orders, dispatch, stock, approvals, enquiries (XE-PRICE, module `pricing`); supervisor press, pack, dispatch, approvals; operator pack, dispatch, stock; packer pack, stock; die_room the die room; press the press; storekeeper the store; foundry approvals; viewer and accountant none (a viewer gets the four KPIs only, `scope: "kpis"`). A tile of a module the plant switched off is left out. `ROLE_TILES` is pure, so the web reads the same list for its loading shape; add a tile to `TODAY_TILE_KEYS`, `ROLE_TILES` and `TILE_MODULE` together. "In stock" on Today is AVAILABLE bundles only (held and reserved are shown apart), and every figure and the trend chart come from the server (the chart buckets by production day, not by calendar day, and its stock sum is the KPI's, never summed on the client). Press tile strings are `today.press.*` (a Gujarati floor namespace), never `press.summary.*`.
- **Reason-code masters (BACKLOG 40).** `reasonCodes.list` (any member, all kinds, retired included), `create`, `rename`, `setActive` (`masters.publish`, audit `reason_code.create|rename|retire|reactivate`). A code's key is made once from its English wording and never changes; `other` is fixed in every kind (cannot be renamed or retired, always last, always asks for a note). Two live codes of one kind never read the same (Q61): the router checks first for a clear message (case and spacing ignored), and the partial unique index `reason_code_live_label_unique` (company, kind, `lower(trim(label))` where active) is the guard in the statement itself, so two concurrent creates land once; reactivating a retired code into a live code's words is refused too. `ensureDefaultReasonCodes` inserts with `on conflict do nothing`, so a default whose words match a live custom code is skipped, not an error. Hindi and Gujarati wording is typed per code (`reason_code.label_hi/label_gu`); pickers (`press.reasons`) carry it and `features/press/reason-label.ts` picks typed wording, then the built-in translation of an unrenamed standard code, then the English label. Page: `/masters/reasons?kind=`. Kinds: downtime, qc_reject, void, reprint, reallocate, ageing_* (and `die_work` once the die work log lands).
- **Password reset limit.** `/request-password-reset` is limited to 5 calls per 15 minutes per address (hash) and per IP (`auth_throttle`, `packages/auth/src/reset-throttle.ts`); the 429 body is the same for known and unknown addresses.
- **Invite page: every state has a way in (plan 2026-11-18, Task 8; prod evidence: a magic-link account with no password hit "account exists" on create and "wrong password" on sign-in, with no third path).** `invite.status({ token })` (public, `auth_throttle` 30 per 10 minutes per IP, `cf-connecting-ip` via `clientIp`; a **mutation**, so the token rides in a POST body and never in a GET URL; the clients read it through `useQuery` with a `queryFn` that calls the mutation, once (`inviteStatusQueryOptions`: no refetch on focus, reconnect or staleness, as plant phones share one IP); the phone reads it again on focus only in the no-password view after the set-password link went, at most once per focus and never while a passkey or Google sheet is open, `createFocusRecheck`) answers exactly `{ live: false }` for an unknown, expired, revoked or used link, else `{ live: true, kind, account, google }`: `account` is `none` (no account for the invite email), `password` (a credential with a password, `signInMethodsFor().password`) or `noPassword` (an account without one, whatever else it has); `google` is `auth.methods.google`. It never returns the email, the company, the role or which methods the account has (an exact-keys test pins it). An invite already accepted by the signed-in account (Google sign-up accepts invites as it makes the account) stays live for that account so Join answers through the idempotent accept. It replaced the accept-as-probe. The web page (`invite.$token.tsx`, view choice `features/auth/invite-view.ts`) and the phone (`app/invite/[token].tsx`, `inviteScreen` in `features/invite/invite-flow.ts`) show: dead link; signed in, "Join with this account" (another email: the wrong-account view after the tap); `none`, create account plus Google when on (no passkey); `password`, sign in (passkey, Google, email + password) then join; `noPassword`, the account's possible ways in (passkey where the browser or phone can, Google where on; phone Google iOS only) and "Email me a link to set a password". That calls `invite.sendSetPasswordLink({ token, email })`: limited 5 per 15 minutes per IP and per link before anything is compared, it sends the reset email (in-process `requestPasswordReset`, `redirectTo` `<web>/reset-password?next=/invite/<token>`) only when the typed email is the live invite's own, answers `{ success: true }` either way and swallows the inner limit or send failure. The reset request runs after the answer through `ctx.waitUntil` (the Worker's `executionCtx`, on the tRPC context; awaited where there is none, as in tests), so a match answers as fast as a mismatch. Throttle keys: the IP is counted first and, once it is over, the link key is not counted (no row per made-up link); `invite:%` windows older than 30 minutes are swept on every call, refused ones too. `/forgot-password?next=` and `/reset-password?next=` carry a same-origin `next` (`resetRedirectUrl`, `parseResetSearch`, `safeNext`); a finished reset with an invite `next` offers "Back to your invite" (`afterResetLink`). A finished reset proves the mailbox (`onPasswordReset` sets `emailVerified`), so a later Google link keeps the new password. Google from the invite page comes back through `/login?via=google&next=/invite/<token>`, and `destinationAfterSignIn` always honours an `/invite/<token>` next whatever the home. The page never accepts on load, so a chat app's link preview is harmless (`invite-onboarding.spec.ts`). A sign-in on the phone's invite screen whose accept then fails is still made known the usual way (`afterSignIn`), and the failure is carried to the signed-in view (another account: "Sign out and use another account"; `acceptAfterSignInWith`). The phone's invite sign-in step offers the same neutral `invite.sendSetPasswordLink` under a wrong email or password (`offersSetPasswordLink`). The sign-in form offers "Email me a link to set a password" under a wrong email or password (Better Auth 1.6.9 answers an account without a password as `INVALID_EMAIL_OR_PASSWORD` and only logs "Credential account not found"; `CREDENTIAL_ACCOUNT_NOT_FOUND` maps to `auth.errors.noPasswordYet` in case it ever arrives), with the neutral Forgot password answer. Tested in `packages/server/test/invite-onboarding.test.ts`.
- **Resend an invite (plan 2026-11-18, Task 8).** Only an invite's token hash is stored, so a pending link cannot be shown again. `invite.resend({ inviteId })` (`member.invite`, same company, `kind: "member"`, not accepted and not revoked; an expired one is resendable; an owner invite is an owner's to resend, the shared rule `mayHandOutRole` in `@orrn/domain` that `invite.create` and the Team tab also use, so admins see no Resend on an owner's invite; refused like create when the email is already a member here or a party login here, same messages) writes a new token hash and `expiresAt` now + 7 days in a write that re-checks pending, audits `member.invite.resend` (meta email and role, never the link) only when that write landed, sends the `invite.create` email again and returns `{ link, emailSent, expiresAt }` (a failed email still returns the link). The old link stops working. Team tab: "Resend" on each pending row opens the link dialog (Copy link, whether the email went, "the old link no longer works", and that a WhatsApp preview is harmless). A replayed `invite.create` (same `clientMutationId`) after a resend is a CONFLICT, never the dead first link. E2E reads an emailed reset token through `POST /dev/reset-token` and clears the invite throttle rows through `POST /dev/invite-throttle` (every local request has one IP; the `devInvite` helper calls it), both behind the same gate as `/dev/seed`.
- **Logs never keep tokens or links (Task 8 fix round 1).** Workers Logs are on in prod (alchemy turns observability on unless told otherwise), so every printed line is stored. The API's request logger is `requestLogger` (`packages/server/src/lib/requestLog.ts`), not Hono's `logger()`, which prints the query string: it prints the path only (`loggedPath`) and masks the reset link's token (`/api/auth/reset-password/:token`). Better Auth's log goes through `writeAuthLog`, which masks emails, `/invite/<token>` (plain or `%2F`-encoded, as inside a `callbackURL`) and `/reset-password/<token>`. Never put an invite token in a GET URL the API serves; send it in a POST body. Tested in `packages/server/test/request-log.test.ts`.
- **Motion.** The route cross-fade starts no view transition under `prefers-reduced-motion`.
- **Plant switcher (FP-PF-17).** Shown when `auth.me.memberships` has more than one plant and never while impersonating; it calls `company.switch`, drops the old plant's cached queries, reloads `auth.me` and lands on /today. Phone: the plant name in the top bar is the trigger; side nav: name at lg, icon in the rail.
- **Secure your sign-in and Settings > Sign-in (plan 2026-11-18, Task 5).** `SecureSignInStep` offers, in `secureSignInChoices` order, "Add a passkey" (only when `passkeySupport().available`), "Use an authenticator app" (`TwoFactorStep`, mounted only once picked because it makes a secret as soon as it has the password; alone it opens straight on it) and "Link Google" (only when `auth.methods.google`); any one finishes the step and the stepper only hears `onDone`. The welcome closing screen offers an optional, skippable "Add a passkey" (`offerPasskeyOnDone`: WebAuthn, no passkey, never while impersonating); nothing else prompts for one. Settings > Sign-in (`features/settings/sign-in-tab.tsx`, tab `sign-in`, no `requires`, hidden while impersonating via `ownAccount`) lists passkeys (name, "Added" date only: the plugin keeps no last use; add, rename, remove), Google (link, unlink), the password (set or change by the emailed reset link: there is no in-app change form, and a reset signs out everywhere) and the authenticator app (on with `TwoFactorStep`, off with the password). `canRemove` (`sign-in-model.ts`) mirrors the server rules (`signInRemovalBody`) to disable a button with its reason; the server stays the judge and its codes read through `signInChangeErrorKey`, never its text. Adding a passkey goes through `addPasskeyWith`, which first cancels any pending passkey request (`WebAuthnAbortService.cancelCeremony`); `SESSION_NOT_FRESH` (a session over a day old, for adding a passkey or unlinking) shows "Sign in again" (`MethodError`). Better Auth's own "last account row" unlink rule is off (`accountLinking.allowUnlinkingAll`), since a passkey is a way in without an account row: `LAST_SIGN_IN_METHOD` is the one rule (Google + passkey may unlink Google; Google alone may not). Linking Google to an unconfirmed email clears the other methods (google-guard.ts), so `GoogleLinkButton` asks first when `auth.signInMethods.emailVerified` is false, listing only what this account has (`linkRemovals`, council round 1, A9); a failed link comes back as `?error=` (`googleLinkErrorKey`). E2E: `sign-in-methods.spec.ts` (CDP virtual authenticator: register in Settings, sign out, passkey sign-in to Today with no code; the strict-plant member adding a passkey on the step).
- **Sign-in with a WhatsApp code (`docs/WHATSAPP_OTP.md`; off everywhere).** Two switches: the stage's sender (`otpSenderFor`, all `WHATSAPP_*` values) and the plant's `settings.whatsappOtpLogin` (Godseye only, `platform.companiesSetWhatsappLogin`; never add it to `company.updateSettings`). `user_phone` is the proved number that signs in; `membership.phone` is a contact detail an owner or admin typed and must never sign anybody in. A code session is `signInMethod = "whatsapp"`: not strong (`isStrongSession`), and `companyProcedure` refuses it in a plant without the switch (`PHONE_SIGN_IN_OFF`). Codes are stored as an HMAC and never logged; every limit sits inside the statement that writes. Codes go only through the official WhatsApp Cloud API, never the Baileys bot. A code session may not give access or change sign-in methods: any new route that does either must call `refusePhoneSession`. `auth.phone.*` refuses PIN sessions.
- **PIN sign-in (docs/PIN_LOGIN.md).** A username and a 6-digit PIN for floor roles (`PIN_ROLES` in `@orrn/domain`), off until an owner sets `company.settings.pinLogin`. `company.membersAddOperator` (`member.invite`) makes a login with no email (`noEmailFor`, a `.invalid` address; show the username instead, as `auth.me` and `company.membersList` do) and `company.membersSetPin` (`member.pin`: owner, admin, manager) sets or resets a PIN. `packages/auth/src/pin.ts` holds who may and the wrong-try limits. A PIN session (`sign_in_method` `pin`) is never strong, opens only the plant that set the PIN, ends after 24 hours (`createContext`), is refused by `companyProcedure` with `PIN_SIGN_IN_OFF`, and cannot change sign-in methods. Any new route that reads the session without `companyProcedure` must call `pinSessionRefused`. Tested in `auth-pin.test.ts`.
- **Onboarding per plant and the plant picker (plan 2026-11-18, Task 9).** Onboarding lives on `membership.onboarded_at` (migration 0051, backfilled from `user.onboarding_completed`); `auth.me` says `company.setupPending` and `memberships[].setupPending`, and `auth.completeOnboarding` marks only the active plant (it still sets the user flag for old clients). A new membership (invite, approval) starts pending; the dev seed marks its memberships onboarded. Welcome steps (`welcomeSteps`): `password` (user-level: a forced change or no way in at all), `secureSignIn` (the plant's policy), `company` (owner or admin while this plant's setup is open), then done. `needsWelcome` in `shared/lib/home.ts` is the one rule for "go to /welcome" (`homeFor`, `requireCompanyMe`, `/b/$serial`), and `leaveWelcome` is its inverse (`welcome-steps.test.ts` checks every combination). A person with more than one active plant lands on `/choose-plant` after every sign-in (password, passkey, Google, invite): `needsPlantChoice(me, chosen)`, with `orrn.plantChosen` in sessionStorage, cleared by every sign-in (`useFinishSignIn`; "Continue with Google" also clears it before the browser leaves, `startGoogleSignIn`) and sign-out (`sign-out-core.ts`). Each plant shows its name, the role and "Setup pending"; picking follows the switcher's rules (`company.switch` on every pick, outbox paused and tenant queries dropped only when the plant changes, `auth.me` read again before navigating) and goes to /welcome when that plant's steps are open, else Today or the `?next=` the person signed in for. The header plant switch reads the new plant's `me` after landing on Today and goes on to /welcome when `needsWelcome` holds. /welcome offers "Choose another plant" to a person with several plants. Suspended plants are not listed. Native: `afterSignIn` owes a pick (`lib/plant-choice.ts`, in memory: a cold start is not a sign-in), the gate shows `app/choose-plant.tsx` (`company.switch`, then `auth.me`; "Setup pending" only where an owner or admin owes it, `phoneSetupPending`); a plant that requires secure sign-in without a strong method (any role), or whose setup an owner or admin still owes, goes to the "finish on the web" screen (`plantBlock`, `no-access.tsx`, with "Choose another plant"); a floor role's open setup never blocks the phone (T28-1). The web picker is a landing step, not a guard (Task 9 review): only the post-sign-in redirects (`homeFor` through `homeTarget`, `afterSignIn`) send a person to `/choose-plant`; the tenant guard `requireCompanyMe` checks `needsWelcome` and never `needsPlantChoice`. The pick is per tab (sessionStorage), so a new tab opened at `/` shows the picker again while a deep link into a tenant page opens in the session's active plant without it. That is by design (Task 9 review); no test pins the guard side yet, so do not turn the picker into a guard.
- **Release notes (FP-PF-14).** `release.notes` (any member) returns the last eight published native builds with their notes, newest first (the update gate's own text); edge builds are left out. Settings > About shows them under "What changed".
- **Audit.** `writeAudit` records the acting user, `impersonatorId` when impersonating, and the subject. Known gap (BACKLOG 55): floor writes do not yet record a `deviceId` / app version.

## orrn buddy: Hermes over MCP (design 2026-11-18, branch feat/hermes-buddy)

- **Who.** `buddy.use` is owner only. It sits in `OWNER_ONLY_ACTIONS` (not `PLANT_ACTIONS`: plant-roles.test wants a
  non-owner holder for every plant action); `BUDDY_ROLES = ["owner"]`. Impersonation resolves to owner, so the buddy
  router, `buddyAccess` and `/buddy/chat` refuse it by name. On a stage the buddy is on only when all four `HERMES_*`
  are set and the plant slug is in `BUDDY_COMPANIES`; `auth.me.buddy` is the single flag the web reads.
- **One allow/deny constant.** `packages/server/src/lib/buddy/decisions.ts` `BUDDY_DECISIONS` decides every router
  (allow, deny, or `ingest` per procedure), the denied paths with reasons, input guards (`unless`, e.g. `format: "csv"`)
  and `pending` paths of unmerged lanes (pinned by exact name). Lookups use own keys and fail closed. Every procedure
  is pinned with its kind and decision in `packages/server/test/buddy-procedures.snapshot.tsv`: a new procedure fails
  `buddy-registry.test.ts` until it has a reviewed line (regenerate with `BUDDY_SNAPSHOT_WRITE=1 bun test
  test/buddy-registry.test.ts` and read the diff). Never callable, not even as drafts: the import tick, Approve, merge,
  discard, uploads, row decisions, `ingest.rows.answerDoubts`, `approval.decide`, `dieInstance.closeOwnerOverride`,
  `die.share.create` (its link is derived from the request key, which is the draft id). A mutation in an allowed router
  is denied until it is named in `BUDDY_DECISIONS.changes`, so the snapshot writer can never stamp it as allowed. The
  snapshot's 4th column marks each path irreversible or reversible.
- **MCP (`POST /mcp`).** `lib/buddy/mcp.ts`, JSON-RPC 2.0, tools `orrn_search`, `orrn_describe`, `orrn_call`,
  `orrn_review_link`, `orrn_import_questions` (open questions only, paged by bytes with a cursor), `orrn_import_answers`
  (at most 30 a draft), `orrn_import_dry_run`. Bearer is a grant token (`orrnb_…`, only its
  SHA-256 is stored); `contextFromGrant` builds a ctx with `via: "buddy"` and the grant's sign-in method, so
  `assertStrongSignIn` judges the grant like the session that made it. A request with an `Origin` header is 403.
  Queries run through `createCaller`; a mutation never runs from MCP: it becomes a `buddy_draft` (`needs_confirm`)
  that records `x-hermes-platform`. Input keys the procedure does not take make no draft; a bare row array is stored
  as `{ rows }`. Results never hold a secret: `stripSecrets` (`envelope.ts`) hides tokens, share links and signed URLs
  in stored results and in everything Hermes is told. A draft the card cannot show in full (over 40 fields, a value over 2,000
  characters, over 200 items) is refused. The MCP files may not import ledger, doc number, approval, stock, print or
  router code (grep test in `buddy-mcp.test.ts`).
- **Drafts run at most once.** The person confirms in orrn (`buddy.drafts.confirm({ draftId, via })`, a browser
  session, never the MCP token). Confirm and Reject are one atomic claim, and audit rows land only when the UPDATE
  matched. A stale claim is never run again: it settles `failed` ("check the screen"). The draft id is always the
  `clientRequestId` where the target takes one. Ingest targets get the candidate's current `expectSeq` at Confirm, but
  only if the candidate has not moved past `buddy_draft.basis_seq` (the seq when drafted plus this person's earlier
  pending drafts on it); otherwise it settles `failed` (`STALE_DRAFT_FAILURE`). The dry run outcome is read from the
  candidate's own state when the browser reports (`result_json.dryRun`). A draft of a revoked or expired grant is
  refused. Claims go stale after 2 minutes (15 for `ingest.vision.readPage`, 5 for answers drafts). Drafts live 24 h.
  The card shows the stored input in full, with ids as names (`lib/buddy/draftNames.ts`); an irreversible draft with
  an id that has no name, or with bidi controls (U+202A-202E, U+2066-2069), cannot be confirmed (`CONFIRM_BLOCKED`).
- **Grants.** 30 days, renewable in Settings > Buddy. Mint and renew need a sign-in within 10 minutes plus the secure
  sign-in check (`FRESH_SIGN_IN_NEEDED`). Revoked on password reset, any password change (self-service or forced), sign out
  everywhere, Google linked to an unverified account, removal from the plant, any role change, the plant suspended or delisted from `BUDDY_COMPANIES`, the plant dropping
  secure sign-in (grants it refused), the person removing a passkey, the authenticator or Google, and the
  `set-staff-password` ops script (`@orrn/auth/buddy-revoke`); nothing revives an old grant. Chat, MCP and Confirm need
  a live, unexpired grant. Remaking a session without a sign-in (authenticator on or off) keeps the old `createdAt`
  (`stampSession`), so the 10-minute check needs a real sign-in. Revoking expires the grant's pending drafts.
- **Limits.** Reserved before the call, in one conditional insert, per person and plant (a new grant does not reset
  them): 60 tool calls a minute, 20 drafts an hour (the draft insert itself), 30 chat turns an hour (`tool: "chat"`
  rows in `buddy_call`, no chat text stored). Results over 32 KB (bytes) are cut.
- **Chat (`POST /buddy/chat`).** Only `application/json` from an allowed `Origin`; `buddyProcedure` mutations check
  `Origin` too. `lib/buddy/chat.ts` proxies one turn to the person's own Hermes profile,
  `HERMES_BASE_URL/p/<profile>/v1/responses` (env `BUDDY_HERMES_PROFILE`, default `orrn-buddy`, never the default
  profile; https only outside the dev stage), with `conversation: "orrn:<company>:<user>:<id>"` and the context block
  as `instructions`. Notes on decided drafts come from the server (`noted_at`), never from the browser. Its SSE becomes
  orrn's `text | tool | draft | done | error` events; any non-2xx or non-SSE answer is `offline`. Tests use the fake
  Hermes (`lib/buddy/fakeHermes.ts`); never call a real Hermes from tests. e2e uses the `buddy-owner` dev account only.
- **Tables** `buddy_link`, `buddy_grant`, `buddy_call`, `buddy_draft` (migration 0054) are left out of plant backups.

## Owner MCP (spike, branch feat/owner-mcp)

- **What.** `POST /mcp/owner` (`lib/ownerMcp/http.ts`): an owner's or plant admin's MCP client acts as that member in one
  plant. Reads and changes run through `appRouter.createCaller` with a hand-built context (`lib/ownerMcp/grant.ts`,
  `via: "mcp"`), so every role action, module gate, secure sign-in check and tenant scope applies. Local only for now:
  the route sits behind the `/dev/seed` gate, and `/dev/mcp-token` mints a token for a seeded login. Spec and owner
  questions: `.unslop-build/orrn-mcp/` (outside the repo).
- **Decisions.** `lib/ownerMcp/decisions.ts` `OWNER_MCP_DECISIONS`, separate from `BUDDY_DECISIONS`. Every top-level
  router has a decision; an unknown router is denied (`test/owner-mcp.test.ts`, `test/owner-mcp-security.test.ts`). Inside an allowed router every
  procedure is a tool, new ones too, unless a path decision denies it. A denied or role-hidden procedure is absent from
  tools/list in every mode and answers "Unknown tool" / `not_found`.
- **Confirm.** Every change needs a confirm unless it is on the reviewed `OWNER_MCP_DECISIONS.runsAtOnce` list (empty
  for now; security review 2026-12-11, M1). The first call answers `needs_confirm` with a `confirmId` (the `mcp_call`
  row id) and a summary with names. Only the `orrn_confirm` tool takes a confirm id; it claims it once, within 5
  minutes, for the same path and input. Meta mode has separate `orrn_read` and `orrn_change` tools. Queries that write
  (`writingReads`) count as changes.
- **Grants and log.** `mcp_grant` (migration 0071): `orrnm_` tokens with a CRC-32 checksum, SHA-256 only, 30 days,
  owner or admin only. A grant stores its `membership_id` and `role_at_mint`; a call that finds either changed, or the
  plant suspended, revokes the grant. The events that end buddy grants end these too: `@orrn/auth/buddy-revoke` adds an
  `mcp_grant` update for the reasons in `MCP_EVENT_REASONS` (not for one buddy key or `replaced`). Kept apart from
  `buddy_grant` (`buddyAccess` counts every live buddy grant). `mcp_call`: one row per JSON-RPC request with an id
  (tools/list and unknown tools too), with IP, user agent and the input hash of every change; 120 a minute per member
  and plant; one `rate_limited` row a minute at most; 16 MB of results a day per grant. A change writes its `mcp.call`
  audit row before it runs and sets the outcome after. Results go through `stripOwnerSecrets` (suffix match). The
  allowed path list is pinned by `test/owner-mcp-procedures.snapshot.tsv` (`UPDATE_OWNER_MCP_SNAPSHOT=1` to rewrite it
  after a review). Deleting a user keeps both tables' rows (`user_id` set to null). A change too big for a summary gets
  no confirm id. Both tables are left out of plant backups.
- **Buddy.** `buddyProcedure` and `buddyAccess` refuse any context with `via` set, so neither tool leg reaches `buddy.*`.

## Plant masters, tool room and documents (XE ADM)

- The Masters area is the single home for the plant's shared lists (XE "common services" #85). The router `masters` (`routers/plantMasters.ts`) has these parts:
  - `lists`: `plant_master` rows of kind `department`, `designation`, `packing_mode` and `die_category`. A die category may carry `expected_life_g`. Names are unique per kind among live rows. Retire a row with `active: false`; never delete it.
  - `bank`: `plant_bank_account`. One live default per plant, enforced by a partial unique index. Readers are `masters.publish`, `order.price`, `export.accounts` and `invoice.link`. The audit logs only the last 4 digits of an account number.
  - `insurance`: the settings key `transitInsurance`.
  - `numberFormats` and `approvalRules`, described below.
  - `people.assign`: `membership.department_id` and `designation_id`, under `users.manage`.
  - `packing.setForLine` and `packing.setForDispatch`.
- Permission prefixes are `masters.*`, `docs.manage`, `approvalRule.manage` and `refFormat.manage`. The last two are admin and owner only. Rows of kind `die_category` and the router `toolRoom` ride the `dies` module. There is no new module key.
- **Printed papers read the plant from `lib/plantPrint.ts`, never the tables directly.**
  - `getPlantBankForPrint(db: OrrnDb, companyId: string): Promise<{ bankName, branch, accountName, accountNo, ifsc } | null>` returns the live default account. It returns null when no default is set.
  - `plantPlExtras` gives the packing list its mode of packing and its transit insurance, and both go into the PL snapshot header. The mode is the dispatch's own if it has one; otherwise it is the distinct modes of its order lines. The insurance appears only when `printOnPl` is set and the PL date falls inside the policy dates.
- **Number formats (#77).** `settings.docFormats[docType] = { prefix, fy, pad }` changes only the text of a number. The counter stays one per (company, doc type, period), so a new format never repeats or resets a number, and the financial-year restart is unchanged.
  - Formattable types are `FORMATTABLE_DOC_TYPES` in `packages/domain/src/admin.ts`. Bundle and cast numbers are not formattable.
  - A prefix may hold letters and `/ - _ .` only, with no digits. `pl`, `cert` and `ageing` must show the year (`DOC_TYPES_NEEDING_FY`).
  - With no format set, `formatNumber` prints exactly what it printed before, and `plSeries` still applies.
- **Approver rules (#78).** `settings.approvalRules[kind] = { roles, above?: { value, roles } }`. The server always adds the owner back. A missing rule means `APPROVER_ROLES`, which a test pins.
  - Every decision check goes through `lib/approverRules.ts`: `mayDecide` for a request and `kindsRoleMayDecide` for early refusals and the Today count. Never call `canApprove` for a decision.
  - A threshold reads the request's own figure (`APPROVAL_MEASURES`): `dispatch_overdraw` uses the worst line over ordered, in basis points; `dispatch_off_band` uses the band difference in g per 12 ft.
  - `approval.list` returns `canDecide` for each row. The Approvals nav and the Today role tiles are still static.
- **Tool room (#57 to #62).**
  - `tooling_item` holds non-die tooling, with its status set by `TOOLING_STATUSES`. `tool_inspection` holds receive inspections. `die_copy_extra` holds a copy's cost and its latest inspection; it is a side table, so `die_instance` carries no money.
  - A copy whose latest inspection is `fail` is refused by `dieIssue.issue`, both in `canIssueDie` and inside the INSERT guard.
  - Cost and cost per kg (`dieCostPerKgPaise`) are visible only to `masters.publish` and `analytics.view`.
  - Minimum stock lives in `settings.toolingMinStock`. Shortfalls appear on `dashboard.today.toolingShort`.
- **Documents (#80).** `plant_document` is the register (`routers/plantDocs.ts`, router `docs`). Its files reuse the die upload ticket with `sectionId "_docs"`, and its R2 keys are `{companyId}/dies/_docs/{fileId}`. The die file purge keeps any key a document references.
- The buddy registry denies `masters`, `toolRoom` and `docs` until they have been reviewed. The tests are `xe-adm-masters`, `xe-adm-formats-approvals` and `xe-adm-toolroom-docs` in `packages/server/test`, plus `packages/domain/src/admin.test.ts`.

# 12b. Billing (XE-BILL)

## Tax invoice, GST, payments, e-invoice (modules `billing`, `einvoice`, both opt-in)

- Routers `billing` and `einvoice` (`packages/server/src/routers/`), logic in `lib/billing/*`, GST math in
  `@orrn/domain` (`gst.ts`, `gstInvoice.ts`, `einvoice.ts`, `receivables.ts`), migration 0059. Every procedure,
  reads included, checks the module (`billingProcedure` / `einvoiceProcedure`). Actions: `gst.settings`,
  `invoice.read`, `invoice.issue`, `invoice.cancel`, `payment.record`; exports reuse `export.accounts`.
- **Single sources.** The plant's GSTIN and legal name stay in `company.settings.letterhead`; state, pincode,
  place, signatory, terms, e-invoice start date and Tally ledger names in `billing_settings`. A customer's GSTIN
  stays `customer.tax_id`; category, state, pincode, ship-to and place of supply in `customer_gst`. A loader
  (`lib/billing/facts.ts`) returns the facts AND the list of what is missing; a draft is refused with
  "Billing details missing: ..." until it is empty.
- **Invoice = frozen packing lists of one customer.** One line per PL group: kg = the group's frozen weight,
  rate = the order line's `rate_paise` (else a rate typed on the draft, audited). `invoice_source` reserves the
  dispatches (partial unique index on live rows), so a list and its combined parent are never both billed.
  Issue rebuilds from the current PL revisions and refuses a superseded or combined one.
- **Numbers.** `INV/26-27/n` and `CN/26-27/n` (doc types `invoice`, `credit_note`, per FY). They are taken INSIDE
  the issuing batch (`lib/billing/numbering.ts`: series upsert + UPDATE with a subselect + an abort unless it
  landed), so a refused issue leaves no gap; never use `nextDocNumber` for them. A cancelled document keeps its
  number. Payments use `PAY-n` from `nextDocNumber` (gaps allowed). Raw `db.run` cannot go in a D1 batch here:
  use query builders (`billingAbortUnless` is an INSERT ... SELECT of a NULL id).
- **GST math (pinned by `packages/domain/src/gst.test.ts`).** Line taxable = half-up(grams x paise/kg / 1000);
  each tax head is rounded once on the invoice total and split to lines progressively; CGST and SGST each half
  the rate; round-off to the rupee. Place of supply defaults to the bill-to state; export is 96.
- **Cancel** is approval `invoice_cancel` (owner, admin, manager; never the requester). Refused when a credit
  note or a live payment is against it, an e-way bill is active, or the IRN is older than 24 h (then issue a
  credit note; the invoice page says so, `cancel.irnWindowClosed`). Safe order (review S1): with no IRN and no
  call of unknown outcome (`irn_unknown_since` null) the applier cancels at once; otherwise the invoice goes to
  `cancel_pending` and keeps its packing lists and dispatch number. `settleCancel` (`lib/billing/einvoiceFlow.ts`;
  run right after the decision, by `einvoice.cancelIrn` and by the cron) cancels the IRN at the IRP, or, with
  no IRN known, waits `IRN_CALL_SETTLE_MS` after the newest call's own stamp (`irn_call_at`) and looks the
  document up (only 2283 within 2 days of `irn_unknown_since` means "none"; a found IRN is kept, then
  cancelled). `irn_unknown_since` is the oldest call whose outcome is unknown: an all-digit NIC refusal clears it
  only when that call was the one unknown call, so a lost answer is never erased by a later refusal (fix round 2).
  Past the 2-day lookup window the office records what the IRP portal shows (`einvoice.recordPortalCheck`, audit
  `invoice.irn.portal_check`): "none" clears the marker, "found X" keeps the IRN and makes the document issued
  (credit note). With no answer it gives up 24 h after the approval. Before any 24 h revert, and on an
  "already cancelled" answer, it looks the IRN up: cancelled at the IRP finishes the cancel (also over a revert
  that landed meanwhile). The 2283, 2-day, 9999 and "CNL" IRP facts are marked unverified in code. A cron row
  that throws is pushed back one retry step. Only then does the invoice become `cancelled`, and
  `releaseCancelledStatements` frees the sources and clears the number from the dispatch and from EVERY packing
  list of those dispatches (a revision made after issue too). Past 24 h it goes back to `issued` (or
  `irn_pending`) with "issue a credit note instead". `cancel_pending` still counts as live for receivables, the
  statement, Tally and the register; payments, credit notes and e-way bills are refused on it. A credit note in
  `cancel_pending` still counts as credit everywhere (draft, issue guard, outstanding, invoice cancel).
- **Dispatch link.** Issue writes the number to `dispatch.invoice_number/date` and the current PL header (the
  portal shows them). `dispatch.update` refuses a typed number on a dispatch with a live orrn invoice; every
  other dispatch keeps the Tally link (`invoice.link`). A dispatch that already carries a number (invoiced in
  Tally before billing was switched on) is not billable: `billable` leaves it out, the draft refuses it, and
  issue's batch guard refuses it, so issue never overwrites a Tally number (review S3).
- **Credit notes and the IRN.** A credit note needs an IRN by ITS own date against the plant's e-invoice start,
  even when the invoice it reduces is older and had none. Receivables count credit notes that are `issued` or
  `irn_pending`; an invoice credited below zero is money on account, never an ageing bucket.
- **E-invoice.** The Worker never calls a government API: it calls `apps/gst-relay` (Bun + Hono, Indian
  static IP, not deployed by CI) with an HMAC-signed request (`gstRelayAuth.ts`, 5 minute window, nonces).
  Authority is the plant, never the GSTIN (review S2): each call carries `x-orrn-tenant` = the invoice's
  company id and is signed with that tenant's key (`relayTenantKey(GST_RELAY_SECRET, companyId)`). The relay's
  credentials file binds each tenant to its key and GSTINs and refuses a GSTIN bound to another tenant (403);
  the letterhead GSTIN in the body only picks among the tenant's bound ones. `IrpAdapter` methods take
  `{ companyId, gstin }`.
  Bindings `GST_RELAY_URL` + `GST_RELAY_SECRET` (both or neither; in turbo `globalPassThroughEnv`). Unset =
  "not set up": an invoice that needs an IRN stays `irn_pending` ("Draft, IRN pending") and is never final.
  IRN states `pending -> auto_retry -> generated | failed` (`lib/billing/einvoiceFlow.ts`); a 2150 duplicate is
  recovered by document and the signed JWT; SignedInvoice/QR/AckNo/AckDt are written once. Every generate call
  stamps `irn_call_at` with its own time (the cron passes run time + elapsed) under a status guard just before it
  leaves. "Try again" on a failed IRN (`einvoice.generate`, review S7) first makes sure no IRN exists
  (`irn_unknown_since` null, or 2283 by document; a found one is kept), then
  re-reads the plant and party GST facts into the snapshot with the same number, date, lines and totals (audit
  `invoice.irn.refresh`); a fix that changes the supply type or place of supply is refused (cancel and reissue). Cron `*/5 * * * *` (`scheduled()` branches on
  `controller.cron`): due IRNs only for plants with both modules named (filtered in SQL), at most 5 per plant and
  25 per run, oldest `irn_next_try_at` first (review S4); then every `cancel_pending` row, also with no relay
  (failed lookups and cancels back off by `irn_next_try_at`). Tests use `fakeIrpAdapter` via
  `setIrpAdapterForTests`. The offline e-way bill JSON (`billing.export.ewbJson`) needs no relay and takes only
  `issued` invoices, never one still waiting for its IRN (review S5). india-compliance is GPL: re-implement,
  never copy.

# 13. Customer portal

## Complaints, office registers and the owner's morning page (XE parity lane REG)

- **Complaint register** (`routers/complaint.ts`, `lib/complaints.ts`, table `complaint`, migration 0056). Module key `complaints` (`ROUTER_MODULE` and `assertModule` on every read; the portal side calls `assertModule` too). Actions `complaint.open` (office, supervisor, manager, admin, packer) and `complaint.manage` (office, supervisor, manager, admin). Numbers come from the doc series `complaint` (prefix `CMP`, per financial year). Status moves are `COMPLAINT_MOVES` in `packages/domain/src/reg.ts`: open to investigating, replied or closed; investigating to replied or closed; replied back to investigating or closed; closed is final. Every write takes `serverSeq` and answers CONFLICT on a stale save (`guardedWrite`: UPDATE with the seq in WHERE, `auditInsertGuarded`, then a SELECT through `atomicBatchLast`).
- The trace (bundle, section, copy, cast, runs, ageing batch, order, completed dispatch with PL number) is read once at open and frozen in `trace_json`. The party never gets it: `partyView` is the only shape `portal.complaints.*` returns. A party can raise one only on a bundle of its own completed dispatch, else `portalNotFound()`. The three party procedures are in `PARTY_PROCEDURE` (`portal-plant.ts`).
- The buddy reads complaints; their writes are denied by name in `BUDDY_DECISIONS.paths`.
- **Registers and views** live in `lib/regReports.ts`, mounted on `reports.*`: `rejections`, `recuts`, `wip`, `planActual`, `unpacked`, `materials`, `billetNeed`, `morning`. Pure rules (`wipStages`, `planGap`, `reconcileMaterial`, `billetNeed`, `recutLossG`, the morning lines) are in `packages/domain/src/reg.ts`. Ranges are checked by `assertRange` (to not before from, at most 366 days). Web pages are `features/reports/reg-*.tsx`; CSV is built on the client and walks every page.
- Material reconciliation: in and out are document postings (pack, dispatch, purchase, melt, press, pack rejects); the gap holds corrections (opening balances, cast tails, bundle void and restore, unnetted moves). Every `LedgerVoucherType` must have a row in `VOUCHER_ROLE`, typed so a new voucher type fails the type check.
- `recut_reason` on `bundle` is kept only when the bundle is shorter than its trolley line (`bundle.createReceipt` row field `recutReason`).
- `portal.orders.get` lines carry `progress` (kg per stage and the headline stage) from `lineWip`; no plan or run ids reach the party.
- **Owner page and morning mail**: `reports.morning` and `/owner` need `mis.view` (admin; the owner holds every action). `settings.morningSummary {enabled, hour}` (off by default, 07:00 plant time) is saved through `company.updateSettings`. The worker has a second cron, `5 * * * *`; `scheduled` in `apps/server/src/index.ts` branches on `controller.cron` and calls `runMorningSummaries` (`lib/morningSummary.ts`). It claims the plant-local day with an audit row whose id is `morning-summary:<company>:<date>` (action `mis.morning.sent`) before sending, so a plant gets at most one mail a day; one plant failing never stops the others. Tests inject the sender; never call `sendEmail` from a test. The two cron strings in `alchemy.run.ts` and `HOURLY_CRON` in `index.ts` must match.

## Customer portal (FP-PF-01..04, W3)

- Router `portal` (`packages/server/src/routers/portal.ts`), rules in `lib/portal.ts`, migration 0032, D28. A party login is a `customer_portal_user` row: never a membership, never a company role, never `can()`.
- Party procedures use `portalProcedure` (`packages/server/src/index.ts`): session + an `active` portal row + company `active` + `portalEnabled` (floor settings) + NO membership of that user in that plant. Company AND customer come from the portal row (`ctx.portal.companyId/customerId`), never from input; `x-orrn-company` only picks among the party's own plants (naming another is FORBIDDEN, never a fallback). Impersonation is refused (the header too); downstream ctx has `role: null`, `membership: null`.
- Staff side (`portal.users.*`, `portal.sections.*`) is `actionProcedure("portal.manage")` (office, manager, admin; owner holds all). `portal.certificates.issue|forDispatch` take `portal.manage` OR `dispatch.complete`. `portal.access` is session-only (which plants this login can read).
- A miss is NOT_FOUND "Not found" (`portalNotFound()`), including a real row of another party or plant: never FORBIDDEN, never a hint.
- Visibility: a section shows when this customer owns it or one live copy, or has a live `customer_portal_section` grant AND the section is not owned by another customer (a grant never overrides a foreign owner). A copy shows when its effective owner (copy, else section) is null or this customer. Archived/deleted sections and retired copies never show. Use `sectionVisibleSql`/`copyVisibleSql` (fixed param count, no id lists); `assertSectionsVisible` before any write that names a section.
- Inputs are closed: `z.strictObject` with `unknownKeyError` — an unknown key is BAD_REQUEST naming it ("the plant picks this"), a rate-like key (`rate|price|paise`) gets `PORTAL_RATE_REFUSAL`. A portal order line is section + cut length + pcs OR kg (+ note), at most `MAX_PORTAL_LINES` (20); it books `status: "booking"`, `source: "portal"`, `weightBasis: "band_start"`, `canPrice: false`; `clientRequestId` is namespaced `portal:<portalUserId>:…`.
- What the party never sees: rates, office notes (an order's note only when `source === "portal"`), copy, tier, `generatedBy`, internal ids (`salesOrderLineId`, `groupId`). Dispatches are only the party's own `completed`, not deleted ones.
- Packing list: `stripForParty` drops every key naming a cast (Q39), rate-like keys, `notes` and author ids. The TEST CERTIFICATE is different: `stripCertificateForParty` keeps cast numbers and per-cast chemistry (the certificate cites them, D28/C30) and drops only author and rate-like keys. Certificates are staff-issued (re-issue = next revision, same number); untested chemistry is marked pending, never invented. A cast's chemistry is the result `decidingSpectro` picks (the latest live one with numbers, ties by `serverSeq`; a photo-only result never replaces typed numbers; BACKLOG 79). "Has numbers" is ONE rule, `spectroHasValues` in `@orrn/domain`: `values_ppm` has keys (the melt's SQL says the same); the element columns derive from it and never count alone.
- Logins: `portal.users.grant` makes an `invite` row of `kind: "portal"` (7 days; an older pending one is revoked) + the portal row `invited`, and returns `inviteUrl` for the office to copy (email is unreliable). `/invite/{token}` → `invite.acceptByToken` turns the row `active` without creating a membership. Re-granting a revoked login that already has an account goes straight back to `active` (`inviteUrl: null`). One email is never staff and party in the same plant (grant, accept and `portalProcedure` all refuse it). Member invites list/revoke never touch `kind: "portal"`.
- Web: party routes live under `apps/web/src/routes/_portal*`. tRPC header rule (`shared/lib/trpc-links.ts` + `portal-plant.ts`): party procedures travel in their own batch carrying `x-orrn-company` (the chosen plant, `orrn.portalPlant`); every other call travels in a batch that never carries it. A new party procedure MUST be added to `PARTY_PROCEDURE` in `portal-plant.ts`, or it loses the plant choice.
- Staff screens: the customer page's "Portal access" card (logins, dies the party sees), the dispatch page's "Issue test certificate" and Settings > modules "Party portal" switch. The portal opens only for a plant whose `portalEnabled` is on. The switch's hint text still says "The portal opens in a later release" (stale copy, `settings.modules.portalEnabledHint`; reword when the dictionaries are next touched).

# 14. i18n

## Dictionaries are lazy; the `/` budget

- Dictionaries are lazy on web. `@orrn/i18n` (the index) exports no dictionary values (raw
  messages: `@orrn/i18n/en`, `@orrn/i18n/hi`, for tests and native only). The web build swaps the
  package's `./dictionaries` for `dictionaries.web.ts` (vite plugin in `apps/web/vite.config.ts`):
  the entry carries only the English the public `/` page renders (`en-public.gen.ts`, picked by
  `packages/i18n/src/public-keys.ts`); full English and Hindi are chunks fetched by `loadMessages`.
  The root route's `beforeLoad` (`ensureLocale`, `shared/lib/locale.ts`) awaits the saved language
  before any page but English `/` renders; `t()` stays synchronous. A new locale (gu) goes in
  `LOCALES` (core.ts), `dictionaries.ts` and the `LOADERS` of `dictionaries.web.ts`. Never import a
  locale file, `@orrn/i18n/en`, `@orrn/i18n/hi` or `@orrn/i18n/guides` from a route or shared web
  code. A new `t()` on the homepage (`/`) needs its key in `public-keys.ts` plus
  `bun run --cwd packages/i18n gen:public` (tests fail until then).
  `apps/web/scripts/check-route-budget.ts` fails the build when Hindi, the full English or guide
  text reaches the `/` closure.

## Gujarati, server refusals, default language (W4-GU)

- Gujarati is complete for the namespaces in `GU_FLOOR_NAMESPACES` (`packages/i18n/src/gu.ts`; the
  floor, settings, approvals, the die room, `dies`, `nav`, `errors`, `status`, `native`, `bundle`,
  `dispatch`, the orders words that reach the floor or the phone, phone sign in); `gu.test.ts` fails on any en key
  missing under one. A new key there needs its Gujarati in the same change. Office-only namespaces and
  the guide texts fall back to English on purpose. Plant words stay Latin (die, bundle, dispatch, PO, kg).
  The Gujarati strings of the sweep live in `packages/i18n/src/gu-more/*.ts` (one file per namespace
  group, typed `DeepPartial<Messages>`), merged into `gu` by `mergeGu` (a key written twice throws).
- Server refusal sentences are English. Die room, orders and approval refusals are matched in
  `packages/i18n/src/refusal.ts` (`SERVER_REFUSALS`) and said from `refusal.*` (en, hi, gu); web
  (`features/shared/server-refusal.ts`: `serverRefusal`, `serverRefusalLines`) and native
  (`lib/server-refusal.ts`) share the table. Never show `error.message` from these routers: call
  `serverRefusal(t, error)`; an unknown sentence shows `refusal.unknown`. A new `message:` sentence in
  the routers listed in `refusal-sentences.ts` (`FILES`) fails the web and native completeness tests
  until it has an entry and a key in `native/refusal.{en,hi,gu}.ts`.
- Default language: a device that never chose one opens in the plant's `settings.locale`, else English.
  `GUJARATI_DEFAULT_FOR_GUJARAT_PLANTS` (`packages/domain/src/settings.ts`) ships `false`; the owner
  flips it once the native-speaker review (`.fp-build/reports/gu-review-list-web.md`) is done, and a
  plant with no chosen language and a Gujarat GSTIN (24...) then opens in Gujarati
  (`shell/plant-locale.tsx`).
- Every new key needs en and hi in the same change (`parity.test.ts`: same keys, same `{vars}`), and gu where its namespace is in `GU_FLOOR_NAMESPACES`. Copy rules the tests enforce on dictionaries AND guides: no em dash, en dash, arrow or curly quote; never the words "spool", "receipt", "tenant", "mutation"; no ALL-CAPS word outside the allow-list in `parity.test.ts` (PO, PDF, QR, PL, HV, CDR, DWG, MB and the like); at most one middle dot per string. Use ORRN's own wording, never a competitor's screen names.
- Review lists: `bun run --cwd packages/i18n export-review` rewrites `docs/superpowers/review/hindi-review.md` (every string and every guide); `review-sync.test.ts` fails when it is stale, so run it after any change to `en.ts`, `hi.ts` or a guide. The Gujarati words await a native reader (`.fp-build/reports/gu-review-list*.md`, Q48).

## Guides (SOPs per flow)

- Guides live in `packages/i18n/src/guides`: slugs in `types.ts` (`GUIDE_SLUGS_BASE`, `GUIDE_SLUGS_FP`), English in `en.ts` / `en-fp.ts`, Hindi in `hi.ts` / `hi-fp.ts`, Gujarati floor flows in `gu.ts` (`GUIDE_SLUGS_GU`; every other guide reads the English book in gu), roles per guide in `fp-roles.ts` (follow `PLANT_ACTION_ROLES`; the owner is in every list). A guide has 4 to 7 steps and at least one problem; en, hi and gu have the same steps, problems and roles one for one.
- A button, tab or status name in straight double quotes MUST be an exact en.ts value (hi.ts value in Hindi, a value the Gujarati screen shows in Gujarati, which is the English value where gu has none): `parity.test.ts` and `guides.gu.test.ts` fail on a quoted name that is not on a screen. Describe a screen that does not exist without quotes. There are 44 guides in en and hi (the last nine: foundry `open-cast`, `melt-entry`, `spectro-attach`, `cast-close-count`; ageing `load-trolley`, `age-and-release`, `pack-from-trolley`; `die-share-link`; `approvals-review`); gu has the floor guides in `GUIDE_SLUGS_GU` and the others read English in gu until the dedicated Gujarati pass (owner decision O8). A guide must not name an ALL-CAPS code the copy test does not allow (a cast number such as K31, a batch number such as AG-3): say "a cast number" instead.
- A new guide needs: the slug in `types.ts`, text in en and hi (and gu for a floor flow), roles, an entry in `RELATED_SCREENS` (`apps/web/src/features/guides/related.ts`, `requires` mirrors the nav item), and `export-review`. `guides.spec.ts` renders every slug in en, hi and gu.
- **Papers keep today's units (units layer).** A printed or downloadable sheet that leaves the plant (pack sticker sheet, printed die card, foundry and portal test certificates, and the packing list views, which are tested apart) reads `usePaperFmt()` and `paperT(t)`: kg, kg/12ft, mm (feet and inches on a plant whose company length unit is "inch"), Indian grouping, day month year, 24 hour clock, whatever the plant chose in the Units tab. `shared/lib/paper-guard.test.ts` lists the papers and fails when one calls `useFmt()`, `useLengthUnit()` or `useCompanyWhen()`; `paper-units.test.tsx` renders each on a pound, metre, pound per foot plant. A new paper joins the list in the same change.
- **A comma in a number box is digit grouping or nothing (units sweep 3).** `withoutGrouping` and `parseDecimal` in `packages/domain/src/units.ts` accept a comma only as grouping ("1,000", "1,00,000", "12,345.5": last group exactly three digits, a group before it two or three, then an optional decimal point part); "2,5", "4,50" and "1,2,3" are refused with the field's own "enter a number" answer, on every plant, web and phone. A form parser that keeps its own digit pattern calls `withoutGrouping` first; never `text.replace(/,/g, "")`. `shared/lib/decimal-comma.test.ts` and `apps/native/__tests__/decimal-comma.test.ts` hold the list.

# 15. Web bundle and routes

## Route files and the `/` budget

- Route files: `validateSearch`, `beforeLoad`, `loader` and `head` stay in the entry chunk
  (`autoCodeSplitting` splits only the component). Their helpers (search parsers, filter lists,
  `isX` guards) live in pure modules; never import them from a component/page module (that drags
  the page into every first load: `/purchase` once put `/` at 306.8 kB) and never use a zod
  schema there (zod is ~18 kB gzip: `/login` parses `?next` with a plain function). The same holds
  for anything the entry imports (`@orrn/env/web` validates with a Standard Schema check, no zod).
- A route file exports `Route` and nothing else. The code splitter leaves a file whole when it exports more, and every import of that file then lands in the entry (a test-only `export function` in `customers.$id.tsx` once carried the plant formatter and the unit registry into `/`, 196.9 kB to 212.0 kB). A component a test needs lives in a module under `features/` (`scripts/route-imports.test.ts` fails on any other export). The plant formatter provider (`FmtProvider`) is mounted only in the tenant frame and the portal shell; public pages read the default words.
- `bun run --cwd apps/web build` runs `scripts/check-route-budget.ts`: the marketing `/` closure stays under 250 kB gzip (188.5 kB after the units layer) and fails if Hindi, the full English, guide text or the unit registry (`UNITS_MODULE_SIGNATURES`) reaches it. A heavy new library or dictionary goes behind a dynamic import (`report-charts.tsx`, the order-sheet builders and the PDF code load on click only).

## No fixture-only routes in production nav

- A screen that runs on fixtures or client-only demo state never ships in the nav, the More sheet, the
  command palette or a gallery. The `/preview/*` demos were retired on 2026-10-25: each old URL is a
  `redirect` in `beforeLoad` to its real route (`apps/web/src/routes/_tenant/preview.*.tsx`, guarded by
  `tests/e2e/preview-redirects.spec.ts`). Keep those files so bookmarks keep working.
- Every module is built, so nothing says "being built elsewhere" any more: `/preview/ageing`
  and `/preview/ageing/batch` redirect to `/ageing`, `/preview/ageing/report` to `/reports/ageing`,
  `/preview/ageing/masters` to `/masters/ovens`, and `/preview/coming-soon?module=ageing|foundry`
  (an old bookmark) forwards to `/ageing` or `/casts`, anything else to `/today`. `features/preview`
  is deleted (`preview-redirects.spec.ts` pins the redirects); new work never adds fixture screens.
- To promote a module, build the real route against tRPC, add it to `shell/nav-items.ts` with
  `requires`, and delete the fixtures it replaces; do not leave a demo copy beside it.

# 16. Testing rules

## Gates and how to run them

- A change is done when these pass in its own worktree (cwd = worktree root): `bun run check-types`; `bun run --cwd packages/server test`; `bun run --cwd packages/domain test`; `bun run --cwd packages/i18n test`; `bun run --cwd apps/web test`; `bun run --cwd apps/web build` (the route budget); `bun run --cwd apps/native test` and `check-types` when native is touched; and the e2e specs of the flows touched. Never weaken, skip or delete a test to get a gate green, and never claim a gate you did not run.
- Tests first for every state transition and every worked arithmetic example in a spec. Server tests are Miniflare D1 files `packages/server/test/<module>-*.test.ts`; pure rules are domain tests; pins that exist on purpose: the permission matrix (`plant-roles.test.ts`), the append-only ledger grep (`plant-ledger.test.ts`), the cross-tenant joins (`plant-analytics.test.ts`), the label contract (`labelContract.test.ts`), the 100-parameter limit (`d1-limits.test.ts`), the `/` route budget (build), no RouteStub (`screens-static.test.ts`), every native write (`replay-audit.test.ts`), every server refusal sentence (web and native completeness tests), every press gate code (`errors.test.ts`).
- Tests that depend on "now" pin it with `setClockForTests` (`lib/clock.ts`). Date wording in web unit tests must not depend on a locale's own wording (ICU differs on Linux; BACKLOG 27): build it from `Intl` format parts.
- The demo seed is a fixture: seed-dependent tests create the same users with `precreateDevSeedUsers(env)` from `test/dev-seed-fixture.ts`; a figure a spec asserts on comes from the seed's own rows (`docs/DEMO_PLANT.md`), and the seed is pinned by `dev-seed-demo-plant.test.ts`.

## Machine load and disk: rules 12 to 15 of the FP build

- Other agents and the owner share the machine. Run e2e with `E2E_WORKERS=2`, never two heavy gates (server tests, build, e2e) at once in one worktree. Retain the first failure; a later isolated pass does not establish that it was only load. Wait for observable readiness, never hide a failure behind API retries, automatic reloads or a swallowed warmup. Never kill a process you did not start: port 3001 is the owner's.
- Filter e2e with Playwright directly, after sourcing the worktree's ports: `cd apps/web && bunx playwright test --project=e2e tests/e2e/<spec>.spec.ts`. `bun run --cwd apps/web test:e2e -- <spec>` does NOT filter (bun passes the argument oddly) and runs the whole suite.
- The full e2e suite (58 grouped spec files; `ingest-shots`, run by hand with `SHOTS=1`, and the three label specs `label-photo-import`, `label-studio` and `printing-labels` are in no group, and the script warns about them) runs in three groups A, B and C, one after another on one port pair: `bun run e2e:group A|B|C` (`apps/web/scripts/e2e-group.sh`, membership and historical durations in `apps/web/tests/e2e/GROUPS.md`). The script defaults to two workers and zero retries; diagnostic retries still fail the gate when a test is flaky. Add new specs to both places.
- One bun process running many Miniflare D1 files can cascade a poisoned stub into later files. Use `bun run test:server:files` (one process and log per file, `JOBS=1`, `RETRY=0` by default, optional name filters and slowest-file summary). `RETRY=1` is diagnostic: both attempts stay in the log and FLAKY still exits non-zero; with parallel jobs the retry is not guaranteed to run alone. Timeout increases require measured work, not blanket load allowances.
- `packages/server/test/keep-child-pipes.ts` (loaded by `env-mock.ts`) holds every child started with more than three pipes, workerd included, for the life of the test process. Bun 1.3.13 closes the extra pipe's number a second time when a dead child is collected, which cut live sockets and exit events and hung files that dispose one test database and keep working. `child-pipes.test.ts` pins it; drop both once CI's Bun passes that test without the import.
- **Disk hygiene (rule 14).** Before finishing in a worktree delete `apps/server/.wrangler/logs`, `apps/web/test-results`, `apps/web/playwright-report` and `apps/web/dist` (wrangler logs alone reached 11 GB in the FP build and took the disk down once). A merger also retires a merged lane's worktree (`git worktree remove --force` once the branch is an ancestor of the integration branch and the tree is clean) and prunes `~/Library/Preferences/.wrangler/logs` files older than an hour. Never delete anything under the owner's `orrn/` checkout or another lane's uncommitted work.
- **Never delete shared temp dirs (rule 15).** Do not sweep `/var/folders/*/T`, `/tmp` outside your own `/tmp/<lane>` paths or `~/Library/Caches`: live Miniflare and workerd processes of other lanes hold handles there and silently start failing. If the disk is short, clean your own worktree and report; the orchestrator owns anything shared. (FINAL-FIXES-2 once removed 3,257 stale `miniflare-*` dirs older than an hour under the system temp folder during the disk-full incident; that is the thing this rule forbids.)
- A new worktree has no `apps/server/.dev.local-account.local` (gitignored): run `bun run --cwd apps/server scripts/write-local-accounts.ts`, copy it from another worktree, or export `ORRN_LOCAL_PASSWORD`, or the first e2e that signs in throws ENOENT (`docs/LOCAL_DEV.md`).
- Specs own their fixtures: a spec that changes data creates its own customer, order, press line, die copy and bundles (helpers `own-press.ts`, `owner-api.ts`, `fresh-plant.ts`), cleans up in `finally` / `afterAll` (finish or void every run it created, retire its lines and copies even after a failure) and asserts only on its own rows when it reads a shared list. Two specs must not plan the same seeded order line (the press.spec and orders.spec clash that cost a merge round), and a count over a shared list is scoped to the spec's own party. This is what lets the files of a group run in any order on any worker count.
- Visual QA is at 375, 820 and 1280 px (phone, tablet, desktop); a new screen is checked at all three, in en and hi (and gu for floor screens), with axe (`@axe-core/playwright`) and the layout guards (`expectNoHorizontalScroll`, `expectNoClippedText`).

# 17. Native rules (apps/native)

## Native app

- Read `apps/native/README.md` first (run, checks, Maestro, Gujarati). The phone shows server figures and never works out a weight, drift or baki. Roles get their tab set from `lib/nav.ts` (press has its own); every action button is wrapped in `<Can>` and every screen sits behind the shared session and release gates.
- Native local mirrors are tenant-local only. Sync endpoints derive company scope from the session and device registration, never from client input. The server is authoritative for bundle and dispatch state transitions; content fields may use last-write-wins by server timestamp. No offline mirror exists yet: floor writes are online, and the intended floor-worker subset (dies read, customers read, bundles read / create / transitions, dispatches read / add bundle, print queue) is still the scope when one is built.
- **Replay keys everywhere a write can be sent twice.** `lib/replay-key.ts`: `replayKey(attempt, content, fresh)` reuses the id when the same content is sent again after an unsure answer and remembers earlier unsaved sends (an unsure send may have landed, so reverting an edit sends the FIRST id again); a saved write ends the attempt. `sendOnce(call, key)` repeats once with the SAME key when no reply came back (`noReply`). The server answers a repeat with the first result (`replayed: true`) and another payload under the same key is a CONFLICT. `__tests__/replay-audit.test.ts` reads every `trpc.<proc>.mutationOptions` in the app and the server routers: a new write, or a server that learns a key, fails it until the write is keyed or listed as guarded some other way.
- **Ageing on the phone (FP-AG-16, W3-AG-N).** Under More, never a sixth tab: `app/more/ageing/index.tsx` (board: held batches first, each oven with its batch, stage, last temperature, soak timer and a line of the log, each trolley free or loaded; polls every 30 s), `[id].tsx` (the batch: stage stepper, facts, soak verdict panel, readings, lines, one primary action at the bottom: Start, Take out, Record hardness or Release) and `load.tsx` (trolley picker, press lines with pieces defaulting to all, or whole bundles; the capacity chip warns, never blocks). Code in `features/ageing/`: `model.ts` (pure; the shared functions are the web's, `ageing-model.test.ts` compares their source with `apps/web/src/features/ageing/model.ts`), `use-ageing.ts` (`useKeyedWrite`, `useGuardedWrite`, `useAgeingRefresh`), `errors.ts` (`ageingError`; imports `@orrn/i18n/refusal-ageing` once, the only place `error.message` is read, to match a sentence), `sheets.tsx` (start, take out, temperature, hardness, hold, clear hold, ask for approval). Who sees the row: `showsAgeing(me)` (ageing.view, load, record or release, module on; first row of More). Writes: load, start, temp, out, hardness and release carry the server's `clientMutationId` through `replayKey` + `sendOnce`; hold, unhold and requestOverride are unkeyed and guarded by the server's status checks (`already_held`, `not_held`, `override_pending`); an unsure answer re-reads the board and batch and, for the guarded three, keeps the button off until that read is back. No outbox, nothing queued. A reading from the oven's collector is listed read-only with its source; a hardness sample of the other method (`pass` null) is neutral, never a failure. Age again, discard the rest and void are web-only: the batch screen lists which apply under "Open on the web" and links to the batch there; no backdated times, typed lines or split on the phone. Today's tile reads `dashboard.today().ageing` (no extra query). The bundle page shows its ageing line (`ageing.bundleTrace`) and the void sheet says whether the pieces go back to the trolley or, once the batch is closed, are written off. Every string is an existing `ageing.*`, `today.oven.*` or `native.web.*` key (no new key, so no new Gujarati); `ageing-screens.test.ts` pins routes, writes, refusals and keys, `replay-audit.test.ts` lists the nine writes.
- **Press on the phone.** The press role has its own tab set (`tabSetFor` in `lib/nav.ts`). Its screens are read only (line queue and run); the only press writes from the phone are downtime start / stop and handover. The station (counting, close, late entry) is the web tablet's. `__tests__/press-role.test.ts` pins the tab bar, the routes behind it and what the permissions allow.
- **Foundry on the phone (W2-FD-N).** The `foundry` role has its own tab set (`tabSetFor`): Today · Cast · Scan · Stock · More; a supervisor keeps the packer bar and reaches Cast from More (`extraTabs`, `cast.enter`, `melt.enter` or `cast.close`, module `foundry`; a manager or admin reaches it too, so a Billets card is never a dead end). Screens live in `features/foundry/` behind `app/(tabs)/cast/` (`index` the Cast tab: newest open cast first and a row of cast numbers to switch; `new`; `[id]`; `melt/[meltId]?castId=` for a draft, a locked melt or `new`). The phone shows the server's figures: the tail chip is `casts.get().closeout`, the close sheet reads `casts.closePreview`, the lock gates are the server's `melts.preview` of the SAVED draft said through `gateSentences` (`errors.ts`), and the only maths on the phone is the live balance preview in `melt-form.ts` (copies of the web's `melt-form.ts`/`melt-times.ts`, a byte-equality test keeps them equal; never sent; percent text goes through `bpPercent1`). Writes: `casts.open`, `casts.close` (inside `<Can do="cast.close">`, tail reason required exactly when `closePreview.needsReason`), `melts.save` (the FIRST save carries a replay key that is kept until the server answers, whatever is edited meanwhile, and an unsure first save looks for its draft by that key before anything is sent again; later saves send `expectedServerSeq`, and a stale or unsure one offers "Load the saved melt"), `melts.lock`, `melts.correct` (keyed), `melts.discard`, `melts.requestCorrection`, `spectro.attach` (a photo from `expo-camera`: picture size set to about 2 MP from `getAvailablePictureSizesAsync`, ONE `takePictureAsync({ pictureRef: true })` re-encoded with `savePictureAsync` at 0.5/0.3/0.15 until it is under 1 MB; no new native module; needs a check on a real Android phone and an iPhone). A photo-only spectro result never decides a melt: `decidingSpectro` (`@orrn/domain`) and the server's `latestSpectro` take the latest live result that has numbers, `spectro.enter` (typed numbers with the reason, keyed); all are listed in `replay-audit.test.ts`. Every refusal goes through `foundryError` (`features/foundry/errors.ts` imports `@orrn/i18n/refusal-foundry`); never show `error.message`. There is no foundry outbox: nothing is stored for later (`foundry-role.test.ts` pins it). The screens read the shared `foundry.*` dictionary (hi and gu); the review round added `foundry.melt.reload.*` (en, hi, gu). Chemicals and LDO dips are editable on the phone with the web's validation and save steps. More has read-only furnace and alloy lists for `masters.publish` holders with the foundry module, and nitriding and maker job lists for the die room. Their routes use the same guards as the More rows. `spectro.void`, `casts.cancel` and `melts.cancel` are also on the phone, with reasons and state-guarded writes. Lot scanning on the Scan tab and the lot picker's search are not built.
- **Refusals in the user's language.** `lib/server-refusal.ts` turns a server sentence into a `native.refusal.*` key (en, hi, gu) from the shared table `packages/i18n/src/refusal.ts`; the app never shows or speaks the server's English. A new `message:` sentence in the routers listed in `refusal-sentences.ts` fails `server-refusal.test.ts` until it has a pattern and keys. Voice reads the same text the screen shows.
- **Dates and numbers** use the plant's time zone from `me.company.settings.timezone` (IST when unset), never the phone's (`lib/format.ts`, `use-format.ts`); the production day is the server's.
- **Release gate.** `lib/release-gate.ts` asks `release.check` (public, no company data); Blocked below the effective `minBuild`; offline the last Open answer holds 24 h; a revoked install is blocked everywhere. The build number comes from `expo-application`.
- **Passkeys and Google on the phone (plan 2026-11-18, Task 6; untested on a device).** The sign-in screen shows the email + password form, then "or", then "Sign in with a passkey" and "Continue with Google", all the same size and style (owner ruling R5; `features/auth/alt-sign-in.tsx`), only on the password step, never asking for the code. Google shows only on iOS (`googleAvailableOnThisPlatform`, `lib/google-availability.ts`; controller ruling, fix round 1): Android hides it until an ephemeral Custom Tab path exists, because expo-web-browser's Custom Tab shares Chrome's cookies and the next person on a shared phone could pick the last person's Google account. The passkey button shows only when `react-native-passkey` says the phone can (`nativePasskey.supported()`, false in a build without the module) AND `auth.methods.native[ios|android]` is true (`passkeyButtonShown`); the server reports `ios` when `ORRN_APPLE_TEAM_ID` is bound and `android` when `ANDROID_APK_KEY_HASH` is. The deploy binds each only when the web build writes that app's association file from the same owner value (`infra/nativePasskeys.ts`): the Team ID only when it is 10 characters A-Z/0-9; the Android hash is derived from `ORRN_ANDROID_CERT_SHA256` (`apkKeyHashFromCertSha256`), a given hash must agree with it, and none is bound without a valid certificate. `lib/passkey-flow.ts` (pure, `passkey.test.ts`) calls the plugin's options and verify endpoints through `authClient.$fetch` (the Expo client stores the challenge cookie) and maps every failure to words (`PasskeyFailure`: a closed sheet is an inline cancelled message, no error haptic; an unknown passkey never reads as a wrong password; `SESSION_NOT_FRESH` on add is "Sign in again"); `lib/passkey.ts` binds the module and exports `nativePasskey`. Google runs its own browser step (`lib/google-flow.ts`, `google-sign-in.test.ts`): the Expo client's hook drops `?error=`, so `signIn.social` is called with `disableRedirect`, the phone opens `<api>/api/auth/expo-authorization-proxy` with `openAuthSessionAsync(…, { preferEphemeralSession: true })` (an ephemeral ASWebAuthenticationSession on iOS), success and refusal come back on ONE deep link (`orrn:///`; Android matches by prefix), `?error=CODE` maps the four `GOOGLE_*` codes to their words and anything else to the generic one, and `?cookie=` must carry a session cookie, stored with the library's `getSetCookie` under `<scheme>_cookie` (`storeAuthCookie`). `hasStoredSession` counts only a `session_token` cookie (`lib/session-cookie.ts`), so a challenge or state cookie left by a cancelled attempt is not a sign-in. Both end in `afterSignIn` (plant picker included). A passkey is added ONLY in Settings (`features/settings/passkeys.tsx`: list with "Added" dates, add after the "Is this your own phone?" alert with the shared-phone warning; a session over a day old is refused `SESSION_NOT_FRESH`, said with `auth.errors.signInAgain` and a "Sign in again" button that runs the usual `signOut`; rename and remove stay on the web); no welcome prompt on the phone, and a plant that requires secure sign-in still sends a person without a strong method to "finish on the web" (`plantBlock`). The iOS entitlement `webcredentials:<ORRN_PASSKEY_RP_ID, default orrn.in>` comes from `plugins/with-passkey-domains.js`; the web build writes `/.well-known/apple-app-site-association` and `/.well-known/assetlinks.json` only when `ORRN_APPLE_TEAM_ID` / `ORRN_ANDROID_CERT_SHA256` are set (`apps/web/scripts/well-known.ts`, a Vite plugin because Alchemy runs a bare `vite build`; a set but malformed value fails the build), and the web Worker serves `apple-app-site-association` and `/.well-known/*.json` as `application/json`, a 304 untouched, and a missing well-known file as a 404, never the SPA shell (`packages/server/src/infra/webEdge.ts`, `passkey-association.test.ts`). The deploys read the three values from a GitHub variable or, failing that, a secret of the same name.
- **Build dependencies (a new development build is needed).** The app has native modules Expo Go does not carry: `expo-speech`, `expo-application`, `expo-crypto` (replay ids and the install id), `react-native-passkey` and `expo-web-browser` (passkeys and Google sign-in) on top of `expo-camera` and `expo-haptics`. Rebuild with `bunx expo run:android` / `run:ios` or EAS after any native dependency or `app.json` change; an OTA update cannot clear a block. `EXPO_PUBLIC_SERVER_URL` and `EXPO_PUBLIC_WEB_URL` come from `apps/native/.env`. Android emulator: `10.0.2.2:<api port>` or `adb reverse`.
- **Maestro** flows (`.maestro/flows` at the repo root, 10 flows) have never been run on a device; do not mark one run from a machine that did not run it (README table).
- Gujarati: every key the app reads has a Gujarati string (`gu-coverage.test.ts`); the words await a native reader (Q48).

# 18. Spool, scale and hardware

## Spool integration (orrn-spool)

- Each tenant gets a `spool_deployment` row in D1 with a shared secret (HMAC-SHA256), Cloudflare Tunnel token, and subdomain.
- ORRN calls the spool's HTTP API with `Authorization: Bearer v1:<timestamp>:<HMAC>` — verified by `@orrn/server/lib/spool-crypto`.
- Spool webhooks to ORRN carry `X-Webhook-Signature: <HMAC-SHA256>` — verified at `POST /webhooks/spool`.
- Spool activation heartbeat: `POST /webhooks/spool/activate` with `X-Spool-Subdomain` header.
- Auto-update: spool checks `GET /api/spool/update-check` on startup.
- Platform admins create/revoke/rotate deployments via `platform.spool.*` tRPC routes.
- Tenant users interact via `spool.*` tRPC routes (printers, templates, jobs).
- Deliverables are platform-specific archives (zip/tar.gz) with pre-embedded config.yaml containing secrets.
- The `@orrn/server/lib/cloudflare.ts` client provisions CF Tunnels and DNS CNAMEs for `<subdomain>.spool.orrn.in`, for Godseye's legacy spool path (`platform.spool.*`) only.
- **Tenant enrolment never gets a tunnel (security review 2026-11-04, CRITICAL 1).** `edge.enroll` (owner, admin, manager) makes an outbound-only ORRN Edge node: no Cloudflare call, no DNS record, no tunnel token and no node secret in the answer. It returns a 15-minute single-use enrolment code that the node exchanges at `POST /api/edge/v1/enroll` for its node secret. The node's address is ORRN's (`input.subdomain` is ignored), and a plant holds at most `MAX_EDGE_NODES_PER_COMPANY` (5) live nodes of any kind; a concurrent enrolment that lands over the cap takes its row back. A row still `pending` whose code expired before any node used it holds no place, so abandoned tries never lock a plant out; enrolled nodes and pre-Edge-V1 rows (no code) do (`packages/server/test/edge-tenant-enroll.test.ts`).
- The `@orrn/server/lib/spool-client.ts` SpoolClient class wraps all spool API calls with auto-signing.
- **Print exactly once.** `print_log.id` and `job_key = bundle:<serial>:label:v<template version>:attempt:<n>` identify a label job. The spool stores UNIQUE(job key) and a repeat POST answers the first job (`docs/print-exactly-once.md` in orrn-spool); a 200 `duplicate: true` is success, a 409 `job_key_conflict` is logged as a bug and refused. `attempt` rises only for `reprint: true` on a bundle whose latest attempt really went out, or when the latest attempt was cancelled; a transport retry, a double tap or a reprint that never reached the spool reuses it.
- **Scale.** `scale.reading` (`bundle.pack`) polls the node's `/scale/reading` through the signed client; a typed weight needs a reason whenever the node reports a scale (D12, `weightNeedsReason`). `SCALE_SIMULATOR=1` in `apps/server/.dev.vars` (never in production) lets `scale.reading` answer from a deterministic cycle; the Go spool has `--scale-sim`. The real indicator make, frame and baud are owner-only (Q5).
- **Collectors** (press frames, spectro files, oven readings through `POST /collector/ageing/readings`, `lib/ageingCollector.ts`) use the same node token; see Press and Ageing. There is no orrn-spool oven collector yet. Hardware is never faked as done: a simulator says `simulated: true`, a PLC is never written, and bring-up items stay in `TODO.md` under hardware.
- The Go spool is built outside this repo (`orrn-spool`, branches `fp/scale-reader`, `fp/collectors`; Go 1.22+ in `go.mod`, 1.24 used for the FP build; there is no Go on the Mac, see `docs/LOCAL_DEV.md`).

# 19. Data, seed and orchestration

## Data and documents

- Packing lists store a historical JSON snapshot in D1.
- Web and native generate PDF/xlsx on the client from that snapshot.
- Print attempts must always be logged whether they succeed or fail.
- Bundle serials are unique per company.
- Bundles are never deleted; use status transitions including `void`.

## Demo plant seed (W2-SEED)

- `POST /dev/seed` (`apps/server/src/dev-seed.ts` plus one `dev-seed-{area}.ts` per module) builds one coherent plant; `docs/DEMO_PLANT.md` is the tour (logins, orders, press board, stock, dispatches).
- A new demo login goes in `dev-accounts.ts` (`DEV_ACCOUNTS`, and `DEV_MEMBER_ROLES` when it is a plant member). Tests create the same users with `precreateDevSeedUsers(env)` from `test/dev-seed-fixture.ts` (never a hand-written key list); the e2e helper type `LocalRole` and `write-local-accounts.ts` follow.
- Idempotent: fixed ids (`dev-*`), children before parents in the reset, doc_series counters written past every seeded number, at most 100 bound parameters per statement (`insertChunks`). Add a table to the reset in the same change that seeds it (a new table with a RESTRICT FK to a demo row, location, bundle or lot must be added to the reset too). Never seed a secret (the spool node holds placeholder text). The foundry and ageing rows are seeded too (cast 1 complete and closed on a count, cast 3 open with a draft melt, OV-1 with AG-2 in the oven, AG-1 released on an approved override); `readings.simulate` and the oven curve need their simulator vars (`docs/LOCAL_DEV.md`).
- Time: nothing is a fixed date. `seedClock` (`dev-seed-kit.ts`) gives `pastAt(days, hour)` and `dayAt(fraction)`, the current production day; anything that must read as "today" uses `dayAt`. `seedDevData(db, { password, now? })` takes `now` for the test that seeds at seven moments.
- Quantities of an order line that stands on bundles are derived from those bundles, so baki reconciles by construction. SO-1..SO-4 keep the quantities older specs read; keep the ids that specs name. The plant in numbers is pinned by `dev-seed-demo-plant.test.ts`; change the seed, that file and `docs/DEMO_PLANT.md` together.

## Orchestration notes

- Production deploys first capture a Time Travel bookmark and encrypted D1 export, upload only the encrypted artifact, and rehearse pending migrations against that export in local D1 (`packages/server/scripts/production-safety.ts`). Never skip these workflow steps or publish plaintext production data. A failure stops before Alchemy; after deployment the workflow verifies migration history, protected document counts and foreign keys.
- Keep root `TODO.md` updated when changing milestone scope or status (open work only, with its backlog rank).
- Keep this file updated when durable conventions or project constraints change.
- Do not add an audit pruning Worker cron unless explicitly requested.
- `ORRN_MASTER_KEY` fails closed (security review 2026-11-04): outside the dev stage `alchemy.run.ts` refuses a missing
  key or the public all-zero dev key (`infra/masterKey.ts`) and binds it with `alchemy.secret`; a production Worker
  that still finds such a key answers 503 to every request (`lib/masterKeyGate.ts`, `test/infra-master-key.test.ts`).
- Never push, deploy or merge to `main`/`prod` from a task worktree. Promotion is `docs/DEPLOY_PROMOTION.md`: green `wt/FP` shas reach `main` (dev only) through the peer session the owner named (D33), and `prod` moves only on the owner's explicit go. What only the owner can do is listed in `docs/OWNER_HANDOVER.md`; what is still to build is `TODO.md`.
- Migrations after the head are additive and strictly consecutive; a step that changes existing data is named in the PROMOTE message and in `docs/DEPLOY_PROMOTION.md` (today `0038` retires duplicate live reason codes, `0041` rebuilds `ageing_hardness` and `0046` ends every session once, for the host-only cookie of security review 2026-11-04).
- Accounts stay outside ORRN (O1): no accounting, GST e-invoice / e-way bill, Tally export or invoicing inside the app. Prices on orders and dispatch value are optional operational data. The XE-PRICE proforma is a print with an estimated GST line, not a tax invoice or a ledger document.

## WhatsApp bot (design 2026-12-17, branch feat/whatsapp-bot)

Spec: `docs/superpowers/specs/2026-12-17-whatsapp-bot-design.md`. The bot itself is a separate private repo.

- **It is a channel of the owner MCP**, not a second one: `POST /mcp/whatsapp` runs `handleOwnerMcpRequest` with
  `channel: "whatsapp"`. Decisions, confirm ids and the call log are shared. A grant works on its own channel only.
- **One secret, the bot's.** `x-orrn-bot-key` (`WHATSAPP_BOT_KEY`) proves the bot; staff never handle a key or a token. A call
  also names the sender's number and WhatsApp account, the orrn user and the link (`x-orrn-phone`, `-account`, `-user`,
  `-link`), and runs only while they belong together. The first message ties a link to its account; another account on the
  same number (a reused SIM) ends it. 403 = wrong bot key, 401 = not linked (any more). The key can act as any linked person, so it lives on the
  bot's machine only.
- **Every role may link** (`MCP_CHANNEL_ROLES`), and gets exactly that role's rights, because each call goes through
  `appRouter.createCaller` as that member. Never add a right here.
- **Linking** (`lib/whatsapp/link.ts`), once; the link has no end date and stops after 60 unused days, or on a role change,
  removal, password reset or suspension. A holder of `users.manage` types a floor member's number (`ADMIN_LINK_ROLES`,
  `whatsapp.links.add`). Owner, admin, manager, office and accountant link themselves: a code from Settings > WhatsApp sent
  from that number (one use, 10 minutes, burned after 5 tries from other numbers, hash only). Keep it so: a typed number
  proves nothing about who holds it. An admin's link never replaces one a member proved, ends when that admin may no longer
  link, and does not count as a secure sign-in. Both need a sign-in at most 10 minutes old.
- **Edits in changes.** An edit outside `KEEPS_WHAT_IS_NOT_SENT` (`rules.ts`) must send every field, because many clear what is
  not sent. Add a path there only after reading its `.set()`. **Lists in changes.** Only the paths in `LISTS_IN_CHAT` (`rules.ts`) may carry a list; elsewhere a list can replace the saved
  one and the summary would not show what goes away.
- **Changes** answer `needs_confirm` with a summary made here (`summaryForChat`). `orrn_confirm` is not in the bot's
  `tools/list`: the bot calls it itself after the person's own YES, so the model cannot confirm for anybody.
- **Groups.** `_meta.openInGroup` (`lib/whatsapp/rules.ts`) says if a result may be shown in a staff group. A new read is
  private until it is added there; the snapshot in `whatsapp.test.ts` shows the list.
- **On** = the key is set (32+ characters) and the slug is in `WHATSAPP_COMPANIES`. Removing the slug or changing the key
  stops every link at once.
