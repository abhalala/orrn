import { sql } from "drizzle-orm";
import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

import { user } from "./auth";
import { die } from "./catalog";
import { customer } from "./customers";
import { company } from "./tenant";

const nowMs = sql`(cast(unixepoch('subsecond') * 1000 as integer))`;

/**
 * Die room (spec P4/P18, digest §3.3 and Stage 19).
 *
 * The existing `die` table is the SECTION catalogue (12170 Domal, with its weight band per
 * 12 ft). A section has several physical die copies, the "obliques" (12170-1, 12170-2, ...).
 * Each copy wears differently, so its kg/12ft drifts and the die room re-ranks the copies into
 * tiers. Bundles and press runs reference the copy (`bundle.die_instance_id`, nullable for
 * legacy stock).
 */

/**
 * in_use = issued to a press line (`die_issue`, die room only); available = in the rack;
 * at_nitriding = out for treatment; at_maker = with the die maker (`die_maker_job`); retired.
 * pending = imported placeholder awaiting catalogue/physical review; no production transition is allowed.
 * `in_use` and `at_maker` are written only by issue and maker jobs (rules in `@orrn/domain` dieRoom).
 * on_trial (Wave 2, FP-DR-17) = new or back from the maker, not yet passed a die trial; set by maker
 * receive and copy create while `company.settings.dieRoom.newCopyOnTrial` is on (default on). Only a
 * trial pass (or manager + reason) makes it available; production issue refuses it.
 * returned_to_party = a party's die handed back to it (`die_party_return`); it is not in the plant.
 */
export const dieInstanceStatuses = ["in_use", "available", "at_nitriding", "at_maker", "retired", "on_trial", "pending", "returned_to_party"] as const;
export type DieInstanceStatus = (typeof dieInstanceStatuses)[number];

export const dieInstance = sqliteTable(
  "die_instance",
  {
    id: text("id").primaryKey(),
    companyId: text("company_id")
      .notNull()
      .references(() => company.id, { onDelete: "cascade" }),
    serverSeq: integer("server_seq").notNull().default(0),
    /** The section (die catalogue row). Same company is enforced in code, not by the FK. */
    sectionId: text("section_id")
      .notNull()
      .references(() => die.id),
    /** 1, 2, 3 ... per section, allocated at write time and never reused (retired copies keep theirs). */
    seqNo: integer("seq_no").notNull(),
    /** Oblique code `{sectionCode}-{seqNo}` (12170-1): permanent identity, what the floor says and scans. */
    code: text("code").notNull(),
    supplier: text("supplier"),
    /** Trial kg/12ft in thousandths of a kg (equal to grams per 12 ft, the unit of the section band). */
    trialKgPer12ftMilli: integer("trial_kg_per_12ft_milli"),
    /** Surface hardness after the last treatment (HV). */
    hardness: integer("hardness"),
    /** Planned life as total weight extruded, in grams. */
    lifeG: integer("life_g"),
    /** "FTR" from the paper die card; its meaning is not confirmed, so it is kept as written. */
    ftr: text("ftr"),
    status: text("status", { enum: dieInstanceStatuses }).notNull().default("available"),
    /**
     * Tier among the copies of this section: 1 = best (closest to the design weight). Mutable, but
     * only through `die_tier_change` (die room proposes, manager approves). NULL = not ranked yet.
     * Several copies may share a tier.
     */
    tierRank: integer("tier_rank"),
    tierSince: integer("tier_since", { mode: "timestamp_ms" }),
    notes: text("notes"),
    // Die card (FP-DR-07/12). `band_id` null = the section's primary band. `owner_customer_id` null
    // inherits the section owner; a copy cannot opt out to plant-owned while the section is owned (C2).
    // `cavity_count` null inherits the section. No corrector / extrusion ratio (ledger D6).
    bandId: text("band_id").references(() => dieBand.id),
    ownerCustomerId: text("owner_customer_id").references(() => customer.id),
    cavityCount: integer("cavity_count"),
    bolster: text("bolster"),
    backerNo: text("backer_no"),
    subBolster: text("sub_bolster"),
    /** Rack slot, not a stock location. */
    rackNo: text("rack_no"),
    receivedAt: integer("received_at", { mode: "timestamp_ms" }),
    /** The die maker (does not replace the free-text `supplier`). */
    dieMakerId: text("die_maker_id").references(() => dieMaker.id),
    /** The maker's own die number and project / job number (backlog 21), free text ≤ 40. */
    makerDieNo: text("maker_die_no"),
    makerProjectNo: text("maker_project_no"),
    /** Die size, diameter by thickness (`plant_master` kind `die_size`; validated in code). Null = not recorded. */
    dieSizeId: text("die_size_id"),
    /** Whether the die has a separate die plate. Null = not recorded. The plate holds no stock of its own. */
    diePlate: integer("die_plate", { mode: "boolean" }),
    /** A customer's die whose owner's name is still to fill in (see `die.owner_unknown`). */
    ownerUnknown: integer("owner_unknown", { mode: "boolean" }).default(false).notNull(),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).default(nowMs).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .default(nowMs)
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    uniqueIndex("die_instance_section_seq_unique").on(table.companyId, table.sectionId, table.seqNo),
    index("die_instance_company_code_idx").on(table.companyId, table.code),
    // A new die number is compared with the ones in use in any case (`lib/dieNaming.ts`).
    index("die_instance_company_code_norm_idx").on(table.companyId, sql`upper(trim(${table.code}))`),
    index("die_instance_company_status_idx").on(table.companyId, table.status),
    index("die_instance_company_server_seq_idx").on(table.companyId, table.serverSeq),
    index("die_instance_company_section_idx").on(table.companyId, table.sectionId, table.status),
    index("die_instance_company_owner_idx").on(table.companyId, table.ownerCustomerId),
    // "Which dies use bolster 3": the number typed or picked on the card, compared without case or outer spaces.
    index("die_instance_company_bolster_idx")
      .on(table.companyId, sql`lower(trim(${table.bolster}))`)
      .where(sql`${table.bolster} is not null`),
  ],
);

/**
 * A party's die handed back to it, and the day it came in again (`die_party_return`). One open row
 * (`back_at` null) per copy; the copy is `returned_to_party` while it is open. `from_status` is where
 * the copy was, so it comes back as it went. Rows are never deleted: they are the in and out history.
 */
export const diePartyReturn = sqliteTable(
  "die_party_return",
  {
    id: text("id").primaryKey(),
    companyId: text("company_id")
      .notNull()
      .references(() => company.id, { onDelete: "cascade" }),
    serverSeq: integer("server_seq").notNull().default(0),
    dieInstanceId: text("die_instance_id")
      .notNull()
      .references(() => dieInstance.id),
    /** The party it went to: the die's owner, or the one picked when no owner is on record. */
    customerId: text("customer_id")
      .notNull()
      .references(() => customer.id),
    returnedAt: integer("returned_at", { mode: "timestamp_ms" }).notNull(),
    fromStatus: text("from_status", { enum: dieInstanceStatuses }).notNull(),
    note: text("note"),
    backAt: integer("back_at", { mode: "timestamp_ms" }),
    backNote: text("back_note"),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    backBy: text("back_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).default(nowMs).notNull(),
  },
  (table) => [
    uniqueIndex("die_party_return_open_unique")
      .on(table.dieInstanceId)
      .where(sql`${table.backAt} is null`),
    index("die_party_return_company_instance_idx").on(table.companyId, table.dieInstanceId, table.returnedAt),
    index("die_party_return_company_server_seq_idx").on(table.companyId, table.serverSeq),
  ],
);
export type DiePartyReturnRow = typeof diePartyReturn.$inferSelect;

/**
 * Dated tier history. `initial` rows are written when a copy is created with a tier; every later
 * change starts `pending` with an approval (kind die_rerank, subject = this row's id) and becomes
 * `applied` (the instance's rank changes in the same batch as the approval) or `rejected`.
 */
export const dieTierChangeStatuses = ["pending", "applied", "rejected"] as const;
export type DieTierChangeStatus = (typeof dieTierChangeStatuses)[number];

export const dieTierChange = sqliteTable(
  "die_tier_change",
  {
    id: text("id").primaryKey(),
    companyId: text("company_id")
      .notNull()
      .references(() => company.id, { onDelete: "cascade" }),
    serverSeq: integer("server_seq").notNull().default(0),
    dieInstanceId: text("die_instance_id")
      .notNull()
      .references(() => dieInstance.id),
    fromRank: integer("from_rank"),
    toRank: integer("to_rank").notNull(),
    /** Band lift (FP-DR-10): both null = rank only. `to_band_id` null on a lift = back to the primary band. */
    fromBandId: text("from_band_id").references(() => dieBand.id),
    toBandId: text("to_band_id").references(() => dieBand.id),
    /** True when this proposal moves the band (a lift back to primary has `to_band_id` null). */
    isLift: integer("is_lift", { mode: "boolean" }).notNull().default(false),
    reason: text("reason"),
    status: text("status", { enum: dieTierChangeStatuses }).notNull().default("pending"),
    /** The approval that decided it; NULL for `initial` rows. */
    approvalId: text("approval_id"),
    /** When the rank took effect (applied rows only). */
    effectiveAt: integer("effective_at", { mode: "timestamp_ms" }),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).default(nowMs).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .default(nowMs)
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    index("die_tier_change_instance_idx").on(table.companyId, table.dieInstanceId, table.createdAt),
    index("die_tier_change_company_server_seq_idx").on(table.companyId, table.serverSeq),
    // One open proposal per copy.
    uniqueIndex("die_tier_change_pending_unique")
      .on(table.dieInstanceId)
      .where(sql`${table.status} = 'pending'`),
  ],
);

/**
 * kg/12ft reading of a copy (press, supervisor or die room): the tier evidence. `last` is the
 * copy's previous reading, captured at write time.
 */
export const dieWeightReading = sqliteTable(
  "die_weight_reading",
  {
    id: text("id").primaryKey(),
    companyId: text("company_id")
      .notNull()
      .references(() => company.id, { onDelete: "cascade" }),
    serverSeq: integer("server_seq").notNull().default(0),
    dieInstanceId: text("die_instance_id")
      .notNull()
      .references(() => dieInstance.id),
    /** The press run it was taken in. The press run table arrives later; checked in code then. */
    pressRunId: text("press_run_id"),
    /** Current kg/12ft in thousandths of a kg. */
    kgPer12ftMilli: integer("kg_per_12ft_milli").notNull(),
    /** The previous reading of this copy (NULL for the first). */
    lastKgPer12ftMilli: integer("last_kg_per_12ft_milli"),
    readAt: integer("read_at", { mode: "timestamp_ms" }).notNull(),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).default(nowMs).notNull(),
  },
  (table) => [
    index("die_weight_reading_instance_idx").on(table.companyId, table.dieInstanceId, table.readAt),
    index("die_weight_reading_company_server_seq_idx").on(table.companyId, table.serverSeq),
  ],
);

/**
 * One nitriding treatment. Chemicals are recorded as open / used / close grams (close = open -
 * used); when the central store lands the same quantities become store issues and
 * `store_txn_id` links them.
 */
export const nitridingLog = sqliteTable(
  "nitriding_log",
  {
    id: text("id").primaryKey(),
    companyId: text("company_id")
      .notNull()
      .references(() => company.id, { onDelete: "cascade" }),
    serverSeq: integer("server_seq").notNull().default(0),
    dieInstanceId: text("die_instance_id")
      .notNull()
      .references(() => dieInstance.id),
    nitridedAt: integer("nitrided_at", { mode: "timestamp_ms" }).notNull(),
    /** Hardness measured after the treatment (HV). */
    hardness: integer("hardness"),
    cr4OpenG: integer("cr4_open_g"),
    cr4UsedG: integer("cr4_used_g"),
    cr4CloseG: integer("cr4_close_g"),
    cr2OpenG: integer("cr2_open_g"),
    cr2UsedG: integer("cr2_used_g"),
    cr2CloseG: integer("cr2_close_g"),
    k2sOpenG: integer("k2s_open_g"),
    k2sUsedG: integer("k2s_used_g"),
    k2sCloseG: integer("k2s_close_g"),
    causticOpenG: integer("caustic_open_g"),
    causticUsedG: integer("caustic_used_g"),
    causticCloseG: integer("caustic_close_g"),
    /** Store issue that consumed these chemicals (PL-7); no table yet, so no foreign key. */
    storeTxnId: text("store_txn_id"),
    notes: text("notes"),
    signedBy: text("signed_by").references(() => user.id, { onDelete: "set null" }),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).default(nowMs).notNull(),
  },
  (table) => [
    index("nitriding_log_instance_idx").on(table.companyId, table.dieInstanceId, table.nitridedAt),
    index("nitriding_log_company_server_seq_idx").on(table.companyId, table.serverSeq),
  ],
);

/**
 * A commercial band under a section besides the primary band (`die.weight_min_g/max_g`, which is
 * never copied here). Grams per 12 ft. Retiring sets `active` false; rows are never deleted.
 * Duplicate guard (FP-DR-02): one active band per (section, wall, min, max); the primary band takes
 * part in that check in code.
 */
export const dieBand = sqliteTable(
  "die_band",
  {
    id: text("id").primaryKey(),
    companyId: text("company_id")
      .notNull()
      .references(() => company.id, { onDelete: "cascade" }),
    serverSeq: integer("server_seq").notNull().default(0),
    sectionId: text("section_id")
      .notNull()
      .references(() => die.id),
    /** Wall in tenths of a mm, rounded (0 = the brochure prints no wall). Part of the duplicate guard. */
    wallTenthMm: integer("wall_tenth_mm").notNull(),
    /** The exact wall in hundredths (0.65 mm = 65). Null on older rows: the wall is `wall_tenth_mm` x 10. */
    wallHundredthMm: integer("wall_hundredth_mm"),
    weightMinG: integer("weight_min_g").notNull(),
    weightMaxG: integer("weight_max_g").notNull(),
    /** Display only (`6.2-6.6`), max 40. Not identity. */
    label: text("label"),
    active: integer("active", { mode: "boolean" }).notNull().default(true),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).default(nowMs).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .default(nowMs)
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    uniqueIndex("die_band_active_unique")
      .on(table.companyId, table.sectionId, table.wallTenthMm, table.weightMinG, table.weightMaxG)
      .where(sql`${table.active} = 1`),
    index("die_band_company_section_idx").on(table.companyId, table.sectionId),
    index("die_band_company_server_seq_idx").on(table.companyId, table.serverSeq),
  ],
);

export const dieFileKinds = ["image", "pdf", "cdr", "dwg"] as const;
export type DieFileKind = (typeof dieFileKinds)[number];

/**
 * A die file in R2 (`{companyId}/dies/{sectionId}/{fileId}`), never bytes in D1. At most one
 * `press_drawing` PDF per section; its key is copied to `die.drawing_key` in the same batch.
 */
export const dieFile = sqliteTable(
  "die_file",
  {
    id: text("id").primaryKey(),
    companyId: text("company_id")
      .notNull()
      .references(() => company.id, { onDelete: "cascade" }),
    serverSeq: integer("server_seq").notNull().default(0),
    sectionId: text("section_id")
      .notNull()
      .references(() => die.id),
    /** Set for a photo or correction drawing of one copy. */
    dieInstanceId: text("die_instance_id").references(() => dieInstance.id),
    kind: text("kind", { enum: dieFileKinds }).notNull(),
    r2Key: text("r2_key").notNull(),
    filename: text("filename").notNull(),
    bytes: integer("bytes").notNull(),
    pressDrawing: integer("press_drawing", { mode: "boolean" }).notNull().default(false),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).default(nowMs).notNull(),
  },
  (table) => [
    index("die_file_company_section_idx").on(table.companyId, table.sectionId),
    index("die_file_company_instance_idx").on(table.companyId, table.dieInstanceId),
    uniqueIndex("die_file_press_drawing_unique")
      .on(table.companyId, table.sectionId)
      .where(sql`${table.pressDrawing} = 1`),
  ],
);

/**
 * A share link for ONE section (FP-DR-20): a read-only, expiring, revocable page for a party. Only a
 * SHA-256 of the token is stored (`token_hash`); the token itself is shown once, at create. `party`
 * is the customer the link is for: the page shows the owner only when the section's owner is that
 * party. `view_count` / `last_viewed_at` are the only writes a public view makes.
 */
export const dieShare = sqliteTable(
  "die_share",
  {
    id: text("id").primaryKey(),
    companyId: text("company_id")
      .notNull()
      .references(() => company.id, { onDelete: "cascade" }),
    sectionId: text("section_id")
      .notNull()
      .references(() => die.id),
    customerId: text("customer_id").references(() => customer.id),
    tokenHash: text("token_hash").notNull().unique(),
    note: text("note"),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    revokedAt: integer("revoked_at", { mode: "timestamp_ms" }),
    revokedBy: text("revoked_by").references(() => user.id, { onDelete: "set null" }),
    viewCount: integer("view_count").notNull().default(0),
    lastViewedAt: integer("last_viewed_at", { mode: "timestamp_ms" }),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).default(nowMs).notNull(),
  },
  (table) => [index("die_share_company_section_idx").on(table.companyId, table.sectionId, table.createdAt)],
);

export const dieMakerStatuses = ["active", "archived"] as const;

/** Die maker master (not `vendor`). `name_key` = lower-case letters and digits, unique among live rows. */
export const dieMaker = sqliteTable(
  "die_maker",
  {
    id: text("id").primaryKey(),
    companyId: text("company_id")
      .notNull()
      .references(() => company.id, { onDelete: "cascade" }),
    serverSeq: integer("server_seq").notNull().default(0),
    name: text("name").notNull(),
    nameKey: text("name_key").notNull(),
    phone: text("phone"),
    city: text("city"),
    notes: text("notes"),
    status: text("status", { enum: dieMakerStatuses }).notNull().default("active"),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).default(nowMs).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .default(nowMs)
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [
    uniqueIndex("die_maker_company_name_key_unique")
      .on(table.companyId, table.nameKey)
      .where(sql`${table.status} = 'active'`),
    index("die_maker_company_server_seq_idx").on(table.companyId, table.serverSeq),
  ],
);

export const dieMakerJobPurposes = ["trial", "correction", "repair"] as const;
export const dieMakerJobStatuses = ["sent", "received", "cancelled"] as const;
export type DieMakerJobStatus = (typeof dieMakerJobStatuses)[number];

/** A copy sent to the maker: `DM-{seq}` per FY (`doc_series` type `die_maker_job`). One open job per copy. */
export const dieMakerJob = sqliteTable(
  "die_maker_job",
  {
    id: text("id").primaryKey(),
    companyId: text("company_id")
      .notNull()
      .references(() => company.id, { onDelete: "cascade" }),
    serverSeq: integer("server_seq").notNull().default(0),
    number: text("number").notNull(),
    period: text("period").notNull(),
    dieInstanceId: text("die_instance_id")
      .notNull()
      .references(() => dieInstance.id),
    dieMakerId: text("die_maker_id")
      .notNull()
      .references(() => dieMaker.id),
    purpose: text("purpose", { enum: dieMakerJobPurposes }).notNull(),
    status: text("status", { enum: dieMakerJobStatuses }).notNull().default("sent"),
    sentAt: integer("sent_at", { mode: "timestamp_ms" }).notNull(),
    receivedAt: integer("received_at", { mode: "timestamp_ms" }),
    note: text("note"),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    receivedBy: text("received_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).default(nowMs).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .default(nowMs)
      .$onUpdate(() => new Date())
      .notNull(),
    /**
     * The copy's status when it was sent (`available` or `on_trial`; '' on rows older than migration
     * 0029, read as `available`). A cancelled job puts the copy back as it went (FP-DR-17).
     */
    fromStatus: text("from_status").notNull().default(""),
  },
  (table) => [
    uniqueIndex("die_maker_job_company_number_unique").on(table.companyId, table.period, table.number),
    uniqueIndex("die_maker_job_open_unique")
      .on(table.dieInstanceId)
      .where(sql`${table.status} = 'sent'`),
    index("die_maker_job_company_instance_idx").on(table.companyId, table.dieInstanceId),
    index("die_maker_job_company_server_seq_idx").on(table.companyId, table.serverSeq),
  ],
);

export type DieBandRow = typeof dieBand.$inferSelect;
export type DieFileRow = typeof dieFile.$inferSelect;
export type DieMakerRow = typeof dieMaker.$inferSelect;
export type DieMakerJobRow = typeof dieMakerJob.$inferSelect;

/**
 * FP-DR-18 die work log (W4-NEXTROWS, migration 0035_next_rows): in-house work on a copy besides nitriding and
 * maker trips: polish, correct, inspect, clean, other. The kind is a `reason_code` of kind
 * `die_work` (an editable list under Masters; `kind_code` keeps the code as it was). `worked_at` is
 * the day the work was done (paper is often filled later), `hardness` an optional HV after it.
 * `set_on_trial`: a correction that sent the copy back on trial (`available -> on_trial`). Append
 * only; no stock movement.
 */
export const dieWork = sqliteTable(
  "die_work",
  {
    id: text("id").primaryKey(),
    companyId: text("company_id")
      .notNull()
      .references(() => company.id, { onDelete: "cascade" }),
    serverSeq: integer("server_seq").notNull().default(0),
    dieInstanceId: text("die_instance_id")
      .notNull()
      .references(() => dieInstance.id),
    /** `reason_code.id` (kind `die_work`); validated in code. */
    reasonCodeId: text("reason_code_id").notNull(),
    /** The code at write time (`polish`, `correct`, ...). */
    kindCode: text("kind_code").notNull(),
    workedAt: integer("worked_at", { mode: "timestamp_ms" }).notNull(),
    note: text("note"),
    /** Surface hardness after the work (HV), when measured. */
    hardness: integer("hardness"),
    setOnTrial: integer("set_on_trial", { mode: "boolean" }).notNull().default(sql`0`),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).default(nowMs).notNull(),
  },
  (table) => [
    index("die_work_instance_idx").on(table.companyId, table.dieInstanceId, table.workedAt),
    index("die_work_company_server_seq_idx").on(table.companyId, table.serverSeq),
  ],
);

export type DieWorkRow = typeof dieWork.$inferSelect;
