# Four Cubes FCMS cutover

This is the live-stock and sold-history migration from FCMS PostgreSQL to ORRN. It is not the everyday spreadsheet importer.
The production code paths are `legacy.importDieCopies`, `legacy.importLive`, `legacy.importHistory`, and `legacy.reconcile`; the package tools are in
`packages/server/scripts/fcms-cutover-{package,import}.ts`.

## State after import

- Every valid FCMS `Variant` becomes an ORRN section (`die`) and gets one new physical copy (`die_instance`) in `pending`.
  The copy starts with no tier, measured trial weight, or cavity count. It is a review record, not a rack die. Pending copies
  cannot be issued, put on trial, packed, sent to a maker, or used as an ownership copy. Imported bundles keep only their section
  link. New ORRN bundles can still be packed from the section without selecting a pending copy.
- Band provenance is explicit. Exact brochure matches use the printed kg/12ft (KG/10' pages are converted by 1.2) and page notes.
  FCMS-declared bands come next, then bands inferred from bundle history. Unmatched sections get a clearly provisional
  0.001–500 kg/12ft band. Duplicate brochure rows span their printed min/max; conflicting thicknesses stay in notes for review.
- Live `STOCK` and `RETURNED` rows are `available`, retain their serial, CUID QR link, section, pieces, weight, length, PO and
  source timestamps, and receive one positive `opening` ledger row. Locations 1–6 map to Y1–Y6; location 0 maps to unknown.
- Sold rows are `dispatched` and `historical`. They retain their serial, CUID QR link, section and source timestamps. They have
  no stock ledger rows, operational dispatch, packing list, customer, or sales order. Their sold reference remains in the raw
  source package rather than being misidentified as an ORRN customer.
- FCMS cast IDs remain in the raw source package. They are not ORRN cast UUIDs and are not written into `bundle.cast_id`.
- The import moves the plant number series past every imported number. With plant numbering on, new packing gets the next
  plant number and cannot reuse an old one. Old CUIDs still resolve after a live bundle is dispatched.
- Unrelated modules do not need to be enabled. Standard locations are prepared because stock and dispatch need them; no foundry,
  press, store, purchase, order, or invoicing history is fabricated.

## Package contents

- `source/fcms_db-*.dump`: the PostgreSQL custom-format dump, plus its `pg_restore --list` output.
- `source/{variants,live,sold}.json`: raw rows exported from the restored dump, in a fixed order. They never come from a live query.
- `source/catalogue.json` and `source/FOURCUBES MASTER BROCHURE.pdf`: the printed catalogue rows, with page evidence and the scan.
- `imports/dies-0001.json`: the `die.processImport` input.
- `imports/copies-0001.json`: one pending physical copy per section, with notes on where the band came from.
- `imports/live-*.json` and `imports/history-*.json`: one request each. The builder's checkout decides the default size. A
  checkout with the pacing change (branch `fix/cutover-pacing`) builds 500 rows per request. An older checkout builds
  2,000, the size of the 2026-12-12 Demo package. `--chunk-size` overrides either. Request IDs come from the content and
  the chunk size. See "Pacing and the 2026-12-12 overload" for why the default changed.
- `manifest.json`: source counts, ready counts and weights, review counts, `chunkSize`, and the ordered import steps.
- `reconciliation.json`: the expected live and history count and grams for each location.
- `exceptions.json`: every excluded row, its reason and the raw row. No row is dropped silently.
- `checksums.sha256`: a checksum for every packaged file, including the dump and the source JSON.
- `README.md`: the counts for this package and the import command.
- `import-receipt.json`: written only by the import runner. It holds the target, the server origin, the chunk size, the
  before-import baseline and each confirmed step. It is not in `checksums.sha256`.

## Cutover on 2026-12-11

### Decisions already made

- The target tenant is `77ce3591-4960-4219-bfac-3749e8c1c25c`, slug `fourcubesllp-e03135c3`. Prod shows its name as "Demo".
  The owner chose this tenant on 2026-12-11. An older note said never to import into the demo company. That note no longer
  applies to this tenant.
- All of `main` is promoted to prod. The schema change is `packages/db/src/migrations/0064_fcms_cutover_historical.sql`.
- The print node moves to the target during the freeze.
- The package is rebuilt from a fresh FCMS dump taken inside the freeze. Any older package and any rehearsal receipt are not used.

`PROD_D1` below is the ID of the production D1 database. The repo's scripts name it. Confirm it before you use it:

```bash
export PROD_D1=c633f951-f2a1-4c4e-bdb0-12cb8efe8e22
cf d1 get "$PROD_D1"
```

### Before the freeze

Do these steps in order. None of them is timed.

1. **Release.** Promote `main` to prod with the normal Deploy Production run (`docs/DEPLOY_PROMOTION.md`). Confirm that
   `0064_fcms_cutover_historical.sql` is in prod's `d1_migrations`. The deploy run takes its own Time Travel bookmark. That
   bookmark is from before the migration, so it is not the rollback point for the import.
2. **Check that the target is empty.** Run this read-only query. Every count must be 0.

   ```bash
   cf d1 query "$PROD_D1" --sql "SELECT
     (SELECT count(*) FROM bundle WHERE company_id = '77ce3591-4960-4219-bfac-3749e8c1c25c') AS bundles,
     (SELECT count(*) FROM legacy_bundle_map WHERE company_id = '77ce3591-4960-4219-bfac-3749e8c1c25c') AS maps,
     (SELECT count(*) FROM die_instance WHERE company_id = '77ce3591-4960-4219-bfac-3749e8c1c25c') AS die_copies"
   ```

   The runner has its own empty-target check. It refuses when `legacy.reconcile` reports any bundle (`bundleCount`), and it
   refuses a server whose `legacy.reconcile` has no `bundleCount`. This query is the same check, run by hand, before you
   rely on the runner.
3. **Set plant numbering.** No page sets it, so call the API as the target's owner. Do this while the target has 0 bundles.
   Do **not** `export` the cookie. `read` keeps it in a shell variable that no child program sees, and `unset` removes it
   when you are done. An exported cookie would let a mistyped runner command import (see freeze step 6).

   Run this line on its own. It waits without echoing: paste the owner session's `__Host-better-auth.session_token=…`
   value and press Enter.

   ```bash
   read -rs OWNER_COOKIE
   ```

   Then run:

   ```bash
   curl -sS -X POST https://api.orrn.in/trpc/company.updateSettings \
     -H "cookie: $OWNER_COOKIE" -H "x-orrn-company: 77ce3591-4960-4219-bfac-3749e8c1c25c" \
     -H "content-type: application/json" --data '{"bundleNumbering":"plant"}'
   curl -sS https://api.orrn.in/trpc/company.getSettings \
     -H "cookie: $OWNER_COOKIE" -H "x-orrn-company: 77ce3591-4960-4219-bfac-3749e8c1c25c"
   unset OWNER_COOKIE
   ```

   The second call must show `"bundleNumbering":"plant"`.
   - Why now: the owner can switch only in a month with no bundles. Imported bundles keep their FCMS dates, and the dump
     has rows from this month. After the import, only platform staff (impersonating) can switch.
   - Without `plant`, new packing gets `BG-…` serials, not the next plant number.
   - **From now until the import ends, nobody packs in the target.** A bundle packed now gets a plant number such as
     `26L1`. FCMS already used those numbers, so the live import would stop on a duplicate serial.
4. **Set up printing for the target** (follow the `orrn-spool-edge` skill). Printing is bound to one company per node. There
   is no move operation. You add a second node for the target. Keep the Industries LLP node running for now.
   1. Godseye staff issue a new enrolment code for the target's pending node (Godseye, Printing)
      with `platform.edgeNodeIssueEnrollmentToken`. The target owner can use `edge.enroll` instead.
   2. On the plant host, install a second `orrn-edge` identity in a **new** state directory. Enrol it with the code. Do not
      touch the Industries node's `node.json`. This is a host change: the owner authorizes it.
   3. Godseye staff set the new node's printer with `platform.edgeNodeSetPrinters`. Copy the TA220 entry of the Industries
      node exactly: address, port, label size, gap, dpi and media.
   4. In the target, create and publish a bundle label template (`spool.labels.createDraft`, then `publish`). Copy the
      layout of Industries LLP's "Fourcubes bundle label" v3.
   5. Create the target's printer profile. No API creates one. It is a guarded prod write that only the owner runs. Follow
      the skill's "Cloud printer binding" rules: inspect the live schema first, write only the target's row, link the new
      node and the new template, use printer `1`, and take `server_seq` from the target's sequence.
   6. Test print from the target with `spool.testPrinter`. Then print a calibration label. Both must come out of the TA220.
   - Until the freeze, two agents point at the same TA220. How the printer behaves when both send at once is not tested.
     Do not print from Industries LLP while you test.
   - `spool.testPrinter` does not use the profile or the template. They are proven after the import (post-cutover proof 2).
5. **Customer.** Create at least one customer in the target, on the Customers page. The first dispatch needs one.
6. **Tools on the Mac.** Check out the commit that was promoted to prod. Run `bun install --frozen-lockfile`. Check that
   `pg_restore --version` says 17. Start a local throwaway PostgreSQL cluster:

   ```bash
   D=/private/tmp/claude-501/fc-pg
   mkdir -p "$D" && chmod 700 "$D"
   initdb -D "$D/data" -A trust -U postgres --encoding=UTF8 --locale=C > "$D/initdb.log"
   pg_ctl -D "$D/data" -l "$D/server.log" -o "-c listen_addresses='' -c unix_socket_directories=$D -p 55432" -w start
   export PGHOST="$D" PGPORT=55432 PGUSER=postgres
   ```

7. **Dry run.** Build and verify a package from the 2026-11-28 dump in a scratch folder, with the same script and preflight as
   freeze steps 4 and 6. Use the name `DRY`, never `S`: the freeze uses `S`, and a recalled `rm -rf "$S"` must never be a
   dry-run command. The scratch folder holds plant data.

   ```bash
   A=/Users/abhalala/Documents/business/fc/artifacts/fourcubes-cutover-2026-11-28-v2-fixed/source
   DRY=$(mktemp -d /private/tmp/fcms-dry.XXXXXX)
   ORRN_REPO=/path/to/checkout/of/the/promoted/commit \
   /Users/abhalala/Documents/business/fc/.unslop-build/cutover/fcms-fresh-snapshot.sh \
     "$A/fcms_db-2026-11-28.dump" "$A/catalogue.json" "$DRY/package" "$A/MANIFEST.txt" "$A/FOURCUBES MASTER BROCHURE.pdf"
   cd /path/to/checkout/of/the/promoted/commit
   bun packages/server/scripts/fcms-cutover-import.ts --package "$DRY/package" --url https://api.orrn.in/trpc \
     --company 77ce3591-4960-4219-bfac-3749e8c1c25c --company-slug fourcubesllp-e03135c3 --allow-exceptions --check-only
   rm -rf "$DRY"; unset DRY A
   ```

   The script must print a package ID and the manifest counts, and the preflight must print `verified`. The package ID must be
   `dd10ee701e01553e`, the same as the 2026-11-28 package. If it differs, stop: the tools on the Mac differ from the
   ones that were rehearsed.
8. **Freeze shell.** Use one terminal for the whole freeze. It must have `PGHOST`, `PGPORT` and `PGUSER` from step 6,
   `PROD_D1` and `FCMS_DATABASE_URL`. It must **not** have `ORRN_SESSION_COOKIE`: run `unset ORRN_SESSION_COOKIE` and
   check that `env | grep -c ORRN_SESSION_COOKIE` prints 0. The cookie is given only on the import command (freeze step 8).

### During the freeze

T is the moment FCMS writes stop.

1. **Stop writes.** Stop packing and label printing on FCMS. Stop packing in ORRN, in both Fourcubes companies. Keep the
   FCMS database, the router and dispatch reads running.
2. **Move printing.** Stop the Industries LLP edge agent process. Do not revoke it: restarting the process is the way back.
   The target's node is now the only one printing.
3. **Take the dump** from the Mac. Keep credentials in the environment. Keep every file outside the repo.

   ```bash
   DAY=$(date +%Y-%m-%d)
   S=/Users/abhalala/Documents/business/fc/cutover-$DAY
   DUMP="$S/fcms_db-$DAY.dump"
   mkdir -p "$S" && chmod 700 "$S"
   env -u PGHOST -u PGPORT -u PGUSER -u PGDATABASE pg_dump "$FCMS_DATABASE_URL" -Fc --no-owner --no-acl -f "$DUMP"
   ```

   `env -u` matters. This shell points `PGHOST`, `PGPORT` and `PGUSER` at the local throwaway cluster, and `pg_dump` fills
   any part that the URL leaves out from them. A URL without a port would try port 55432 on the plant host. A URL
   without a user would connect as `postgres`. `FCMS_DATABASE_URL` must still name the host, port, user and database.

   If you dump inside the plant container instead, copy the file over and compare its sha256 on both ends.
   `pg_restore --list` does not prove a dump is complete. The full restore in the next step does.
4. **Build the package.** First write `$S/MANIFEST.txt` by hand: source host, UTC time and FCMS server version. Then run the
   snapshot script. It restores the dump into a throwaway database with `pg_restore` 17 and `createdb --locale=C`, exports the
   three JSON files, checks their counts against the restored tables, builds the package and drops the database.

   ```bash
   ORRN_REPO=/path/to/checkout/of/the/promoted/commit \
   /Users/abhalala/Documents/business/fc/.unslop-build/cutover/fcms-fresh-snapshot.sh \
     "$DUMP" \
     /Users/abhalala/Documents/business/fc/artifacts/fourcubes-cutover-2026-11-28-v2-fixed/source/catalogue.json \
     "$S/package" "$S/MANIFEST.txt" \
     "/Users/abhalala/Documents/business/fc/artifacts/fourcubes-cutover-2026-11-28-v2-fixed/source/FOURCUBES MASTER BROCHURE.pdf"
   ```

   - Always set `ORRN_REPO`. The script's default points at an old worktree.
   - `catalogue.json` is required. Without it the package has no brochure bands and a different package ID.
   - PostgreSQL 14's `pg_restore` cannot read a dump made by `pg_dump` 17. Restore on the Mac with version 17.
   - `--locale=C` keeps the export order, and so the package ID, the same on every machine.
5. **Review.** Compare the manifest with the 2026-11-28 package. Expect only small growth in live and sold counts. Read every
   row in `exceptions.json`. `serial_exists_in_live_or_history` means a sold row shares a serial with a live or earlier sold
   row. The earlier row wins. The sold row stays only in `source/` and `exceptions.json`. Do not rename a serial to hide
   it. A provisional band is imported, but it must be corrected in the first month.
6. **Preflight.** This reads only the package. It needs no session and calls no server.

   ```bash
   cd /path/to/checkout/of/the/promoted/commit
   bun packages/server/scripts/fcms-cutover-import.ts --package "$S/package" --url https://api.orrn.in/trpc \
     --company 77ce3591-4960-4219-bfac-3749e8c1c25c --company-slug fourcubesllp-e03135c3 --allow-exceptions --check-only
   ```

   It must print `Package … verified (chunk size N)`. For a default build, N is 500. For a build with an explicit
   `--chunk-size`, N is the size you chose. If you did not pass `--chunk-size` and it says 2000, the builder checkout
   (`ORRN_REPO`) does not have the pacing change. Rebuilding from that same checkout gives 2,000 again. Before a fresh
   import into prod, rebuild from the package's `source/` with a checkout that has the change. Or pass `--chunk-size 500`
   (see "Pacing and the 2026-12-12 overload").
   - Type every option **after** the script path. Bun keeps an option typed before the path (`bun --check-only …`) for
     itself, and the script never sees it. The runner refuses to start when Bun has any such option.
   - The runner needs exactly one of `--check-only` or `--write`. Neither, or both, is a usage error. It refuses any
     argument it does not know, so a typo in `--check-only` stops with a usage error. Only `--write` imports.
7. **Rollback point.** Run the empty-target query from "Before the freeze" step 2 again. Every count must still be 0. Then
   take a D1 Time Travel bookmark, after everything above and before the first write.

   ```bash
   date -u +%Y-%m-%dT%H:%M:%SZ
   cf d1 time-travel get-bookmark "$PROD_D1"
   ```

   Write down the UTC time and the bookmark. With Wrangler, the same read is
   `wrangler d1 time-travel info <database-name> --json`. A restore to this bookmark resets the **whole** database, every
   tenant, to this moment. Do not use the platform restore drill here: it builds a scratch company and never restores in
   place, and the daily R2 backup has no export of the target.
8. **Import.** Use an owner session in the target. Give the cookie on this command only. Do not `export` it.

   Run `read -rs OWNER_COOKIE` on its own line first. It waits without echoing: paste the owner session's
   `__Host-better-auth.session_token=…` value and press Enter. Then run:

   ```bash
   ORRN_SESSION_COOKIE="$OWNER_COOKIE" bun packages/server/scripts/fcms-cutover-import.ts \
     --package "$S/package" \
     --url https://api.orrn.in/trpc \
     --company 77ce3591-4960-4219-bfac-3749e8c1c25c \
     --company-slug fourcubesllp-e03135c3 \
     --allow-exceptions \
     --write
   ```

   The runner paces itself. Expect this:
   - A `waiting … before …` line before every step. The wait is max(10 s, 3 x the last step's time).
   - A `confirmed in … s` line after each step.
   - About 190 chunks for a full FCMS import at 500 rows. At about 2 s per chunk plus the 10 s gap, that is roughly 40
     minutes. The 2026-12-12 run took 17 minutes because it did not pace, and that pace overloaded prod.
   - On a transient failure, a line `attempt N/5 failed … Resending the same request in … s`. The base waits are 15, 30,
     60 and then 120 s, plus up to 20 % jitter. Each wait is at least 3 x the failed attempt's time. So an attempt that
     failed after 100 s waits at least 300 s. Let it run.
   - A step that still fails after 5 attempts stops the run with `Stopped with N of M steps confirmed. The receipt is
     intact`. Wait until prod answers again, then rerun the same line.
   - A refusal (an HTTP 4xx, a validation error) stops at once with `was refused … and is not retried`. Find the cause
     first. Rerunning sends the same request again.

   Do not lower `--min-gap-ms` below its default of 10000 on prod. To resume, rerun the same
   `ORRN_SESSION_COOKIE="$OWNER_COOKIE" bun …` line. Run `unset OWNER_COOKIE` after the post-cutover proof.

   `--allow-exceptions` is needed only when `exceptions.json` is not empty, and only after you reviewed it. The run ends with
   `Reconciled … for fourcubesllp-e03135c3`.
9. **Prove it** (see "Post-cutover proof" below), then resume packing in ORRN. FCMS stays read-only.

### What the runner checks

- It refuses to start when Bun took an option typed before the script path, or when the command has neither or both of
  `--check-only` and `--write`. Only `--write` signs in and imports.
- It verifies every checksum and every chunk before it signs in.
- It calls `auth.me` and stops unless the session's active company has both the given ID and the given slug. It reads no
  tenant data and writes nothing before this check.
- With no `import-receipt.json`, it reads `legacy.reconcile` as the baseline. If the target already has any bundle (also one
  packed in ORRN, with no old QR link), imported live or history bundles, old QR links or pending FCMS die copies, it stops
  before any write. The message says the target is not empty and gives the counts. A server whose `legacy.reconcile` has
  no `bundleCount` is not promoted yet, and the runner stops there too.
- With a receipt, it checks that the receipt has this package ID, this company, this server (the `--url` origin) and this
  chunk size, then resumes. A receipt written by a rehearsal against a local server, or by a runner from before
  2026-12-11 (no server recorded), is refused. Never rehearse inside the folder you will import.
- It writes the receipt after each confirmed step. Each step replaces the file in one move.
- It waits max(`--min-gap-ms`, 3 x the last step's time) before every write step and before the final reconcile. The
  default floor is 10,000 ms. `--check-only` sends nothing and waits for nothing.
- A `--write` run also waits the floor before its first request (`auth.me`), so a rerun right after a stop does not land
  inside D1's refusal window. The startup requests (`auth.me`, the baseline reconcile, the locations lists and the
  default location setup) are not resent. If `auth.me` or the baseline reconcile fails, nothing was written on the
  server. If a yard is missing, the runner creates the default locations and records that in the receipt before it
  reads the locations again. So when a later startup request fails, the location setup may already have landed. In
  every case, rerun the same line. One exception: `Required active yard Y1 is unavailable` after the setup ran means that yard
  is switched off. Turn it on in Settings first; a rerun alone stops at the same place.
- Each request has a client deadline of 180 s. On prod, Cloudflare answers 524 after about 100 s first, and that 524 is
  resent like any 5xx. The deadline only cuts a stalled connection with nothing in front of the server, such as a local
  rehearsal or a tunnel. It is kept well above the longest batch, but reaching it does not prove the server stopped:
  the write may still land. The resend is safe because it carries the same `clientRequestId`.
- It resends a step only after a transient failure: an HTTP 5xx, a tRPC `INTERNAL_SERVER_ERROR`, a D1 overload (`7429`,
  "overloaded", "Failed to get session", "Failed query"), or a network failure (ECONNRESET, a refused connection, a
  timeout). The resend uses the same `clientRequestId`, so a step that landed before its answer was lost comes back
  `replayed` and writes nothing. The receipt gets one entry per step. The waits before a resend are 15, 30, 60 and
  120 s plus jitter, or 3 x the failed attempt's time when that is longer. After 5 attempts it stops. The limit is 5
  attempts, not a fixed time.
- It never resends an HTTP 4xx (a 429 included), a validation refusal, or a failure of its own checks.
- It cuts server error text at `params:` before it logs it. A failed query's 500 message carries its bound parameters,
  and for the session lookup that is the owner's session token.
- The final gate compares the baseline with the end state for every location: live and history counts, grams, old QR links
  and pending copies. It then writes `reconciledAt` into the receipt.
- Packages built before 2026-12-11 carry `"companySlug": "fourcubes"` in `manifest.json`. The runner says it ignores it. Any
  other value is refused.

### Keep `import-receipt.json`

- The receipt is the only record of the baseline. Do not move, edit or delete it.
- To resume after a timeout, a lost response or a stopped run, rerun the **identical** command. Landed chunks come back as
  replayed and write nothing.
- If the receipt is lost after any chunk landed, the runner refuses: the target is not empty. Do not work around this. Check
  `legacy.reconcile` against `reconciliation.json` by hand and decide with the owner.
- A package built from a later dump has a new package ID and new request IDs. It is a new migration, not a top-up.

### If a prod batch runs too long

Each live or history chunk is one D1 batch. If a chunk fails on a time limit, the whole chunk rolls back. Earlier chunks stay.

1. The runner already resends a chunk after a transient failure, up to 5 attempts. Each wait is at least 3 x the
   failed attempt's time, so the total time depends on how slow the attempts were. If it stopped with
   `failed 5 times`, wait a few minutes and rerun the identical command once.
2. If the same chunk stops again, stop. A smaller chunk size cannot resume this import. The runner refuses a package whose
   chunk size differs from the receipt, and the server refuses rows whose old FCMS IDs already landed.
3. Decide with the owner. Then restore the bookmark from step 7: `cf d1 time-travel restore "$PROD_D1" --bookmark <bookmark>`.
   This resets every tenant. It returns an undo bookmark; write it down.
4. Leave the old package folder and its receipt where they are. Do not use them again. Rebuild from the same `source/`
   with a smaller chunk size, into a new folder:

   ```bash
   bun packages/server/scripts/fcms-cutover-package.ts --input "$S/package/source" --output "$S/package-250" --chunk-size 250
   ```

   The chunk size is a whole number from 100 to 2000. The default is 500. The package ID stays the same. The size becomes
   part of every request ID, so the new chunks can never be mistaken for the old ones.
5. The restore also removed sessions made after the bookmark. If the runner says the session is refused, sign in again and
   `read -rs OWNER_COOKIE` the new cookie (do not export it). Check that the target is empty again ("Before the freeze" step 2). Run the preflight on the new
   folder. It must print `verified (chunk size 250)`, or the size you chose. Take a new bookmark. Run the import on the
   new folder.

If you expect slow batches, pick the smaller size before the first write and use it for the whole import.

### Pacing and the 2026-12-12 overload

What happened in the Demo import on 2026-12-12, from 04:07 to 04:23 UTC (`.unslop-build/cutover/13-d1-overload-cause.md`):

- Each 2,000-row history chunk was one D1 batch: about 880 statements and about 54,000 b-tree writes. On prod one chunk
  held the database for 4 to 8 s, about 25 s per chunk end to end with the restarts.
- The runner sent the next chunk 75 to 130 ms after the last one returned.
- D1 then answered `[7429] D1 DB is overloaded`, or failed the session read, for about 5 to 9 s. It did this for every
  tenant: other plants' polls, manifests and label lists got HTTP 500s in that window.
- The runner stopped on the first error. The operator's manual restarts were the only pause.

The review called this mechanism plausible but unproven: the Worker does not log D1's own message. The runner is now
defensive on both sides:

- **Smaller chunks.** New packages default to 500 rows. That should be about 1.3 to 2.5 s per chunk on prod. The figure is
  extrapolated from local timings and has not been measured on prod.
- **A gap.** The runner waits max(10 s, 3 x the last chunk) before each chunk, so any 10 s window holds at most one short
  batch.
- **Retry.** On a transient failure the runner resends the same chunk after 15, 30, 60 and 120 s, or 3 x the failed
  attempt's time when that is longer. A resend is safe because
  the replay is keyed by `clientRequestId`.

Old receipts and packages stay valid:

- Every manifest names its own chunk size, and the runner uses that size. A package or receipt with no size counts as
  2,000.
- A 2,000-row package keeps its original request IDs.
- To resume a started 2,000-row import, use its own package. A package rebuilt from the same `source/` with
  `--chunk-size 2000` also works. It has the same package ID, the same request IDs and the same import files, so it
  passes the receipt check. Its README and `generatedAt` may differ.
- A rebuilt package has no `import-receipt.json`. Against a target that already holds bundles, the runner treats it as a
  first run and refuses. So build it into a new folder, and copy (do not move) the original `import-receipt.json` into
  that folder before you run `--write`. Keep the original receipt where it is. From then on, resume only from the new
  folder.

Watch the first few chunks of a prod run. If `Resending` lines appear often, stop the run with Ctrl-C. Ctrl-C stops only the
client: a chunk already sent can still finish on the server, and the receipt does not show it. Wait at least 2 minutes, then
count the plant's bundles twice, a minute apart (read-only). Only when the two counts match has the write settled: then rerun,
restore a bookmark or start a smaller import. If they differ, wait and count again. After that a rerun gets `replayed` if the chunk landed, or sends it again if it did not. Then decide with the owner on a smaller size or a quieter
hour.

## Post-cutover proof

1. Scan one old CUID QR and type its printed plant serial. Both must open the same bundle.
2. Print the label of one imported live bundle from the target. This proves the printer profile and template.
3. Count one yard and compare it with Y1–Y6 and unknown-location stock. Move unknown stock only when its real yard is known.
4. Dispatch one small imported live bundle. Imported stock has no sales order, so use the office **allow unassigned** add path
   (it needs `order.manage`). Reserve and complete it. Its opening and dispatch ledger rows must net to zero. The old QR must
   still resolve.
5. Pack one new bundle from an imported section without a pending copy. It must get the next plant number after the imported
   ones, and no old QR link. Dispatch it through the normal flow when ready.
6. Check that sold history is not available stock and is not on any packing list.
7. `legacy.reconcile` describes stock on hand only right after the import. A dispatched bundle keeps its yard in that view.
8. Keep FCMS read-only for the parallel run. Turn modules on one at a time as their masters are adopted. Imported bundles stay
   dispatchable without die copies, casts, orders, customers, purchases or invoices.
9. After the parallel run, the owner decides whether to suspend Fourcubes Industries LLP or remove floor users from it. Old QRs
   do not resolve there, and users who switch into it could pack into the wrong tenant.

## First-month catalogue healing

Daily operations do not wait for this cleanup. Old stock keeps its old QR path; new stock uses ORRN numbering and packing.

1. Open the pending-copy queue. Start with sections used by current stock and new packing, not alphabetical completeness.
2. Compare the section with the brochure page in its notes. Correct the band, thickness, dimensions, and other catalogue fields.
   Provisional bands must be replaced. Duplicate brochure gauges remain listed until the physical variant is identified.
3. On the physical copy, enter its measured kg/12ft and cavity count. Supplier and rack may remain empty until known.
4. Propose its tier through the normal approval flow. Do not infer tier from the section number or brochure order.
5. A manager calls `dieInstance.releasePending` with a review note. Release requires an active section, measured weight, cavity
   count, approved tier, and pending status. Only then does the copy become available for production selection.
6. Repeat in small batches until every section has a verified band and every real copy has its own reviewed card. Add extra real
   copies when the physical count is known; the single FCMS-seeded copy is a starting record, not a claim about physical count.

## Old sales: buyer, day and invoice

Two jobs fill in what the sold-history import left out. `packages/server/scripts/old-sales-import.ts` does both, one at a time.
It only counts unless the command says `--write --expect N`, where N is the number the dry run printed. If the count is
different by then, it stops before the first write. Both jobs can be started again after a stop. The reports hold customer
names: `--report` must be a folder outside every git repository.

1. **Check the sheet alone.** This needs no server and no sign-in.

   ```bash
   bun packages/server/scripts/old-sales-import.ts --read-only --xlsx "$SHEET" --report "$REPORT"
   ```

   Read `sheet-problems.csv` (rows left out and why) and `spellings.csv` (spellings treated as one name, and pairs that look
   alike and were NOT merged). A person who knows the customers decides on the pairs. Write the decisions in a JSON file for
   `--names`: `{"same": {"Spelling in the sheet": "Name it stands for"}, "notSales": ["Text that is not a customer"]}`. The bundle
   page always shows the sheet's own spelling. The confirmed name is used only to find a live customer.
2. **Bundles the catch-up voided.** Run this before the sheet, so that these bundles get their buyer too. Read the owner's
   cookie with `read -rs OWNER_COOKIE` (see "Before the freeze", step 3) and pass it to this one command only.

   ```bash
   ORRN_SESSION_COOKIE="$OWNER_COOKIE" bun packages/server/scripts/old-sales-import.ts --url https://api.orrn.in/trpc \
     --company "$COMPANY_ID" --company-slug "$SLUG" --report "$REPORT" --catch-up
   ```

   `catch-up.csv` lists them. There is no undo: check the count and kg first, then run it again with `--write --expect N`.
3. **The sheet.** The same command with `--xlsx "$SHEET"` (and `--names FILE`) in place of `--catch-up`. `rows.csv` says what
   happens to each row: to add, already there, not matched, or sold in the sheet but still in stock in orrn. The sheet never
   moves a bundle. For one that is still in stock, first check whether it is in the yard. If it is not, an owner or admin
   opens it in orrn and uses "Mark as sold before orrn".
4. Run step 3 once more without `--write`. Every written row must read "already there".

## Rollback and retention

- **Before the import:** the FCMS dump and the Time Travel bookmark from freeze step 7 are the rollback points. Keep the dump
  off the plant host, access-controlled and checksum-verified. The package holds plant data. Never commit or publish it.
- **During the import:** keep `import-receipt.json`. Landed chunks are audited and replay safely. No runner path deletes or
  rewrites bundles.
- **After the import:** prefer a roll-forward fix. A Time Travel restore resets every tenant and discards all later work in
  them, so it needs an explicit owner decision. Deleting only the imported rows is destructive. It must account for the
  append-only ledger and later dispatches, and it is not automated.
- **The cheaper way out, owner decision:** the target was empty before the import. If the import goes wrong, you can suspend
  the target and import into a new tenant. Nothing is deleted and no other tenant changes. The new tenant needs its own print
  node.
- **Backups:** the daily R2 export does not cover the target today, and every Industries LLP export since 2026-11-20 is stuck
  in `running`. After the import the target is as large as Industries LLP, so expect its export to fail the same way. A
  `wrangler d1 export` blocks every other database request while it runs. It took about 13 s at today's size and grows with
  the import.
- FCMS remains the historical source of truth until its read-only retention ends. The raw dump keeps fields that have no ORRN
  target, such as cast IDs and sold references.
