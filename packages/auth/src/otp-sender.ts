/**
 * Sends a one-time code over WhatsApp. Pluggable: `WHATSAPP_OTP_PROVIDER` names the sender.
 *
 * Meta lets a business message a person first only with an approved template, and a code only with one of the
 * AUTHENTICATION category, so the one provider here is the official WhatsApp Cloud API. The orrn WhatsApp bot runs
 * on Baileys (a linked device), which cannot send templates: it must not be wired in here for codes.
 *
 * Never log the code, the number, the token or the provider's reply: `OtpSendError` carries two status numbers only.
 */
export interface OtpSender {
  readonly id: string;
  /** `to` is E.164. Resolves once the provider accepted the message; throws `OtpSendError` otherwise. */
  send(message: { to: string; code: string }): Promise<void>;
}

export class OtpSendError extends Error {
  constructor(
    readonly status: number,
    readonly providerCode: number | null,
  ) {
    super(`WhatsApp code not sent (http ${status}, provider code ${providerCode ?? "none"})`);
    this.name = "OtpSendError";
  }
}

export type OtpEnv = {
  WHATSAPP_OTP_PROVIDER?: string;
  WHATSAPP_CLOUD_TOKEN?: string;
  WHATSAPP_CLOUD_PHONE_NUMBER_ID?: string;
  WHATSAPP_OTP_TEMPLATE?: string;
  WHATSAPP_OTP_TEMPLATE_LANG?: string;
};

/** Graph API version, current on 2026-12-16 (introduced 2026-11-04). */
const GRAPH = "https://graph.facebook.com/v27.0";
const SEND_TIMEOUT_MS = 10_000;

const clean = (v: string | undefined): string => (typeof v === "string" ? v.trim() : "");

function cloudApiSender(cfg: { token: string; phoneNumberId: string; template: string; lang: string }): OtpSender {
  return {
    id: "cloud",
    async send({ to, code }) {
      // An authentication template takes the code twice: in the body and in its copy-code button.
      const parameters = [{ type: "text", text: code }];
      let response: Response;
      try {
        response = await fetch(`${GRAPH}/${cfg.phoneNumberId}/messages`, {
          method: "POST",
          headers: { authorization: `Bearer ${cfg.token}`, "content-type": "application/json" },
          body: JSON.stringify({
            messaging_product: "whatsapp",
            recipient_type: "individual",
            to: to.replace(/^\+/, ""),
            type: "template",
            template: {
              name: cfg.template,
              language: { code: cfg.lang },
              components: [
                { type: "body", parameters },
                { type: "button", sub_type: "url", index: "0", parameters },
              ],
            },
          }),
          signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
        });
      } catch {
        throw new OtpSendError(0, null);
      }
      const body = (await response.json().catch(() => null)) as { error?: { code?: unknown }; messages?: { id?: unknown }[] } | null;
      if (!response.ok || !body?.messages?.[0]?.id) {
        throw new OtpSendError(response.status, typeof body?.error?.code === "number" ? body.error.code : null);
      }
    },
  };
}

/** The stage's sender, or null when it is not set up (any value missing, or a provider this build does not know). */
export function otpSenderFor(environment: OtpEnv): OtpSender | null {
  if (clean(environment.WHATSAPP_OTP_PROVIDER) !== "cloud") return null;
  const token = clean(environment.WHATSAPP_CLOUD_TOKEN);
  const phoneNumberId = clean(environment.WHATSAPP_CLOUD_PHONE_NUMBER_ID);
  const template = clean(environment.WHATSAPP_OTP_TEMPLATE);
  if (!token || !/^\d+$/.test(phoneNumberId) || !template) return null;
  return cloudApiSender({ token, phoneNumberId, template, lang: clean(environment.WHATSAPP_OTP_TEMPLATE_LANG) || "en" });
}
