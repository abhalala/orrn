# e2e groups A / B / C

The 60 grouped spec files (A 21, B 20, C 19) run in three groups, one after another on one port pair, never together. Each group starts or
reuses the API + web pair and seeds once through `e2e-setup`. The script defaults to two workers. Membership was
rebalanced from the original alphabetical thirds using the saved per-spec durations: preview-redirects, redirects
and ui-kit moved from C to A. Keep the long store, platform, press and chain flows distributed across the groups.

| Group | Spec files | Saved wall time, runs 1 / 2 |
|---|---|---|
| A | a11y-app, catalog, charts, die-room-share, die-room-w2, die-room, dispatch-returns, dispatch-w1, dispatch-w2, dispatch, front-door, godseye, gu-w4, guides, imports, ingest, maintenance, packing-list-parts, preview-redirects, redirects, ui-kit | 351 s / 285 s |
| B | approvals-inbox, audit, die-room-flows, foundry, foundry-masters, ingest-vision, layout-guards, marketing, masters, orders-w2, orders, pack-w1, pack, pin-sign-in, platform, portal, press, printing-settings, reports, sign-in-methods | 276 s (failed) / 272 s (before sign-in-methods) |
| C | ageing-masters, ageing, buddy, chain, collectors, invite-onboarding, nav-order, next-rows, orders-plan-purpose, plant-picker, purchase, scan, session, setting-up, shell, stock-w1, stock, store, today | 287 s / 285 s (before plant-picker and invite-onboarding) |

These are **historical measurements, not verification of the current revision**. The interrupted W4-TESTSWEEP-2 run
saved them in `/tmp/W4-TESTSWEEP-2/final-summary.txt` and `final-{1,2}-{A,B,C}.json`. The previous distribution's
baseline wall times were A 258 s, B 300 s, C 356 s (`base-summary.txt`). The rebalanced first B run failed at the
foundry correction's `correct-now` assertion; the second run does not erase that failure. Those runs also used the
subsequently removed retry/warmup helpers, so their green results do not establish the reviewed code is passing.

Four spec files are in no group and the script warns about each: `ingest-shots` takes screenshots for design review and
runs by hand with `SHOTS=1`; `label-photo-import`, `label-studio` and `printing-labels` are not in any group either, so no gate runs them.

`buddy` (group C, no saved wall time yet) talks to the fake Hermes that `playwright.config.ts` starts on the API port
plus 150 (or `BUDDY_FAKE_HERMES_PORT`); the API gets `BUDDY_FAKE_HERMES_PORT`, so an API you started yourself needs it too. It runs serially on the
demo owner's grant and disconnects Hermes before and after, so the floating button shows only while it runs.

`a11y-app` is the signed-in axe sweep (every nav screen, desktop and 375 px, light and dark, en plus hi for Today, Pack, Scan and
Dispatch). It has no saved wall time yet (about 10 minutes on two workers). It writes every violation to
`test-results/a11y-app/results.jsonl`; `bun scripts/axe-app-report.ts` turns that into the grouped report.

`maintenance` (group A, XE parity lane MAINT, no saved wall time yet) owns its asset by a unique code and runs one work order from raised to done.

A new spec goes here and into `apps/web/scripts/e2e-group.sh`. The script keeps the three membership lists in one
place and warns about a spec in none of them. Specs create the data they change and assert on their own rows
(`helpers/own-press.ts`, `helpers/owner-api.ts`, `helpers/fresh-plant.ts`, `helpers/plant-stock.ts`). In particular,
dispatch owns its customer and section: packing on the newest shared die used to consume a chain order's planable kg
(BACKLOG 73). The booking-picker test owns both its confirmed and booking orders rather than waiting for another
spec's shared confirmed line to reappear.

`ingest-vision` installs the scripted model client (`/dev/ingest-bot`), a global of the API worker that turns on the vision
read for every PDF. Keep it out of group A, where `ingest.spec.ts` expects a PDF to stay kept and not read; it clears the
client in afterAll.

One remaining grouping constraint: `die-room-flows` leaves some copies on trial, while `die-room.spec.ts` counts live
copies of the seed. Keep them in separate groups until the picker test reads its total from the server (BACKLOG 66).

## Running a group

```bash
source .wt-ports.env
export E2E_WORKERS=2
bun run e2e:group A                  # then B, then C; one heavy gate at a time
bun run e2e:group B --retries=1      # diagnostic only; a flaky result still exits non-zero
```

The script calls Playwright directly, with `--retries=0` by default and `--fail-on-flaky-tests` even when a diagnostic
retry is requested. Do not use `bun run --cwd apps/web test:e2e -- <spec>` to filter: Bun can pass the argument such
that the whole suite runs. For a focused check:

```bash
cd apps/web
bunx playwright test --project=e2e --retries=0 tests/e2e/pack.spec.ts
bunx playwright test --project=e2e --retries=0 tests/e2e/chain.spec.ts tests/e2e/dispatch.spec.ts
```

## Load and failures

Do not run server tests, a web build and browser groups concurrently. Reduce concurrent gates before changing a
timeout. A cold route has an explicit first-paint wait where needed; there is no automatic reload, hidden API retry
or swallowed warmup failure. A 5xx response or uncertain write fails the test on its first attempt.

Wait for the observable value being measured (locator count, download, font/layout readiness), not an arbitrary
sleep. The desktop table guard still requires every column to fit within its frame (one-pixel rounding allowance),
not merely 90% of a cell. Approval tests wait for their own pending request to disappear: the always-visible
"Approved" tab is not evidence that the decision has finished. Keep the original assertions when making these waits.

Navigation waits must distinguish the final page from its nested editor: a cast-detail URL pattern ends at the
cast id, rather than also matching `/casts/:id/melt/:meltId`. Picker assertions identify the test's own orders;
the pack order picker also contains the independent Plant stock choice, which is not a sales-order row.

Retain the first failure and its artifacts when diagnosing load. A later pass alone is not proof that the first
failure was environmental; inspect the fixture ownership and the failed behavior before changing product code.
