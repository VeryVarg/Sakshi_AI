import type { CallOutcome } from '../calls/call-log.schema.js';
import type { PauseReason, RiderStatus } from './schemas/rider.schema.js';

export const AUTO_PAUSE_AFTER_RING_OUTS = 3;

export interface RiderCallState {
  status: RiderStatus;
  pauseReason: PauseReason | null;
  consecutiveRingOuts: number;
  answeredCallCount: number;
  flaggedForReview: boolean;
  pendingApology: boolean;
}

export interface OutcomeEffect {
  next: RiderCallState;
  autoPaused: boolean;
}

/**
 * Per-rider call state transitions (PRD §7, §8):
 * - ring-out (unanswered, declined, or answered with no "hello") grows the
 *   streak; the 3rd in a row pauses calls and flags the rider;
 * - any answered call resets the streak;
 * - only calls heard for over 15 s count towards the 4-call intro.
 */
export function applyCallOutcome(state: RiderCallState, outcome: CallOutcome): OutcomeEffect {
  if (outcome === 'ring_out' || outcome === 'no_hello') {
    const streak = state.consecutiveRingOuts + 1;
    const pause = state.status === 'active' && streak >= AUTO_PAUSE_AFTER_RING_OUTS;
    return {
      autoPaused: pause,
      next: {
        ...state,
        consecutiveRingOuts: streak,
        status: pause ? 'paused' : state.status,
        pauseReason: pause ? 'ring_outs' : state.pauseReason,
        flaggedForReview: state.flaggedForReview || pause,
      },
    };
  }
  return {
    autoPaused: false,
    next: {
      ...state,
      consecutiveRingOuts: 0,
      answeredCallCount: state.answeredCallCount + (outcome === 'listened' ? 1 : 0),
      // The apology was played on this answered call; a ring-out keeps it for next time.
      pendingApology: false,
    },
  };
}

/**
 * Final outcome of a daily call. Our own voice session is the strongest
 * signal: once it heard the rider, the call was answered, whatever the
 * provider's duration fields say.
 */
export function decideCallOutcome(input: {
  providerStatus: string;
  providerTalkSeconds: number | null;
  noHello: boolean;
  /** Our session started (the rider said hello) or heard a rider turn. */
  riderAnswered: boolean;
  /** Seconds from the first to the last turn our session recorded. */
  sessionSeconds: number | null;
}): { outcome: CallOutcome; talkSeconds: number | null } {
  const talk = [input.providerTalkSeconds, input.riderAnswered ? input.sessionSeconds : null]
    .filter((n): n is number => n !== null)
    .reduce<number | null>((a, b) => (a === null ? b : Math.max(a, b)), null);
  if (input.noHello) return { outcome: 'no_hello', talkSeconds: talk };
  const provider = classifyProviderOutcome(input.providerStatus, talk);
  if (provider === 'ring_out' && input.riderAnswered) {
    return { outcome: (talk ?? 0) > 15 ? 'listened' : 'hung_up_under_15s', talkSeconds: talk };
  }
  return { outcome: provider, talkSeconds: talk };
}

/** Exotel terminal status + talk time → PRD failure bucket. */
export function classifyProviderOutcome(providerStatus: string, talkSeconds: number | null): CallOutcome {
  const s = providerStatus.toLowerCase();
  if (s === 'completed' && talkSeconds !== null && talkSeconds > 0) {
    return talkSeconds > 15 ? 'listened' : 'hung_up_under_15s';
  }
  // no-answer, busy (declined), failed, canceled, or "completed" with no talk time.
  return 'ring_out';
}
