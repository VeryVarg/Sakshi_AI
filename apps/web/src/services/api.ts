/** All calls go through the Vite dev proxy, which adds the API keys server-side. */

export class ApiError extends Error {
    readonly status: number;

    constructor(message: string, status: number) {
        super(message);
        this.status = status;
    }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const response = await fetch(`/api${path}`, {
        ...init,
        headers: { 'Content-Type': 'application/json', ...init.headers },
    });
    if (!response.ok) {
        let message = `${response.status} ${response.statusText}`;
        try {
            const body = await response.json();
            message = Array.isArray(body.message) ? body.message.join(', ') : (body.message ?? message);
        } catch {
            /* non-JSON error body */
        }
        throw new ApiError(message, response.status);
    }
    if (response.status === 204) return undefined as T;
    return response.json() as Promise<T>;
}

export type Language = 'hinglish' | 'english';

export interface VoiceReply {
    say: string[];
    next: 'listen' | 'hangup';
    listenMs: number;
}

export interface Rider {
    _id: string;
    phone: string;
    status: 'onboarding' | 'active' | 'paused' | 'stopped';
    pauseReason: string | null;
    language: Language;
    location: { label: string; latitude: number; longitude: number; city: string | null } | null;
    leavingTime: string | null;
    callTime: string | null;
    activeDays: number[];
    returnTime: string | null;
    answeredCallCount: number;
    consecutiveRingOuts: number;
    optedInDayKey: string | null;
    flaggedForReview: boolean;
    flagReasons: string[];
    createdAt: string;
}

export interface ConsentRecord {
    _id: string;
    action: string;
    channel: string;
    prompt: string | null;
    riderUtterance: string | null;
    callTime: string | null;
    activeDays: number[];
    createdAt: string;
}

export interface TranscriptTurn {
    role: 'rider' | 'sakshi' | 'event';
    text: string;
    at: string;
    processingMs: number | null;
}

export interface CallLog {
    _id: string;
    phone: string;
    purpose: 'daily' | 'inbound';
    dayKey: string;
    status: string;
    outcome: string | null;
    flags: string[];
    reviewed: boolean;
    reviewNote: string | null;
    transcript: TranscriptTurn[];
    requests: { type: string; utterance: string; at: string }[];
    script: { fullText: string } | null;
    advice: Record<string, unknown> | null;
    createdAt: string;
}

export interface DailyPreview {
    ok: boolean;
    reason?: string;
    dayKey?: string;
    forecastSource?: string;
    advice?: Record<string, unknown>;
    script?: { opening: string; body: string; feedbackQuestion: string | null; closing: string; fullText: string };
    weather?: Record<string, unknown>;
}

export interface ChainStage {
    stage: string;
    description: string;
    ok: boolean;
    ms: number;
    budgetMs: number | null;
    withinBudget: boolean | null;
    output: any;
    issue: string | null;
}

export interface ChainReport {
    verdict: 'pass' | 'works_with_issues' | 'blocked';
    liveReplyGap: { ms: number; targetMs: number; note: string };
    blockers: string[];
    warnings: string[];
    stages: ChainStage[];
    audio?: { rider?: string; reply?: string; daily?: string };
}

export const api = {
    health: () => request<{ status: string; database: string }>('/health'),
    voiceTurn: (body: {
        callSid: string;
        from: string;
        direction: 'inbound';
        event: 'start' | 'utterance' | 'silence' | 'hangup';
        text?: string;
    }) => request<VoiceReply>('/voice/turn', { method: 'POST', body: JSON.stringify(body) }),
    riders: () => request<Rider[]>('/admin/riders'),
    rider: (id: string) => request<{ rider: Rider; consent: ConsentRecord[] }>(`/admin/riders/${id}`),
    previewDaily: (id: string) => request<DailyPreview>(`/admin/riders/${id}/preview-daily`),
    setRiderStatus: (id: string, status: 'paused' | 'stopped') =>
        request<void>(`/admin/riders/${id}/status`, { method: 'POST', body: JSON.stringify({ status, actor: 'test-console' }) }),
    calls: () => request<CallLog[]>('/admin/calls'),
    review: (id: string, note: string) =>
        request<void>(`/admin/calls/${id}/review`, { method: 'PATCH', body: JSON.stringify({ note }) }),
    metrics: () => request<Record<string, unknown>>('/admin/metrics'),
    chainCheck: (body: { utterance: string; leavingTime: string; language: Language; includeAudio: boolean }) =>
        request<ChainReport>('/admin/diagnostics/chain', { method: 'POST', body: JSON.stringify(body) }),
};
