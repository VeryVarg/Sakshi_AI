import { useEffect, useState } from 'react';
import { api } from './services/api';
import { Simulator } from './components/Simulator';
import { Riders } from './components/Riders';
import { Calls } from './components/Calls';
import { Metrics } from './components/Metrics';
import { ErrorBoundary } from './components/ErrorBoundary';
import { ChainCheck } from './components/ChainCheck';
import './App.css';

const TABS = ['Call simulator', 'Chain check', 'Riders', 'Calls', 'Metrics'] as const;
type Tab = (typeof TABS)[number];

function App() {
  const [tab, setTab] = useState<Tab>('Call simulator');
  const [health, setHealth] = useState<string>('checking…');
  const [healthy, setHealthy] = useState<boolean | null>(null);

  useEffect(() => {
    api
      .health()
      .then((h) => {
        setHealth(`API ${h.status} · database ${h.database}`);
        setHealthy(true);
      })
      .catch((e: Error) => {
        setHealth(`API unreachable: ${e.message}`);
        setHealthy(false);
      });
  }, []);

  return (
    <div className="shell">
      <header className="topbar">
        <div className="brand">
          <span className="logo" aria-hidden>☂</span>
          <div>
            <h1>Sakshi</h1>
            <p className="muted">Test console · local only</p>
          </div>
        </div>
        <span className={`pill ${healthy === null ? '' : healthy ? 'ok' : 'bad'}`}>{health}</span>
      </header>

      <nav className="tabs" role="tablist">
        {TABS.map((t) => (
          <button key={t} role="tab" aria-selected={tab === t} className={tab === t ? 'active' : ''} onClick={() => setTab(t)}>
            {t}
          </button>
        ))}
      </nav>

      <main>
        <ErrorBoundary key={tab}>
          {tab === 'Call simulator' && <Simulator />}
          {tab === 'Chain check' && <ChainCheck />}
          {tab === 'Riders' && <Riders />}
          {tab === 'Calls' && <Calls />}
          {tab === 'Metrics' && <Metrics />}
        </ErrorBoundary>
      </main>
    </div>
  );
}

export default App;
