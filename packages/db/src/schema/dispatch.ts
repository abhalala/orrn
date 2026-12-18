import { sql } from "drizzle-orm";
import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

import { user } from "./auth";
import { customer } from "./customers";
import { bundle } from "./inventory";
import { company } from "./tenant";

const nowMs = sql`(cast(unixepoch('subsecond') * 1000 as integer))`;

export const dispatchStatuses = ["draft", "reserved", "completed", "cancelled"] as const;

/** Transporter master (FP-PK-11). A vehicle is not a master: number and capacity live on the dispatch. */
export const transporter = sqliteTable(
  "transporter",
  {
    id: text("id").primaryKey(),
    companyId: text("company_id")
      .notNull()
      .references(() => company.id, { onDelete: "cascade" }),
    serverSeq: integer("server_seq").notNull().default(0),
    name: text("name").notNull(),
    phone: text("phone"),
    active: integer("active", { mode: "boolean" }).notNull().default(true),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).default(nowMs).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).default(nowMs).$onUpdate(() => new Date()).notNull(),
  },
  (table) => [
    index("transporter_company_name_idx").on(table.companyId, table.name),
    index("transporter_company_server_seq_idx").on(table.companyId, table.serverSeq),
  ],
);

export const dispatch = sqliteTable(
  "dispatch",
  {
    id: text("id").primaryKey(),
    companyId: text("company_id")
      .notNull()
      .references(() => company.id, { onDelete: "cascade" }),
    serverSeq: integer("server_seq").notNull().default(0),
    code: text("code").notNull(),
    customerId: text("customer_id")
      .notNull()
      .references(() => customer.id, { onDelete: "restrict" }),
    status: text("status", { enum: dispatchStatuses }).notNull().default("draft"),
    shipDate: integer("ship_date", { mode: "timestamp_ms" }),
    notes: text("notes"),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    completedBy: text("completed_by").references(() => user.id, { onDelete: "set null" }),
    completedAt: integer("completed_at", { mode: "timestamp_ms" }),
    // Dispatch header (spec P12, PL-8). The gate fills vehicle and driver; the office links the Tally
    // invoice (invoice.link). `pl_number` comes from the PL book series at completion, once.
    vehicleNo: text("vehicle_no"),
    driverName: text("driver_name"),
    driverPhone: text("driver_phone"),
    transporter: text("transporter"),
    plNumber: text("pl_number"),
    /** Parts its packing list is to leave off, used when the list is made; null = the client's default, [] = print everything. */
    plHide: text("pl_hide", { mode: "json" }).$type<string[]>(),
    invoiceNumber: text("invoice_number"),
    /** Tally invoice date, company calendar date `YYYY-MM-DD`. */
    invoiceDate: text("invoice_date"),
    // FP-PK-11/12 (Wave 1): transporter master + its name snapshotted (a rename never rewrites a
    // sent PL; `transporter` above stays the free-text field), vehicle capacity (grams; null = no
    // warning) and the reason given to complete over it.
    transporterId: text("transporter_id").references(() => transporter.id),
    transporterName: text("transporter_name"),
    vehicleCapacityG: integer("vehicle_capacity_g"),
    capacityOverrideReason: text("capacity_override_reason"),
    // Late packing-list entry for line-down hours (arch 52, migration 0047): `completed_at` is the
    // time the truck really left (at most 72 h back), entered later with a reason and approved by a
    // second person (`dispatch_late_entry`); the stock ledger posts at that time too.
    lateEntry: integer("late_entry", { mode: "boolean" }).notNull().default(false),
    lateEntryReason: text("late_entry_reason"),
    lateEntryApprovalId: text("late_entry_approval_id"),
    /**
     * FP-PK-17 (Wave 2): the sales order this dispatch was opened from. It fixes the party and makes
     * the scan screen show that order's live baki; bundles still link to lines by the usual rule.
     * Null = an ordinary dispatch. No FK (sales.ts imports this file); same company is enforced in code.
     */
    salesOrderId: text("sales_order_id"),
    /**
     * Several customers on one truck (Q37 `per_truck`): the dispatches of one truck share this id (the
     * first one's own id). Each keeps its own customer, bundles and packing list; the vehicle, driver,
     * transporter and capacity are the truck's. Null = a truck of its own.
     */
    truckId: text("truck_id"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).default(nowMs).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).default(nowMs).$onUpdate(() => new Date()).notNull(),
    deletedAt: integer("deleted_at", { mode: "timestamp_ms" }),
    /** XE ADM #76: mode of packing for the whole load, printed on the PL (else the lines' own). */
    packingModeId: text("packing_mode_id"),
  },
  (table) => [
    uniqueIndex("dispatch_company_code_unique").on(table.companyId, table.code),
    index("dispatch_company_status_idx").on(table.companyId, table.status),
    index("dispatch_company_sales_order_idx").on(table.companyId, table.salesOrderId),
    index("dispatch_company_truck_idx").on(table.companyId, table.truckId),
    index("dispatch_company_server_seq_idx").on(table.companyId, table.serverSeq),
    // Analytics ranges and buckets by completion time (PL-A1, ruling RP13).
    index("dispatch_company_completed_idx").on(table.companyId, table.completedAt),
    uniqueIndex("dispatch_company_pl_number_unique").on(table.companyId, table.plNumber),
  ],
);

export const dispatchItem = sqliteTable(
  "dispatch_item",
  {
    id: text("id").primaryKey(),
    companyId: text("company_id")
      .notNull()
      .references(() => company.id, { onDelete: "cascade" }),
    dispatchId: text("dispatch_id")
      .notNull()
      .references(() => dispatch.id, { onDelete: "cascade" }),
    bundleId: text("bundle_id")
      .notNull()
      .references(() => bundle.id, { onDelete: "restrict" }),
    groupLabel: text("group_label"),
    /**
     * The sales order line this bundle fulfils (spec P13). App-enforced (SQLite cannot add a
     * foreign key to an existing table without rebuilding it); validated by dispatch.linkItem.
     */
    salesOrderLineId: text("sales_order_line_id"),
    /**
     * Set when someone unlinked this item on purpose (`dispatch.linkItem` with null): the user id.
     * Completion and a customer change re-suggest a line only for items left unlinked by nobody
     * (PL-8 fix round 2, spec S-2); linking the item again clears it.
     */
    unlinkedBy: text("unlinked_by"),
    addedAt: integer("added_at", { mode: "timestamp_ms" }).default(nowMs).notNull(),
    /**
     * Set while the bundle is back in the plant: the `dispatch_return` it came back on (migration 0071).
     * Every figure of dispatched weight leaves such a row out; the packing list keeps it, because the
     * bundle did leave. Undoing the return clears it.
     */
    returnId: text("return_id"),
  },
  (table) => [
    uniqueIndex("dispatch_item_dispatch_bundle_unique").on(table.dispatchId, table.bundleId),
    index("dispatch_item_company_dispatch_idx").on(table.companyId, table.dispatchId),
    index("dispatch_item_company_so_line_idx").on(table.companyId, table.salesOrderLineId),
    // Where else a bundle is or was: a return looks for a later load before it is undone (0071).
    index("dispatch_item_company_bundle_idx").on(table.companyId, table.bundleId),
  ],
);

/**
 * Bundles that came back after a completed dispatch (migration 0071). The packing list stays as sent;
 * the bundles in question carry this row's id in `dispatch_item.return_id` and are available stock
 * again. `bundles` and `weight_g` are what was recorded at the time; bundles still back = the items
 * that point here. A wrong return is undone (whole, or bundle by bundle), never edited.
 */
export const dispatchReturn = sqliteTable(
  "dispatch_return",
  {
    id: text("id").primaryKey(),
    companyId: text("company_id")
      .notNull()
      .references(() => company.id, { onDelete: "cascade" }),
    serverSeq: integer("server_seq").notNull().default(0),
    dispatchId: text("dispatch_id")
      .notNull()
      .references(() => dispatch.id, { onDelete: "cascade" }),
    /** The day the bundles came back, company calendar date `YYYY-MM-DD`. */
    returnedOn: text("returned_on").notNull(),
    reason: text("reason").notNull(),
    bundles: integer("bundles").notNull(),
    weightG: integer("weight_g").notNull(),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).default(nowMs).notNull(),
    /** Set when the last of its bundles was put back on the dispatch. */
    undoneAt: integer("undone_at", { mode: "timestamp_ms" }),
    undoneBy: text("undone_by").references(() => user.id, { onDelete: "set null" }),
    undoReason: text("undo_reason"),
  },
  (table) => [
    index("dispatch_return_company_dispatch_idx").on(table.companyId, table.dispatchId),
    index("dispatch_return_company_server_seq_idx").on(table.companyId, table.serverSeq),
  ],
);

export type DispatchStatus = (typeof dispatchStatuses)[number];
