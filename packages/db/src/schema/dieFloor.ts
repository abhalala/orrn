import { sql } from "drizzle-orm";
import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

import { user } from "./auth";
import { dieInstance } from "./dies";
import { company } from "./tenant";

const nowMs = sql`(cast(unixepoch('subsecond') * 1000 as integer))`;

/**
 * A die added from the press (migration 0077, `settings.dieRoom.floorOnboarding`): who confirmed it, for
 * which run, and whether the die manager has checked it. One row per die, so the list "added on the
 * floor, to check" is the rows with `checked_at` null. It stays off `die_instance`: most dies never have one.
 */
export const dieFloorAdd = sqliteTable(
  "die_floor_add",
  {
    dieInstanceId: text("die_instance_id")
      .primaryKey()
      .references(() => dieInstance.id, { onDelete: "cascade" }),
    companyId: text("company_id")
      .notNull()
      .references(() => company.id, { onDelete: "cascade" }),
    serverSeq: integer("server_seq").notNull().default(0),
    /** The run it was added for (checked in code, not a foreign key). */
    pressRunId: text("press_run_id").notNull(),
    /** The number the person read off the die, as typed. Null = none given. */
    markedNo: text("marked_no"),
    /** 1 when this die took over the section's unchecked imported entry instead of a new number. */
    tookPlaceholder: integer("took_placeholder", { mode: "boolean" }).notNull().default(false),
    addedBy: text("added_by").references(() => user.id, { onDelete: "set null" }),
    addedAt: integer("added_at", { mode: "timestamp_ms" }).default(nowMs).notNull(),
    checkedBy: text("checked_by").references(() => user.id, { onDelete: "set null" }),
    checkedAt: integer("checked_at", { mode: "timestamp_ms" }),
  },
  (table) => [
    index("die_floor_add_to_check_idx")
      .on(table.companyId, table.addedAt)
      .where(sql`${table.checkedAt} is null`),
    index("die_floor_add_company_run_idx").on(table.companyId, table.pressRunId),
  ],
);

export type DieFloorAddRow = typeof dieFloorAdd.$inferSelect;
