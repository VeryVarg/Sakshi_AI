import {
  type CanActivate,
  type ExecutionContext,
  Injectable,
  SetMetadata,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';

/**
 * Every route is closed by default (global guard). Routes opt into a scope:
 * - 'admin': ops endpoints (riders, call logs, metrics) → ADMIN_API_KEY
 * - 'voice': the voice gateway's turn endpoint → VOICE_GATEWAY_KEY
 * - 'exotel': Exotel webhooks, which cannot send headers, so a token in
 *   the query string → EXOTEL_WEBHOOK_TOKEN (requires https)
 * - 'public': health checks only.
 */
export type AuthScope = 'admin' | 'voice' | 'exotel' | 'public';
const AUTH_SCOPE = 'authScope';
export const Auth = (scope: AuthScope) => SetMetadata(AUTH_SCOPE, scope);

/** The request after auth: `authCredential` is the secret that was actually accepted. */
export type AuthedRequest = Request & { authCredential?: string };

/** Constant-time comparison that does not leak length. */
export function secretsMatch(provided: string | undefined, expected: string): boolean {
  if (!provided || !expected) return false;
  const a = createHash('sha256').update(provided).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly config: ConfigService,
  ) {}

  canActivate(ctx: ExecutionContext): boolean {
    const scope =
      this.reflector.getAllAndOverride<AuthScope | undefined>(AUTH_SCOPE, [ctx.getHandler(), ctx.getClass()]) ?? 'admin';
    if (scope === 'public') return true;

    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    let provided: string | undefined;
    let expected: string;

    if (scope === 'exotel') {
      provided = typeof req.query.token === 'string' ? req.query.token : undefined;
      expected = this.config.getOrThrow<string>('EXOTEL_WEBHOOK_TOKEN');
    } else {
      const header = req.headers.authorization;
      provided = header?.startsWith('Bearer ') ? header.slice(7) : (req.headers['x-api-key'] as string | undefined);
      expected = this.config.getOrThrow<string>(scope === 'voice' ? 'VOICE_GATEWAY_KEY' : 'ADMIN_API_KEY');
    }

    if (!secretsMatch(provided, expected)) throw new UnauthorizedException();
    req.authCredential = provided;
    return true;
  }
}
