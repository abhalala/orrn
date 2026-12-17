/**
 * A phone number in E.164 (`+919800000000`). A bare 10-digit number, or one with a leading 0, is taken as an Indian
 * mobile; `0091...` and `+91 98000 00000` are the same number. Null when it is not a phone number.
 */
export function toE164(raw: string): string | null {
  const text = raw.trim();
  if (!/^\+?[\d\s().-]{8,24}$/.test(text)) return null;
  let digits = text.replace(/\D/g, "");
  if (!text.startsWith("+")) {
    if (digits.startsWith("00")) digits = digits.slice(2);
    else if (/^0?[6-9]\d{9}$/.test(digits)) digits = `91${digits.slice(-10)}`;
  }
  return /^[1-9]\d{7,14}$/.test(digits) ? `+${digits}` : null;
}
