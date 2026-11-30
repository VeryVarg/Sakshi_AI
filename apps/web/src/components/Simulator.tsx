import { useEffect, useRef, useState } from 'react';
import { api, type VoiceReply } from '../services/api';

interface Bubble {
  who: 'rider' | 'sakshi' | 'event';
  text: string;
  ms?: number;
}

type SpeechRecognitionLike = {
  lang: string;
  interimResults: boolean;
  onresult: (e: { results: { 0: { transcript: string } }[] }) => void;
  onend: () => void;
  onerror: () => void;
  start: () => void;
  stop: () => void;
};

const SpeechRecognitionCtor: (new () => SpeechRecognitionLike) | undefined =
  (window as unknown as Record<string, new () => SpeechRecognitionLike>).SpeechRecognition ??
  (window as unknown as Record<string, new () => SpeechRecognitionLike>).webkitSpeechRecognition;

/**
 * Plays the voice gateway's role: sends call events to /voice/turn and shows
 * what Sakshi would say. Same dialog code as a real call; no phone involved.
 */
export function Simulator() {
  const [phone, setPhone] = useState('');
  const [callSid, setCallSid] = useState<string | null>(null);
  const [bubbles, setBubbles] = useState<Bubble[]>([]);
  const [input, setInput] = useState('');
  const [last, setLast] = useState<VoiceReply | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [speak, setSpeak] = useState(true);
  const [listening, setListening] = useState(false);
  const recRef = useRef<SpeechRecognitionLike | null>(null);
  const endRef = useRef<HTMLDivElement>(null);

  // Block body on purpose: scrollIntoView() returns a Promise in newer browsers,
  // and React would treat any returned value as a cleanup function.
  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [bubbles]);

  const ended = last?.next === 'hangup';

  function say(lines: string[]) {
    if (!speak || !('speechSynthesis' in window)) return;
    for (const line of lines) {
      const u = new SpeechSynthesisUtterance(line);
      u.lang = 'hi-IN';
      u.rate = 1.05;
      window.speechSynthesis.speak(u);
    }
  }

  async function send(event: 'start' | 'utterance' | 'silence' | 'hangup', text?: string, sid = callSid) {
    if (!sid) return;
    setBusy(true);
    setError(null);
    if (text) setBubbles((b) => [...b, { who: 'rider', text }]);
    else if (event !== 'start') setBubbles((b) => [...b, { who: 'event', text: event === 'silence' ? '(silence)' : '(rider hung up)' }]);
    const started = performance.now();
    try {
      const reply = await api.voiceTurn({ callSid: sid, from: phone, direction: 'inbound', event, text });
      const ms = Math.round(performance.now() - started);
      setLast(reply);
      setBubbles((b) => [
        ...b,
        ...reply.say.map((t, i) => ({ who: 'sakshi' as const, text: t, ms: i === reply.say.length - 1 ? ms : undefined })),
        ...(reply.next === 'hangup' ? [{ who: 'event' as const, text: 'Call ended' }] : []),
      ]);
      say(reply.say);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function startCall() {
    window.speechSynthesis?.cancel();
    const sid = `sim-${Date.now()}`;
    setCallSid(sid);
    setBubbles([{ who: 'event', text: `Incoming call from ${phone}` }]);
    setLast(null);
    await send('start', undefined, sid);
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const text = input.trim();
    if (!text || busy || ended) return;
    setInput('');
    window.speechSynthesis?.cancel();
    await send('utterance', text);
  }

  function toggleMic() {
    if (!SpeechRecognitionCtor) return;
    if (listening) {
      recRef.current?.stop();
      return;
    }
    const rec = new SpeechRecognitionCtor();
    rec.lang = 'hi-IN';
    rec.interimResults = false;
    rec.onresult = (e) => {
      const text = e.results[0][0].transcript;
      void send('utterance', text);
    };
    rec.onend = () => setListening(false);
    rec.onerror = () => setListening(false);
    recRef.current = rec;
    window.speechSynthesis?.cancel();
    setListening(true);
    rec.start();
  }

  const phoneOk = /^(\+91)?[6-9]\d{9}$/.test(phone.replace(/\s/g, ''));

  return (
    <div className="grid-2">
      <section className="card">
        <h2>Call Sakshi</h2>
        <p className="muted">
          Simulates the rider dialing in (call 1, or resume/requests if this number is already set up). It uses the real dialog,
          forecast, maps and language model, so it creates a real rider record.
        </p>
        <label className="field">
          <span>Your phone number</span>
          <input
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
            placeholder="+91 98XXXXXXXX"
            inputMode="tel"
            disabled={Boolean(callSid) && !ended}
          />
        </label>
        <p className="hint">
          Use your own number. Calls are off (<code>DISPATCH_ENABLED=false</code>), but if they are turned on later, this rider
          would be phoned. Stop test riders in the Riders tab first.
        </p>
        <div className="row">
          <button className="primary" onClick={startCall} disabled={!phoneOk || busy || (Boolean(callSid) && !ended)}>
            {callSid && !ended ? 'On call…' : callSid ? 'Call again' : 'Start call'}
          </button>
          <button onClick={() => send('hangup')} disabled={!callSid || ended || busy}>
            Hang up
          </button>
        </div>
        <label className="check">
          <input type="checkbox" checked={speak} onChange={(e) => setSpeak(e.target.checked)} /> Read replies aloud (browser voice,
          not Sakshi's real voice)
        </label>

        <h3>Try saying</h3>
        <ul className="tips">
          <li>Location: <em>Andheri East</em>, <em>Koramangala Bangalore</em></li>
          <li>Leaving time: <em>saade aath</em>, <em>paune nau</em>, <em>8:15</em></li>
          <li>Days: <em>sunday ko nahi</em>, <em>sirf monday se friday</em>, <em>haan roz</em></li>
          <li>Consent: <em>haan</em> · <em>dekhte hain</em> (counts as no) · <em>nahi, 7 baje karna</em></li>
          <li>Anytime: <em>call band karo</em> (stops immediately)</li>
          <li>Call back once set up: <em>kal se 7 baje call karna</em>, <em>main ab Powai shift ho gaya</em>, <em>cricket score?</em></li>
        </ul>
      </section>

      <section className="card chat-card">
        <div className="chat" aria-live="polite">
          {bubbles.length === 0 && <p className="muted center">Start a call to talk to Sakshi.</p>}
          {bubbles.map((b, i) => (
            <div key={i} className={`bubble ${b.who}`}>
              {b.text}
              {b.ms !== undefined && <span className="ms">{b.ms} ms</span>}
            </div>
          ))}
          <div ref={endRef} />
        </div>

        {last && !ended && (
          <p className="hint">
            Sakshi is listening for {last.listenMs / 1000}s. If nobody speaks, the gateway would send <em>silence</em>.
          </p>
        )}
        {error && <p className="error">{error}</p>}

        <form className="composer" onSubmit={submit}>
          <input
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder={callSid && !ended ? 'Type what the rider says…' : 'Start a call first'}
            disabled={!callSid || ended || busy}
            autoFocus
          />
          {SpeechRecognitionCtor && (
            <button type="button" onClick={toggleMic} disabled={!callSid || ended || busy} className={listening ? 'rec' : ''}>
              {listening ? '● Listening' : '🎤'}
            </button>
          )}
          <button type="button" onClick={() => send('silence')} disabled={!callSid || ended || busy}>
            Silence
          </button>
          <button type="submit" className="primary" disabled={!callSid || ended || busy || !input.trim()}>
            Say
          </button>
        </form>
      </section>
    </div>
  );
}
