/**
 * Outbound HTTP with a per-attempt timeout and bounded retries (exponential
 * backoff with jitter). Retries only on network errors, 408, 429 and 5xx.
 * Upstream response bodies are never put into thrown errors that could reach
 * an API client; callers log them instead.
 */

export class UpstreamError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly bodySnippet: string,
  ) {
    super(message);
    this.name = 'UpstreamError';
  }
}

/**
 * Removes credentials from a provider error. Some providers echo the token
 * back ("Token was not recognised : <key>"), which must never reach a log.
 */
export function redactUpstream(err: unknown, secrets: Array<string | null | undefined>): unknown {
  const live = secrets.filter((s): s is string => Boolean(s && s.length >= 6));
  if (!live.length) return err;
  const clean = (t: string) => live.reduce((acc, s) => acc.split(s).join('<redacted>'), t);
  if (err instanceof UpstreamError) return new UpstreamError(clean(err.message), err.status, clean(err.bodySnippet));
  if (err instanceof Error) return new Error(clean(err.message));
  return err;
}

export interface FetchRetryOptions {
  timeoutMs?: number;
  retries?: number;
  baseDelayMs?: number;
  /** Credentials to scrub from an error body BEFORE it is shortened (a cut token would leave a fragment). */
  secrets?: Array<string | null | undefined>;
  /** Injected for tests. */
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

const RETRYABLE = new Set([408, 429, 500, 502, 503, 504]);

export async function fetchWithRetry(
  url: string | URL,
  init: RequestInit = {},
  opts: FetchRetryOptions = {},
): Promise<Response> {
  const { timeoutMs = 5000, retries = 2, baseDelayMs = 300 } = opts;
  const doFetch = opts.fetchImpl ?? fetch;
  const sleep = opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  let lastError: unknown;

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await doFetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
      if (res.ok) return res;
      const raw = await res.text().catch(() => '');
      const live = (opts.secrets ?? []).filter((x): x is string => Boolean(x && x.length >= 6));
      const body = live.reduce((acc, x) => acc.split(x).join('<redacted>'), raw).slice(0, 500);
      lastError = new UpstreamError(`Upstream responded ${res.status}`, res.status, body);
      if (!RETRYABLE.has(res.status)) throw lastError;
    } catch (err) {
      if (err instanceof UpstreamError && err.status !== null && !RETRYABLE.has(err.status)) throw err;
      lastError = err;
    }
    if (attempt < retries) {
      await sleep(baseDelayMs * 2 ** attempt + Math.floor(Math.random() * baseDelayMs));
    }
  }
  if (lastError instanceof UpstreamError) throw lastError;
  throw new UpstreamError(
    `Upstream request failed: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
    null,
    '',
  );
}

export async function fetchJsonWithRetry<T>(
  url: string | URL,
  init: RequestInit = {},
  opts: FetchRetryOptions = {},
): Promise<T> {
  const res = await fetchWithRetry(url, init, opts);
  return (await res.json()) as T;
}
