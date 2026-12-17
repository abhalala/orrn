import type { MessageKey } from "@orrn/i18n";

/** The server's refusal as words (`company.membersAddOperator`, `company.membersSetPin`). */
export function operatorPinErrorKey(error: unknown): MessageKey {
  const data = (error as { data?: { code?: string; meta?: { reason?: string } | null } | null } | null)?.data;
  if (data?.meta?.reason === "PIN_WEAK") return "settings.team.pin.weak";
  if (data?.meta?.reason === "USERNAME_TAKEN") return "settings.team.pin.taken";
  if (data?.meta?.reason === "PHONE_SESSION_REFUSED") return "auth.errors.phoneSessionNoAccess";
  if (data?.code === "FORBIDDEN" || data?.code === "PRECONDITION_FAILED") return "settings.team.pin.cannot";
  return "errors.generic";
}
