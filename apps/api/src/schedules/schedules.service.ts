import { Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { maskPhone } from '../common/phone.js';
import { upcomingCallInstant } from '../common/schedule.js';
import { toMinuteOfDay } from '../common/time.js';
import { Rider, type RiderStatus } from '../riders/schemas/rider.schema.js';
import type { FixedRoute } from '../route/route.types.js';
import { Schedule, type ScheduleStatus } from './schedule.schema.js';

/** The rider fields a schedule is built from. */
type RiderScheduleFields = Pick<
  Rider,
  | 'phone'
  | 'status'
  | 'pauseReason'
  | 'language'
  | 'location'
  | 'leavingTime'
  | 'callTime'
  | 'activeDays'
  | 'returnTime'
  | 'callsNotBefore'
  | 'destination'
> & { _id: Types.ObjectId };

const STATUS: Record<RiderStatus, ScheduleStatus> = {
  onboarding: 'pending_consent',
  active: 'active',
  paused: 'paused',
  stopped: 'stopped',
};

@Injectable()
export class SchedulesService implements OnApplicationBootstrap {
  private readonly logger = new Logger(SchedulesService.name);

  constructor(
    @InjectModel(Schedule.name) private readonly scheduleModel: Model<Schedule>,
    @InjectModel(Rider.name) private readonly riderModel: Model<Rider>,
  ) {}

  /** Backfills schedules for riders who set one up before this collection existed. */
  async onApplicationBootstrap() {
    try {
      const riders = await this.riderModel.find({ callTime: { $ne: null } }).lean().exec();
      for (const rider of riders) await this.syncFromRider(rider as RiderScheduleFields);
      if (riders.length) this.logger.log(`Synced ${riders.length} schedule(s) from riders`);
    } catch (err) {
      this.logger.error(`Schedule backfill failed: ${err instanceof Error ? err.message : err}`);
    }
  }

  /**
   * Upserts the rider's schedule from the rider document. Call after every
   * change to status, times, days, location or language. A rider with no
   * call time yet has nothing to schedule and is skipped.
   */
  async syncFromRider(rider: RiderScheduleFields, consent?: { id: Types.ObjectId; at: Date }, now: Date = new Date()) {
    if (!rider.callTime) return;
    const status = STATUS[rider.status];
    const existing = await this.scheduleModel.findOne({ riderId: rider._id }, { lastDispatchDayKey: 1 }).lean().exec();
    const notBefore = rider.callsNotBefore && rider.callsNotBefore > now ? rider.callsNotBefore : now;
    await this.scheduleModel
      .updateOne(
        { riderId: rider._id },
        {
          $set: {
            phone: rider.phone,
            status,
            pauseReason: rider.status === 'paused' ? rider.pauseReason : null,
            timezone: 'Asia/Kolkata',
            leavingTime: rider.leavingTime,
            callTime: rider.callTime,
            callMinuteOfDay: toMinuteOfDay(rider.callTime),
            activeDays: rider.activeDays,
            returnTime: rider.returnTime,
            language: rider.language,
            location: rider.location
              ? {
                  label: rider.location.label,
                  latitude: rider.location.latitude,
                  longitude: rider.location.longitude,
                  city: rider.location.city ?? null,
                }
              : null,
            destination: rider.destination
              ? {
                  label: rider.destination.label,
                  latitude: rider.destination.latitude,
                  longitude: rider.destination.longitude,
                  city: rider.destination.city ?? null,
                }
              : null,
            nextCallAt:
              status === 'active' && rider.location
                ? upcomingCallInstant({
                    activeDays: rider.activeDays,
                    callTime: rider.callTime,
                    notBefore,
                    skipDayKey: existing?.lastDispatchDayKey,
                  })
                : null,
            ...(consent ? { consentRecordId: consent.id, consentedAt: consent.at } : {}),
          },
        },
        { upsert: true },
      )
      .exec();
  }

  /** Same as syncFromRider, but a failure is logged instead of breaking the live call. */
  async trySyncFromRider(rider: RiderScheduleFields, consent?: { id: Types.ObjectId; at: Date }) {
    try {
      await this.syncFromRider(rider, consent);
    } catch (err) {
      this.logger.error(`Schedule sync failed for ${maskPhone(rider.phone)}: ${err instanceof Error ? err.message : err}`);
    }
  }

  /**
   * Records that today's call was picked up and moves nextCallAt to the
   * following call day. Best effort: the call log is the source of truth.
   */
  async markDispatched(riderId: Types.ObjectId, callLogId: Types.ObjectId, dayKey: string, now: Date = new Date()) {
    try {
      const schedule = await this.scheduleModel.findOne({ riderId }).lean().exec();
      if (!schedule) return;
      await this.scheduleModel
        .updateOne(
          { _id: schedule._id },
          {
            $set: {
              lastDispatchAt: now,
              lastDispatchDayKey: dayKey,
              lastCallLogId: callLogId,
              nextCallAt:
                schedule.status === 'active' && schedule.location
                  ? upcomingCallInstant({ activeDays: schedule.activeDays, callTime: schedule.callTime, notBefore: now, skipDayKey: dayKey })
                  : null,
            },
          },
        )
        .exec();
    } catch (err) {
      this.logger.error(`markDispatched failed for rider ${riderId}: ${err instanceof Error ? err.message : err}`);
    }
  }

  /**
   * Stores the rider's fixed route. Never replaces a route computed later than
   * this one (two re-fixes racing). Sync from the rider never touches it.
   */
  async setRoute(riderId: Types.ObjectId, route: FixedRoute): Promise<boolean> {
    const res = await this.scheduleModel
      .updateOne({ riderId, $or: [{ route: null }, { 'route.computedAt': { $lte: route.computedAt } }] }, { $set: { route } })
      .exec();
    return res.matchedCount > 0;
  }

  /** Active schedules with a destination whose route is missing, or due a Mappls retry (failed / approximate). */
  findNeedingRoute(now: Date, limit: number) {
    return this.scheduleModel
      .find({
        status: 'active',
        destination: { $ne: null },
        $or: [
          // Never fixed (e.g. a restart right after opt-in), or a v1 route without its ends.
          { route: null },
          { 'route.from': { $exists: false } },
          // Not a Mappls route yet (ORS / approximate / failed estimate) and its Mappls retry is due.
          { 'route.provider': { $ne: 'mappls' }, 'route.nextRetryAt': { $lte: now } },
        ],
      })
      .limit(limit)
      .lean()
      .exec();
  }

  /** Active schedules due within [now - graceMinutes, now]: the outbound scheduler's work list. */
  findDue(now: Date, graceMinutes = 10) {
    return this.scheduleModel
      .find({ status: 'active', nextCallAt: { $gte: new Date(now.getTime() - graceMinutes * 60_000), $lte: now } })
      .sort({ nextCallAt: 1 })
      .lean()
      .exec();
  }

  findByRider(riderId: string | Types.ObjectId) {
    return this.scheduleModel.findOne({ riderId: new Types.ObjectId(riderId) }).lean().exec();
  }

  list(filter: { status?: string } = {}) {
    return this.scheduleModel
      .find(filter.status ? { status: filter.status as ScheduleStatus } : {})
      .sort({ nextCallAt: 1 })
      .lean()
      .exec();
  }
}
