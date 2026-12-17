/**
 * `auth.phone.*`: sign-in with a WhatsApp code (docs/WHATSAPP_OTP.md). The sign-in page asks for a code here
 * (`requestCode`, public) and types it into Better Auth's `/sign-in/phone-number` (`@orrn/auth/phone-sign-in`).
 * Settings > Sign-in proves the person's own number (`startVerify`, `confirmVerify`) and removes it.
 */
import { TRPCError } from "@trpc/server";
import { isNotNull, and, eq, ne, or } from "drizzle-orm";
import { z } from "zod";

import { otpSenderFor } from "@orrn/auth/otp-sender";
import { toE164 } from "@orrn/auth/phone-number";
import { phoneSignInAllowed, redeemOtp, sendLoginCode, sendOtp } from "@orrn/auth/phone-otp";
import { phoneCallAllowed } from "@orrn/auth/phone-sign-in";
import { membership, phoneOtp, session as sessionTable, userPhone } from "@orrn/db/schema";
import { env } from "@orrn/env/server";

import type { Context } from "../context";
import { authedProcedure, publicProcedure, router } from "../index";
import { atomicBatch } from "../lib/atomic";
import { auditInsert } from "../lib/audit";
import { now } from "../lib/clock";
import { TRPCMetaError } from "../lib/errorMeta";
import { FRESH_SIGN_IN_NEEDED } from "./buddy";

const FRESH_MS = 10 * 60 * 1000;
const phoneInput = z.string().trim().min(8).max(24);
const BUSY = "Too many requests. Try again in a few minutes.";

type Person = Pick<Context, "db" | "impersonation" | "session"> & { via?: unknown };

/** A tool token or an impersonating platform admin never reads or changes a person's sign-in number. */
function assertPerson(ctx: Person): string {
  if (ctx.via !== undefined || ctx.impersonation || !ctx.session) {
    throw new TRPCError({ code: "FORBIDDEN", message: "You don't have permission to do that" });
  }
  return ctx.session.user.id;
}

/** Adding a number adds a way in, so it needs a sign-in from the last minutes, made another way than by a code. */
async function assertMayVerify(ctx: Person): Promise<string> {
  const userId = assertPerson(ctx);
  const session = ctx.session!.session as { signInMethod?: unknown; createdAt?: string | Date } | undefined;
  const age = now().getTime() - new Date(session?.createdAt ?? Number.NaN).getTime();
  if (session?.signInMethod === "whatsapp" || !(age <= FRESH_MS && age >= -60_000)) {
    throw new TRPCMetaError({ code: "FORBIDDEN", message: "Sign in again to add a number.", meta: { reason: FRESH_SIGN_IN_NEEDED } });
  }
  if (!(await phoneSignInAllowed(ctx.db as never, userId))) {
    throw new TRPCError({ code: "FORBIDDEN", message: "WhatsApp sign-in is not on for this account" });
  }
  return userId;
}

function readPhone(raw: string): string {
  const phone = toE164(raw);
  if (!phone) throw new TRPCError({ code: "BAD_REQUEST", message: "That is not a phone number" });
  return phone;
}

export const phoneSignInRouter = router({
  /** Public. The same answer for every number, as fast for one we know as for one we don't (the work runs after it). */
  requestCode: publicProcedure.input(z.strictObject({ phone: phoneInput })).mutation(async ({ ctx, input }) => {
    const nowMs = now().getTime();
    if (!(await phoneCallAllowed(ctx.db as never, "send", ctx.request?.headers, nowMs))) {
      throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: BUSY });
    }
    const phone = readPhone(input.phone);
    const job = sendLoginCode(ctx.db as never, env, phone, nowMs).catch((error) => {
      console.error("WhatsApp sign-in code failed", error instanceof Error ? error.name : "unknown");
    });
    const { waitUntil } = ctx as { waitUntil?: (job: Promise<unknown>) => void };
    if (waitUntil) waitUntil(job);
    else await job;
    return { ok: true as const };
  }),

  /** The person's own number. `available`: they may use codes now. `suggested`: the number an admin typed for them. */
  mine: authedProcedure.query(async ({ ctx }) => {
    const userId = assertPerson(ctx);
    const [own, typed, allowed] = await Promise.all([
      ctx.db.select({ phone: userPhone.phone }).from(userPhone).where(eq(userPhone.userId, userId)).get(),
      ctx.db.select({ phone: membership.phone }).from(membership).where(and(eq(membership.userId, userId), isNotNull(membership.phone))).limit(1).get(),
      otpSenderFor(env) ? phoneSignInAllowed(ctx.db as never, userId) : false,
    ]);
    return { phone: own?.phone ?? null, suggested: typed?.phone ?? null, available: allowed };
  }),

  startVerify: authedProcedure.input(z.strictObject({ phone: phoneInput })).mutation(async ({ ctx, input }) => {
    const sender = otpSenderFor(env);
    if (!sender) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "WhatsApp sign-in is not set up" });
    const userId = await assertMayVerify(ctx);
    const phone = readPhone(input.phone);
    const result = await sendOtp(ctx.db as never, sender, { purpose: "verify", phone, userId }, { secret: env.BETTER_AUTH_SECRET, nowMs: now().getTime() });
    if (result === "limited") throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: BUSY });
    if (result === "failed") throw new TRPCError({ code: "BAD_GATEWAY", message: "WhatsApp did not take the message" });
    return { phone };
  }),

  confirmVerify: authedProcedure.input(z.strictObject({ phone: phoneInput, code: z.string().max(16) })).mutation(async ({ ctx, input }) => {
    const userId = await assertMayVerify(ctx);
    const phone = readPhone(input.phone);
    const at = now();
    const ok = await redeemOtp(ctx.db as never, { purpose: "verify", phone, userId }, input.code, { secret: env.BETTER_AUTH_SECRET, nowMs: at.getTime() });
    if (!ok) throw new TRPCError({ code: "BAD_REQUEST", message: "That code is wrong or has expired" });
    await atomicBatch(ctx.db, [
      // Whoever holds the phone now owns the number: a reissued number leaves its former owner's account.
      ctx.db.delete(userPhone).where(or(eq(userPhone.userId, userId), eq(userPhone.phone, phone))),
      ctx.db.delete(phoneOtp).where(and(eq(phoneOtp.phone, phone), ne(phoneOtp.userId, userId), eq(phoneOtp.purpose, "login"))),
      ctx.db.insert(userPhone).values({ userId, phone, verifiedAt: at }),
      auditInsert({ ...ctx, companyId: null } as never, { action: "auth.phone.add", subjectType: "user", subjectId: userId }),
    ]);
    return { phone };
  }),

  /** Ends phone sign-in for the person, and every other session a code made (a lost phone). */
  remove: authedProcedure.mutation(async ({ ctx }) => {
    const userId = assertPerson(ctx);
    const gone = await ctx.db.delete(userPhone).where(eq(userPhone.userId, userId)).returning({ userId: userPhone.userId });
    if (gone.length === 0) return { removed: false };
    await atomicBatch(ctx.db, [
      ctx.db.update(phoneOtp).set({ usedAt: now() }).where(eq(phoneOtp.userId, userId)),
      ctx.db
        .delete(sessionTable)
        .where(and(eq(sessionTable.userId, userId), eq(sessionTable.signInMethod, "whatsapp"), ne(sessionTable.id, ctx.session.session?.id ?? ""))),
      auditInsert({ ...ctx, companyId: null } as never, { action: "auth.phone.remove", subjectType: "user", subjectId: userId }),
    ]);
    return { removed: true };
  }),
});
