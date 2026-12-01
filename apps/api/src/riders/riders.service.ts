import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { maskPhone } from '../common/phone.js';
import { firstCallInstant } from '../common/schedule.js';
import { istNow, toMinuteOfDay } from '../common/time.js';
import type { CallOutcome } from '../calls/call-log.schema.js';
import { SchedulesService } from '../schedules/schedules.service.js';
import { applyCallOutcome } from './rider-state.js';
import { ConsentRecord, type ConsentAction } from './schemas/consent.schema.js';
import { Rider, type RiderDocument, type RiderLocation, type RiderLanguage, type RiderStatus } from './schemas/rider.schema.js';

export interface ConsentEvidence {
  channel: 'inbound_call' | 'outbound_call' | 'admin';
  callSid?: string | null;
  prompt?: string | null;
  riderUtterance?: string | null;
  actor?: string | null;
  /** Call 1 gave a forecast before the ask. */
  valueDelivered?: boolean;
}

@Injectable()
export class RidersService {
  private readonly logger = new Logger(RidersService.name);

  constructor(
    @InjectModel(Rider.name) private readonly riderModel: Model<Rider>,
    @InjectModel(ConsentRecord.name) private readonly consentModel: Model<ConsentRecord>,
    private readonly schedules: SchedulesService,
  ) {}

  findByPhone(phone: string): Promise<RiderDocument | null> {
    return this.riderModel.findOne({ phone }).exec();
  }

  async getById(id: string | Types.ObjectId): Promise<RiderDocument> {
    const rider = Types.ObjectId.isValid(id) ? await this.riderModel.findById(id).exec() : null;
    if (!rider) throw new NotFoundException('Rider not found');
    return rider;
  }

  async findOrCreate(phone: string): Promise<RiderDocument> {
    return this.riderModel
      .findOneAndUpdate({ phone }, { $setOnInsert: { phone, status: 'onboarding' } }, { upsert: true, new: true })
      .exec() as Promise<RiderDocument>;
  }

  list(filter: { status?: string } = {}) {
    const q = filter.status ? { status: filter.status as RiderStatus } : {};
    return this.riderModel.find(q).sort({ createdAt: 1 }).lean().exec();
  }

  /** Riders due for a daily call in a minute-of-day range on a weekday. */
  findDue(weekday: number, fromMinute: number, toMinute: number, now: Date) {
    return this.riderModel
      .find({
        status: 'active',
        activeDays: weekday,
        callMinuteOfDay: { $gte: fromMinute, $lte: toMinute },
        location: { $ne: null },
        $or: [{ callsNotBefore: null }, { callsNotBefore: { $lte: now } }],
      })
      .exec();
  }

  async setLanguage(rider: RiderDocument, language: RiderLanguage) {
    if (rider.language !== language) {
      rider.language = language;
      await rider.save();
      await this.schedules.trySyncFromRider(rider);
    }
  }

  async setLocation(rider: RiderDocument, location: RiderLocation) {
    rider.location = location;
    await rider.save();
    this.logger.log(`Rider ${maskPhone(rider.phone)} start (home): "${location.formattedAddress}" [${location.label}]`);
    await this.schedules.trySyncFromRider(rider);
  }

  async setCallTime(rider: RiderDocument, callTime: string) {
    rider.callTime = callTime;
    rider.callMinuteOfDay = toMinuteOfDay(callTime);
    rider.callsNotBefore = firstCallInstant(rider.activeDays, callTime, new Date());
    await rider.save();
    await this.schedules.trySyncFromRider(rider);
  }

  async setDestination(rider: RiderDocument, destination: RiderLocation) {
    rider.destination = destination;
    rider.destinationStatus = 'set';
    await rider.save();
    this.logger.log(`Rider ${maskPhone(rider.phone)} destination (office): "${destination.formattedAddress}" [${destination.label}]`);
  }

  /** Destination not understood after 2 retries: keep the old location-only behaviour and flag the rider. */
  async markDestinationFailed(rider: RiderDocument) {
    rider.destinationStatus = 'failed';
    await rider.save();
    await this.flag(rider._id, 'destination_failed');
  }

  async setReturnTime(rider: RiderDocument, returnTime: string) {
    rider.returnTime = returnTime;
    await rider.save();
    await this.schedules.trySyncFromRider(rider);
  }

  /** Activates calls after an explicit "yes" (PRD §8 step 6) and records consent. */
  async optIn(
    rider: RiderDocument,
    schedule: { leavingTime: string; callTime: string; activeDays: number[] },
    evidence: ConsentEvidence,
    action: Extract<ConsentAction, 'opt_in' | 'resume'> = 'opt_in',
  ) {
    const now = new Date();
    rider.leavingTime = schedule.leavingTime;
    rider.callTime = schedule.callTime;
    rider.callMinuteOfDay = toMinuteOfDay(schedule.callTime);
    rider.activeDays = schedule.activeDays;
    rider.callsNotBefore = firstCallInstant(schedule.activeDays, schedule.callTime, now);
    rider.status = 'active';
    rider.pauseReason = null;
    rider.consecutiveRingOuts = 0;
    rider.optedOutAt = null;
    if (!rider.optedInAt) {
      rider.optedInAt = now;
      rider.optedInDayKey = istNow(now).dayKey;
      rider.sawValueOnFirstCall = evidence.valueDelivered ?? null;
    }
    await rider.save();
    const consent = await this.recordConsent(rider, action, evidence, schedule.callTime, schedule.activeDays);
    await this.schedules.trySyncFromRider(rider, { id: consent._id, at: now });
    this.logger.log(`Rider ${maskPhone(rider.phone)} ${action} at ${schedule.callTime}`);
  }

  /** "Call band karo": stops at once (PRD §8). */
  async optOut(rider: RiderDocument, evidence: ConsentEvidence) {
    // Atomic, not doc.save(): a concurrent write (e.g. a status callback)
    // must never make an opt-out fail on a version conflict.
    const optedOutAt = new Date();
    await this.riderModel.updateOne({ _id: rider._id }, { $set: { status: 'stopped', pauseReason: null, optedOutAt } }).exec();
    Object.assign(rider, { status: 'stopped', pauseReason: null, optedOutAt });
    await this.recordConsent(rider, 'opt_out', evidence, null, []);
    await this.schedules.trySyncFromRider(rider);
    this.logger.log(`Rider ${maskPhone(rider.phone)} opted out`);
  }

  async pauseByRider(rider: RiderDocument) {
    await this.riderModel.updateOne({ _id: rider._id }, { $set: { status: 'paused', pauseReason: 'rider_request' } }).exec();
    Object.assign(rider, { status: 'paused', pauseReason: 'rider_request' });
    await this.schedules.trySyncFromRider(rider);
  }

  async flag(riderId: Types.ObjectId | string, reason: string) {
    await this.riderModel.updateOne({ _id: riderId }, { $set: { flaggedForReview: true }, $addToSet: { flagReasons: reason } });
  }

  async clearFlags(riderId: string) {
    await this.riderModel.updateOne({ _id: riderId }, { $set: { flaggedForReview: false, flagReasons: [] } });
  }

  async setPendingApology(riderId: Types.ObjectId, missedDayKey: string) {
    await this.riderModel.updateOne({ _id: riderId }, { $set: { pendingApology: true, missedCallDayKey: missedDayKey } });
  }

  /** Applies a call outcome to the rider's streak, intro counter and pause state. */
  async applyOutcome(riderId: Types.ObjectId, outcome: CallOutcome): Promise<void> {
    // Optimistic concurrency: retry on a concurrent save.
    for (let attempt = 0; attempt < 3; attempt++) {
      const rider = await this.riderModel.findById(riderId).exec();
      if (!rider) return;
      const { next, autoPaused } = applyCallOutcome(rider, outcome);
      Object.assign(rider, next);
      if (autoPaused && !rider.flagReasons.includes('auto_paused_ring_outs')) {
        rider.flagReasons.push('auto_paused_ring_outs');
      }
      try {
        await rider.save();
        if (autoPaused) await this.schedules.trySyncFromRider(rider);
        if (autoPaused) this.logger.warn(`Rider ${maskPhone(rider.phone)} auto-paused after ring-outs`);
        return;
      } catch (err) {
        if ((err as { name?: string }).name !== 'VersionError') throw err;
      }
    }
    this.logger.error(`Could not apply outcome ${outcome} to rider ${riderId} after retries`);
  }

  private async recordConsent(
    rider: RiderDocument,
    action: ConsentAction,
    evidence: ConsentEvidence,
    callTime: string | null,
    activeDays: number[],
  ) {
    return this.consentModel.create({
      riderId: rider._id,
      phone: rider.phone,
      action,
      channel: evidence.channel,
      callSid: evidence.callSid ?? null,
      prompt: evidence.prompt ?? null,
      riderUtterance: evidence.riderUtterance ?? null,
      actor: evidence.actor ?? null,
      callTime,
      activeDays,
    });
  }

  consentHistory(riderId: string) {
    return this.consentModel.find({ riderId: new Types.ObjectId(riderId) }).sort({ createdAt: 1 }).lean().exec();
  }

  /**
   * Admin can pause or stop, never start: per PRD §8 calls resume only when
   * the rider calls in and gives a fresh "yes", which is recorded as consent.
   */
  async adminSetStatus(riderId: string, status: 'paused' | 'stopped', actor: string) {
    const rider = await this.getById(riderId);
    if (status === 'stopped') return this.optOut(rider, { channel: 'admin', actor });
    if (rider.status === 'active') {
      rider.status = 'paused';
      rider.pauseReason = 'rider_request';
      await rider.save();
      await this.schedules.trySyncFromRider(rider);
    }
  }
}
