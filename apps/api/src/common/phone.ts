/**
 * Normalises Indian mobile numbers to E.164 (+91XXXXXXXXXX). Exotel sends
 * caller numbers in several shapes (09876543210, 9876543210, +919876543210),
 * so every lookup goes through this function to keep one identity per rider.
 */
export function normalizeIndianMobile(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const digits = String(raw).replace(/\D/g, '');
  let national: string;
  if (digits.length === 10) national = digits;
  else if (digits.length === 11 && digits.startsWith('0')) national = digits.slice(1);
  else if (digits.length === 12 && digits.startsWith('91')) national = digits.slice(2);
  else return null;
  if (!/^[6-9]\d{9}$/.test(national)) return null;
  return `+91${national}`;
}

/** Masks a number for logs: +91XXXXXX3210. */
export function maskPhone(phone: string): string {
  return phone.length > 4 ? `${phone.slice(0, 3)}XXXXXX${phone.slice(-4)}` : '****';
}
