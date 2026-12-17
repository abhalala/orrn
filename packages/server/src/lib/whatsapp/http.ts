/**
 * The WhatsApp bot's endpoints (design 2026-12-17). `x-orrn-bot-key` proves the caller is the bot; on its own it can only
 * redeem a code. Acting for a person also needs that person's link token. Neither works alone.
 */
import type { createDb } from "@orrn/db";

import { handleOwnerMcpRequest, me } from "../ownerMcp/http";
import { contextFromOwnerMcpGrant } from "../ownerMcp/grant";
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

/** 403 = the bot key is wrong; 401 = this person's link has ended. */
export async function handleWhatsappMcp(request: Request, deps: Deps): Promise<Response> {
  if (!(await botKeyOk(request))) return notBot();
  const chat = request.headers.get("x-orrn-chat") === "group" ? "group" : "dm";
  return handleOwnerMcpRequest(request, { ...deps, channel: "whatsapp", chat });
}

export async function handleWhatsappLink(request: Request, deps: Deps): Promise<Response> {
  if (!(await botKeyOk(request))) return notBot();
  const text = await request.text();
  let body: { code?: unknown; phone?: unknown } | null;
  try {
    body = text.length <= 1024 ? (JSON.parse(text) as { code?: unknown; phone?: unknown } | null) : null;
  } catch {
    body = null;
  }
  const code = typeof body?.code === "string" ? normalCode(body.code) : "";
  // The bot sends WhatsApp's own digits, so a plus is added: no country is ever guessed here.
  const phone = typeof body?.phone === "string" && /^\d+$/.test(body.phone) ? normalPhone(`+${body.phone}`) : null;
  if (!/^[2-9A-HJ-NP-Z]{8}$/.test(code) || !phone) return json({ ok: false }, 200);
  const r = await redeemLinkCode(deps.db, { code, phone });
  if (!r.ok) return json({ ok: false });
  // Who it is comes with the token: a second call that failed would leave a link the bot does not know.
  const auth = await contextFromOwnerMcpGrant(deps.db, r.token, "whatsapp");
  if (!auth.ok) return json({ ok: false });
  return json({ ok: true, token: r.token, expiresAt: r.expiresAt.toISOString(), me: await me(auth.ctx, auth.grant.role) });
}

export async function handleWhatsappUnlink(request: Request, deps: Deps): Promise<Response> {
  if (!(await botKeyOk(request))) return notBot();
  const token = /^Bearer\s+(\S+)$/i.exec((request.headers.get("authorization") ?? "").trim())?.[1];
  const auth = await contextFromOwnerMcpGrant(deps.db, token, "whatsapp");
  if (auth.ok) await endLink(auth.ctx as never, auth.grant.id);
  return json({ ok: true });
}
