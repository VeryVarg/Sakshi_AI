import { useCallback, useEffect, useState } from 'react';
import { api } from '../services/api';

interface Rate {
  numerator: number;
  denominator: number;
  rate: number | null;
  pending: number;
}

const pct = (r?: Rate) => (r && r.rate !== null ? `${Math.round(r.rate * 100)}%` : '—');
const frac = (r?: Rate) => (r ? `${r.numerator}/${r.denominator}${r.pending ? ` · ${r.pending} pending` : ''}` : '');

export function Metrics() {
  const [m, setM] = useState<Record<string, any> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    api.metrics().then(setM).catch((e: Error) => setError(e.message));
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  if (error) return <p className="error">{error}</p>;
  if (!m) return <p className="muted">Loading…</p>;

  const day7: Rate = m.primary.day7Pickup;
  const verdict: string = m.primary.verdict;

  return (
    <>
      <div className="row between">
        <h2>Pilot metrics</h2>
        <button onClick={load}>Refresh</button>
      </div>
      <div className="stats">
        <div className={`stat ${verdict === 'below_kill_bar_stop_and_diagnose' ? 'bad' : verdict === 'at_or_above_bar' ? 'ok' : ''}`}>
          <span className="label">Day-7 pickup</span>
          <span className="value">{pct(day7)}</span>
          <span className="sub">
            {frac(day7)} · kill bar {Math.round(m.primary.killBar * 100)}%
          </span>
        </div>
        <div className="stat">
          <span className="label">Call 1 completion</span>
          <span className="value">{pct(m.experience.call1Completion)}</span>
          <span className="sub">{frac(m.experience.call1Completion)}</span>
        </div>
        <div className="stat">
          <span className="label">Said yes</span>
          <span className="value">{m.funnel.saidYes}</span>
          <span className="sub">{m.excludedFirstCallFailureRiders} excluded (no value on call 1)</span>
        </div>
        <div className="stat">
          <span className="label">Server reply time p95</span>
          <span className="value">{m.experience.replyGapServerMsP95 ?? '—'} ms</span>
          <span className="sub">target &lt; 2000 ms incl. speech</span>
        </div>
        <div className={`stat ${m.guardrails.silentDays.breached ? 'bad' : ''}`}>
          <span className="label">Silent days</span>
          <span className="value">{pct(m.guardrails.silentDays)}</span>
          <span className="sub">guardrail 5%</span>
        </div>
      </div>

      <div className="grid-2">
        <section className="card">
          <h3>Funnel</h3>
          <table>
            <tbody>
              <tr><td>Call 1 started</td><td>{m.funnel.call1Started}</td></tr>
              <tr><td>Reached the ask</td><td>{m.funnel.call1ReachedAsk}</td></tr>
              <tr><td>Said yes</td><td>{m.funnel.saidYes}</td></tr>
              <tr><td>Day-2 pickup</td><td>{pct(m.funnel.day2Pickup)} <span className="muted">{frac(m.funnel.day2Pickup)}</span></td></tr>
              <tr><td>Day-7 pickup</td><td>{pct(m.funnel.day7Pickup)} <span className="muted">{frac(m.funnel.day7Pickup)}</span></td></tr>
              <tr><td>Day-30 pickup</td><td>{pct(m.funnel.day30Pickup)} <span className="muted">{frac(m.funnel.day30Pickup)}</span></td></tr>
            </tbody>
          </table>
        </section>
        <section className="card">
          <h3>Failure buckets</h3>
          <table>
            <tbody>
              {Object.entries(m.failureBuckets).map(([k, v]) => (
                <tr key={k}><td>{k}</td><td>{String(v)}</td></tr>
              ))}
            </tbody>
          </table>
        </section>
      </div>

      <details className="card">
        <summary>All metrics (JSON)</summary>
        <pre>{JSON.stringify(m, null, 2)}</pre>
      </details>
    </>
  );
}
