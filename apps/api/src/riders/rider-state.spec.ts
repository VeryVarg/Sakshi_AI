import { applyCallOutcome, classifyProviderOutcome, type RiderCallState } from './rider-state.js';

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
