import { useCallback, useEffect, useState } from 'react';
import { api, type ConsentRecord, type DailyPreview, type Rider } from '../services/api';

const DAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export function Riders() {
  const [riders, setRiders] = useState<Rider[] | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    api.riders().then(setRiders).catch((e: Error) => setError(e.message));
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  return (
    <div className="grid-2 wide-left">
      <section className="card">
        <div className="row between">
          <h2>Riders</h2>
          <button onClick={load}>Refresh</button>
        </div>
        {error && <p className="error">{error}</p>}
        {riders?.length === 0 && <p className="muted">No riders yet. Use the call simulator.</p>}
        {riders && riders.length > 0 && (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Phone</th>
                  <th>Status</th>
                  <th>Location</th>
                  <th>Leaves</th>
                  <th>Call</th>
                  <th>Days</th>
                  <th>Flags</th>
                </tr>
              </thead>
              <tbody>
                {riders.map((r) => (
                  <tr key={r._id} className={selected === r._id ? 'selected' : ''} onClick={() => setSelected(r._id)}>
                    <td className="mono">{r.phone}</td>
                    <td>
                      <span className={`pill ${r.status}`}>{r.status}</span>
                    </td>
                    <td>{r.location?.label ?? '—'}</td>
                    <td>{r.leavingTime ?? '—'}</td>
                    <td>{r.callTime ?? '—'}</td>
                    <td>{r.activeDays.length === 7 ? 'Every day' : r.activeDays.map((d) => DAY[d]).join(' ')}</td>
                    <td>{r.flaggedForReview ? <span className="pill bad">{r.flagReasons.length}</span> : ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      <section className="card">{selected ? <RiderDetail key={selected} id={selected} onChange={load} /> : <p className="muted">Select a rider.</p>}</section>
    </div>
  );
}

function RiderDetail({ id, onChange }: { id: string; onChange: () => void }) {
  const [data, setData] = useState<{ rider: Rider; consent: ConsentRecord[] } | null>(null);
  const [preview, setPreview] = useState<DailyPreview | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    api.rider(id).then(setData).catch((e: Error) => setError(e.message));
  }, [id]);
  useEffect(() => {
    load();
  }, [load]);

  async function runPreview() {
    setLoadingPreview(true);
    setError(null);
    try {
      setPreview(await api.previewDaily(id));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoadingPreview(false);
    }
  }

  async function setStatus(status: 'paused' | 'stopped') {
    try {
      await api.setRiderStatus(id, status);
      load();
      onChange();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  if (!data) return error ? <p className="error">{error}</p> : <p className="muted">Loading…</p>;
  const r = data.rider;

  return (
    <>
      <h2 className="mono">{r.phone}</h2>
      <dl className="facts">
        <dt>Status</dt>
        <dd>
          {r.status}
          {r.pauseReason ? ` (${r.pauseReason})` : ''}
        </dd>
        <dt>Language</dt>
        <dd>{r.language}</dd>
        <dt>Answered calls</dt>
        <dd>{r.answeredCallCount}</dd>
        <dt>Ring-out streak</dt>
        <dd>{r.consecutiveRingOuts}</dd>
        <dt>Opted in</dt>
        <dd>{r.optedInDayKey ?? '—'}</dd>
        <dt>Return time</dt>
        <dd>{r.returnTime ?? 'not given'}</dd>
        {r.flagReasons.length > 0 && (
          <>
            <dt>Flags</dt>
            <dd>{r.flagReasons.join(', ')}</dd>
          </>
        )}
      </dl>

      <div className="row">
        <button className="primary" onClick={runPreview} disabled={loadingPreview || !r.location}>
          {loadingPreview ? 'Fetching forecast…' : "Preview today's call"}
        </button>
        <button onClick={() => setStatus('paused')} disabled={r.status !== 'active'}>
          Pause
        </button>
        <button className="danger" onClick={() => setStatus('stopped')} disabled={r.status === 'stopped'}>
          Stop
        </button>
      </div>
      {error && <p className="error">{error}</p>}

      {preview && (
        <div className="preview">
          {preview.ok && preview.script ? (
            <>
              <h3>Morning call ({preview.dayKey}, forecast from {preview.forecastSource})</h3>
              <div className="bubble sakshi">{preview.script.opening}</div>
              <div className="bubble sakshi">{preview.script.body}</div>
              {preview.script.feedbackQuestion && <div className="bubble sakshi">{preview.script.feedbackQuestion}</div>}
              <div className="bubble sakshi">{preview.script.closing}</div>
              <details>
                <summary>Advice and weather data</summary>
                <pre>{JSON.stringify({ advice: preview.advice, weather: preview.weather }, null, 2)}</pre>
              </details>
            </>
          ) : (
            <p className="muted">{preview.reason}</p>
          )}
        </div>
      )}

      <h3>Consent record</h3>
      {data.consent.length === 0 && <p className="muted">None.</p>}
      <ul className="consent">
        {data.consent.map((c) => (
          <li key={c._id}>
            <strong>{c.action}</strong> · {new Date(c.createdAt).toLocaleString()} · {c.channel}
            {c.prompt && <div className="muted">Q: {c.prompt}</div>}
            {c.riderUtterance && <div>A: “{c.riderUtterance}”</div>}
          </li>
        ))}
      </ul>
    </>
  );
}
