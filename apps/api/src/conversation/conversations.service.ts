import { Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { CallLog, type CallLogDocument, type TranscriptTurn } from '../calls/call-log.schema.js';
import { Conversation } from './conversation.schema.js';

export interface ConversationTurnUpdate {
  callSid: string | null;
  direction: 'inbound' | 'outbound';
  language: 'hinglish' | 'english';
  dialogState: string | null;
  /** Turns added during this voice turn, in order. */
  messages: TranscriptTurn[];
  /** The call ended on this turn (Sakshi hung up, the rider hung up, or no "hello"). */
  ended: boolean;
}

const plainTurn = (t: TranscriptTurn): TranscriptTurn => ({ role: t.role, text: t.text, at: t.at, processingMs: t.processingMs ?? null });

@Injectable()
export class ConversationsService implements OnApplicationBootstrap {
  private readonly logger = new Logger(ConversationsService.name);

  constructor(
    @InjectModel(Conversation.name) private readonly conversationModel: Model<Conversation>,
    @InjectModel(CallLog.name) private readonly logModel: Model<CallLog>,
  ) {}

  /**
   * Copies transcripts of calls made before this collection existed. Only
   * inserts (via $setOnInsert), so it never touches a live conversation.
   */
  async onApplicationBootstrap() {
    try {
      const logs = await this.logModel
        .find({ 'transcript.0': { $exists: true } }, { riderId: 1, phone: 1, purpose: 1, dayKey: 1, language: 1, providerCallSid: 1, transcript: 1, session: 1, status: 1, endedAt: 1, createdAt: 1 })
        .lean()
        .exec();
      if (!logs.length) return;
      const ops = logs.map((log) => {
        const messages = log.transcript.map(plainTurn);
        const ended = log.status === 'completed' || Boolean(log.endedAt);
        return {
          updateOne: {
            filter: { callLogId: log._id },
            update: {
              $setOnInsert: {
                callLogId: log._id,
                riderId: log.riderId,
                phone: log.phone,
                callSid: log.providerCallSid,
                direction: log.purpose === 'daily' ? 'outbound' : 'inbound',
                purpose: log.purpose,
                dayKey: log.dayKey,
                language: log.language,
                status: ended ? 'completed' : 'in_progress',
                dialogState: (log.session as { state?: string } | null)?.state ?? null,
                messages,
                startedAt: messages[0]?.at ?? (log as { createdAt?: Date }).createdAt ?? new Date(),
                lastMessageAt: messages[messages.length - 1]?.at ?? null,
                ...(ended ? { endedAt: log.endedAt ?? messages[messages.length - 1]?.at } : {}),
              },
            },
            upsert: true,
          },
        };
      });
      const res = await this.conversationModel.bulkWrite(ops, { ordered: false });
      if (res.upsertedCount) this.logger.log(`Backfilled ${res.upsertedCount} conversation(s) from call logs`);
    } catch (err) {
      this.logger.error(`Conversation backfill failed: ${err instanceof Error ? err.message : err}`);
    }
  }

  /**
   * Appends this turn's messages to the call's conversation, creating it on
   * the first turn. Atomic ($push), so turns are never lost or reordered.
   * A failure is logged, never thrown: the live call must not break.
   */
  async recordTurn(log: CallLogDocument, update: ConversationTurnUpdate): Promise<void> {
    if (!update.messages.length && !update.ended) return;
    const now = new Date();
    try {
      await this.conversationModel
        .updateOne(
          { callLogId: log._id },
          {
            $setOnInsert: {
              callLogId: log._id,
              phone: log.phone,
              purpose: log.purpose,
              dayKey: log.dayKey,
              startedAt: update.messages[0]?.at ?? now,
            },
            $set: {
              riderId: log.riderId,
              callSid: update.callSid ?? log.providerCallSid,
              direction: update.direction,
              language: update.language,
              dialogState: update.dialogState,
              ...(update.messages.length ? { lastMessageAt: update.messages[update.messages.length - 1].at } : {}),
              ...(update.ended ? { status: 'completed' } : {}),
            },
            ...(update.messages.length ? { $push: { messages: { $each: update.messages.map(plainTurn) } } } : {}),
            ...(update.ended ? { $min: { endedAt: now } } : {}),
          },
          { upsert: true },
        )
        .exec();
    } catch (err) {
      this.logger.error(`Could not save conversation turn for call ${log.id}: ${err instanceof Error ? err.message : err}`);
    }
  }

  /** Closes the conversation when the provider reports the call ended (no-op if none exists). */
  async markEnded(callLogId: Types.ObjectId, at: Date = new Date()): Promise<void> {
    try {
      await this.conversationModel.updateOne({ callLogId }, { $set: { status: 'completed' }, $min: { endedAt: at } }).exec();
    } catch (err) {
      this.logger.error(`Could not close conversation for call ${callLogId}: ${err instanceof Error ? err.message : err}`);
    }
  }

  list(filter: { riderId?: string; phone?: string; dayKey?: string } = {}) {
    const q: Record<string, unknown> = {};
    if (filter.riderId && Types.ObjectId.isValid(filter.riderId)) q.riderId = new Types.ObjectId(filter.riderId);
    if (filter.phone) q.phone = filter.phone;
    if (filter.dayKey) q.dayKey = filter.dayKey;
    return this.conversationModel.find(q).sort({ startedAt: -1 }).limit(500).lean().exec();
  }

  findByCallLog(callLogId: string) {
    return Types.ObjectId.isValid(callLogId) ? this.conversationModel.findOne({ callLogId: new Types.ObjectId(callLogId) }).lean().exec() : Promise.resolve(null);
  }
}
