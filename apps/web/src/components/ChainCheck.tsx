import { useState } from 'react';
import { api, type ChainReport, type Language } from '../services/api';

const SUMMARY: Record<string, (o: any) => string> = {
  rider_voice: (o) => `${o.seconds}s of simulated rider speech`,
  speech_to_text: (o) => `“${o.text}”`,
  understand: (o) => `place “${o.place}” via ${o.path}`,
  geocode: (o) => `${o.label} · ${o.latitude?.toFixed(3)}, ${o.longitude?.toFixed(3)} · ${o.source}`,
  reply_voice: (o) => `“${o.text}” (${o.seconds}s)`,
  forecast: (o) => `${o.source}, now ${o.current?.temperatureC ?? '—'}°C`,
  decide: (o) => `${o.kind} · raincoat ${o.carryRaincoat ? 'yes' : 'no'} · jacket ${o.wearJacket} · ${o.temperatureC}°C`,
  phrase: (o) => `${o.phrasedBy === 'llm' ? 'LLM wording' : 'template'} (${o.verifier}): “${o.spoken}”`,
  daily_voice: (o) => `${o.seconds}s · ${o.voice?.speaker} @ ${o.voice?.sampleRate} Hz`,
};

const VERDICT = { pass: 'Pass', works_with_issues: 'Works, with issues', blocked: 'Blocked' } as const;

/** Runs the live chain end to end against real providers and plays each voice. */
export function ChainCheck() {
  const [utterance, setUtterance] = useState('Main Andheri East mein rehta hoon');
  const [leavingTime, setLeavingTime] = useState('08:30');
  const [language, setLanguage] = useState<Language>('hinglish');
  const [report, setReport] = useState<ChainReport | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function run() {
    setBusy(true);
    setError(null);
    try {
      setReport(await api.chainCheck({ utterance, leavingTime, language, includeAudio: true }));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const audio = (b64?: string) => (b64 ? <audio controls src={`data:audio/wav;base64,${b64}`} /> : null);

  return (
    <div className="grid-2 wide-left">
      <section className="card">
        <h2>Chain check</h2>
        <p className="muted">
          Rider voice → speech-to-text → LLM → MapmyIndia → Open-Meteo → decision → LLM wording → Sakshi&apos;s voice, against the
          live providers. Writes nothing and places no call.
        </p>
        <label className="field">
          <span>What the rider says</span>
          <input value={utterance} onChange={(e) => setUtterance(e.target.value)} />
        </label>
        <div className="row">
          <label className="field">
            <span>Leaves at</span>
            <input value={leavingTime} onChange={(e) => setLeavingTime(e.target.value)} placeholder="08:30" />
          </label>
          <label className="field">
            <span>Language</span>
            <select value={language} onChange={(e) => setLanguage(e.target.value as Language)}>
              <option value="hinglish">Hinglish</option>
              <option value="english">English</option>
            </select>
          </label>
        </div>
        <button className="primary" onClick={run} disabled={busy || !utterance.trim() || !/^\d{2}:\d{2}$/.test(leavingTime)}>
          {busy ? 'Running the chain…' : 'Run chain check'}
        </button>
        {error && <p className="error">{error}</p>}

        {report && (
          <div className="table-wrap" style={{ marginTop: 16 }}>
            <table>
              <thead>
                <tr>
                  <th />
                  <th>Stage</th>
                  <th>Time</th>
                  <th>Result</th>
                </tr>
              </thead>
              <tbody>
                {report.stages.map((s) => (
                  <tr key={s.stage} title={s.description}>
                    <td>{s.ok ? (s.withinBudget === false || s.issue ? '⚠️' : '✅') : '❌'}</td>
                    <td className="mono">{s.stage}</td>
                    <td className="mono">
                      {s.ms} ms{s.budgetMs ? <span className="muted"> / {s.budgetMs}</span> : null}
                    </td>
                    <td>
                      {s.output ? (SUMMARY[s.stage]?.(s.output) ?? '') : ''}
                      {s.issue && <div className="hint">{s.issue}</div>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="card">
        {!report && <p className="muted">Run the chain to see timings and hear each stage.</p>}
        {report && (
          <>
            <div className="stats">
              <div className={`stat ${report.verdict === 'pass' ? 'ok' : report.verdict === 'blocked' ? 'bad' : ''}`}>
                <span className="label">Verdict</span>
                <span className="value" style={{ fontSize: '1.15rem' }}>{VERDICT[report.verdict]}</span>
              </div>
              <div className={`stat ${report.liveReplyGap.ms > report.liveReplyGap.targetMs ? 'bad' : 'ok'}`}>
                <span className="label">Live reply gap</span>
                <span className="value">{(report.liveReplyGap.ms / 1000).toFixed(2)}s</span>
                <span className="sub">target ≤ {report.liveReplyGap.targetMs / 1000}s</span>
              </div>
            </div>
            <p className="hint">{report.liveReplyGap.note}</p>
            <h3>Hear it</h3>
            <div className="audio-list">
              <div>
                <span className="muted">Rider (simulated)</span>
                {audio(report.audio?.rider)}
              </div>
              <div>
                <span className="muted">Sakshi&apos;s read-back</span>
                {audio(report.audio?.reply)}
              </div>
              <div>
                <span className="muted">Morning call</span>
                {audio(report.audio?.daily)}
              </div>
            </div>
            {report.blockers.length > 0 && (
              <>
                <h3>Blockers</h3>
                <ul className="tips">{report.blockers.map((b) => <li key={b}>{b}</li>)}</ul>
              </>
            )}
            {report.warnings.length > 0 && (
              <>
                <h3>Warnings</h3>
                <ul className="tips">{report.warnings.map((w) => <li key={w}>{w}</li>)}</ul>
              </>
            )}
          </>
        )}
      </section>
    </div>
  );
}
