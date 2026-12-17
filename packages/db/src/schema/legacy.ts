import { sql } from "drizzle-orm";
import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

import { user } from "./auth";
import { customer } from "./customers";
import { bundle } from "./inventory";
import { company } from "./tenant";

const nowMs = sql`(cast(unixepoch('subsecond') * 1000 as integer))`;

/**
 * Old FCMS bundle id (25-char cuid printed on pre-cutover QR labels) to the bundle that replaced
 * it (spec P20). Lets the resolver accept old labels until the bundle is sold.
 */
export const legacyBundleMap = sqliteTable(
  "legacy_bundle_map",
  {
    id: text("id").primaryKey(),
    companyId: text("company_id")
      .notNull()
      .references(() => company.id, { onDelete: "cascade" }),
    serverSeq: integer("server_seq").notNull().default(0),
    legacyId: text("legacy_id").notNull(),
    bundleId: text("bundle_id")
      .notNull()
      .references(() => bundle.id, { onDelete: "cascade" }),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).default(nowMs).notNull(),
  },
  (table) => [
    uniqueIndex("legacy_bundle_map_company_legacy_unique").on(table.companyId, table.legacyId),
    index("legacy_bundle_map_company_bundle_idx").on(table.companyId, table.bundleId),
  ],
);

/** Where an old sale's facts came from: the plant's own sheet, or typed by a person on the bundle. */
export const legacySaleSources = ["sheet", "manual"] as const;
export type LegacySaleSource = (typeof legacySaleSources)[number];

/**
 * What the old books say about a bundle sold before orrn (migration 0072): when, to whom, on which
 * invoice. The text is kept as the book has it. `customer_id` is set only when the name is certain
 * (it reads the same as exactly one live customer, or a person confirmed the merge), never guessed.
 * Every fact may be missing: a null `sold_on` means the book gives no usable date, and the screens
 * say so instead of showing another date.
 */
export const legacySale = sqliteTable(
  "legacy_sale",
  {
    id: text("id").primaryKey(),
    companyId: text("company_id")
      .notNull()
      .references(() => company.id, { onDelete: "cascade" }),
    serverSeq: integer("server_seq").notNull().default(0),
    bundleId: text("bundle_id")
      .notNull()
      .references(() => bundle.id, { onDelete: "cascade" }),
    /** Plant calendar day, YYYY-MM-DD. */
    soldOn: text("sold_on"),
    customerText: text("customer_text"),
    invoiceText: text("invoice_text"),
    customerId: text("customer_id").references(() => customer.id, { onDelete: "set null" }),
    source: text("source", { enum: legacySaleSources }).notNull(),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).default(nowMs).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).default(nowMs).$onUpdate(() => new Date()).notNull(),
  },
  (table) => [uniqueIndex("legacy_sale_company_bundle_unique").on(table.companyId, table.bundleId)],
);
