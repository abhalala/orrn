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
- Plant document-series floors advance beyond imported full and month-only numbers. New packing therefore cannot reuse an old
  plant serial. Old CUIDs still resolve after a live bundle is dispatched.
- Unrelated modules do not need to be enabled. Standard locations are prepared because stock and dispatch need them; no foundry,
  press, store, purchase, order, or invoicing history is fabricated.

## Package contents

- `source/fcms_db-*.dump`: consistent PostgreSQL custom-format backup, plus its `pg_restore --list` output.
- `source/{variants,live,sold}.json`: ordered raw rows exported from the restored dump, not from a later live query.
- `source/catalogue.json` and `source/FOURCUBES MASTER BROCHURE.pdf`: printed catalogue rows with page evidence and the original scan.
- `imports/dies-0001.json`: `die.processImport` input.
- `imports/copies-0001.json`: one pending physical copy per section, with band-provenance notes.
- `imports/live-*.json` and `imports/history-*.json`: at most 2,000 rows per request, with deterministic content-derived request IDs.
- `manifest.json`: source counts, ready counts and weights, review counts, and ordered import steps.
- `reconciliation.json`: expected live/history count and gram deltas by location.
- `exceptions.json`: every excluded row and its reason. The raw row is preserved. Exclusions are never silent.
- `checksums.sha256`: every packaged file, including the raw dump and source JSON.
- `README.md`: package-specific counts and the resume command.
- `import-receipt.json`: created only by the runner; baseline reconciliation and each confirmed response. Not part of the source checksums.

## Build from a fresh FCMS snapshot

Use PostgreSQL 14 tools for the production restore path. Keep credentials in the environment; do not write them into this package.
The package builder deliberately reads a restored dump so the backup and converted rows have one consistent cutover point.

```bash
pg_dump "$FCMS_DATABASE_URL" -Fc --no-owner --no-acl -f work/fcms_db.dump
pg_restore --list work/fcms_db.dump > work/fcms_db.list

# Restore into an isolated database first. Never restore over FCMS production.
createdb -U postgres fcms_cutover
pg_restore --exit-on-error --no-owner --no-acl -U postgres -d fcms_cutover work/fcms_db.dump

psql "$FCMS_CUTOVER_DATABASE_URL" -X -qAt -c \
  'SELECT coalesce(json_agg(t), '"'"'[]'"'"'::json) FROM (SELECT * FROM "Variant" ORDER BY s_no) t' \
  > work/variants.json
psql "$FCMS_CUTOVER_DATABASE_URL" -X -qAt -c \
  'SELECT coalesce(json_agg(t), '"'"'[]'"'"'::json) FROM (SELECT * FROM "Bundle" ORDER BY uid) t' \
  > work/live.json
psql "$FCMS_CUTOVER_DATABASE_URL" -X -qAt -c \
  'SELECT coalesce(json_agg(t), '"'"'[]'"'"'::json) FROM (SELECT * FROM "soldBundle" ORDER BY uid) t' \
  > work/sold.json

bun packages/server/scripts/fcms-cutover-package.ts --input work --output fourcubes-cutover
```

Review `manifest.json` and every exception. The package names no tenant: the target is chosen at import time with both
`--company` (company ID) and `--company-slug` (that company's slug). Run the no-write preflight (`--check-only` still requires
the package, URL, company ID and company slug, but needs no session cookie and authenticates nothing):

```bash
bun packages/server/scripts/fcms-cutover-import.ts \
  --package /secure/path/fourcubes-cutover --url https://api.orrn.in/trpc \
  --company COMPANY_ID --company-slug COMPANY_SLUG --allow-exceptions --check-only
```

`serial_exists_in_live_or_history` means the sold row shares ORRN's unique serial with a live or earlier sold row; the earlier
row wins and the colliding sold row stays only in the source/exception archive. Do not rename either serial to hide the collision.
A provisional band is not an exclusion: its section and one pending copy are imported so the plant can start, but its band must be
corrected during the review month. Brochure rows with unreadable codes or weights are excluded and retain their review notes.

## Import and resume

Before the first write, take the normal production D1 backup and run the platform restore drill (`docs/RESTORE_DRILL.md`). Deploy
the schema migration and legacy router before running the package. During the final cutover, stop FCMS writes and ORRN packing;
do not stop the database, network router, or dispatch-read access. Use an owner session for the real Four Cubes company.

```bash
export ORRN_SESSION_COOKIE='__Host-better-auth.session_token=…'
bun packages/server/scripts/fcms-cutover-import.ts \
  --package /secure/path/fourcubes-cutover \
  --url https://api.orrn.in/trpc \
  --company COMPANY_ID \
  --company-slug COMPANY_SLUG \
  --allow-exceptions   # only after reviewing exceptions.json; omit when there are none
```

The runner checks all checksums before it authenticates. It then calls `auth.me` and refuses to continue unless the session's
active company has exactly the given `--company` ID and `--company-slug` slug; it reads no tenant data and writes nothing before
this check. Packages built before this change carry `"companySlug": "fourcubes"` in `manifest.json`; the runner prints that the
field is ignored and uses only the command-line target. A manifest with any other `companySlug` is refused. Rebuilding a package
from the same `source/` files gives the same package ID and request IDs. It prepares missing standard locations,
validates/imports sections, creates one pending copy per section, imports live rows, then sold history. Each confirmed step updates `import-receipt.json` atomically.
After a timeout or lost response, rerun the identical command: content-derived request IDs make landed chunks replay safely.
A regenerated later snapshot has different request IDs and is a new migration decision, not an incremental sync.

The final gate compares before/after server reconciliation for every expected location, live/history counts, gram totals, CUID map
count, and pending-copy count. A failed gate leaves the receipt without `reconciledAt`; investigate before dispatching new stock.

## Post-cutover proof and operations

1. Scan one old CUID and its printed plant serial; both must resolve to the same section-linked bundle.
2. Reconcile a physical count against Y1–Y6 and unknown-location stock. Move unknown stock only after its real yard is known.
3. Create a normal dispatch with a small known live bundle. Because imported stock has no sales order, use the existing audited
   office **allow unassigned** add path; floor scan rules are unchanged. Reserve it, complete it, and verify its opening plus
   dispatch ledger rows net to zero. The old QR must still resolve. This operational check is separate from package reconciliation.
4. Pack a new bundle from an imported section without selecting a pending copy. It must receive the next ORRN serial and no
   legacy CUID map. Dispatch it through the normal ORRN flow when ready.
5. Confirm sold history does not appear as available stock or as an operational packing list.
6. Keep FCMS read-only during parallel-run comparison. Re-enable modules individually as their masters and workflows are adopted;
   imported legacy bundles need no die-copy, cast, order, customer, purchase, or invoice records to remain dispatchable.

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

## Rollback and retention

- Before import: the FCMS dump and normal ORRN backup are the rollback points. Keep both off the source host, access-controlled,
  and checksum-verified. This package contains plant data; do not commit or publish it.
- During import: stop rerunning and retain `import-receipt.json`. Completed chunks are auditable and replay-safe; no runner path
  deletes or rewrites existing bundles.
- After import: prefer a roll-forward correction. Restoring all ORRN to the pre-import backup also discards later legitimate work
  and requires an explicit downtime decision. Deleting only imported rows is destructive, must account for the append-only ledger
  and later dispatch references, and is intentionally not automated.
- FCMS remains the historical source of truth until its read-only retention period ends. The raw dump preserves fields that have
  no ORRN operational target, including cast IDs and sold references.
