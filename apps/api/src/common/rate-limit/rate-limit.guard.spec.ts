import { HttpException, type ExecutionContext } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { Reflector } from '@nestjs/core';
import { AuthGuard, type AuthScope } from '../auth/auth.js';
import { CredentialRateLimitGuard, IpRateLimitGuard, LIMITS } from './rate-limit.guard.js';

const KEY = 'k'.repeat(40);

interface Req {
  headers: Record<string, string>;
  query: Record<string, string>;
  body: Record<string, string>;
  ip: string;
}

const request = (req: Partial<Req> = {}): Req => ({ headers: {}, query: {}, body: {}, ip: '10.0.0.1', ...req });
const context = (req: Req) =>
  ({ switchToHttp: () => ({ getRequest: () => req }), getHandler: () => null, getClass: () => null }) as unknown as ExecutionContext;

/** Runs the real AuthGuard for a scope, then the credential limiter, as Nest does. */
function chain(scope: AuthScope) {
  const auth = new AuthGuard(
    { getAllAndOverride: () => scope } as unknown as Reflector,
    { getOrThrow: () => KEY } as unknown as ConfigService,
  );
  const limiter = new CredentialRateLimitGuard();
  return (req: Partial<Req>) => {
    const ctx = context(request(req));
    auth.canActivate(ctx);
    return limiter.canActivate(ctx);
  };
}

const times = (count: number, run: (i: number) => unknown) => {
  for (let i = 0; i < count; i++) run(i);
};

const bearer = { authorization: `Bearer ${KEY}` };

describe('rate limit guards', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('rejects with 429 once one key exceeds its limit, even across IPs', () => {
    const send = chain('admin');
    times(LIMITS.credential, () => send({ headers: bearer }));

    expect(() => send({ headers: bearer, ip: '10.0.0.2' })).toThrow(HttpException);
  });

  it('limits one call session without blocking other calls on the same key', () => {
    const send = chain('voice');
    const call = (callSid: string) => send({ headers: bearer, body: { callSid } });
    times(LIMITS.session, () => call('call-a'));

    expect(() => call('call-a')).toThrow(HttpException);
    expect(call('call-b')).toBe(true);
  });

  it('allows requests again after the window passes', () => {
    const send = chain('admin');
    times(LIMITS.credential, () => send({ headers: bearer }));
    vi.advanceTimersByTime(LIMITS.windowMs);

    expect(send({ headers: bearer })).toBe(true);
  });

  it('cannot be dodged by adding an unchecked Authorization header to a webhook', () => {
    const send = chain('exotel');
    const spoofed = (i: number) => send({ query: { token: KEY }, headers: { authorization: `junk-${i}` } });
    times(LIMITS.credential, spoofed);

    expect(() => spoofed(LIMITS.credential)).toThrow(HttpException);
  });

  it('cannot be dodged with a junk Authorization header beside a valid x-api-key', () => {
    const send = chain('admin');
    const spoofed = (i: number) => send({ headers: { authorization: `junk-${i}`, 'x-api-key': KEY } });
    times(LIMITS.credential, spoofed);

    expect(() => spoofed(LIMITS.credential)).toThrow(HttpException);
  });

  it('creates no buckets for made-up credentials on public routes', () => {
    const send = chain('public');
    const limiter = vi.spyOn(Map.prototype, 'set');
    send({ headers: bearer, body: { callSid: 'x'.repeat(100_000) } });

    expect(limiter).not.toHaveBeenCalled();
    limiter.mockRestore();
  });

  it('stores fixed-size keys whatever the caller sends', () => {
    const send = chain('voice');
    const set = vi.spyOn(Map.prototype, 'set');
    send({ headers: bearer, body: { callSid: 'x'.repeat(100_000) } });

    const lengths = set.mock.calls.map(([key]) => String(key).length);
    expect(Math.max(...lengths)).toBeLessThanOrEqual(64);
    set.mockRestore();
  });

  it('caps unauthenticated guessing by IP even when the token changes each time', () => {
    const guard = new IpRateLimitGuard();
    const guess = (i: number, ip = '10.0.0.1') => guard.canActivate(context(request({ ip, headers: { authorization: `guess-${i}` } })));
    times(LIMITS.ip, (i) => guess(i));

    expect(() => guess(LIMITS.ip)).toThrow(HttpException);
    expect(guess(0, '10.0.0.9')).toBe(true);
  });
});
