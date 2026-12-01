/**
 * Place-name helpers shared by every geocoder (Mappls, openrouteservice,
 * Open-Meteo): spoken-name matching with one-letter speech-to-text slips,
 * and city names with their common aliases.
 */

const CITY_ALIASES: Record<string, string> = {
  bangalore: 'bengaluru', bombay: 'mumbai', gurgaon: 'gurugram', calcutta: 'kolkata', madras: 'chennai',
  poona: 'pune', 'new delhi': 'delhi', noida: 'gautam buddha nagar',
};

export function canonicalCity(s: string): string {
  const t = s.toLowerCase().trim();
  return CITY_ALIASES[t] ?? t;
}

/** "Mumbai City District" → "Mumbai", "Bengaluru Urban" → "Bengaluru". */
export function cleanDistrict(s: string | null): string | null {
  if (!s) return null;
  return s.replace(/\s+(City District|Suburban District|District|Urban|Rural|Division)$/i, '').trim();
}

const IGNORED_TOKENS = new Set(['east', 'west', 'north', 'south', 'nagar', 'road', 'colony', 'sector', 'the', 'new', 'old']);

export function levenshtein(a: string, b: string): number {
  const dp = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j];
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return dp[b.length];
}

export const tokens = (s: string) =>
  canonicalCity(s)
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length >= 3 && !IGNORED_TOKENS.has(t));

/**
 * Plausibility gate: a result must share a distinctive word with what the
 * rider said, allowing one-letter speech-to-text slips ("Milad" ~ "Malad").
 * Stops "Milad East" from being read back as "MKB Nagar, Chennai".
 */
export function namesOverlap(spoken: string, candidateNames: Array<string | undefined | null>): boolean {
  const said = tokens(spoken);
  if (!said.length) return true;
  const theirs = candidateNames.filter((n): n is string => Boolean(n)).flatMap(tokens);
  return said.some((a) => theirs.some((b) => a === b || (a.length >= 4 && b.length >= 4 && levenshtein(a, b) <= 1)));
}
