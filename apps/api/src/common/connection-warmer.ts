import { Injectable, type OnModuleDestroy } from '@nestjs/common';

/**
 * Keeps TLS connections to the providers on the next live turn warm while a
 * call is waiting for the rider's answer.
 *
 * Why: Node's fetch closes idle connections after ~4 s, and Open-Meteo does
 * not advertise a longer keep-alive. Measured from India: a cold request is
 * ~2.1 s, a warm one ~0.23 s. A rider takes longer than 4 s to answer, so
 * without this every location turn pays the full handshake.
 *
 * Scope is deliberately narrow: only on demand (`hold`), only the hosts the
 * next turn will call, a cheap HEAD every 3 s, and it stops after 60 s.
 * A connection pool with a longer keep-alive (undici Agent) would make this
 * unnecessary; it needs the `undici` package as a direct dependency.
 */
@Injectable()
export class ConnectionWarmer implements OnModuleDestroy {
  private readonly holds = new Map<string, number>();
  private timer: NodeJS.Timeout | null = null;

  /** Keep `origins` warm for `ms` (extends an existing hold). */
  hold(origins: string[], ms = 60_000) {
    const until = Date.now() + ms;
    for (const o of origins) this.holds.set(o, Math.max(this.holds.get(o) ?? 0, until));
    this.ping([...origins]);
    if (!this.timer) {
      this.timer = setInterval(() => this.tick(), 3000);
      this.timer.unref();
    }
  }

  private tick() {
    const now = Date.now();
    for (const [o, until] of this.holds) if (until <= now) this.holds.delete(o);
    if (!this.holds.size && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
      return;
    }
    this.ping([...this.holds.keys()]);
  }

  private ping(origins: string[]) {
    for (const o of origins) {
      void fetch(o, { method: 'HEAD', signal: AbortSignal.timeout(2500) })
        .then((r) => r.body?.cancel())
        .catch(() => undefined);
    }
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }
}

/** Hosts a location turn calls: LLM (Sarvam), MapmyIndia, Open-Meteo geocoding + forecast. */
export const LOCATION_TURN_ORIGINS = [
  'https://api.sarvam.ai/',
  'https://search.mappls.com/',
  'https://geocoding-api.open-meteo.com/',
  'https://api.open-meteo.com/',
];
