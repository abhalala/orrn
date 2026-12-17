import { isPinRole } from "@orrn/domain";
import type { createDb } from "@orrn/db";
import { company, membership, platformAdmin } from "@orrn/db/schema";
import { userPin } from "@orrn/db/schema/auth";
import type { CompanyRole } from "@orrn/db/schema/tenant";
import { and, desc, eq, sql } from "drizzle-orm";

import { resolveImpersonation } from "./impersonation";

type Db = ReturnType<typeof createDb>;

/**
 * Active company for users in more than one plant (spec P10). Honoured only
 * when the user has a membership in that (active) company; naming any other
 * company rejects the request (ruling RP2: never a silent fallback).
 */
export const COMPANY_HEADER = "x-orrn-company";

/**
 * Header read on every request. When present AND the requesting user is a
 * platform admin with a valid, non-revoked grant, we override `companyId` /
 * `role` / `membership` to that company.
 */
export const IMPERSONATE_HEADER = "x-orrn-impersonate-company";

export type ImpersonationInfo = {
  /** The platform admin user id that initiated the impersonation. */
  actorUserId: string;
  /** The companyId being impersonated (also reflected in ctx.companyId). */
  companyId: string;
  /** Active grant backing this session. */
  grantId: string;
  expiresAt: Date;
};

export type ActiveMembership = {
  id: string;
  companyId: string;
  role: CompanyRole;
  companyStatus: "pending" | "active" | "suspended";
  /**
   * The plant requires secure sign-in (`company.settings.requireStrongSignIn`; council round 1, A4):
   * `companyProcedure` accepts only a session made with a passkey, Google or the authenticator code.
   * Absent on an impersonation membership (support is never held by it).
   */
  requireStrongSignIn?: boolean;
  /** The plant takes sessions made with a WhatsApp code (`company.settings.whatsappOtpLogin`, off by default). */
  whatsappOtpLogin?: boolean;
  /** The plant takes sessions made with a PIN (`company.settings.pinLogin`, off by default) and it set this person's PIN. */
  pinLogin?: boolean;
};

/** The session was made with a username and a PIN (`@orrn/auth` pin.ts). */
export const isPinSession = (ctx: { session?: { session: unknown } | null }): boolean =>
  (ctx.session?.session as { signInMethod?: unknown } | undefined)?.signInMethod === "pin";

/**
 * A session is per person and the switch is per plant, so this is checked on every tenant call: a PIN taken by one
 * plant never opens another, and switching PINs off, or moving the person off the floor roles, ends the access of PIN sessions.
 */
export function pinSessionRefused(ctx: {
  session?: { session: unknown; user?: unknown } | null;
  impersonation?: unknown;
  membership?: ActiveMembership | null;
}): boolean {
  if (!isPinSession(ctx)) return false;
  // Turning on the authenticator app ends the PIN, and the sessions it made.
  if ((ctx.session?.user as { twoFactorEnabled?: unknown } | undefined)?.twoFactorEnabled === true) return true;
  return Boolean(ctx.impersonation) || ctx.membership?.pinLogin !== true || !isPinRole(ctx.membership.role);
}

/**
 * Signed in with a temporary PIN: until the person chooses their own, `authedProcedure` opens only
 * `PIN_CHANGE_PATHS` (index.ts). Anything that reads a session outside it must ask this too.
 */
export const pinChangeDue = (ctx: { session?: { session: unknown } | null; pinTemporary?: boolean }): boolean => isPinSession(ctx) && ctx.pinTemporary === true;

/**
 * The user's memberships in active companies, most recent first: the company
 * last chosen with `company.switch`, else the newest membership.
 */
export async function listActiveMemberships(db: Db, userId: string, opts: { pinSession?: boolean } = {}) {
  const rows = await db
    .select({
      id: membership.id,
      companyId: membership.companyId,
      role: membership.role,
      companyStatus: company.status,
      name: company.name,
      /** Null while this plant's onboarding is open for the person (plan 2026-11-18, Task 9). */
      onboardedAt: membership.onboardedAt,
      /** 1 when the plant requires secure sign-in (council round 1, A4). */
      strict: sql<number | null>`json_extract(${company.settings}, '$.requireStrongSignIn')`,
      /** 1 when the plant takes WhatsApp codes. */
      whatsappOtp: sql<number | null>`json_extract(${company.settings}, '$.whatsappOtpLogin')`,
      /** 1 when the plant takes PINs. */
      pin: sql<number | null>`json_extract(${company.settings}, '$.pinLogin')`,
      /** 1 when this plant set the person's PIN: the only plant a PIN session is in. */
      pinPlant: sql<number>`exists (select 1 from ${userPin} where ${userPin.userId} = ${membership.userId} and ${userPin.companyId} = ${membership.companyId})`,
    })
    .from(membership)
    .innerJoin(company, eq(company.id, membership.companyId))
    .where(and(eq(membership.userId, userId), eq(company.status, "active")))
    .orderBy(desc(membership.lastActiveAt), desc(membership.createdAt), desc(membership.id));
  return opts.pinSession ? rows.filter((m) => Number(m.pinPlant) === 1) : rows;
}

/**
 * Resolve the tenant half of the request context from the signed-in user and
 * the two request headers. Pure DB + header logic (no Better Auth), so tests
 * exercise exactly what production runs.
 */
export async function resolveTenantContext(
  db: Db,
  input: { userId: string | null | undefined; companyHeader?: string | null; impersonateHeader?: string | null; pinSession?: boolean },
) {
  const { userId } = input;
  const memberships = userId ? await listActiveMemberships(db, userId, { pinSession: input.pinSession }) : [];
  const requested = input.companyHeader
    ? memberships.find((m) => m.companyId === input.companyHeader)
    : undefined;
  const chosen = requested ?? memberships[0];
  const ownMember: ActiveMembership | null = chosen
    ? {
        id: chosen.id,
        companyId: chosen.companyId,
        role: chosen.role,
        companyStatus: chosen.companyStatus,
        requireStrongSignIn: Number(chosen.strict) === 1,
        whatsappOtpLogin: Number(chosen.whatsappOtp) === 1,
        pinLogin: Number(chosen.pin) === 1 && Number(chosen.pinPlant) === 1,
      }
    : null;

  const [platform] = userId
    ? await db
        .select({ userId: platformAdmin.userId, role: platformAdmin.role })
        .from(platformAdmin)
        .where(eq(platformAdmin.userId, userId))
        .limit(1)
    : [];

  const isPlatformAdmin = Boolean(platform);
  const platformRole = platform?.role ?? null;

  // Read apart from the membership, so a PIN session without one is held too.
  const pinTemporary =
    userId && input.pinSession ? (await db.select({ temporary: userPin.temporary }).from(userPin).where(eq(userPin.userId, userId)).get())?.temporary === true : false;

  let impersonation: ImpersonationInfo | null = null;
  let effectiveMember: ActiveMembership | null = ownMember;
  let effectiveCompanyId: string | null = ownMember?.companyId ?? null;
  let effectiveRole: CompanyRole | null = ownMember?.role ?? null;
  let impersonationHeaderRejected = false;
  // RP2: a named company the user can't act in is an error, not a fallback.
  let companyHeaderRejected = Boolean(input.companyHeader) && !requested;

  if (input.impersonateHeader) {
    const resolved = await resolveImpersonation(db, {
      userId: userId ?? undefined,
      isPlatformAdmin,
      platformRole,
      targetCompanyId: input.impersonateHeader,
    });

    if (!resolved.ok || !userId) {
      impersonationHeaderRejected = true;
    } else {
      effectiveMember = {
        id: `impersonation:${resolved.companyId}`,
        companyId: resolved.companyId,
        role: "owner",
        companyStatus: resolved.companyStatus,
      };
      effectiveCompanyId = resolved.companyId;
      effectiveRole = "owner";
      // Impersonation picks the company itself; the plant header is irrelevant.
      companyHeaderRejected = false;
      impersonation = {
        actorUserId: userId,
        companyId: resolved.companyId,
        grantId: resolved.grantId,
        expiresAt: resolved.expiresAt,
      };
    }
  }

  return {
    membership: effectiveMember,
    companyId: effectiveCompanyId,
    role: effectiveRole,
    isPlatformAdmin,
    platformRole,
    impersonation,
    impersonationHeaderRejected,
    companyHeaderRejected,
    // Optional in the type so contexts built elsewhere (buddy grants, tests) need not name it.
    ...({ pinTemporary } as { pinTemporary?: boolean }),
  };
}
