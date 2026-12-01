import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';
import { TranscriptTurn, TranscriptTurnSchema } from '../calls/call-log.schema.js';

export type ConversationDocument = HydratedDocument<Conversation>;

/**
 * One document per call that reached the dialog (inbound set-up calls and
 * answered daily calls), holding every turn in order: what the rider said
 * (verbatim ASR), what Sakshi said, and call events (start, silence,
 * hangup, no_hello). Appended turn by turn as the call happens, so a call
 * that drops mid-way still keeps everything said up to that point.
 *
 * Linked 1:1 to its call log (forecast, advice, outcome, review status).
 * Daily calls that ring out never reach the dialog and have no conversation.
 */
@Schema({ collection: 'conversations', timestamps: true })
export class Conversation {
  @Prop({ type: Types.ObjectId, ref: 'CallLog', required: true, unique: true })
  callLogId: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: 'Rider', default: null })
  riderId: Types.ObjectId | null;

  @Prop({ required: true })
  phone: string;

  @Prop({ type: String, default: null })
  callSid: string | null;

  @Prop({ type: String, required: true, enum: ['inbound', 'outbound'] })
  direction: 'inbound' | 'outbound';

  @Prop({ type: String, required: true, enum: ['daily', 'inbound'] })
  purpose: 'daily' | 'inbound';

  /** IST day, YYYY-MM-DD. */
  @Prop({ required: true })
  dayKey: string;

  @Prop({ type: String, required: true, enum: ['hinglish', 'english'], default: 'hinglish' })
  language: 'hinglish' | 'english';

  @Prop({ type: String, required: true, enum: ['in_progress', 'completed'], default: 'in_progress' })
  status: 'in_progress' | 'completed';

  /** Dialog state after the latest turn (e.g. ask_location, ask_consent, done). */
  @Prop({ type: String, default: null })
  dialogState: string | null;

  @Prop({ type: [TranscriptTurnSchema], default: [] })
  messages: TranscriptTurn[];

  @Prop({ required: true })
  startedAt: Date;

  @Prop({ type: Date, default: null })
  lastMessageAt: Date | null;

  /** No default on purpose: `$min` sets it once, on the first end signal. */
  @Prop({ type: Date })
  endedAt?: Date;
}

export const ConversationSchema = SchemaFactory.createForClass(Conversation);
ConversationSchema.index({ riderId: 1, startedAt: -1 });
ConversationSchema.index({ phone: 1, startedAt: -1 });
