import { afterEach, describe, expect, it, vi } from 'vitest';
import { MapplsAuth, mapplsReason } from '../geocoding/mappls-auth.js';
import { UpstreamError } from '../common/http.js';
import { MapplsRouteClient, pickLocality } from './mappls-route.client.js';

const config = (env: Record<string, string>) => ({ get: (k: string) => env[k] }) as never;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function stubFetch(handler: (url: URL, init: RequestInit) => Response | Promise<Response>) {
  const calls: Array<{ url: URL; init: RequestInit }> = [];
  vi.stubGlobal('fetch', async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    calls.push({ url, init });
    return handler(url, init);
  });
  return calls;
}

afterEach(() => vi.unstubAllGlobals());

describe('MapplsAuth', () => {
  it('static key: sent as access_token, no Authorization header', async () => {
    const calls = stubFetch(() => json({ ok: true }));
    const auth = new MapplsAuth(config({ MAPMYINDIA_API_KEY: 'static-key' }));
    expect(auth.mode).toBe('static');
    await auth.fetch(new URL('https://search.mappls.com/x?a=1'), { timeoutMs: 1000 });
    expect(calls[0].url.searchParams.get('access_token')).toBe('static-key');
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBeUndefined();
  });

  it('OAuth: client-credentials token, cached, sent as bearer + access_token', async () => {
    let tokens = 0;
    const calls = stubFetch((url, init) => {
      if (url.host === 'outpost.mappls.com') {
        tokens++;
        expect(String(init.body)).toContain('grant_type=client_credentials');
        expect(String(init.body)).toContain('client_id=cid');
        return json({ access_token: `tok${tokens}`, token_type: 'bearer', expires_in: 86400 });
      }
      return json({ ok: true });
    });
    const auth = new MapplsAuth(config({ MAPMYINDIA_CLIENT_ID: 'cid', MAPMYINDIA_CLIENT_SECRET: 'secret', MAPMYINDIA_API_KEY: 'static-key' }));
    expect(auth.mode).toBe('oauth');
    await Promise.all([auth.fetch(new URL('https://route.mappls.com/a'), { timeoutMs: 1000 }), auth.fetch(new URL('https://route.mappls.com/b'), { timeoutMs: 1000 })]);
    await auth.fetch(new URL('https://route.mappls.com/c'), { timeoutMs: 1000 });
    expect(tokens).toBe(1); // concurrent callers share one token request; then cached
    const api = calls.filter((c) => c.url.host === 'route.mappls.com');
    expect(api.every((c) => c.url.searchParams.get('access_token') === 'tok1')).toBe(true);
    expect((api[0].init.headers as Record<string, string>).Authorization).toBe('bearer tok1');
  });

  it('OAuth: a 401 refreshes the token once and retries', async () => {
    let tokens = 0;
    stubFetch((url) => {
      if (url.host === 'outpost.mappls.com') return json({ access_token: `tok${++tokens}`, token_type: 'bearer', expires_in: 86400 });
      return url.searchParams.get('access_token') === 'tok1' ? json({ error: 'expired' }, 401) : json({ ok: true });
    });
    const auth = new MapplsAuth(config({ MAPMYINDIA_CLIENT_ID: 'cid', MAPMYINDIA_CLIENT_SECRET: 'secret' }));
    const res = await auth.fetch(new URL('https://route.mappls.com/a'), { timeoutMs: 1000, retries: 0 });
    expect(res.status).toBe(200);
    expect(tokens).toBe(2);
  });

  it('access check reports Mappls\' own reason', async () => {
    stubFetch(() => json({ error: 'Api Access Denied', error_description: 'IP/Domain validation failed.' }, 401));
    const auth = new MapplsAuth(config({ MAPMYINDIA_API_KEY: 'k' }));
    expect(await auth.checkAccess()).toEqual({ ok: false, mode: 'static', reason: 'HTTP 401: IP/Domain validation failed.' });
  });

  it('a rejected token echoed back by Mappls is redacted before anything can log it', async () => {
    stubFetch(() => json({ error: 'Api Access Denied', error_description: 'Token was not recognised : static-key-123456' }, 401));
    const auth = new MapplsAuth(config({ MAPMYINDIA_API_KEY: 'static-key-123456' }));
    const r = await auth.checkAccess();
    expect(r.reason).toBe('HTTP 401: Token was not recognised : <redacted>');
    const client = new MapplsRouteClient(auth);
    const err = await client.routes({ latitude: 1, longitude: 2 }, { latitude: 3, longitude: 4 }).catch((e: Error) => e.message);
    expect(err).not.toContain('static-key-123456');
  });

  it('review round 4: a token straddling the 500-char cut leaves no fragment', async () => {
    const key = 'static-key-abcdefghijkl';
    // {"error_description":" is 23 chars: the key starts at 491 and straddles the 500-char cut.
    stubFetch(() => json({ error_description: `${'x'.repeat(440)} Token was not recognised : ${key}` }, 401));
    const auth = new MapplsAuth(config({ MAPMYINDIA_API_KEY: key }));
    const err = (await auth.fetch(new URL('https://search.mappls.com/x'), { timeoutMs: 1000, retries: 0 }).catch((e: unknown) => e)) as UpstreamError;
    expect(err.bodySnippet).not.toContain('static-');
    expect(err.bodySnippet).toContain('<redacted>');
  });

  it('error reasons never include the credentials', () => {
    expect(mapplsReason(new UpstreamError('x', 401, '{"msg":"Client with requested id does not exists"}'))).toBe('HTTP 401: Client with requested id does not exists');
    expect(mapplsReason(new UpstreamError('x', 500, 'not json'))).toBe('HTTP 500: not json');
  });
});

describe('MapplsRouteClient', () => {
  it('asks route_adv/biking for alternatives with step geometry (lng,lat order)', async () => {
    const calls = stubFetch(() => json({ code: 'Ok', routes: [{ duration: 1800, distance: 9000, geometry: 'abc' }] }));
    const client = new MapplsRouteClient(new MapplsAuth(config({ MAPMYINDIA_API_KEY: 'k' })));
    const routes = await client.routes({ latitude: 12.9352, longitude: 77.6245 }, { latitude: 12.9569, longitude: 77.7011 });
    expect(routes).toHaveLength(1);
    const u = calls[0].url;
    expect(u.pathname).toBe('/route/direction/route_adv/biking/77.624500,12.935200;77.701100,12.956900');
    expect(Object.fromEntries(u.searchParams)).toMatchObject({ geometries: 'polyline', steps: 'true', alternatives: 'true', overview: 'full' });
  });

  it('a rejected route request throws with the provider reason', async () => {
    stubFetch(() => json({ error_description: 'IP/Domain validation failed.' }, 401));
    const client = new MapplsRouteClient(new MapplsAuth(config({ MAPMYINDIA_API_KEY: 'k' })));
    await expect(client.routes({ latitude: 1, longitude: 2 }, { latitude: 3, longitude: 4 })).rejects.toThrow('Mappls route_adv/biking HTTP 401: IP/Domain validation failed.');
  });

  it('no route in the response throws; 204 too', async () => {
    stubFetch(() => json({ code: 'NoRoute', message: 'Impossible route' }));
    const client = new MapplsRouteClient(new MapplsAuth(config({ MAPMYINDIA_API_KEY: 'k' })));
    await expect(client.routes({ latitude: 1, longitude: 2 }, { latitude: 3, longitude: 4 })).rejects.toThrow('NoRoute: Impossible route');
    stubFetch(() => new Response(null, { status: 204 }));
    await expect(client.routes({ latitude: 1, longitude: 2 }, { latitude: 3, longitude: 4 })).rejects.toThrow('returned no route');
  });

  it('locality: reverse geocodes, null on any failure (never throws)', async () => {
    stubFetch(() => json({ responseCode: 200, results: [{ subLocality: 'HSR Layout', locality: 'Bengaluru South', street: 'ORR' }] }));
    const client = new MapplsRouteClient(new MapplsAuth(config({ MAPMYINDIA_API_KEY: 'k' })));
    expect(await client.locality({ latitude: 12.91, longitude: 77.64 })).toBe('HSR Layout');
    stubFetch(() => json({ error: 'denied' }, 401));
    expect(await client.locality({ latitude: 12.91, longitude: 77.64 })).toBeNull();
    expect(await new MapplsRouteClient(new MapplsAuth(config({}))).locality({ latitude: 1, longitude: 2 })).toBeNull();
  });

  it('pickLocality: sublocality, else locality/area, else road', () => {
    expect(pickLocality({ subLocality: 'Agara', locality: 'X', street: 'Y' })).toBe('Agara');
    expect(pickLocality({ subLocality: ' ', locality: 'Bellandur', street: 'ORR' })).toBe('Bellandur');
    expect(pickLocality({ street: 'Outer Ring Road' })).toBe('Outer Ring Road');
    expect(pickLocality({ subLocality: 'Unnamed Road', street: 'Sarjapur Road' })).toBe('Sarjapur Road');
    expect(pickLocality(null)).toBeNull();
  });
});
