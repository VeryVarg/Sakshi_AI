import { Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { fetchWithRetry, redactUpstream, UpstreamError } from '../common/http.js';

const MAPPLS_TOKEN_URL = 'https://outpost.mappls.com/api/security/oauth/token';
const MAPPLS_REV_GEOCODE_URL = 'https://search.mappls.com/search/address/rev-geocode';
/** Renew this long before the token expires. */
const RENEW_EARLY_MS = 5 * 60_000;

/**
 * Mappls (MapmyIndia) credentials for every Mappls call.
 *
 * - OAuth (preferred for a server): MAPMYINDIA_CLIENT_ID + MAPMYINDIA_CLIENT_SECRET
 *   from the project's credentials in console.mappls.com. A bearer token is
 *   fetched with the client-credentials grant, cached until shortly before it
 *   expires, and refreshed once on a 401.
 * - Static key: MAPMYINDIA_API_KEY as the access_token parameter. Mappls ties a
 *   static key to whitelisted IPs (cloud apps) or domains (web apps), so a
 *   server needs a fixed outbound IP on the key's IP whitelist.
 *
 * Secrets travel only in requests and are never logged.
 */
@Injectable()
export class MapplsAuth implements OnApplicationBootstrap {
  private readonly logger = new Logger(MapplsAuth.name);
  private readonly staticKey: string | null;
  private readonly clientId: string | null;
  private readonly clientSecret: string | null;
  private token: { value: string; type: string; expiresAt: number } | null = null;
  private pending: Promise<{ value: string; type: string }> | null = null;

  constructor(config: ConfigService) {
    this.staticKey = config.get<string>('MAPMYINDIA_API_KEY')?.trim() || null;
    this.clientId = config.get<string>('MAPMYINDIA_CLIENT_ID')?.trim() || null;
    this.clientSecret = config.get<string>('MAPMYINDIA_CLIENT_SECRET')?.trim() || null;
  }

  get mode(): 'oauth' | 'static' | 'none' {
    if (this.clientId && this.clientSecret) return 'oauth';
    return this.staticKey ? 'static' : 'none';
  }

  get configured(): boolean {
    return this.mode !== 'none';
  }

  /** One request at boot so a rejected key shows up in the logs at once, not as silent fallbacks. */
  onApplicationBootstrap() {
    if (process.env.NODE_ENV === 'test') return;
    if (!this.configured) {
      this.logger.warn('Mappls not configured (MAPMYINDIA_CLIENT_ID/SECRET or MAPMYINDIA_API_KEY): area lookup uses Open-Meteo, routes are approximate.');
      return;
    }
    void this.checkAccess().then((r) =>
      r.ok
        ? this.logger.log(`Mappls access check OK (${this.mode})`)
        : this.logger.error(`Mappls access check FAILED (${this.mode}): ${r.reason}. ${this.hint(r.reason)}`),
    );
  }

  /** Reverse-geocodes a fixed point; used at boot and by diagnostics. */
  async checkAccess(): Promise<{ ok: boolean; mode: string; reason: string }> {
    const url = new URL(MAPPLS_REV_GEOCODE_URL);
    url.searchParams.set('lat', '28.6139');
    url.searchParams.set('lng', '77.2090');
    try {
      const res = await this.fetch(url, { timeoutMs: 5000 });
      return { ok: res.ok, mode: this.mode, reason: `HTTP ${res.status}` };
    } catch (err) {
      return { ok: false, mode: this.mode, reason: mapplsReason(err) };
    }
  }

  /**
   * GET a Mappls URL with credentials (access_token parameter, plus the
   * Authorization header for OAuth). Retries once with a fresh token on a 401
   * in OAuth mode. Throws UpstreamError like fetchWithRetry.
   */
  async fetch(url: URL, opts: { timeoutMs: number; retries?: number }): Promise<Response> {
    // The tokens THIS call sent (another call may refresh the shared token meanwhile).
    const sent: Array<string | null> = [this.staticKey, this.clientSecret];
    const attempt = async (fresh: boolean) => {
      const u = new URL(url);
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (this.mode === 'oauth') {
        const t = await this.oauthToken(fresh);
        sent.push(t.value);
        u.searchParams.set('access_token', t.value);
        headers.Authorization = `${t.type} ${t.value}`;
      } else if (this.staticKey) {
        u.searchParams.set('access_token', this.staticKey);
      } else {
        throw new Error('Mappls is not configured');
      }
      return fetchWithRetry(u, { headers }, { timeoutMs: opts.timeoutMs, retries: opts.retries ?? 1, secrets: sent });
    };
    try {
      try {
        return await attempt(false);
      } catch (err) {
        if (this.mode === 'oauth' && err instanceof UpstreamError && err.status === 401) return await attempt(true);
        throw err;
      }
    } catch (err) {
      // Mappls echoes a rejected token in its error ("Token was not recognised : <key>").
      throw redactUpstream(err, sent);
    }
  }

  private async oauthToken(forceRefresh: boolean): Promise<{ value: string; type: string }> {
    if (!forceRefresh && this.token && Date.now() < this.token.expiresAt) return this.token;
    // One token request at a time; concurrent callers share it.
    this.pending ??= (async () => {
      try {
        const body = new URLSearchParams({ grant_type: 'client_credentials', client_id: this.clientId!, client_secret: this.clientSecret! });
        const res = await fetchWithRetry(
          MAPPLS_TOKEN_URL,
          { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body },
          { timeoutMs: 5000, retries: 1, secrets: [this.clientId, this.clientSecret] },
        );
        const json = (await res.json()) as { access_token?: string; token_type?: string; expires_in?: number };
        if (!json.access_token) throw new Error('Mappls token response has no access_token');
        const ttlMs = Math.max(60_000, (Number(json.expires_in) || 3600) * 1000 - RENEW_EARLY_MS);
        this.token = { value: json.access_token, type: json.token_type || 'bearer', expiresAt: Date.now() + ttlMs };
        return this.token;
      } catch (err) {
        throw redactUpstream(err, [this.clientId, this.clientSecret]);
      } finally {
        this.pending = null;
      }
    })();
    return this.pending;
  }

  private hint(reason: string): string {
    if (/ip\/domain/i.test(reason)) {
      return 'The key is restricted to whitelisted IPs/domains: add this server\'s static outbound IP to the key in console.mappls.com, or set MAPMYINDIA_CLIENT_ID/MAPMYINDIA_CLIENT_SECRET (OAuth).';
    }
    if (/not recognised|expired|invalid/i.test(reason)) return 'Check the key/credentials in console.mappls.com.';
    if (/access denied/i.test(reason)) return 'Enable this API for the key in console.mappls.com.';
    return '';
  }
}

/** Mappls' own reason for a failed call (never contains the key). */
export function mapplsReason(err: unknown): string {
  if (err instanceof UpstreamError) {
    let reason = err.bodySnippet;
    try {
      const d = JSON.parse(err.bodySnippet) as Record<string, unknown>;
      const r = d.error_description ?? d.msg ?? d.message ?? d.error ?? err.bodySnippet;
      reason = typeof r === 'string' ? r : JSON.stringify(r);
    } catch {
      // not JSON
    }
    return `HTTP ${err.status ?? '-'}: ${reason.slice(0, 200)}`;
  }
  return err instanceof Error ? err.message.slice(0, 200) : String(err);
}
