import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';

export type ConsentDocument = HydratedDocument<ConsentRecord>;
export type ConsentAction = 'opt_in' | 'opt_out' | 'resume';

/**
 * Append-only consent ledger (PRD §7 P0 "Consent record"). Each entry keeps
 * the exact question asked and the rider's exact words, so any outbound call
 * can be traced to an explicit "yes". Never updated or deleted by the app.
 */
@Schema({ collection: 'consent_records', timestamps: { createdAt: true, updatedAt: false } })
export class ConsentRecord {
  @Prop({ type: Types.ObjectId, ref: 'Rider', required: true, index: true })
  riderId: Types.ObjectId;

  @Prop({ required: true })
  phone: string;

  @Prop({ type: String, required: true, enum: ['opt_in', 'opt_out', 'resume'] })
  action: ConsentAction;

  @Prop({ type: String, required: true, enum: ['inbound_call', 'outbound_call', 'admin'] })
  channel: 'inbound_call' | 'outbound_call' | 'admin';

  @Prop({ type: String, default: null })
  callSid: string | null;

  /** What Sakshi asked. */
  @Prop({ type: String, default: null })
  prompt: string | null;

  /** What the rider said, verbatim from ASR. */
  @Prop({ type: String, default: null })
  riderUtterance: string | null;

  /** Call time agreed to, for opt_in/resume. */
  @Prop({ type: String, default: null })
  callTime: string | null;

  @Prop({ type: [Number], default: [] })
  activeDays: number[];

  /** Who did it, for channel=admin. */
  @Prop({ type: String, default: null })
  actor: string | null;
}

export const ConsentRecordSchema = SchemaFactory.createForClass(ConsentRecord);
for (const op of ['updateOne', 'updateMany', 'findOneAndUpdate', 'deleteOne', 'deleteMany', 'findOneAndDelete'] as const) {
  ConsentRecordSchema.pre(op, function () {
    throw new Error('consent_records is append-only');
  });
}
