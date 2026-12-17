/**
 * The die ownership gate (FP-DR-13, C2): one helper for plan, press, pack and dispatch. A section
 * (`die.owner_customer_id`) or a copy (`die_instance.owner_customer_id`, which wins) may belong to
 * a customer; their dies only make their material unless an approved `die_owner_override` for
 * this copy and this customer is live (`meta.closedAt` unset). The rules are pure in
 * `@orrn/domain` (`decideDieOwner`); this file reads the rows, always scoped by company.
 *
 * - `checkDieAllowed` returns the decision (screens show the chip and the request button).
 * - `assertDieAllowed` throws the TRPCError the procedures surface:
 *   BAD_REQUEST "Pick the die copy" / "This section has no copies", FORBIDDEN "This die belongs to {name}".
 */
import { decideDieOwner, dieOwnership, readFloorSettings, setupDieOwner, type DieOwnershipFacts, type DieOwnerDecision, type DieOwnerOverridePurpose, type DieOwnerSetupNote } from "@orrn/domain";
import { approval } from "@orrn/db/schema/approval";
import { die } from "@orrn/db/schema/catalog";
import { company } from "@orrn/db/schema/tenant";
import { customer } from "@orrn/db/schema/customers";
import { dieInstance, type DieInstanceStatus } from "@orrn/db/schema/dies";
import { TRPCError } from "@trpc/server";
import { and, eq, ne, notInArray, sql, type SQL } from "drizzle-orm";

import type { OrrnDb } from "./atomic";
import { otherCopyOwners, ownerNameOf } from "./copyOwners";
import { TRPCMetaError } from "./errorMeta";

/**
 * `dieOwnership` (`@orrn/domain`) in SQL: is this die a customer's? The arguments are the table names or
 * aliases of the copy and its section in the caller's query (written in code, never from input). Every
 * count of dies uses this one fragment, so no count and no tag can disagree.
 */
export function customerOwnedSql(copy: string, section: string): SQL {
  const c = sql.identifier(copy);
  return sql`(${c}.owner_customer_id is not null or ${c}.owner_unknown = 1 or ${sectionCustomerOwnedSql(section)})`;
}

/** The same for a section: its own owner, or the mark that the owner's name is still to fill in. */
export function sectionCustomerOwnedSql(section: string): SQL {
  const d = sql.identifier(section);
  return sql`(${d}.owner_customer_id is not null or ${d}.owner_unknown = 1)`;
}

/** A customer's die with nobody named yet, as `dieOwnership` reads it (`ownerUnknown`): the copy's mark, or its section's. */
export function copyOwnerToFillSql(copy: string, section: string): SQL {
  const c = sql.identifier(copy);
  const d = sql.identifier(section);
  return sql`(${c}.owner_customer_id is null and (${c}.owner_unknown = 1 or (${d}.owner_customer_id is null and ${d}.owner_unknown = 1)))`;
}

/** What every list of dies sends about ownership; the screens turn it into the tag with `dieOwnerTag`. */
export function ownershipFields(facts: DieOwnershipFacts, names: ReadonlyMap<string, string>) {
  const { customerOwned, ownerId, ownerUnknown } = dieOwnership(facts);
  return { customerOwned, ownerUnknown, ownerName: ownerId ? (names.get(ownerId) ?? null) : null };
}

/** The mark to store: never beside an owner, whichever of the two was sent. */
export function nextOwnerUnknown(
  input: { ownerCustomerId?: string | null; ownerUnknown?: boolean },
  current: { ownerCustomerId: string | null; ownerUnknown: boolean },
): boolean {
  if (input.ownerCustomerId && input.ownerUnknown) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "Pick the owner, or mark the name to fill in later, not both" });
  }
  // Marking it unknown is a change of owner: it takes the old name off (the caller clears the owner too).
  if (input.ownerUnknown !== undefined) return input.ownerUnknown;
  return input.ownerCustomerId ? false : current.ownerUnknown;
}

async function copyCode(db: OrrnDb, companyId: string, id: string | null): Promise<string | null> {
  if (!id) return null;
  const [row] = await db
    .select({ code: dieInstance.code })
    .from(dieInstance)
    .where(and(eq(dieInstance.id, id), eq(dieInstance.companyId, companyId)))
    .limit(1);
  return row?.code ?? null;
}

/**
 * The refusal of a customer's die. Only a die whose owner is still to name has no name here (`dieOwnership`).
 * It starts like the named one, so an app made before it still reads it as the owner refusal.
 */
export function dieOwnedMessage(ownerName: string | null | undefined): string {
  return `This die belongs to ${ownerName ?? "a customer whose name is not filled in"}`;
}

export type DieOwnerInput = {
  /** The section (catalogue die). Optional when `dieInstanceId` is given; must match it when both are. */
  dieId?: string | null;
  /** The copy in use; required whenever the section or any copy is owned. */
  dieInstanceId?: string | null;
  /** The customer the material is for; null = plant stock (never passes an owned die). */
  customerId: string | null;
  /** Where the check runs; recorded on an override request and in the audit. */
  purpose: DieOwnerOverridePurpose;
  /** Purpose `plan` for an order line (confirm, edit), not a press plan: "Setting up" may let it through. */
  forOrder?: boolean;
  /** Restrict the live grant to this approval (e.g. the one the screen just got approved). */
  approvalId?: string | null;
};

export type DieOwnerCheck = DieOwnerDecision & {
  /** Purpose `pack`, no copy named: some copy of the section is another customer's (`name` null: not filled in yet). */
  unnamedCopyOwner?: { name: string | null };
  sectionId: string;
  dieInstanceId: string | null;
  ownerName: string | null;
  /** A customer's die with the owner's name still to fill in: `ownerCustomerId` and `ownerName` are null. */
  ownerUnknown: boolean;
  /** The approval that let it through, when `viaGrant`. */
  grantId: string | null;
  /** "Setting up" let it through although the strict gate refuses it: what is missing (absent otherwise). */
  setupNotes?: DieOwnerSetupNote[];
};

/** "Setting up": blocks caused only by missing or unreviewed master data become notes (AGENTS.md). */
export async function isSettingUp(db: OrrnDb, companyId: string): Promise<boolean> {
  const [co] = await db.select({ settings: company.settings }).from(company).where(eq(company.id, companyId)).limit(1);
  return readFloorSettings(co?.settings).settingUp;
}

/** Read the rows and decide. Throws NOT_FOUND for a die or copy outside the company. */
export async function checkDieAllowed(db: OrrnDb, companyId: string, input: DieOwnerInput): Promise<DieOwnerCheck> {
  let sectionId = input.dieId ?? null;
  let copy: { id: string; sectionId: string; ownerCustomerId: string | null; ownerUnknown: boolean } | null = null;

  if (input.dieInstanceId) {
    const [row] = await db
      .select({ id: dieInstance.id, sectionId: dieInstance.sectionId, ownerCustomerId: dieInstance.ownerCustomerId, ownerUnknown: dieInstance.ownerUnknown })
      .from(dieInstance)
      .where(and(eq(dieInstance.id, input.dieInstanceId), eq(dieInstance.companyId, companyId)))
      .limit(1);
    if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Die copy not found" });
    if (sectionId && sectionId !== row.sectionId) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "This copy is not of that die" });
    }
    copy = row;
    sectionId = row.sectionId;
  }
  if (!sectionId) throw new TRPCError({ code: "BAD_REQUEST", message: "Pick the die" });

  const [section] = await db
    .select({ ownerCustomerId: die.ownerCustomerId, ownerUnknown: die.ownerUnknown })
    .from(die)
    .where(and(eq(die.id, sectionId), eq(die.companyId, companyId)))
    .limit(1);
  if (!section) throw new TRPCError({ code: "NOT_FOUND", message: "Die not found" });

  let sectionCopyCount = 0;
  let anyCopyOwned = false;
  if (!copy) {
    // A die that is not here makes nothing new. Packing looks back instead: a die handed back to its party
    // since may have made these pieces, so it still counts there and the packer says which die it was.
    const notCounted: DieInstanceStatus[] = input.purpose === "pack" ? ["retired", "pending"] : ["retired", "pending", "returned_to_party"];
    const [counts] = await db
      .select({
        copies: sql<number>`count(*)`,
        owned: sql<number>`coalesce(sum(case when ${dieInstance.ownerCustomerId} is not null or ${dieInstance.ownerUnknown} = 1 then 1 else 0 end), 0)`,
      })
      .from(dieInstance)
      .where(and(eq(dieInstance.companyId, companyId), eq(dieInstance.sectionId, sectionId), notInArray(dieInstance.status, notCounted)));
    sectionCopyCount = Number(counts?.copies ?? 0);
    anyCopyOwned = Number(counts?.owned ?? 0) > 0;
  }

  // No copy named, and the gate below counts no owned one: a copy waiting for review may still be a customer's.
  // Packing goes on with a warning (that copy can't be named yet); for another customer's load it is refused.
  // "Setting up" lets a load have it when no such owner has a name yet (a reviewed copy counts the same): the
  // dispatch asks the person first (`ownedDieBlocks`). A named other owner is refused either way.
  let unnamedCopyOwner: DieOwnerCheck["unnamedCopyOwner"];
  if (!copy && section.ownerCustomerId === null && !section.ownerUnknown && (input.purpose === "dispatch" || (input.purpose === "pack" && !anyCopyOwned))) {
    const ownerId = (await otherCopyOwners(db, companyId, [sectionId], input.customerId)).get(sectionId);
    if (ownerId === null && input.purpose === "dispatch" && input.customerId !== null && (await isSettingUp(db, companyId))) {
      return { ok: true, ownerCustomerId: null, viaGrant: false, sectionId, dieInstanceId: null, ownerName: null, ownerUnknown: true, grantId: null, setupNotes: ["no_copy", "owner_unknown"] };
    }
    if (ownerId !== undefined && !anyCopyOwned) {
      unnamedCopyOwner = { name: await ownerNameOf(db, companyId, ownerId) };
      if (input.purpose === "dispatch") {
        return { ok: false, block: "owned", ownerCustomerId: ownerId, sectionId, dieInstanceId: null, ownerName: unnamedCopyOwner.name, ownerUnknown: ownerId === null, grantId: null };
      }
    }
  }

  let grantId: string | null = null;
  const owned = dieOwnership({
    copyOwnerId: copy?.ownerCustomerId,
    copyOwnerUnknown: copy?.ownerUnknown,
    sectionOwnerId: section.ownerCustomerId,
    sectionOwnerUnknown: section.ownerUnknown,
  });
  if (copy && owned.customerOwned && owned.ownerId !== input.customerId && input.customerId !== null) {
    const conditions = [
      eq(approval.companyId, companyId),
      eq(approval.kind, "die_owner_override"),
      eq(approval.subjectId, copy.id),
      eq(approval.status, "approved"),
      sql`json_extract(${approval.meta}, '$.attemptedCustomerId') = ${input.customerId}`,
      sql`json_extract(${approval.meta}, '$.closedAt') is null`,
    ];
    if (input.approvalId) conditions.push(eq(approval.id, input.approvalId));
    const [grant] = await db.select({ id: approval.id }).from(approval).where(and(...conditions)).limit(1);
    grantId = grant?.id ?? null;
  }

  let decision = decideDieOwner({
    sectionOwnerId: section.ownerCustomerId,
    sectionOwnerUnknown: section.ownerUnknown,
    sectionCopyCount,
    anyCopyOwned,
    copy,
    customerId: input.customerId,
    hasLiveGrant: grantId !== null,
  });

  // "Setting up": read only when the strict gate refuses, so a plant without the switch does nothing more.
  let setupNotes: DieOwnerSetupNote[] | null = null;
  const setupPurpose = input.purpose === "pack" || input.purpose === "dispatch" ? input.purpose : input.purpose === "plan" && input.forOrder ? "order" : null;
  if (!decision.ok && setupPurpose && (await isSettingUp(db, companyId))) {
    const otherOwnerCopy = !copy && (await hasOtherOwnerCopy(db, companyId, sectionId, input.customerId ?? section.ownerCustomerId));
    setupNotes = setupDieOwner({
      ownerId: owned.ownerId,
      ownerUnknown: owned.ownerUnknown,
      hasCopy: copy !== null,
      readyCopies: sectionCopyCount,
      otherOwnerCopy,
      customerId: input.customerId,
      purpose: setupPurpose,
    });
    if (setupNotes) decision = { ok: true, ownerCustomerId: owned.ownerId, viaGrant: false };
    // The copies of other owners may all be waiting for review: they can be named now, so ask for the copy.
    else if (otherOwnerCopy && decision.block === "no_copies") decision = { ...decision, block: "pick_copy" };
  }

  let ownerName: string | null = null;
  if (decision.ownerCustomerId) {
    // A soft-deleted customer still owns its dies (C2), so no deleted_at filter here.
    const [c] = await db
      .select({ name: customer.name })
      .from(customer)
      .where(and(eq(customer.id, decision.ownerCustomerId), eq(customer.companyId, companyId)))
      .limit(1);
    ownerName = c?.name ?? null;
  }

  return {
    ...decision,
    ...(unnamedCopyOwner ? { unnamedCopyOwner } : {}),
    sectionId,
    dieInstanceId: copy?.id ?? null,
    ownerName,
    ownerUnknown: owned.ownerUnknown,
    grantId: decision.ok && decision.viaGrant ? grantId : null,
    ...(setupNotes ? { setupNotes } : {}),
  };
}

/** Some copy of the section (retired ones left out) belongs to a known customer other than `customerId`. */
async function hasOtherOwnerCopy(db: OrrnDb, companyId: string, sectionId: string, customerId: string | null): Promise<boolean> {
  const [row] = await db
    .select({ id: dieInstance.id })
    .from(dieInstance)
    .where(
      and(
        eq(dieInstance.companyId, companyId),
        eq(dieInstance.sectionId, sectionId),
        ne(dieInstance.status, "retired"),
        customerId === null ? sql`${dieInstance.ownerCustomerId} is not null` : ne(dieInstance.ownerCustomerId, customerId),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/** `checkDieAllowed`, throwing when the die may not be used. Returns the check when it may. */
export async function assertDieAllowed(db: OrrnDb, companyId: string, input: DieOwnerInput): Promise<DieOwnerCheck> {
  const check = await checkDieAllowed(db, companyId, input);
  if (check.ok) return check;
  switch (check.block) {
    case "pick_copy":
      throw new TRPCError({ code: "BAD_REQUEST", message: "Pick the die copy" });
    case "no_copies":
      throw new TRPCError({ code: "BAD_REQUEST", message: "This section has no copies" });
    case "owned":
      // `meta` lets the screen offer "Ask for an exception" on the right copy (FP-DR-12).
      throw new TRPCMetaError({
        code: "FORBIDDEN",
        message: dieOwnedMessage(check.ownerName),
        meta: {
          ownerUnknown: check.ownerUnknown,
          ownerCustomerId: check.ownerCustomerId,
          ownerName: check.ownerName,
          dieInstanceId: check.dieInstanceId,
          code: await copyCode(db, companyId, check.dieInstanceId),
        },
      });
  }
}
