import { createHash } from 'node:crypto';
import { HttpException, HttpStatus, Injectable, type CanActivate, type ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';
import type { AuthedRequest } from '../auth/auth.js';

/** Requests allowed per window. */
export const LIMITS = {
  windowMs: 60_000,
  /** Per client IP, counted before auth so token guessing is capped. */
  ip: 1200,
  /** Per API key or webhook token, whatever IP it comes from. */
  credential: 600,
  /** Per call (CallSid) on one credential, so a looping call cannot run up TTS/LLM cost. */
  session: 60,
} as const;

const MAX_TRACKED_KEYS = 10_000;

interface Window {
  count: number;
  resetsAt: number;
}

/** Fixed-window counter held in memory; enough for a single API instance. */
class WindowCounter {
  private readonly windows = new Map<string, Window>();

  take(rawKey: string, limit: number): void {
    // Hashed so every entry is the same small size, whatever the caller sent.
    const key = createHash('sha256').update(rawKey).digest('base64url');
    const now = Date.now();
    const current = this.windows.get(key);
    const live = current && current.resetsAt > now ? current : undefined;
    if (live && live.count >= limit) throw new HttpException('Too many requests', HttpStatus.TOO_MANY_REQUESTS);
    if (!live && this.windows.size >= MAX_TRACKED_KEYS) this.evict(now);
    this.windows.set(key, { count: (live?.count ?? 0) + 1, resetsAt: live?.resetsAt ?? now + LIMITS.windowMs });
  }

  private evict(now: number): void {
    for (const [key, window] of this.windows) if (window.resetsAt <= now) this.windows.delete(key);
    // Still full of live keys: drop the oldest so memory stays bounded.
    if (this.windows.size >= MAX_TRACKED_KEYS) this.windows.delete(this.windows.keys().next().value as string);
  }
}

const text = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);

/** Railway's proxy sets X-Real-IP; elsewhere the header is client-controlled, so ignore it. */
function clientIp(req: Request): string {
  const forwarded = process.env.RAILWAY_ENVIRONMENT ? text(req.headers['x-real-ip']) : undefined;
  return forwarded ?? req.ip ?? 'unknown';
}

function sessionOf(req: Request): string | undefined {
  const body = (req.body ?? {}) as Record<string, unknown>;
  return text(body.callSid) ?? text(body.CallSid) ?? text(req.query?.CallSid);
}

/** Register before AuthGuard. */
@Injectable()
export class IpRateLimitGuard implements CanActivate {
  private readonly counter = new WindowCounter();

  canActivate(ctx: ExecutionContext): boolean {
    this.counter.take(clientIp(ctx.switchToHttp().getRequest<Request>()), LIMITS.ip);
    return true;
  }
}

/** Register after AuthGuard: only the credential it accepted gets a bucket. */
@Injectable()
export class CredentialRateLimitGuard implements CanActivate {
  private readonly counter = new WindowCounter();

  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    const credential = req.authCredential;
    if (!credential) return true;
    // Credential first, so an exhausted key cannot keep creating session entries.
    this.counter.take(credential, LIMITS.credential);
    const session = sessionOf(req);
    if (session) this.counter.take(JSON.stringify([credential, session]), LIMITS.session);
    return true;
  }
}
