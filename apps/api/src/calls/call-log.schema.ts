import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';
import type { Advice } from '../advice/advice.engine.js';
import type { DailyScript } from '../script/daily-script.js';

export type CallLogDocument = HydratedDocument<CallLog>;

export type CallPurpose = 'daily' | 'inbound';

export type CallStatus =
  | 'pending'
  | 'dialing'
  | 'dialed'
  | 'answered'
  | 'completed'
  | 'skipped_no_data'
  | 'dial_failed';

/** PRD §6 failure buckets, plus 'listened' for success. */
export type CallOutcome = 'listened' | 'hung_up_under_15s' | 'ring_out' | 'no_hello';

export type FeedbackLabel = 'got_wet' | 'stayed_dry' | 'unclear';

@Schema({ _id: false })
export class TranscriptTurn {
  @Prop({ type: String, required: true, enum: ['rider', 'sakshi', 'event'] }) role: 'rider' | 'sakshi' | 'event';
  @Prop({ required: true }) text: string;
  @Prop({ required: true }) at: Date;
  /** Server processing time for this reply (reply-gap proxy, PRD §6). */
  @Prop({ type: Number, default: null }) processingMs: number | null;
}
export const TranscriptTurnSchema = SchemaFactory.createForClass(TranscriptTurn);

@Schema({ _id: false })
export class RiderRequest {
  @Prop({ required: true }) type: string;
  @Prop({ required: true }) utterance: string;
  @Prop({ required: true }) at: Date;
}
const RiderRequestSchema = SchemaFactory.createForClass(RiderRequest);

/**
 * Full call log (PRD §7 P0). One document per call; the daily call for a
 * rider and day is unique, which makes dispatch idempotent across restarts
 * and multiple instances. Everything the PRD asks to review by hand lives
 * here: the forecast source, the decided advice, the exact script, the
 * transcript, feedback and flags.
 */
// minimize: false keeps empty objects (e.g. a fresh session's `attempts: {}`) on save.
@Schema({ collection: 'call_logs', timestamps: true, minimize: false })
export class CallLog {
  @Prop({ type: Types.ObjectId, ref: 'Rider', default: null, index: true })
  riderId: Types.ObjectId | null;

  @Prop({ required: true })
  phone: string;

  @Prop({ type: String, required: true, enum: ['daily', 'inbound'] })
  purpose: CallPurpose;

  /** IST day, YYYY-MM-DD. */
  @Prop({ required: true })
  dayKey: string;

  @Prop({ type: String, default: null })
  scheduledCallTime: string | null;

  /** Language the script was written in. */
  @Prop({ type: String, required: true, enum: ['hinglish', 'english'], default: 'hinglish' })
  language: 'hinglish' | 'english';

  @Prop({
    type: String,
    required: true,
    enum: ['pending', 'dialing', 'dialed', 'answered', 'completed', 'skipped_no_data', 'dial_failed'],
  })
  status: CallStatus;

  @Prop({ type: String, enum: ['listened', 'hung_up_under_15s', 'ring_out', 'no_hello', null], default: null })
  outcome: CallOutcome | null;

  @Prop({ type: String, default: null, index: true })
  providerCallSid: string | null;

  @Prop({ type: String, default: null })
  providerStatus: string | null;

  @Prop({ type: Number, default: null })
  talkSeconds: number | null;

  @Prop({ type: Date, default: null })
  dialedAt: Date | null;

  @Prop({ type: Date, default: null })
  endedAt: Date | null;

  @Prop({ type: String, default: null })
  forecastSource: string | null;

  @Prop({ type: [String], default: [] })
  forecastAttempts: string[];

  @Prop({ type: Object, default: null })
  advice: Advice | null;

  @Prop({ type: Object, default: null })
  script: DailyScript | null;

  /**
   * Route weather used for this call: every route point with its forecast
   * hour, weather, harsh issues, and the merged segments. { used: false,
   * reason } when the call fell back to location-only advice.
   */
  @Prop({ type: Object, default: null })
  routeReport: Record<string, unknown> | null;

  /** Weather recorded for analysis (PRD §6 "record the weather on each call day"). */
  @Prop({ type: Object, default: null })
  weatherSnapshot: Record<string, unknown> | null;

  /** Rider's answer to "bheege toh nahi?", which is about the previous day's advice. */
  @Prop({ type: String, enum: ['got_wet', 'stayed_dry', 'unclear', null], default: null })
  feedbackOnPreviousDay: FeedbackLabel | null;

  /**
   * What the weather actually did in this call's windows, filled in the next
   * day from the same provider (PRD §6 "Forecast accuracy"). Compared with
   * advice.kind to spot "carried needlessly" and "got wet" days.
   */
  @Prop({ type: String, default: null })
  observedAdviceKind: string | null;

  /** Voice layer heard no "hello" (voicemail/screening): counts as a ring-out. */
  @Prop({ default: false })
  noHello: boolean;

  /** Dialog state for this call, persisted between turns. */
  @Prop({ type: Object, default: null })
  session: Record<string, unknown> | null;

  @Prop({ type: [TranscriptTurnSchema], default: [] })
  transcript: TranscriptTurn[];

  @Prop({ type: [RiderRequestSchema], default: [] })
  requests: RiderRequest[];

  @Prop({ type: [String], default: [] })
  flags: string[];

  @Prop({ type: String, default: null })
  error: string | null;

  /** Manual review status (PRD §6 G3: every call reviewed by hand). */
  @Prop({ default: false })
  reviewed: boolean;

  @Prop({ type: String, default: null })
  reviewNote: string | null;
}

export const CallLogSchema = SchemaFactory.createForClass(CallLog);
CallLogSchema.index(
  { riderId: 1, dayKey: 1, purpose: 1 },
  { unique: true, partialFilterExpression: { purpose: 'daily' } },
);
CallLogSchema.index({ dayKey: 1, purpose: 1 });
