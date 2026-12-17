/**
 * The WhatsApp bot's endpoints (design 2026-12-17; one credential, owner decision the same day). `x-orrn-bot-key` is the
 * bot's only secret, and staff never see one. The bot names the sender's number; orrn looks up the live link and runs every
 * call as that member, with that member's role. A number with no link gets nothing.
 * So this key can act as any LINKED person (never as anybody else, and never as more than them). Keep it on the bot's
 * machine only, and change it when in doubt.
 */
import type { createDb } from "@orrn/db";

import { handleOwnerMcpRequest, me } from "../ownerMcp/http";
import { contextFromWhatsappPhone } from "../ownerMcp/grant";
import { normalPhone, whatsappBotKey } from "./config";
import { endLink, normalCode, redeemLinkCode } from "./link";

type Deps = { db: ReturnType<typeof createDb>; bytesPerDay?: number };

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

/** Compares SHA-256 digests, so neither the length nor the first wrong character shows in the time taken. */
async function botKeyOk(request: Request): Promise<boolean> {
  const want = whatsappBotKey();
  if (!want || request.headers.get("origin")) return false;
  const digest = async (s: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  const [a, b] = await Promise.all([digest(want), digest(request.headers.get("x-orrn-bot-key") ?? "")]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

const notBot = () => json({ error: "bot_key" }, 403);

/** WhatsApp's own digits, so a plus is added: no country is ever guessed here. */
const phoneOf = (v: unknown): string | null => (typeof v === "string" && /^\d+$/.test(v) ? normalPhone(`+${v}`) : null);

async function bodyOf(request: Request): Promise<Record<string, unknown>> {
  const text = await request.text();
  try {
    const body: unknown = text.length <= 1024 ? JSON.parse(text) : null;
    return body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** Who a number is linked to now, or that it is not. */
async function whoIs(deps: Deps, phone: string) {
  const auth = await contextFromWhatsappPhone(deps.db, phone);
  return auth.ok ? { linked: true, linkId: auth.grant.id, me: await me(auth.ctx, auth.grant.role) } : { linked: false };
}

/** 403 = the bot key is wrong; 401 = this number is not linked to that person (any more). */
export async function handleWhatsappMcp(request: Request, deps: Deps): Promise<Response> {
  if (!(await botKeyOk(request))) return notBot();
  const phone = phoneOf(request.headers.get("x-orrn-phone"));
  const userId = request.headers.get("x-orrn-user");
  const chat = request.headers.get("x-orrn-chat") === "group" ? "group" : "dm";
  return handleOwnerMcpRequest(request, { ...deps, channel: "whatsapp", chat, ...(phone && userId ? { person: { phone, userId } } : {}) });
}

export async function handleWhatsappWho(request: Request, deps: Deps): Promise<Response> {
  if (!(await botKeyOk(request))) return notBot();
  const phone = phoneOf((await bodyOf(request)).phone);
  return json(phone ? await whoIs(deps, phone) : { linked: false });
}

export async function handleWhatsappLink(request: Request, deps: Deps): Promise<Response> {
  if (!(await botKeyOk(request))) return notBot();
  const body = await bodyOf(request);
  const code = typeof body.code === "string" ? normalCode(body.code) : "";
  const phone = phoneOf(body.phone);
  if (!/^[2-9A-HJ-NP-Z]{8}$/.test(code) || !phone) return json({ linked: false });
  return json((await redeemLinkCode(deps.db, { code, phone })) ? await whoIs(deps, phone) : { linked: false });
}

export async function handleWhatsappUnlink(request: Request, deps: Deps): Promise<Response> {
  if (!(await botKeyOk(request))) return notBot();
  const body = await bodyOf(request);
  const phone = phoneOf(body.phone);
  const auth = phone && typeof body.userId === "string" ? await contextFromWhatsappPhone(deps.db, phone, body.userId) : null;
  if (auth?.ok) await endLink(auth.ctx as never, auth.grant.id);
  return json({ ok: true });
}
