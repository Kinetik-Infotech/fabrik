export function normalizeE164(value) {
  let candidate = String(value ?? "").trim().replace(/[\s\-().]/g, "").replace(/^whatsapp:/i, "");
  if (candidate.startsWith("+")) candidate = candidate.slice(1);
  else if (candidate.startsWith("00")) candidate = candidate.slice(2);
  if (!/^\d+$/.test(candidate)) return "";
  return candidate;
}

export function maskPhone(digits) {
  if (digits.length <= 4) return "*".repeat(digits.length);
  return digits.slice(0, 2) + "*".repeat(digits.length - 4) + digits.slice(-2);
}
