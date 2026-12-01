import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';
import type { FixedRoute } from '../route/route.types.js';

export type ScheduleDocument = HydratedDocument<Schedule>;

/**
 * - pending_consent: times captured on call 1, no "yes" yet; never dialed.
 * - active: the rider said yes; dial at nextCallAt.
 * - paused: rider asked, or 3 ring-outs in a row (see pauseReason).
 * - stopped: "Call band karo"; only a fresh inbound "yes" re-activates.
 */
export type ScheduleStatus = 'pending_consent' | 'active' | 'paused' | 'stopped';

@Schema({ _id: false })
export class ScheduleLocation {
  @Prop({ required: true }) label: string;
  @Prop({ required: true }) latitude: number;
  @Prop({ required: true }) longitude: number;
  @Prop({ type: String, default: null }) city: string | null;
}
const ScheduleLocationSchema = SchemaFactory.createForClass(ScheduleLocation);

/**
 * One outbound-call schedule per rider, built for the outbound scheduler.
 * A scheduler only has to run
 *   find({ status: 'active', nextCallAt: { $lte: now } })
 * and, after it dials, advance `nextCallAt` (SchedulesService.markDispatched).
 *
 * Written only by SchedulesService.syncFromRider, which runs after every
 * schedule change in RidersService (opt-in, opt-out, pause, new call time,
 * new location, ring-out auto-pause). The rider document stays the source
 * the live dialog reads; this collection is its scheduler-facing copy.
 */
@Schema({ collection: 'schedules', timestamps: true })
export class Schedule {
  @Prop({ type: Types.ObjectId, ref: 'Rider', required: true, unique: true })
  riderId: Types.ObjectId;

  /** E.164 number to dial. */
  @Prop({ required: true })
  phone: string;

  @Prop({ type: String, required: true, enum: ['pending_consent', 'active', 'paused', 'stopped'] })
  status: ScheduleStatus;

  @Prop({ type: String, enum: ['ring_outs', 'rider_request', null], default: null })
  pauseReason: 'ring_outs' | 'rider_request' | null;

  /** All times below are wall-clock in this zone. */
  @Prop({ required: true, default: 'Asia/Kolkata' })
  timezone: string;

  /** "HH:mm" the rider leaves home. */
  @Prop({ type: String, default: null })
  leavingTime: string | null;

  /** "HH:mm" Sakshi calls (default leavingTime − 30 min). */
  @Prop({ required: true })
  callTime: string;

  @Prop({ required: true })
  callMinuteOfDay: number;

  /** Weekdays with a call, 0 = Sunday. */
  @Prop({ type: [Number], default: [] })
  activeDays: number[];

  /** "HH:mm" return ride, only when the rider volunteered it. */
  @Prop({ type: String, default: null })
  returnTime: string | null;

  @Prop({ type: String, required: true, enum: ['hinglish', 'english'], default: 'hinglish' })
  language: 'hinglish' | 'english';

  /** Office / college (v1 route weather); the route repair job looks for schedules with one. */
  @Prop({ type: ScheduleLocationSchema, default: null })
  destination: ScheduleLocation | null;

  /** Where the forecast is fetched for. A schedule without one is never due. */
  @Prop({ type: ScheduleLocationSchema, default: null })
  location: ScheduleLocation | null;

  /**
   * Exact instant of the next outbound call; null unless status is active.
   * A scheduler should skip (not dial) a nextCallAt far in the past, e.g.
   * after downtime, and just advance it.
   */
  @Prop({ type: Date, default: null })
  nextCallAt: Date | null;

  /**
   * The rider's fixed route (Mappls two-wheeler route, sampled every ~10 min
   * of travel), set once at set-up by RouteService. Never spoken about.
   * Null: no destination, so the old location-only call is used.
   */
  @Prop({ type: Object, default: null })
  route: FixedRoute | null;

  /** The opt-in/resume consent record that authorises calling this number. */
  @Prop({ type: Types.ObjectId, ref: 'ConsentRecord', default: null })
  consentRecordId: Types.ObjectId | null;

  @Prop({ type: Date, default: null })
  consentedAt: Date | null;

  /** Last time the scheduler picked this schedule up, and the call log it made. */
  @Prop({ type: Date, default: null })
  lastDispatchAt: Date | null;

  @Prop({ type: String, default: null })
  lastDispatchDayKey: string | null;

  @Prop({ type: Types.ObjectId, ref: 'CallLog', default: null })
  lastCallLogId: Types.ObjectId | null;
}

export const ScheduleSchema = SchemaFactory.createForClass(Schedule);
/** The scheduler's query: active schedules whose next call is due. */
ScheduleSchema.index({ status: 1, nextCallAt: 1 });
