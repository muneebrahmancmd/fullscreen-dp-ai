export type PhoneResult =
  | { ok: true; phone: string }
  | { ok: false; error: string };

/**
 * Normalize a user-typed WhatsApp number to the digits-only, international
 * format whatsapp-web.js expects (e.g. "923001234567").
 *
 * Accepts: "+92 300 1234567", "92-300-1234567", "0092 300 1234567".
 * Rejects (with a human message): missing country code, leading trunk "0",
 * non-numeric junk, and lengths outside E.164 (8–15 digits).
 */
export function normalizePhone(raw: string): PhoneResult {
  const input = (raw ?? "").trim();
  if (!input) {
    return { ok: false, error: "Please enter your WhatsApp number with country code." };
  }

  // Strip common separators, then require digits with at most one leading "+".
  const compact = input.replace(/[\s\-().]/g, "");
  if (!/^\+?\d+$/.test(compact)) {
    return { ok: false, error: "The number can only contain digits, spaces, + or dashes." };
  }

  let digits = compact.replace(/^\+/, "");

  // International dialing prefix 00 (e.g. 0092...) → drop it.
  if (!compact.startsWith("+") && digits.startsWith("00")) {
    digits = digits.slice(2);
  }

  if (digits.startsWith("0")) {
    return {
      ok: false,
      error:
        "Remove the leading 0 and add the country code instead, e.g. 923001234567 (not 03001234567).",
    };
  }

  if (digits.length < 8) {
    return { ok: false, error: "That number is too short. Include the country code, e.g. 923001234567." };
  }
  if (digits.length > 15) {
    return { ok: false, error: "That number is too long. International numbers have at most 15 digits." };
  }

  // Pakistani mobile without country code: 3XXXXXXXXX (10 digits).
  if (/^3\d{9}$/.test(digits)) {
    return {
      ok: false,
      error: `Missing country code. Pakistan numbers start with 92 — try 92${digits}.`,
    };
  }

  return { ok: true, phone: digits };
}
