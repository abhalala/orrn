import { TRPCError } from "@trpc/server";
import { and, asc, eq, isNotNull, isNull, ne, sql } from "drizzle-orm";
import { z } from "zod";

import { buddyRevokeStatements } from "@orrn/auth/buddy-revoke";
import { hashPassword } from "@orrn/auth/password";
import { account, passkey, session as sessionTable, user, userPin } from "@orrn/db/schema/auth";
import { company, membership } from "@orrn/db/schema/tenant";
import { createAuth } from "@orrn/auth";
import { PHONE_SESSION_MESSAGE } from "@orrn/auth/enrolment-guard";
import { phoneSignInOffered } from "@orrn/auth/phone-otp";
import { passkeyConfigForEnv } from "@orrn/auth/passkey-config";
import { hashPin, isSamePin, pinSignInOffered } from "@orrn/auth/pin";
import { hasNoEmail } from "@orrn/auth/pin-roles";
import { isStrongSession } from "@orrn/auth/session-method";
import { hasStrongMethod, plantRequiresStrongSignIn, signInMethodsFor } from "@orrn/auth/sign-in-methods";
import { env } from "@orrn/env/server";
import { effectiveModules, readUnitSettings, screenPrefs } from "@orrn/domain";
import type { LengthUnit } from "../lib/length";

import { atomicBatch, type SqliteBatchItem } from "../lib/atomic";
import { auditInsert, auditInsertGuarded } from "../lib/audit";
import { settingsPatchSql } from "../lib/companySettings";
import { can, type MemberNavOrder } from "../lib/permissions";
import { TRPCMetaError } from "../lib/errorMeta";
import { assertPinChoice, pinInput } from "../lib/pinChoice";
import { isPinSession, listActiveMemberships, pinChangeDue, pinSessionRefused } from "../lib/tenantContext";
import { buddyAccess, buddyOn } from "../lib/buddy/access";
import { now } from "../lib/clock";
import type { Context } from "../context";
import { authedProcedure, companyProcedure, publicProcedure, router, phoneSignInTaken } from "../index";
import { phoneSignInRouter } from "./phoneSignIn";

const navOrderInput = z
  .strictObject({
    order: z.array(z.string().min(1).max(40)).max(60),
    moreFrom: z.string().min(1).max(40).nullable().optional(),
    expectCompanyId: z.string().min(1).max(64).optional(),
  })
  .superRefine((value, ctx) => {
    if (new Set(value.order).size !== value.order.length) {
      ctx.addIssue({ code: "custom", message: "Menu items must not repeat", path: ["order"] });
    }
    if (value.order.length > 0 && value.moreFrom != null && !value.order.includes(value.moreFrom)) {
      ctx.addIssue({ code: "custom", message: "The More divider must name a menu item", path: ["moreFrom"] });
    }
  });

/** A person has a handful of passkeys; the settings list stays bounded all the same. */
const PASSKEY_LIST_LIMIT = 50;

function readPreferences(value: unknown): Record<string, unknown> {
  try {
    const parsed = typeof value === "string" ? JSON.parse(value) : value;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const prototype = Object.getPrototypeOf(parsed);
    return prototype === Object.prototype || prototype === null ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function readNavOrder(preferences: unknown): MemberNavOrder | null {
  const nav = readPreferences(preferences).nav;
  if (!nav || typeof nav !== "object" || Array.isArray(nav)) return null;
  const saved = nav as Record<string, unknown>;
  if (saved.v !== 1 || !Array.isArray(saved.order) || saved.order.length === 0 || saved.order.length > 60) return null;
  if (
    saved.order.some(
      (key) => typeof key !== "string" || key.length === 0 || key.length > 40,
    ) ||
    new Set(saved.order).size !== saved.order.length
  ) {
    return null;
  }
  const order = saved.order as string[];
  if (saved.moreFrom === null) return { order, moreFrom: null };
  if (typeof saved.moreFrom === "string" && order.includes(saved.moreFrom)) return { order, moreFrom: saved.moreFrom };
  return { order };
}

/**
 * Single source of truth for client-side identity + tenancy.
 *
 * Web and native clients call `auth.me` once via the route guard / app shell,
 * and read role + company + platform flag from the returned shape rather than
 * piecing it together from `authClient.useSession()`.
 */
/** See `completeOnboarding`: may this session write the plant's onboarding keys (council round 2, N-M1)? */
async function companyKeysAllowed(
  ctx: { db: Parameters<typeof signInMethodsFor>[0]; impersonation?: unknown; membership?: Context["membership"]; session: { session: unknown } },
  userId: string,
): Promise<boolean> {
  if (!phoneSignInTaken(ctx)) return false;
  if (pinSessionRefused(ctx)) return false;
  if (ctx.impersonation || ctx.membership?.requireStrongSignIn !== true) return true;
  if (isStrongSession((ctx.session.session as { signInMethod?: unknown }).signInMethod)) return true;
  return !hasStrongMethod(await signInMethodsFor(ctx.db, userId));
}

/** A session made with a PIN never changes how the person signs in. */
function refusePinSession(ctx: Parameters<typeof isPinSession>[0]) {
  if (isPinSession(ctx)) throw new TRPCError({ code: "FORBIDDEN", message: "You signed in with a PIN. Sign in another way to change how you sign in." });
}

export const authRouter = router({
  /**
   * Public: which sign-in methods the sign-in screen may offer on this stage. Google only when both
   * of its secrets are set; the passkey relying party is the web host (`passkey-config.ts`, the same
   * value the auth plugin uses). `native`: whether each phone app's passkey association is set up
   * on this stage (the iOS Team ID is bound; the Android key hash is an allowed origin); the phone
   * hides its passkey button otherwise. `whatsapp`: the stage can send codes and some plant takes them. `pin`: some
   * plant on this stage takes PINs. Which plant is never said. Never add a secret or a per-user fact here: anyone can call it.
   */
  methods: publicProcedure.query(async ({ ctx }) => ({
    google: Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET),
    passkey: { rpID: passkeyConfigForEnv(env).rpID },
    native: { ios: Boolean(env.ORRN_APPLE_TEAM_ID?.trim()), android: Boolean(env.ANDROID_APK_KEY_HASH?.trim()) },
    whatsapp: await phoneSignInOffered(ctx.db as never, env),
    pin: await pinSignInOffered(ctx.db),
  })),

  phone: phoneSignInRouter,

  me: authedProcedure.query(async ({ ctx }) => {
    const userId = ctx.session.user.id;

    const userRow = await ctx.db
      .select({
        onboardingCompleted: user.onboardingCompleted,
        twoFactorEnabled: user.twoFactorEnabled,
        mustChangePassword: user.mustChangePassword,
      })
      .from(user)
      .where(eq(user.id, userId))
      .get();

    // A magic-link account (waitlist approval) has no credential password until
    // the welcome stepper sets one (Task 17 fix round 1). A passkey or Google is a
    // way in too (plan 2026-11-18): the stepper asks for a password only when the
    // account has none of the three (`needsPassword` on the web).
    const methods = await signInMethodsFor(ctx.db, userId);

    const companyRow =
      ctx.membership && ctx.companyId
        ? (
            await ctx.db
              .select({
                id: company.id,
                name: company.name,
                slug: company.slug,
                status: company.status,
                plan: company.plan,
                modules: company.modules,
                settings: company.settings,
              })
              .from(company)
              .where(eq(company.id, ctx.companyId))
              .limit(1)
          )[0] ?? null
        : null;

    const ownMembership =
      companyRow && ctx.companyId
        ? await ctx.db
            .select({ preferences: sql<unknown>`${membership.preferences}` })
            .from(membership)
            .where(and(eq(membership.companyId, ctx.companyId), eq(membership.userId, userId)))
            .get()
        : null;

    // `setupPending`: this plant's onboarding is still open for the person (`membership.onboarded_at`
    // is null; plan 2026-11-18, Task 9). The plant picker marks such a plant "Setup pending".
    const memberships = (await listActiveMemberships(ctx.db, userId, { pinSession: isPinSession(ctx) })).map((m) => ({
      companyId: m.companyId,
      name: m.name,
      role: m.role,
      setupPending: m.onboardedAt == null,
    }));
    // The active plant's own membership. An impersonating admin has none in the plant: nothing is
    // pending for them there.
    const activeSetupPending = ctx.impersonation
      ? false
      : (memberships.find((m) => m.companyId === ctx.companyId)?.setupPending ?? false);

    // The floating buddy (design 2026-11-18, §13): on this stage, the role may, the plant is listed, and
    // the person connected Hermes here. Never for an impersonating admin.
    // Never fails `auth.me` (review N4): the buddy tables may be missing when the app deploys before its migrations.
    // The plant row above is reused, and a role that may not use the buddy reads nothing more.
    let buddy = false;
    if (companyRow && ctx.role) {
      try {
        buddy = buddyOn(await buddyAccess(ctx, { plant: { slug: companyRow.slug, status: companyRow.status } }));
      } catch (error) {
        console.error("auth.me: buddy state unreadable", error instanceof Error ? error.name : "unknown");
      }
    }

    return {
      user: {
        id: userId,
        name: ctx.session.user.name,
        // An operator without an email reads as their username.
        email: hasNoEmail(ctx.session.user.email)
          ? ((await ctx.db.select({ username: userPin.username }).from(userPin).where(eq(userPin.userId, userId)).get())?.username ?? "")
          : ctx.session.user.email,
        /** Signed in with a username and PIN: a way in of its own, which only their manager changes. */
        pinSession: isPinSession(ctx),
        /** That PIN was temporary: nothing else opens until they choose their own (`changeInitialPin`). */
        mustChangePin: pinChangeDue(ctx),
        image: ctx.session.user.image ?? null,
        onboardingCompleted: userRow?.onboardingCompleted ?? false,
        twoFactorEnabled: userRow?.twoFactorEnabled ?? false,
        mustChangePassword: userRow?.mustChangePassword ?? false,
        hasPassword: methods.password,
        hasPasskey: methods.passkeys > 0,
        hasGoogle: methods.google,
      },
      company:
        companyRow && ctx.role
          ? {
              id: companyRow.id,
              name: companyRow.name,
              slug: companyRow.slug,
              status: companyRow.status,
              plan: companyRow.plan,
              /** The EFFECTIVE list (B1): every module that is on, spelled out, so old phones keep their tabs. */
              modules: effectiveModules(companyRow.modules),
              role: ctx.role,
              // A session made with a WhatsApp code in a plant that takes none gets no settings, only the plant's name.
              settings: (phoneSignInTaken(ctx) ? (companyRow.settings ?? {}) : {}) as { lengthUnit?: LengthUnit; [key: string]: unknown },
              /** Units and formats every screen of this plant uses (default, then the plant's choice). */
              units: screenPrefs(readUnitSettings(companyRow.settings)),
              navOrder: readNavOrder(ownMembership?.preferences),
              /** The plant requires a strong method of every member (Settings > Security, spec Amendment item 3). */
              requireStrongSignIn: (companyRow.settings as Record<string, unknown> | null)?.requireStrongSignIn === true,
              /** This plant's onboarding is still open for the person (their membership's `onboarded_at` is null). */
              setupPending: activeSetupPending,
            }
          : null,
      /** Every active company this user belongs to, most recent first (spec P10). */
      memberships,
      isPlatformAdmin: ctx.isPlatformAdmin,
      platformRole: ctx.platformRole,
      impersonation: ctx.impersonation
        ? {
            actorUserId: ctx.impersonation.actorUserId,
            companyId: ctx.impersonation.companyId,
            grantId: ctx.impersonation.grantId,
            expiresAt: ctx.impersonation.expiresAt.toISOString(),
          }
        : null,
      buddy,
    };
  }),

  /**
   * The signed-in person's own sign-in methods, for Settings > Sign-in (plan 2026-11-18). Passkeys
   * are listed by row id, name and dates only: never the credential id or the public key. The
   * plugin's table keeps no last-use time, so `lastUsedAt` is null until it does.
   * `requiredByPlant`: an active plant of theirs requires secure sign-in, so the last strong method
   * cannot be removed (COMPANY_REQUIRES_STRONG_METHOD, sign-in-methods.ts). `emailVerified`: whether
   * linking Google would clear the other methods first (it does for an unconfirmed email).
   */
  signInMethods: authedProcedure.query(async ({ ctx }) => {
    const userId = ctx.session.user.id;
    const [methods, passkeys, requiredByPlant, userRow] = await Promise.all([
      signInMethodsFor(ctx.db, userId),
      ctx.db
        .select({ id: passkey.id, name: passkey.name, createdAt: passkey.createdAt })
        .from(passkey)
        .where(eq(passkey.userId, userId))
        .orderBy(asc(passkey.createdAt), asc(passkey.id))
        .limit(PASSKEY_LIST_LIMIT)
        .all(),
      plantRequiresStrongSignIn(ctx.db, userId),
      ctx.db.select({ emailVerified: user.emailVerified }).from(user).where(eq(user.id, userId)).get(),
    ]);
    return {
      password: methods.password,
      authenticator: methods.authenticator,
      google: methods.google,
      passkeys: passkeys.map((p) => ({
        id: p.id,
        name: p.name ?? null,
        createdAt: p.createdAt ?? new Date(0),
        lastUsedAt: null as Date | null,
      })),
      requiredByPlant,
      /** Linking Google to an unconfirmed email removes the other methods (google-guard.ts), so Settings warns first. */
      emailVerified: userRow?.emailVerified === true,
    };
  }),

  setNavOrder: companyProcedure.input(navOrderInput).mutation(async ({ ctx, input }) => {
    if (input.expectCompanyId && input.expectCompanyId !== ctx.companyId) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "The plant changed. Open the menu again and arrange it for this plant.",
      });
    }
    const userId = ctx.session.user.id;
    const current = await ctx.db
      .select({ id: membership.id, preferences: sql<unknown>`${membership.preferences}` })
      .from(membership)
      .where(and(eq(membership.companyId, ctx.companyId), eq(membership.userId, userId)))
      .get();
    if (!current) {
      throw new TRPCError({ code: "FORBIDDEN", message: "Company membership required" });
    }

    const preferences = { ...readPreferences(current.preferences) };
    if (input.order.length === 0) {
      delete preferences.nav;
    } else {
      preferences.nav = {
        v: 1,
        order: input.order,
        ...(input.moreFrom !== undefined ? { moreFrom: input.moreFrom } : {}),
      };
    }

    await ctx.db
      .update(membership)
      .set({ preferences })
      .where(and(eq(membership.id, current.id), eq(membership.companyId, ctx.companyId), eq(membership.userId, userId)));
    return { success: true };
  }),

  setPassword: authedProcedure
    .input(z.object({ password: z.string().min(8) }))
    .mutation(async ({ ctx, input }) => {
      if ((ctx.session.session as { signInMethod?: unknown }).signInMethod === "whatsapp") {
        throw new TRPCError({ code: "FORBIDDEN", message: PHONE_SESSION_MESSAGE });
      }
      refusePinSession(ctx);
      // First password for a magic-link account only. Better Auth refuses a
      // second one with a generic 500; say CONFLICT so the welcome stepper can
      // move on instead of showing a crash (Task 17).
      const existing = await ctx.db
        .select({ id: account.id })
        .from(account)
        .where(
          and(
            eq(account.userId, ctx.session.user.id),
            eq(account.providerId, "credential"),
            isNotNull(account.password),
          ),
        )
        .get();
      if (existing) {
        throw new TRPCError({ code: "CONFLICT", message: "A password is already set for this account" });
      }

      const auth = createAuth();
      await auth.api.setPassword({
        body: {
          newPassword: input.password,
        },
        headers: ctx.request.headers,
      });

      await atomicBatch(ctx.db, [
        ctx.db
          .update(user)
          .set({ mustChangePassword: false })
          .where(eq(user.id, ctx.session.user.id)),
        auditInsert(ctx, {
          action: "auth.password_set",
          subjectType: "user",
          subjectId: ctx.session.user.id,
        }),
      ]);

      return { success: true };
    }),

  /**
   * Force-change flow for users provisioned with a temporary password.
   * The user has a live session (signed in with the temp password) and is
   * required to rotate it before reaching any protected screen.
   *
   * Bypasses Better Auth's `changePassword` (which would need the current
   * password) by writing directly to the credential row, then atomically
   * clearing `must_change_password`, revoking every other session and every
   * buddy grant of the user and emitting an audit row.
   *
   * Only callable while `must_change_password` is set: otherwise any stolen
   * session could rotate the password without knowing the current one.
   */
  changeInitialPassword: authedProcedure
    .input(z.object({ newPassword: z.string().min(8) }))
    .mutation(async ({ ctx, input }) => {
      refusePinSession(ctx);
      const userId = ctx.session.user.id;

      const flagRow = await ctx.db
        .select({ mustChangePassword: user.mustChangePassword })
        .from(user)
        .where(eq(user.id, userId))
        .get();
      if (!flagRow?.mustChangePassword) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Password change is not required for this account",
        });
      }

      const credential = await ctx.db
        .select({ id: account.id })
        .from(account)
        .where(and(eq(account.userId, userId), eq(account.providerId, "credential")))
        .get();

      if (!credential) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "No credential account found for this user",
        });
      }

      const hashed = await hashPassword(input.newPassword);
      const currentSessionId = ctx.session.session?.id;

      await atomicBatch(ctx.db, [
        ctx.db
          .update(account)
          .set({ password: hashed, updatedAt: new Date() })
          .where(eq(account.id, credential.id)),
        ctx.db
          .update(user)
          .set({ mustChangePassword: false })
          .where(eq(user.id, userId)),
        // Revoke every other session (e.g. whoever knew the temporary
        // password); keep the one performing the change.
        currentSessionId
          ? ctx.db
              .delete(sessionTable)
              .where(and(eq(sessionTable.userId, userId), ne(sessionTable.id, currentSessionId)))
          : ctx.db.delete(sessionTable).where(eq(sessionTable.userId, userId)),
        // orrn buddy: whoever knew the temporary password may have connected Hermes too, so the person's buddy
        // grants end with the sessions, in this batch (@orrn/auth/buddy-revoke, `password_changed`).
        ...buddyRevokeStatements(ctx.db, { userId }, "password_changed", now()),
        auditInsert(ctx, {
          action: "auth.password_force_change",
          subjectType: "user",
          subjectId: userId,
        }),
      ]);

      return { success: true };
    }),

  /**
   * The person's own PIN in place of the temporary one they signed in with (docs/PIN_LOGIN.md). Only from a session that
   * PIN made, so nothing else is asked for; a manager who set another one meanwhile wins. Ends the other sessions the
   * temporary PIN made, and its count of wrong tries.
   */
  changeInitialPin: companyProcedure.input(z.strictObject({ pin: pinInput })).mutation(async ({ ctx, input }) => {
    const userId = ctx.session.user.id;
    const mine = and(eq(userPin.userId, userId), eq(userPin.companyId, ctx.companyId));
    const held = await ctx.db.select({ pinHash: userPin.pinHash, temporary: userPin.temporary }).from(userPin).where(mine).get();
    if (!isPinSession(ctx) || !held?.temporary) throw new TRPCError({ code: "FORBIDDEN", message: "Your PIN doesn't need changing. Ask your manager for a new one." });
    assertPinChoice(input.pin);
    if (await isSamePin(env.BETTER_AUTH_SECRET, userId, input.pin, held.pinHash)) {
      throw new TRPCMetaError({ code: "BAD_REQUEST", message: "Choose a PIN that's different from the temporary one", meta: { reason: "PIN_SAME" } });
    }
    const pinHash = await hashPin(env.BETTER_AUTH_SECRET, userId, input.pin);
    const written = and(mine, eq(userPin.pinHash, pinHash));
    // A manager's reset ends this session in its own batch, so a session that is gone may not replace the PIN they set.
    const live = sql`exists (select 1 from ${sessionTable} where ${sessionTable.id} = ${ctx.session.session.id})`;
    await atomicBatch(ctx.db, [
      ctx.db
        .update(userPin)
        .set({ pinHash, temporary: false, failures: 0, wrongTotal: 0, setAt: now() })
        .where(and(mine, eq(userPin.pinHash, held.pinHash), eq(userPin.temporary, true), live)),
      ctx.db
        .delete(sessionTable)
        .where(and(eq(sessionTable.userId, userId), eq(sessionTable.signInMethod, "pin"), ne(sessionTable.id, ctx.session.session.id), sql`exists (select 1 from ${userPin} where ${written})`)),
      auditInsertGuarded(ctx, { action: "auth.pin.change", subjectType: "user", subjectId: userId }, { from: userPin, where: written }),
    ]);
    if (!(await ctx.db.select({ userId: userPin.userId }).from(userPin).where(written).get())) {
      throw new TRPCError({ code: "CONFLICT", message: "Your PIN was changed meanwhile. Sign in again." });
    }
    return { success: true };
  }),

  completeOnboarding: authedProcedure
    .input(
      z.object({
        facilityLocation: z.string().trim().min(1).max(200).optional(),
        primaryContact: z.string().trim().min(1).max(64).optional(),
        timezone: z.string().trim().min(1).max(64).optional(),
        pressCount: z.number().int().min(0).max(500).default(0),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;

      // Company fields (facility, contact, timezone, press count) are company
      // settings: only roles that may update settings write them, and they
      // must send them. Everyone else just marks their own onboarding done and
      // may send nothing (the welcome stepper's last step); company inputs are
      // ignored for them.
      const mayUpdateSettings = Boolean(
        ctx.companyId &&
          can({ company: ctx.role ? { role: ctx.role } : null, isPlatformAdmin: false }, "settings.update"),
      );
      // Council round 2 (Claude N-M1): this is an `auth.*` procedure, open to a weak session so the secure
      // step can finish; the company keys are written only when the session could write settings anyway:
      // a strong session, a plant that does not require secure sign-in, a person with no strong method
      // yet (the welcome case: the secure step comes first), or an impersonating admin. Otherwise only
      // the onboarding is marked done.
      const canWriteCompany = mayUpdateSettings && (await companyKeysAllowed(ctx, userId));
      if (canWriteCompany && (!input.facilityLocation || !input.primaryContact || !input.timezone)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Location, contact phone and time zone are required",
        });
      }

      // Onboarding is per plant (plan 2026-11-18, Task 9): only the active plant's membership is marked,
      // keyed on (this user, the active plant) so an impersonation grant (no membership of the actor in
      // the plant) marks nothing; the first time is kept. The user flag is still written for older
      // clients that read it.
      const statements: SqliteBatchItem[] = [
        ctx.db
          .update(user)
          .set({ onboardingCompleted: true })
          .where(eq(user.id, userId)),
      ];
      if (ctx.companyId && !ctx.impersonation) {
        statements.push(
          ctx.db
            .update(membership)
            .set({ onboardedAt: new Date() })
            .where(and(eq(membership.userId, userId), eq(membership.companyId, ctx.companyId), isNull(membership.onboardedAt))),
        );
      }

      if (canWriteCompany && ctx.companyId) {
        // Council round 1, A3: only these four keys, against the row's value when the write runs, so a
        // policy the owner changed meanwhile is never turned back by a stale copy.
        statements.push(
          ctx.db
            .update(company)
            .set({
              settings: settingsPatchSql({
                facilityLocation: input.facilityLocation,
                primaryContact: input.primaryContact,
                timezone: input.timezone,
                pressCount: input.pressCount,
              }),
            })
            .where(eq(company.id, ctx.companyId)),
          auditInsertGuarded(
            ctx,
            {
              action: "settings.update",
              subjectType: "company",
              subjectId: ctx.companyId,
              meta: { via: "onboarding" },
            },
            { from: company, where: eq(company.id, ctx.companyId) },
          ),
        );
      }

      await atomicBatch(ctx.db, statements);

      return { success: true };
    }),
});
