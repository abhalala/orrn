import { and, count, eq, gte, inArray, ne, sql } from "drizzle-orm";
import { z } from "zod";
import { TRPCError } from "@trpc/server";

import { bundle } from "@orrn/db/schema/inventory";
import { cast } from "@orrn/db/schema/foundry";
import { pressRun } from "@orrn/db/schema/press";
import { company, companyRoles, membership } from "@orrn/db/schema/tenant";
import {
  applyFoundrySettingsEdit,
  HOMOG_TOLERANCE_BP_MAX,
  MAX_SHIFT_NAME,
  MAX_SHIFTS,
  MAX_STANDARD_TEXT,
  PACKING_LIST_SCOPES,
  SETTINGS_LOCALES,
  DIE_NAMING_SCHEMES,
  effectiveModules,
  offeredUnitProblems,
  readFloorSettings,
  mergeUnitSettings,
  readUnitSettings,
  screenPrefs,
  validatePlantUnitSettings,
  validateShifts,
  validateThresholds,
  type Shift,
  type ThresholdError,
  readMorningSummarySettings,
  cleanUsername,
  isPinRole,
  PIN_ROLES,
  USERNAME,
} from "@orrn/domain";
import { endPinSessions, hashPin, pinAllowed, pinLocked } from "@orrn/auth/pin";
import { hasNoEmail, noEmailFor } from "@orrn/auth/pin-roles";
import { session, user, userPin } from "@orrn/db/schema/auth";
import { env } from "@orrn/env/server";
import { buddyRevokePlantStatements, buddyRevokeStatements } from "@orrn/auth/buddy-revoke";
import { toE164 } from "@orrn/auth/phone-number";
import { atomicBatch, atomicBatchLast, type OrrnDb } from "../lib/atomic";
import { auditInsert, auditInsertGuarded } from "../lib/audit";
import { now } from "../lib/clock";
import { isUniqueViolation } from "../lib/foundry";
import { can } from "../lib/permissions";
import { companyTimezone, DEFAULT_TIMEZONE, isValidTimezone, monthStartMs, productionDayWindow, zonedYmd } from "../lib/dayWindow";
import { TRPCMetaError } from "../lib/errorMeta";
import { ageingSettingsInput } from "../lib/ageingContracts";
import { companyStandards, settingsPatchSql, shiftErrorMessage, shiftGapMinutes } from "../lib/companySettings";
import { errorText } from "../lib/pack";
import { assertPinChoice, pinInput } from "../lib/pinChoice";
import { isPinSession, listActiveMemberships } from "../lib/tenantContext";
import { actionProcedure, authedProcedure, companyProcedure, refusePhoneSession, router } from "../index";

const THRESHOLD_MESSAGES: Record<ThresholdError, string> = {
  drift_range: "Drift limits are between 0 and 100 %",
  drift_order: "The green drift limit must be below the amber limit",
  recovery_range: "Recovery limits are between 0 and 100 %",
  recovery_order: "The amber recovery minimum must be below the green minimum",
  balance_range: "The balance warning is between 0 and 100 %",
};

const usernameInput = z.string().max(64).transform(cleanUsername).pipe(z.string().regex(USERNAME, "3 to 32 letters, digits, dots, dashes or underscores, starting with a letter"));
/** The person must choose their own PIN at the next sign-in (`auth.changeInitialPin`). */
const temporaryInput = z.boolean().default(false);

/** Support staff would know the PIN, and a sign-in with it would carry no mark of theirs. */
function refuseWhileImpersonating(ctx: { impersonation?: unknown }) {
  if (ctx.impersonation) throw new TRPCError({ code: "FORBIDDEN", message: "Only the plant's own people set PINs" });
}

async function assertPlantTakesPins(db: OrrnDb, companyId: string) {
  const row = await db.select({ settings: company.settings }).from(company).where(eq(company.id, companyId)).get();
  if (row?.settings?.pinLogin !== true || row.settings.requireStrongSignIn === true) {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: "PIN sign-in is off in this plant" });
  }
}

/** Deletes the PIN this plant set and the sessions it made. */
const pinGone = (db: OrrnDb, userId: string, companyId: string) =>
  [
    db.delete(session).where(and(eq(session.userId, userId), eq(session.signInMethod, "pin"), sql`exists (select 1 from ${userPin} where ${userPin.userId} = ${userId} and ${userPin.companyId} = ${companyId})`)),
    db.delete(userPin).where(and(eq(userPin.userId, userId), eq(userPin.companyId, companyId))),
  ] as const;

async function usernameTaken(write: () => Promise<unknown>) {
  try {
    await write();
  } catch (error) {
    if (!isUniqueViolation(error, "user_pin.username")) throw error;
    throw new TRPCMetaError({ code: "CONFLICT", message: "That username is taken", meta: { reason: "USERNAME_TAKEN" } });
  }
}

const bpInput = z.number().int().min(0).max(10_000);

const standardPair = z.object({
  standard: z.string().trim().max(MAX_STANDARD_TEXT),
  cml: z.string().trim().max(MAX_STANDARD_TEXT),
});

/**
 * The audit row's `changed` / `previous` for a settings save. A dotted patch key (`press.balanceWarnBp`)
 * is shown as its parent object, as the audit screens read it (`changed.press.balanceWarnBp`), with
 * `previous` the parent as it was read.
 */
function auditChange(patch: Record<string, unknown>, settings: Record<string, unknown>) {
  const changed: Record<string, unknown> = {};
  const previous: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    const dot = key.indexOf(".");
    if (dot < 0) {
      changed[key] = value;
      previous[key] = settings[key] ?? null;
      continue;
    }
    const parent = key.slice(0, dot);
    const before = settings[parent];
    const base = before && typeof before === "object" && !Array.isArray(before) ? (before as Record<string, unknown>) : {};
    changed[parent] = { ...base, ...((changed[parent] as Record<string, unknown> | undefined) ?? {}), [key.slice(dot + 1)]: value };
    previous[parent] = before ?? null;
  }
  return { changed, previous };
}

export const companyRouter = router({
  /**
   * Make `companyId` this user's default active company (spec P10). Requires a
   * membership in an active company there; anything else is a generic NOT_FOUND.
   * Clients may also send `x-orrn-company` per request; without it the company
   * switched to last is active.
   */
  switch: authedProcedure
    .input(z.object({ companyId: z.string().min(1).max(64) }))
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      const target = (await listActiveMemberships(ctx.db, userId, { pinSession: isPinSession(ctx) })).find((m) => m.companyId === input.companyId);
      if (!target) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Not found" });
      }

      await atomicBatch(ctx.db, [
        ctx.db
          .update(membership)
          // Strictly later than any earlier switch, so two switches in one millisecond still order.
          .set({
            lastActiveAt: sql`max(${Date.now()}, coalesce((select max(m2.last_active_at) from ${membership} m2 where m2.user_id = ${userId}), 0) + 1)`,
          })
          .where(and(eq(membership.id, target.id), eq(membership.userId, userId))),
        auditInsert(
          { ...ctx, companyId: target.companyId },
          {
            action: "company.switch",
            subjectType: "membership",
            subjectId: target.id,
            meta: { from: ctx.companyId, to: target.companyId },
          },
        ),
      ]);

      return { companyId: target.companyId, name: target.name, role: target.role };
    }),

  /** Every member, read by every role. A member's phone goes only to `users.manage` holders and the member. */
  membersList: companyProcedure.query(async ({ ctx }) => {
    const members = await ctx.db.query.membership.findMany({
      where: eq(membership.companyId, ctx.companyId),
      with: {
        user: {
          columns: {
            id: true,
            name: true,
            email: true,
          }
        }
      }
    });
    const pins = new Map((await ctx.db.select().from(userPin).where(eq(userPin.companyId, ctx.companyId)).all()).map((p) => [p.userId, p]));
    const maySetPin = can({ company: { role: ctx.role }, isPlatformAdmin: false }, "member.pin");
    // Phone numbers are for owners and admins, and never go to the buddy's model.
    const allPhones = ctx.via === undefined && can({ company: { role: ctx.role }, isPlatformAdmin: false }, "users.manage");
    return members.map((m) => {
      const pin = pins.get(m.userId);
      return {
        ...m,
        phone: allPhones || (ctx.via === undefined && m.userId === ctx.session.user.id) ? m.phone : null,
        // An operator without an email reads as their username, to whoever may set it: ten wrong tries at a name stop a PIN.
        user: hasNoEmail(m.user.email) ? { ...m.user, email: maySetPin ? (pin?.username ?? "") : "" } : m.user,
        /** The person's username and PIN, for whoever may set them. */
        pin: maySetPin && pin ? { username: pin.username, locked: pinLocked(pin) } : null,
      };
    });
  }),

  /**
   * The member's WhatsApp number in this plant, typed by an owner or admin (null clears it). A contact detail: it
   * never signs anybody in. The person proves a number themself in Settings > Sign-in (`auth.phone.*`).
   */
  membersSetPhone: actionProcedure("users.manage")
    .input(z.strictObject({ membershipId: z.string().min(1).max(64), phone: z.string().trim().max(24).nullable() }))
    .mutation(async ({ ctx, input }) => {
      const phone = input.phone ? toE164(input.phone) : null;
      if (input.phone && !phone) throw new TRPCError({ code: "BAD_REQUEST", message: "That is not a phone number" });
      const target = await ctx.db.query.membership.findFirst({
        where: and(eq(membership.id, input.membershipId), eq(membership.companyId, ctx.companyId)),
      });
      if (!target) throw new TRPCError({ code: "NOT_FOUND", message: "Membership not found" });
      if (target.role === "owner" && ctx.role !== "owner") {
        throw new TRPCError({ code: "FORBIDDEN", message: "Only an owner can change an owner's number" });
      }
      if (target.phone === phone) return { phone };
      try {
        await atomicBatch(ctx.db, [
          ctx.db.update(membership).set({ phone }).where(and(eq(membership.id, target.id), eq(membership.companyId, ctx.companyId))),
          // The audit says a number changed, never which: the log is read by more people than the Team tab.
          auditInsert(ctx, { action: "member.phone", subjectType: "membership", subjectId: target.id, meta: { userId: target.userId, set: phone !== null } }),
        ]);
      } catch (error) {
        if (/UNIQUE constraint failed: membership/i.test(errorText(error))) {
          throw new TRPCError({ code: "CONFLICT", message: "Another member of this plant has that number" });
        }
        // A database error carries the bound values, so the number: log its name only.
        console.error("member phone not saved", error instanceof Error ? error.name : "unknown");
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "The number was not saved" });
      }
      return { phone };
    }),

  /** A floor operator with no email or Google account: a name, a username and a PIN. */
  membersAddOperator: actionProcedure("member.invite")
    .input(z.strictObject({ name: z.string().trim().min(1).max(100), role: z.enum(PIN_ROLES), username: usernameInput, pin: pinInput, temporary: temporaryInput }))
    .mutation(async ({ ctx, input }) => {
      refuseWhileImpersonating(ctx);
      refusePhoneSession(ctx.session);
      assertPinChoice(input.pin);
      await assertPlantTakesPins(ctx.db, ctx.companyId);
      const userId = crypto.randomUUID();
      const membershipId = crypto.randomUUID();
      const at = now();
      const pinHash = await hashPin(env.BETTER_AUTH_SECRET, userId, input.pin);
      await usernameTaken(() =>
        atomicBatch(ctx.db, [
          ctx.db.insert(user).values({ id: userId, name: input.name, email: noEmailFor(userId), onboardingCompleted: true }),
          ctx.db.insert(membership).values({ id: membershipId, userId, companyId: ctx.companyId, role: input.role, onboardedAt: at }),
          ctx.db.insert(userPin).values({ userId, companyId: ctx.companyId, username: input.username, pinHash, setAt: at, temporary: input.temporary }),
          auditInsert(ctx, { action: "member.addOperator", subjectType: "membership", subjectId: membershipId, meta: { userId, role: input.role, username: input.username, temporary: input.temporary } }),
        ]),
      );
      return { membershipId };
    }),

  /** Sets a floor member's username and PIN, or a new PIN after ten wrong tries ended the old one. Signs out the old PIN. */
  membersSetPin: actionProcedure("member.pin")
    .input(z.strictObject({ membershipId: z.string(), username: usernameInput, pin: pinInput, temporary: temporaryInput }))
    .mutation(async ({ ctx, input }) => {
      refuseWhileImpersonating(ctx);
      refusePhoneSession(ctx.session);
      assertPinChoice(input.pin);
      await assertPlantTakesPins(ctx.db, ctx.companyId);
      const target = await ctx.db.query.membership.findFirst({ where: and(eq(membership.id, input.membershipId), eq(membership.companyId, ctx.companyId)) });
      if (!target) throw new TRPCError({ code: "NOT_FOUND", message: "Membership not found" });
      if (!(await pinAllowed(ctx.db, target.userId, ctx.companyId))) {
        throw new TRPCError({ code: "FORBIDDEN", message: "This person can't use a PIN" });
      }
      const held = await ctx.db.select({ companyId: userPin.companyId }).from(userPin).where(eq(userPin.userId, target.userId)).get();
      if (held && held.companyId !== ctx.companyId) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: "This person already has a PIN at another plant" });
      }
      const values = {
        username: input.username,
        pinHash: await hashPin(env.BETTER_AUTH_SECRET, target.userId, input.pin),
        failures: 0,
        wrongTotal: 0,
        setAt: now(),
        temporary: input.temporary,
      };
      await usernameTaken(() =>
        atomicBatch(ctx.db, [
          ctx.db
            .insert(userPin)
            .values({ userId: target.userId, companyId: ctx.companyId, ...values })
            .onConflictDoUpdate({ target: userPin.userId, set: values, setWhere: eq(userPin.companyId, ctx.companyId) }),
          endPinSessions(ctx.db, target.userId),
          auditInsert(ctx, { action: "member.setPin", subjectType: "membership", subjectId: target.id, meta: { userId: target.userId, username: input.username, reset: Boolean(held), temporary: input.temporary } }),
        ]),
      );
      // The person may have left, or another plant set their PIN, while this one was being made.
      const [mine] = await ctx.db.select({ pinHash: userPin.pinHash }).from(userPin).where(and(eq(userPin.userId, target.userId), eq(userPin.companyId, ctx.companyId)));
      if (mine?.pinHash !== values.pinHash || !(await pinAllowed(ctx.db, target.userId, ctx.companyId))) {
        await ctx.db.delete(userPin).where(and(eq(userPin.userId, target.userId), eq(userPin.companyId, ctx.companyId), eq(userPin.pinHash, values.pinHash)));
        throw new TRPCError({ code: "CONFLICT", message: "This person changed while the PIN was being set. Try again." });
      }
      return { success: true };
    }),

  updateSettings: actionProcedure("settings.update")
    .input(
      z.object({
        lengthUnit: z.enum(["mm", "inch"]).optional(),
        /**
         * The plant's unit and format choices (units layer, slice b): weight, length and section weight
         * units, number grouping, date order, clock. Top-level keys sent replace the stored ones; the merged
         * block is checked by `validatePlantUnitSettings` and the first-release list.
         */
        units: z.record(z.string(), z.unknown()).optional(),
        timezone: z
          .string()
          .max(100)
          .refine(isValidTimezone, "Unknown timezone")
          .optional(),
        /** Bundle number style (spec P7). Switching mid-month would mix styles; see the guard below. */
        bundleNumbering: z.enum(["plant", "legacy"]).optional(),
        /** The plant's PL book: printed before the FY and the first sequence number of each new FY. */
        plSeries: z
          .object({
            prefix: z.string().max(12).regex(/^\S*$/, "No spaces in the prefix"),
            start: z.number().int().positive().max(999_999_999),
          })
          .optional(),
        /**
         * Scrap D/C note tolerance (spec P14) in basis points of the party weight, despite the
         * name: 50 = 0.5 % (the default). A lot short by more needs a debit note before OK.
         */
        dcTolerancePct: z.number().int().min(0).max(10_000).optional(),
        /**
         * Default order kg tolerance in basis points (500 = 5 %) for customers without their own
         * (PL-8, Review Focus 5). Dispatching past ordered + tolerance needs a manager's approval.
         */
        orderToleranceBp: z.number().int().min(0).max(10_000).optional(),
        /** Packing list letterhead (PL v2 header): legal name, GSTIN, address, phone. */
        letterhead: z
          .object({
            legalName: z.string().trim().max(200).nullable().optional(),
            gstin: z
              .string()
              .trim()
              .toUpperCase()
              .regex(/^$|^[0-9]{2}[A-Z0-9]{13}$/, "GSTIN is 15 letters and digits")
              .nullable()
              .optional(),
            address: z.string().trim().max(500).nullable().optional(),
            phone: z.string().trim().max(40).nullable().optional(),
          })
          .optional(),
        /**
         * Named shifts (FP-PF-05; C14). Replaces the whole list. A shift without an id is new and
         * gets one here; ids never change on rename or reorder (press runs keep `shift_id`).
         */
        shifts: z
          .array(
            z.object({
              id: z.string().trim().min(1).max(64).optional(),
              name: z.string().trim().min(1).max(MAX_SHIFT_NAME),
              seq: z.number().int().min(1).max(MAX_SHIFTS * 2),
              startMin: z.number().int().min(0).max(1439),
              endMin: z.number().int().min(0).max(1439),
            }),
          )
          .max(MAX_SHIFTS * 2)
          .optional(),
        /** Commercial switches (FP-PF-06). Applied on the next request. */
        dieBands: z.boolean().optional(),
        priceOnSalesOrder: z.boolean().optional(),
        dieRequiredOnSalesOrder: z.boolean().optional(),
        portalEnabled: z.boolean().optional(),
        /** "Setting up": blocks caused only by missing or unreviewed master data become notes. */
        settingUp: z.boolean().optional(),
        /** null = automatic (on after the first locked melt, FP-FD-16). */
        requireCastOnBundle: z.boolean().nullable().optional(),
        /** Die room (FP-DR-17): new copies and copies back from the maker start on trial; `naming`: how a new die gets its number. */
        dieRoom: z.object({ newCopyOnTrial: z.boolean().optional(), naming: z.enum(DIE_NAMING_SCHEMES).optional() }).optional(),
        /** W3-AG-S: ageing switches (manualLoad, split, requireForPack, requireAgeing, requireAgeingSince). */
        ageing: ageingSettingsInput.optional(),
        /**
         * XE FOUNDRY (#41): 6xxx logs are cut only after a released homogenizing batch (default off).
         * Switching it on stamps the moment (fix round 2); `homogToleranceBp` is the press weighing gap.
         */
        foundry: z
          .object({ requireHomogenizing: z.boolean().optional(), homogToleranceBp: z.number().int().min(0).max(HOMOG_TOLERANCE_BP_MAX).optional() })
          .optional(),
        /** Days from the order date to a new order's expected date (FP-OP-01, Q8). */
        orderLeadDays: z.number().int().min(0).max(120).optional(),
        /** The packing list's optional kg-per-piece column (FP-PK-13): off by default. */
        packingList: z
          .object({ kgPerPiece: z.boolean().optional(), scope: z.enum(PACKING_LIST_SCOPES).optional() })
          .optional(),
        /** Continue the cast book (FP-FD-02): only for a month with no cast yet. */
        castSeriesStart: z
          .object({
            period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Month is YYYY-MM"),
            start: z.number().int().min(1).max(99_999),
          })
          .nullable()
          .optional(),
        /**
         * BIS designation and CM/L per profile kind (FP-PF-09). Partial: omitted kinds stay; a kind
         * sent as `{ standard: "", cml: "" }` clears it. Blank CM/L prints no licence line.
         */
        standards: z
          .object({ solid: standardPair.optional(), hollow: standardPair.optional(), semi: standardPair.optional() })
          .optional(),
        /**
         * The plant's own support contact shown on Settings > About (FP-PF-14). Partial: only the
         * fields sent change, a blank field clears it, and a stored `email` is left alone.
         */
        support: z
          .object({
            name: z.string().trim().max(100).nullable().optional(),
            phone: z.string().trim().max(40).nullable().optional(),
            hours: z.string().trim().max(100).nullable().optional(),
          })
          .optional(),
        /** Company default language (FP-PF-13); the device's `orrn.locale` wins when set. */
        locale: z.enum(SETTINGS_LOCALES).optional(),
        /**
         * Thresholds (rank 31), in basis points (100 bp = 1 %). Drift: green up to `driftGreenMaxBp`,
         * amber up to `driftAmberMaxBp`, red above (green < amber; one sent alone is checked against
         * the stored other). Recovery bands for the press report: green at or above `greenMinBp`,
         * amber at or above `amberMinBp` (amber < green); null clears them (no colour).
         * `pressBalanceWarnBp`: a run's balance past this share of its input is flagged.
         */
        driftGreenMaxBp: bpInput.optional(),
        driftAmberMaxBp: bpInput.optional(),
        recoveryBands: z.object({ greenMinBp: bpInput, amberMinBp: bpInput }).nullable().optional(),
        pressBalanceWarnBp: bpInput.optional(),
        /**
         * "Require secure sign-in" (Settings > Security; plan 2026-11-18, Task 9): every member must keep a
         * passkey, Google or the authenticator app. The owner's alone (an admin holds `settings.update`
         * but is refused); it has its own audit row, `company.security.update`.
         */
        requireStrongSignIn: z.boolean().optional(),
        /** "Allow PIN sign-in" (Settings > Security; `@orrn/auth` pin.ts): off by default, the owner's alone. */
        pinLogin: z.boolean().optional(),
        /**
         * The owner's morning mail (XE parity REG #82): off by default; `hour` is the plant-time hour
         * (0 to 23) it goes out. Partial: only the fields sent change.
         */
        morningSummary: z
          .object({ enabled: z.boolean().optional(), hour: z.number().int().min(0).max(23).optional() })
          .optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (input.requireStrongSignIn !== undefined && ctx.role !== "owner") {
        throw new TRPCError({ code: "FORBIDDEN", message: "Only an owner can change secure sign-in" });
      }
      if (input.pinLogin !== undefined && ctx.role !== "owner") {
        throw new TRPCError({ code: "FORBIDDEN", message: "Only an owner can change PIN sign-in" });
      }
      const [row] = await ctx.db
        .select({ settings: company.settings })
        .from(company)
        .where(eq(company.id, ctx.companyId))
        .limit(1);
      if (!row) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Not found" });
      }

      const patch: Record<string, unknown> = {};
      if (input.pinLogin !== undefined) patch.pinLogin = input.pinLogin;
      if (input.lengthUnit !== undefined) patch.lengthUnit = input.lengthUnit;
      if (input.units !== undefined) {
        // Merge over what the plant has today (the legacy `lengthUnit` counts as a stored length choice).
        const current = readUnitSettings(row.settings);
        const sent = input.units as Record<string, unknown>;
        const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
        const merged = mergeUnitSettings(current, sent);
        // The Company tab's length switch sent in the same call counts as a length choice unless the call names one.
        if (input.lengthUnit !== undefined && !(isRecord(sent.units) && "length" in sent.units)) {
          merged.units = { ...(isRecord(merged.units) ? merged.units : {}), length: input.lengthUnit === "inch" ? "ft_in" : "mm" };
          merged.v = 1;
        }
        const checked = validatePlantUnitSettings(merged);
        const problems = checked.ok ? offeredUnitProblems(checked.settings) : checked.errors;
        if (!checked.ok || problems.length > 0) {
          throw new TRPCError({ code: "BAD_REQUEST", message: `Unit settings refused: ${problems.join("; ")}` });
        }
        patch.units = checked.settings;
        // Native builds in the field read `lengthUnit`; keep it true to the length choice.
        const length = checked.settings.units?.length;
        if (length) patch.lengthUnit = length === "ft_in" ? "inch" : "mm";
      } else if (input.lengthUnit !== undefined && row.settings?.units !== undefined) {
        // The Company tab still switches mm and inch: carry it into the stored length choice.
        const current = readUnitSettings(row.settings);
        patch.units = { ...current, units: { ...current.units, length: input.lengthUnit === "inch" ? "ft_in" : "mm" }, v: 1 };
      }
      if (input.timezone !== undefined) patch.timezone = input.timezone;
      if (input.plSeries !== undefined) patch.plSeries = input.plSeries;
      if (input.dcTolerancePct !== undefined) patch.dcTolerancePct = input.dcTolerancePct;
      if (input.orderToleranceBp !== undefined) patch.orderToleranceBp = input.orderToleranceBp;
      if (input.letterhead !== undefined) {
        const current = (row.settings?.letterhead ?? {}) as Record<string, unknown>;
        const next: Record<string, unknown> = { ...current };
        for (const [k, v] of Object.entries(input.letterhead)) {
          if (v !== undefined) next[k] = v === "" ? null : v;
        }
        patch.letterhead = next;
      }
      if (input.support !== undefined) {
        const current = (row.settings?.support ?? {}) as Record<string, unknown>;
        const next: Record<string, unknown> = { ...current };
        for (const [k, v] of Object.entries(input.support)) {
          if (v !== undefined) next[k] = v === "" ? null : v;
        }
        patch.support = next;
      }
      if (input.bundleNumbering !== undefined) {
        patch.bundleNumbering = input.bundleNumbering;
        const current = row.settings?.bundleNumbering === "plant" ? "plant" : "legacy";
        // Platform staff (impersonating) may switch at any time; the plant's own admin only when no
        // bundle has been created this month, so one month never mixes BG serials and plant numbers.
        if (input.bundleNumbering !== current && !(ctx.isPlatformAdmin && ctx.impersonation)) {
          const tz = typeof row.settings?.timezone === "string" && isValidTimezone(row.settings.timezone)
            ? row.settings.timezone
            : DEFAULT_TIMEZONE;
          const [{ n } = { n: 0 }] = await ctx.db
            .select({ n: count() })
            .from(bundle)
            .where(and(eq(bundle.companyId, ctx.companyId), gte(bundle.createdAt, new Date(monthStartMs(tz, now().getTime())))));
          if (n > 0) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "Bundle numbering can only be changed in a month with no bundles yet. Ask support to switch it now.",
            });
          }
        }
      }
      for (const key of ["dieBands", "priceOnSalesOrder", "dieRequiredOnSalesOrder", "portalEnabled", "settingUp", "locale"] as const) {
        if (input[key] !== undefined) patch[key] = input[key];
      }
      if (input.requireCastOnBundle !== undefined) patch.requireCastOnBundle = input.requireCastOnBundle;
      if (input.dieRoom !== undefined) {
        patch.dieRoom = { ...((row.settings?.dieRoom ?? {}) as Record<string, unknown>), ...Object.fromEntries(Object.entries(input.dieRoom).filter(([, v]) => v !== undefined)) };
      }
      if (input.foundry !== undefined) {
        const next = applyFoundrySettingsEdit(readFloorSettings(row.settings).foundry, input.foundry, now().getTime());
        patch.foundry = { ...((row.settings?.foundry ?? {}) as Record<string, unknown>), ...next };
      }
      if (input.orderLeadDays !== undefined) patch.orderLeadDays = input.orderLeadDays;
      if (input.morningSummary !== undefined) {
        const was = readMorningSummarySettings(row.settings?.morningSummary);
        patch.morningSummary = {
          enabled: input.morningSummary.enabled ?? was.enabled,
          hour: input.morningSummary.hour ?? was.hour,
        };
      }
      if (input.ageing !== undefined) {
        const was = readFloorSettings(row.settings).ageing;
        const next = { ...was, ...Object.fromEntries(Object.entries(input.ageing).filter(([, v]) => v !== undefined)) };
        // Review m4: turning requireAgeing on with no day would strand every bundle in the yard; the day
        // defaults to today on the plant clock, so bundles packed before it still dispatch.
        if (next.requireAgeing && !next.requireAgeingSince) {
          const ymd = zonedYmd(companyTimezone(row.settings ?? {}), now().getTime());
          next.requireAgeingSince = `${ymd.year}-${String(ymd.month).padStart(2, "0")}-${String(ymd.day).padStart(2, "0")}`;
        }
        patch.ageing = { ...((row.settings?.ageing ?? {}) as Record<string, unknown>), ...next };
      }
      if (input.packingList !== undefined) {
        patch.packingList = {
          ...((row.settings?.packingList ?? {}) as Record<string, unknown>),
          ...(input.packingList.kgPerPiece !== undefined ? { kgPerPiece: input.packingList.kgPerPiece } : {}),
          ...(input.packingList.scope !== undefined ? { scope: input.packingList.scope } : {}),
        };
      }
      if (input.standards !== undefined) {
        const current = readFloorSettings(row.settings).standards;
        const next: Record<string, { standard: string; cml: string }> = { ...current };
        for (const [kind, pair] of Object.entries(input.standards)) {
          if (!pair) continue;
          if (pair.standard === "" && pair.cml === "") delete next[kind];
          else next[kind] = { standard: pair.standard, cml: pair.cml };
        }
        patch.standards = next;
      }
      if (input.driftGreenMaxBp !== undefined || input.driftAmberMaxBp !== undefined || input.recoveryBands !== undefined || input.pressBalanceWarnBp !== undefined) {
        const floor = readFloorSettings(row.settings);
        const drift = {
          greenMaxBp: input.driftGreenMaxBp ?? floor.drift.greenMaxBp,
          amberMaxBp: input.driftAmberMaxBp ?? floor.drift.amberMaxBp,
        };
        const problems = validateThresholds({
          drift: input.driftGreenMaxBp !== undefined || input.driftAmberMaxBp !== undefined ? drift : undefined,
          recoveryBands: input.recoveryBands,
          balanceWarnBp: input.pressBalanceWarnBp,
        });
        if (problems.length > 0) {
          throw new TRPCError({ code: "BAD_REQUEST", message: problems.map((p) => THRESHOLD_MESSAGES[p]).join(". ") });
        }
        if (input.driftGreenMaxBp !== undefined || input.driftAmberMaxBp !== undefined) {
          patch.driftGreenMaxBp = drift.greenMaxBp;
          patch.driftAmberMaxBp = drift.amberMaxBp;
        }
        if (input.recoveryBands !== undefined) patch.recoveryBands = input.recoveryBands;
        if (input.pressBalanceWarnBp !== undefined) {
          // One key inside `press`, patched in SQL against the row as it is then (council round 2).
          patch["press.balanceWarnBp"] = input.pressBalanceWarnBp;
        }
      }
      if (input.castSeriesStart !== undefined) {
        if (input.castSeriesStart !== null) {
          const [year, month] = input.castSeriesStart.period.split("-").map(Number) as [number, number];
          const used = await ctx.db
            .select({ id: cast.id })
            .from(cast)
            // A bought-in cast (OL-n) is not a cast of the plant's book (XE FOUNDRY fix round 1).
            .where(and(eq(cast.companyId, ctx.companyId), eq(cast.year, year), eq(cast.month, month), ne(cast.source, "bought_in")))
            .limit(1)
            .get();
          if (used) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "That month already has a cast; the book can only be continued before the first cast",
            });
          }
        }
        patch.castSeriesStart = input.castSeriesStart;
      }
      if (input.shifts !== undefined) {
        patch.shifts = await checkedShifts(ctx.db, ctx.companyId, input.shifts, readFloorSettings(row.settings).shifts);
      }
      const strict = input.requireStrongSignIn;
      const securitySent = strict !== undefined;
      // The general row is written for every other call (an empty one included, as before); a call that
      // only sends the security policy writes the security row alone, or nothing when it is unchanged.
      const generalRow = Object.keys(patch).length > 0 || !securitySent;
      // Council round 1, A3: only the keys this call names are written, against the row's value when the
      // write runs (`settingsPatchSql`), so a save that started before the owner changed the policy never
      // turns it back. The policy's own audit row is written only when the value it replaces differs, and
      // it is written BEFORE the key in the same batch, so it names the value actually replaced.
      const policyDiffers = securitySent ? sql`coalesce(json_extract(${company.settings}, '$.requireStrongSignIn'), 0) != ${strict ? 1 : 0}` : null;

      const [after] = await atomicBatchLast<{ settings: Record<string, unknown> | null }>(ctx.db, [
        ...(Object.keys(patch).length > 0
          ? [ctx.db.update(company).set({ settings: settingsPatchSql(patch) }).where(eq(company.id, ctx.companyId))]
          : []),
        ...(generalRow
          ? [
              auditInsert(ctx, {
                action: "company.settings.update",
                subjectType: "company",
                subjectId: ctx.companyId,
                meta: auditChange(patch, row.settings ?? {}),
              }),
            ]
          : []),
        // orrn buddy (delta round D-L4): dropping the rule ends the plant's grants whose sign-in method it refused, so a
        // password grant does not start working. Before the policy write and under its own guard, so a save that changes
        // nothing revokes nothing.
        ...(securitySent && policyDiffers && strict === false
          ? buddyRevokePlantStatements(
              ctx.db,
              { companyId: ctx.companyId, weakOnly: true, link: false, when: sql`exists (select 1 from ${company} where ${company.id} = ${ctx.companyId} and ${policyDiffers})` },
              "secure_sign_in_off",
              now(),
            )
          : []),
        ...(securitySent && policyDiffers
          ? [
              auditInsertGuarded(
                ctx,
                {
                  action: "company.security.update",
                  subjectType: "company",
                  subjectId: ctx.companyId,
                  meta: { requireStrongSignIn: { from: !strict, to: strict } },
                },
                { from: company, where: and(eq(company.id, ctx.companyId), policyDiffers) },
              ),
              ctx.db
                .update(company)
                .set({ settings: settingsPatchSql({ requireStrongSignIn: strict }) })
                .where(and(eq(company.id, ctx.companyId), policyDiffers)),
            ]
          : []),
        ctx.db.select({ settings: company.settings }).from(company).where(eq(company.id, ctx.companyId)),
      ]);

      return { settings: (after?.settings ?? {}) as Record<string, unknown> };
    }),

  /**
   * The plant's settings for screens and clients (FP-PF-05/06/09/13): the floor settings (tolerant
   * reader, defaults filled), the as-built keys, modules and today's production day. Not secret:
   * no spool keys (columns, not settings) and no backup keys.
   */
  getSettings: companyProcedure.query(async ({ ctx }) => {
    const row = await ctx.db
      .select({ settings: company.settings, modules: company.modules })
      .from(company)
      .where(eq(company.id, ctx.companyId))
      .get();
    if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Not found" });
    const raw = row.settings ?? {};
    const floor = readFloorSettings(raw);
    const day = productionDayWindow(raw, now().getTime());
    return {
      ...floor,
      lengthUnit: raw.lengthUnit === "inch" ? ("inch" as const) : ("mm" as const),
      /** The plant's own unit choices (what the Units tab edits) and the set every screen uses. */
      units: readUnitSettings(raw),
      resolvedUnits: screenPrefs(readUnitSettings(raw)),
      timezone: day.timezone,
      bundleNumbering: raw.bundleNumbering === "plant" ? ("plant" as const) : ("legacy" as const),
      plSeries: (raw.plSeries ?? null) as { prefix: string; start: number } | null,
      dcTolerancePct: typeof raw.dcTolerancePct === "number" ? raw.dcTolerancePct : null,
      orderToleranceBp: typeof raw.orderToleranceBp === "number" ? raw.orderToleranceBp : null,
      castSeriesStart: floor.castSeriesStart,
      /** The owner's morning mail (XE parity REG #82): off by default, 07:00 plant time. */
      morningSummary: readMorningSummarySettings(raw.morningSummary),
      /** The EFFECTIVE list (B1, `effectiveModules`), never the stored one. */
      modules: effectiveModules(Array.isArray(row.modules) ? row.modules : []),
      productionDay: {
        day: day.productionDay,
        startMs: day.startMs,
        endMs: day.endMs,
        shiftsSet: day.shiftsSet,
        shift: day.shift,
      },
    };
  }),

  /**
   * BIS designation and CM/L per profile kind, resolved for pack labels and certificates
   * (FP-PF-09): semi falls back to solid, a null kind uses solid, blank CM/L = no licence line.
   */
  standards: companyProcedure.query(async ({ ctx }) => {
    return companyStandards(ctx.db, ctx.companyId);
  }),

  membersUpdateRole: actionProcedure("member.updateRole")
    .input(z.object({ membershipId: z.string(), role: z.enum(companyRoles) }))
    .mutation(async ({ ctx, input }) => {
      refusePhoneSession(ctx.session);
      const targetMembership = await ctx.db.query.membership.findFirst({
        where: and(
          eq(membership.id, input.membershipId),
          eq(membership.companyId, ctx.companyId)
        )
      });

      if (!targetMembership) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Membership not found" });
      }

      const touchesOwner = targetMembership.role === "owner" || input.role === "owner";
      if (touchesOwner && ctx.role !== "owner") {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Only an owner can change owner roles",
        });
      }

      if (targetMembership.role === "owner" && input.role !== "owner") {
        await assertAnotherOwnerExists(ctx.db, ctx.companyId);
      }

      if (targetMembership.userId === ctx.session.user.id) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Cannot change your own role" });
      }
      const leavesFloor = !isPinRole(input.role);
      if (leavesFloor) {
        const target = await ctx.db.select({ email: user.email }).from(user).where(eq(user.id, targetMembership.userId)).get();
        // A PIN is their only way in, and this role cannot use one.
        if (target && hasNoEmail(target.email)) {
          throw new TRPCMetaError({ code: "PRECONDITION_FAILED", message: "This person signs in with a PIN. Invite them by email for this role.", meta: { reason: "PIN_ONLY" } });
        }
      }

      await atomicBatch(ctx.db, [
        // orrn buddy (security M4): any role change ends the person's buddy grants in this plant; a later
        // promotion back never revives one (buddy-revoke.ts).
        ...(input.role === targetMembership.role
          ? []
          : buddyRevokeStatements(ctx.db, { userId: targetMembership.userId, companyId: ctx.companyId }, "role_changed", now())),
        // A PIN does not wait for the person to come back to the floor.
        ...(leavesFloor ? pinGone(ctx.db, targetMembership.userId, ctx.companyId) : []),
        ctx.db
          .update(membership)
          .set({ role: input.role })
          .where(
            and(
              eq(membership.id, input.membershipId),
              eq(membership.companyId, ctx.companyId),
            ),
          ),
        auditInsert(ctx, {
          action: "member.updateRole",
          subjectType: "membership",
          subjectId: input.membershipId,
          meta: { userId: targetMembership.userId, from: targetMembership.role, to: input.role },
        }),
      ]);

      return { success: true };
    }),

  membersRemove: actionProcedure("member.remove")
    .input(z.object({ membershipId: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const targetMembership = await ctx.db.query.membership.findFirst({
        where: and(
          eq(membership.id, input.membershipId),
          eq(membership.companyId, ctx.companyId)
        )
      });

      if (!targetMembership) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Membership not found" });
      }

      if (targetMembership.role === "owner") {
        if (ctx.role !== "owner") {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "Only an owner can remove an owner",
          });
        }
        await assertAnotherOwnerExists(ctx.db, ctx.companyId);
      }

      if (targetMembership.userId === ctx.session.user.id) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Cannot remove yourself" });
      }

      await atomicBatch(ctx.db, [
        // orrn buddy (security M4): removal ends the person's buddy grants in this plant; a re-invite never
        // revives one (buddy-revoke.ts).
        ...buddyRevokeStatements(ctx.db, { userId: targetMembership.userId, companyId: ctx.companyId }, "membership_removed", now()),
        // Their PIN was for this plant only, and its username is free again.
        ...pinGone(ctx.db, targetMembership.userId, ctx.companyId),
        ctx.db
          .delete(membership)
          .where(
            and(
              eq(membership.id, input.membershipId),
              eq(membership.companyId, ctx.companyId),
            ),
          ),
        auditInsert(ctx, {
          action: "member.remove",
          subjectType: "membership",
          subjectId: input.membershipId,
          meta: { userId: targetMembership.userId, role: targetMembership.role },
        }),
      ]);

      return { success: true };
    }),
});

type ShiftInput = { id?: string; name: string; seq: number; startMin: number; endMin: number };

/**
 * FP-PF-05 rules on a submitted shift list: ids for new shifts, every validateShifts rule (a gap
 * names the missing minutes), and a shift any press run cites cannot be deleted.
 */
async function checkedShifts(db: OrrnDb, companyId: string, input: ShiftInput[], stored: Shift[]): Promise<Shift[]> {
  const shifts: Shift[] = input.map((s) => ({
    id: s.id ?? crypto.randomUUID(),
    name: s.name.trim(),
    seq: s.seq,
    startMin: s.startMin,
    endMin: s.endMin,
  }));
  const errors = validateShifts(shifts);
  if (errors.length > 0) {
    const gap = errors.includes("gap_or_overlap") ? shiftGapMinutes(shifts) : null;
    throw new TRPCError({ code: "BAD_REQUEST", message: shiftErrorMessage(errors[0]!, gap) });
  }
  const kept = new Set(shifts.map((s) => s.id));
  const removed = stored.filter((s) => !kept.has(s.id));
  if (removed.length > 0) {
    const cited = await db
      .select({ shiftId: pressRun.shiftId })
      .from(pressRun)
      .where(and(eq(pressRun.companyId, companyId), inArray(pressRun.shiftId, removed.map((s) => s.id))))
      .limit(1)
      .get();
    if (cited) {
      const name = removed.find((s) => s.id === cited.shiftId)?.name ?? "";
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `Shift ${name} has press runs; rename it instead of deleting it`,
      });
    }
  }
  return shifts;
}

/** A company must always keep at least one owner besides the one being changed. */
async function assertAnotherOwnerExists(db: OrrnDb, companyId: string) {
  const [row] = await db
    .select({ n: count() })
    .from(membership)
    .where(and(eq(membership.companyId, companyId), eq(membership.role, "owner")));
  if ((row?.n ?? 0) <= 1) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "A company needs at least one owner",
    });
  }
}
