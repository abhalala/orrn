/** The WhatsApp bot's settings (design 2026-12-17). Nothing here logs a value. */
import { env } from "@orrn/env/server";

export type WhatsappEnv = { WHATSAPP_BOT_KEY?: string; WHATSAPP_COMPANIES?: string; WHATSAPP_BOT_NUMBER?: string };

const read = (): WhatsappEnv => env as unknown as WhatsappEnv;
const clean = (v: string | undefined): string => (typeof v === "string" ? v.trim() : "");

/** Shorter keys are refused, so a half-set variable never opens the endpoint. */
const MIN_KEY = 32;

export function whatsappBotKey(): string | null {
  const key = clean(read().WHATSAPP_BOT_KEY);
  return key.length >= MIN_KEY ? key : null;
}

/** The bot serves this plant on this stage: the key is set and the slug is in `WHATSAPP_COMPANIES`. */
export function whatsappOn(slug: string | null | undefined): boolean {
  if (!slug || !whatsappBotKey()) return false;
  return clean(read().WHATSAPP_COMPANIES)
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .includes(slug.toLowerCase());
}

export const whatsappBotNumber = (): string | null => normalPhone(clean(read().WHATSAPP_BOT_NUMBER));

/**
 * A phone as digits with its country code, the form WhatsApp uses in an address. `+91 98765 43210`, `0091...` and
 * `919876543210` are the same number; a bare 10-digit number is taken as Indian. Null when it is not a phone number.
 */
export function normalPhone(raw: string): string | null {
  if (!/^\+?[\d\s().-]+$/.test(raw)) return null;
  const international = raw.trim().startsWith("+");
  let digits = raw.replace(/\D/g, "");
  if (!international) {
    if (digits.startsWith("00")) digits = digits.slice(2);
    else if (/^0[6-9]\d{9}$/.test(digits)) digits = `91${digits.slice(1)}`;
    else if (/^[6-9]\d{9}$/.test(digits)) digits = `91${digits}`;
  }
  return /^[1-9]\d{7,14}$/.test(digits) ? digits : null;
}
