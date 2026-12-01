import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { fetchWithRetry, UpstreamError } from '../common/http.js';
import { maskPhone, normalizeIndianMobile } from '../common/phone.js';

export interface OutboundCallRequest {
  to: string;
  /** Echoed back by Exotel on every webhook for this call (our CallLog id). */
  customField: string;
}

export interface ExotelStatusPayload {
  CallSid?: string;
  Status?: string;
  EventType?: string;
  CustomField?: string;
  ConversationDuration?: string | number;
  /** Status callbacks send Legs[i].OnCallDuration; the call-details API wraps it as Legs[i].Leg.OnCallDuration. */
  Legs?: Array<{ OnCallDuration?: string | number; Status?: string; Leg?: { OnCallDuration?: string | number } }>;
  [key: string]: unknown;
}

/**
 * Exotel outbound calls. Every daily call connects the rider to the Exotel
 * flow (EXOTEL_APP_ID) and asks for a terminal status callback, which is how
 * the call log learns whether the rider answered and for how long.
 */
@Injectable()
export class ExotelService {
  private readonly logger = new Logger(ExotelService.name);

  constructor(private readonly config: ConfigService) {}

  private get cfg() {
    return {
      apiKey: this.config.getOrThrow<string>('EXOTEL_API_KEY'),
      apiToken: this.config.getOrThrow<string>('EXOTEL_API_TOKEN'),
      accountSid: this.config.getOrThrow<string>('EXOTEL_ACCOUNT_SID'),
      subdomain: this.config.get<string>('EXOTEL_SUBDOMAIN', 'api.exotel.com'),
      callerId: this.config.getOrThrow<string>('EXOTEL_CALLER_ID'),
      appId: this.config.getOrThrow<string>('EXOTEL_APP_ID'),
      publicBaseUrl: this.config.getOrThrow<string>('PUBLIC_BASE_URL').replace(/\/$/, ''),
      webhookToken: this.config.getOrThrow<string>('EXOTEL_WEBHOOK_TOKEN'),
    };
  }

  statusCallbackUrl(): string {
    const c = this.cfg;
    return `${c.publicBaseUrl}/telephony/exotel/status?token=${encodeURIComponent(c.webhookToken)}`;
  }

  /** Places the call. Returns Exotel's CallSid. Throws UpstreamError on failure. */
  async initiateOutboundCall(req: OutboundCallRequest): Promise<string> {
    const c = this.cfg;
    const to = normalizeIndianMobile(req.to);
    if (!to) throw new Error('Invalid Indian mobile number');

    const body = new URLSearchParams({
      From: to,
      CallerId: c.callerId,
      Url: `http://my.exotel.com/${c.accountSid}/exoml/start_voice/${c.appId}`,
      CallType: 'trans',
      // Ring for 30 s, then give up: no retries (PRD §7).
      TimeOut: '30',
      // Hard cap; a normal-day call is ~15 s.
      TimeLimit: '180',
      CustomField: req.customField,
      StatusCallback: this.statusCallbackUrl(),
      'StatusCallbackEvents[0]': 'terminal',
      StatusCallbackContentType: 'application/json',
    });

    const auth = Buffer.from(`${c.apiKey}:${c.apiToken}`).toString('base64');
    try {
      const res = await fetchWithRetry(
        `https://${c.subdomain}/v1/Accounts/${c.accountSid}/Calls/connect.json`,
        {
          method: 'POST',
          headers: {
            Authorization: `Basic ${auth}`,
            Accept: 'application/json',
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body,
        },
        // One attempt only for POSTs that place a call: a retry after a
        // timeout could ring the rider twice.
        { timeoutMs: 8000, retries: 0 },
      );
      const json = (await res.json()) as { Call?: { Sid?: string } };
      const sid = json.Call?.Sid;
      if (!sid) throw new UpstreamError('Exotel response has no Call.Sid', res.status, JSON.stringify(json).slice(0, 300));
      this.logger.log(`Dialed ${maskPhone(to)} sid=${sid}`);
      return sid;
    } catch (err) {
      if (err instanceof UpstreamError) {
        this.logger.error(`Exotel dial failed for ${maskPhone(to)}: ${err.message} body=${err.bodySnippet}`);
      }
      throw err;
    }
  }

  /**
   * Talk time in seconds from a status callback, tolerant of payload variants.
   * The largest reported duration wins: a single-leg call into our voice flow
   * reports ConversationDuration 0 while the rider's leg was on the call for
   * 30 s (1 Dec test call), which used to be read as a ring-out.
   */
  static talkSeconds(p: ExotelStatusPayload): number | null {
    const candidates = [p.ConversationDuration, ...(p.Legs ?? []).flatMap((l) => [l?.OnCallDuration, l?.Leg?.OnCallDuration])];
    const values = candidates
      .filter((c) => c !== undefined && c !== null && c !== '')
      .map(Number)
      .filter((n) => Number.isFinite(n) && n >= 0);
    return values.length ? Math.max(...values) : null;
  }

  /** The callback fields that decide the outcome, for the log (no phone numbers). */
  static summarize(p: ExotelStatusPayload): string {
    const legs = (p.Legs ?? []).map((l) => `${l?.Status ?? '-'}/${l?.OnCallDuration ?? l?.Leg?.OnCallDuration ?? '-'}s`).join(',');
    return `status=${p.Status ?? '-'} event=${p.EventType ?? '-'} conversation=${p.ConversationDuration ?? '-'}s legs=[${legs}]`;
  }
}
