import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';

export type RiderDocument = HydratedDocument<Rider>;

export type RiderStatus = 'onboarding' | 'active' | 'paused' | 'stopped';
export type PauseReason = 'ring_outs' | 'rider_request';
export type RiderLanguage = 'hinglish' | 'english';

@Schema({ _id: false })
export class RiderLocation {
  /** Short read-back label, e.g. "Andheri East, Mumbai". */
  @Prop({ required: true }) label: string;
  @Prop({ required: true }) formattedAddress: string;
  @Prop({ required: true }) latitude: number;
  @Prop({ required: true }) longitude: number;
  @Prop({ type: String, default: null }) city: string | null;
}
const RiderLocationSchema = SchemaFactory.createForClass(RiderLocation);

/**
 * One rider = one phone number (PRD §3: scooter and bike commuters with a
 * fixed morning routine). Holds the per-rider call state the PRD requires:
 * schedule, intro counter, ring-out streak and pause state.
 */
@Schema({ collection: 'riders', timestamps: true, optimisticConcurrency: true })
export class Rider {
  /** E.164, +91XXXXXXXXXX. */
  @Prop({ required: true, unique: true, trim: true })
  phone: string;

  @Prop({ type: String, required: true, enum: ['onboarding', 'active', 'paused', 'stopped'], default: 'onboarding' })
  status: RiderStatus;

  @Prop({ type: String, enum: ['ring_outs', 'rider_request', null], default: null })
  pauseReason: PauseReason | null;

  @Prop({ type: String, required: true, enum: ['hinglish', 'english'], default: 'hinglish' })
  language: RiderLanguage;

  @Prop({ type: RiderLocationSchema, default: null })
  location: RiderLocation | null;

  /** Where the rider rides to (office / college), confirmed on call 1. The route is fixed from location → destination. */
  @Prop({ type: RiderLocationSchema, default: null })
  destination: RiderLocation | null;

  /** set: confirmed; failed: not understood after 2 retries (old location-only behaviour, flagged). */
  @Prop({ type: String, enum: ['set', 'failed', null], default: null })
  destinationStatus: 'set' | 'failed' | null;

  /** "HH:mm" IST. */
  @Prop({ type: String, default: null })
  leavingTime: string | null;

  /** "HH:mm" IST. Defaults to leavingTime - 30 min; rider can change it. */
  @Prop({ type: String, default: null })
  callTime: string | null;

  /** Minutes since IST midnight for callTime; indexed for the dispatcher. */
  @Prop({ type: Number, default: null })
  callMinuteOfDay: number | null;

  /** Weekdays with a call, 0 = Sunday. */
  @Prop({ type: [Number], default: [0, 1, 2, 3, 4, 5, 6] })
  activeDays: number[];

  /** Only set when the rider volunteers it (PRD §8 "Return trip"). */
  @Prop({ type: String, default: null })
  returnTime: string | null;

  /** Answered calls over 15 s; the full intro plays while this is < 4. */
  @Prop({ default: 0 })
  answeredCallCount: number;

  /** Auto-pause after 3 straight ring-outs (PRD §7). */
  @Prop({ default: 0 })
  consecutiveRingOuts: number;

  /** Day 0 for the Day-7 metric. */
  @Prop({ type: Date, default: null })
  optedInAt: Date | null;

  @Prop({ type: String, default: null })
  optedInDayKey: string | null;

  @Prop({ type: Date, default: null })
  optedOutAt: Date | null;

  /**
   * False when call 1 could not give a forecast before the ask. PRD §6:
   * these riders said yes before seeing any value, so they are kept out of
   * the main Day-7 number.
   */
  @Prop({ type: Boolean, default: null })
  sawValueOnFirstCall: boolean | null;

  /** Next daily call opens with an apology (previous call skipped for no data). */
  @Prop({ default: false })
  pendingApology: boolean;

  /** Day of the skipped call, so the apology says "kal" only when it was yesterday. */
  @Prop({ type: String, default: null })
  missedCallDayKey: string | null;

  /** The dispatcher does not call before this instant (set on every schedule change). */
  @Prop({ type: Date, default: null })
  callsNotBefore: Date | null;

  /** Set for manual review (auto-pause, unparsed slots). */
  @Prop({ default: false })
  flaggedForReview: boolean;

  @Prop({ type: [String], default: [] })
  flagReasons: string[];
}

export const RiderSchema = SchemaFactory.createForClass(Rider);
RiderSchema.index({ status: 1, callMinuteOfDay: 1 });
