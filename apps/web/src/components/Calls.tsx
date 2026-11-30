import { useCallback, useEffect, useState } from 'react';
import { api, type CallLog } from '../services/api';

export function Calls() {
  const [calls, setCalls] = useState<CallLog[] | null>(null);
  const [selected, setSelected] = useState<CallLog | null>(null);
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    api
      .calls()
      .then((c) => {
        setCalls(c);
        setSelected((s) => (s ? (c.find((x) => x._id === s._id) ?? null) : null));
      })
      .catch((e: Error) => setError(e.message));
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  async function markReviewed() {
    if (!selected) return;
    try {
      await api.review(selected._id, note);
      setNote('');
      load();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  return (
    <div className="grid-2 wide-left">
      <section className="card">
        <div className="row between">
          <h2>Calls</h2>
          <button onClick={load}>Refresh</button>
        </div>
        {error && <p className="error">{error}</p>}
        {calls?.length === 0 && <p className="muted">No calls yet.</p>}
        {calls && calls.length > 0 && (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>When</th>
                  <th>Phone</th>
                  <th>Type</th>
                  <th>Status</th>
                  <th>Outcome</th>
                  <th>Flags</th>
                  <th>Reviewed</th>
                </tr>
              </thead>
              <tbody>
                {calls.map((c) => (
                  <tr key={c._id} className={selected?._id === c._id ? 'selected' : ''} onClick={() => setSelected(c)}>
                    <td>{new Date(c.createdAt).toLocaleString()}</td>
                    <td className="mono">{c.phone}</td>
                    <td>{c.purpose}</td>
                    <td>{c.status}</td>
                    <td>{c.outcome ?? '—'}</td>
                    <td>{c.flags.length ? <span className="pill bad">{c.flags.join(', ')}</span> : ''}</td>
                    <td>{c.reviewed ? '✓' : ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="card">
        {!selected && <p className="muted">Select a call to see its transcript.</p>}
        {selected && (
          <>
            <h2>Transcript</h2>
            <div className="chat compact">
              {selected.transcript.map((t, i) => (
                <div key={i} className={`bubble ${t.role}`}>
                  {t.text}
                  {t.processingMs !== null && <span className="ms">{t.processingMs} ms</span>}
                </div>
              ))}
            </div>
            {selected.requests.length > 0 && (
              <>
                <h3>Requests understood</h3>
                <ul className="consent">
                  {selected.requests.map((r, i) => (
                    <li key={i}>
                      <strong>{r.type}</strong>: “{r.utterance}”
                    </li>
                  ))}
                </ul>
              </>
            )}
            {selected.reviewed ? (
              <p className="muted">Reviewed{selected.reviewNote ? `: ${selected.reviewNote}` : ''}</p>
            ) : (
              <div className="composer">
                <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Review note (optional)" />
                <button className="primary" onClick={markReviewed}>
                  Mark reviewed
                </button>
              </div>
            )}
          </>
        )}
      </section>
    </div>
  );
}
