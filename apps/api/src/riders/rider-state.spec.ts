import { applyCallOutcome, classifyProviderOutcome, decideCallOutcome, type RiderCallState } from './rider-state.js';

const active: RiderCallState = {
  status: 'active',
  pauseReason: null,
  consecutiveRingOuts: 0,
  answeredCallCount: 0,
  flaggedForReview: false,
  pendingApology: false,
};

describe('applyCallOutcome', () => {
  it('auto-pauses and flags on the 3rd straight ring-out', () => {
    let s = active;
    for (let i = 0; i < 2; i++) {
      const r = applyCallOutcome(s, 'ring_out');
      expect(r.autoPaused).toBe(false);
      s = r.next;
    }
    const third = applyCallOutcome(s, 'no_hello');
    expect(third.autoPaused).toBe(true);
    expect(third.next).toMatchObject({ status: 'paused', pauseReason: 'ring_outs', flaggedForReview: true });
  });

  it('resets the streak on any answered call', () => {
    const s = { ...active, consecutiveRingOuts: 2 };
    expect(applyCallOutcome(s, 'hung_up_under_15s').next.consecutiveRingOuts).toBe(0);
  });

  it('counts only >15 s calls toward the intro', () => {
    expect(applyCallOutcome(active, 'listened').next.answeredCallCount).toBe(1);
    expect(applyCallOutcome(active, 'hung_up_under_15s').next.answeredCallCount).toBe(0);
  });

  it('keeps a pending apology through a ring-out and clears it once heard', () => {
    const s = { ...active, pendingApology: true };
    expect(applyCallOutcome(s, 'ring_out').next.pendingApology).toBe(true);
    expect(applyCallOutcome(s, 'hung_up_under_15s').next.pendingApology).toBe(false);
  });

  it('does not re-pause a stopped rider', () => {
    const s = { ...active, status: 'stopped' as const, consecutiveRingOuts: 5 };
    expect(applyCallOutcome(s, 'ring_out').next.status).toBe('stopped');
  });
});

describe('classifyProviderOutcome', () => {
  it.each([
    ['completed', 40, 'listened'],
    ['completed', 15, 'hung_up_under_15s'],
    ['completed', 0, 'ring_out'],
    ['no-answer', null, 'ring_out'],
    ['busy', null, 'ring_out'],
    ['failed', null, 'ring_out'],
  ] as const)('%s/%s -> %s', (status, secs, expected) => {
    expect(classifyProviderOutcome(status, secs)).toBe(expected);
  });
});

describe('decideCallOutcome', () => {
  const base = { providerStatus: 'completed', providerTalkSeconds: 0, noHello: false, riderAnswered: false, sessionSeconds: null };

  it('an answered call is never a ring-out, even with 0 provider talk time (1 Dec test call)', () => {
    expect(decideCallOutcome({ ...base, riderAnswered: true, sessionSeconds: 12 })).toEqual({ outcome: 'hung_up_under_15s', talkSeconds: 12 });
    expect(decideCallOutcome({ ...base, riderAnswered: true, sessionSeconds: 25 })).toEqual({ outcome: 'listened', talkSeconds: 25 });
    expect(decideCallOutcome({ ...base, providerTalkSeconds: 32, riderAnswered: true, sessionSeconds: 12 })).toEqual({ outcome: 'listened', talkSeconds: 32 });
  });

  it('still a ring-out when nobody answered', () => {
    expect(decideCallOutcome(base).outcome).toBe('ring_out');
    expect(decideCallOutcome({ ...base, providerStatus: 'no-answer', providerTalkSeconds: null }).outcome).toBe('ring_out');
  });

  it('no "hello" stays no_hello', () => {
    expect(decideCallOutcome({ ...base, noHello: true, riderAnswered: false }).outcome).toBe('no_hello');
  });

  it('ignores our session time when the rider never answered', () => {
    expect(decideCallOutcome({ ...base, sessionSeconds: 30 })).toEqual({ outcome: 'ring_out', talkSeconds: 0 });
  });
});
