/**
 * Fails fast at boot with every missing or invalid variable listed, instead
 * of failing on the first outbound call at 7 a.m.
 */

const REQUIRED = [
  'MONGODB_URI',
  'SARVAM_API_KEY',
  'EXOTEL_ACCOUNT_SID',
  'EXOTEL_API_KEY',
  'EXOTEL_API_TOKEN',
  'EXOTEL_CALLER_ID',
  'EXOTEL_APP_ID',
  'PUBLIC_BASE_URL',
] as const;

/** Shared secrets: long and random, never defaults. */
const SECRETS = ['ADMIN_API_KEY', 'VOICE_GATEWAY_KEY', 'EXOTEL_WEBHOOK_TOKEN'] as const;
const MIN_SECRET_LENGTH = 32;

export function validateEnv(env: Record<string, unknown>): Record<string, unknown> {
  const errors: string[] = [];
  const str = (k: string) => (typeof env[k] === 'string' ? (env[k] as string).trim() : '');

  for (const k of REQUIRED) if (!str(k)) errors.push(`${k} is required`);
  for (const k of SECRETS) {
    if (str(k).length < MIN_SECRET_LENGTH) errors.push(`${k} must be at least ${MIN_SECRET_LENGTH} random characters`);
  }
  if (new Set(SECRETS.map(str)).size !== SECRETS.length) errors.push(`${SECRETS.join(', ')} must all differ`);

  const streamPassword = str('EXOTEL_STREAM_PASSWORD');
  if (streamPassword && !/^[A-Za-z0-9_-]{32,}$/.test(streamPassword)) {
    errors.push('EXOTEL_STREAM_PASSWORD must contain at least 32 URL-safe characters');
  }
  if (streamPassword && [...SECRETS, 'EXOTEL_API_TOKEN'].some((key) => str(key) === streamPassword)) {
    errors.push('EXOTEL_STREAM_PASSWORD must differ from the other API and webhook secrets');
  }
  const streamMode = str('EXOTEL_STREAM_MODE');
  if (streamMode && !['echo', 'dialog'].includes(streamMode)) errors.push('EXOTEL_STREAM_MODE must be echo or dialog');
  if (streamMode === 'dialog' && (!streamPassword || (str('SARVAM_TTS_SAMPLE_RATE') || '8000') !== '8000')) {
    errors.push('EXOTEL_STREAM_MODE=dialog requires EXOTEL_STREAM_PASSWORD and 8 kHz Sarvam TTS');
  }

  if (str('PUBLIC_BASE_URL') && !str('PUBLIC_BASE_URL').startsWith('https://') && str('NODE_ENV') === 'production') {
    errors.push('PUBLIC_BASE_URL must be https in production (webhook tokens travel in the URL)');
  }
  if (Boolean(str('MAPMYINDIA_CLIENT_ID')) !== Boolean(str('MAPMYINDIA_CLIENT_SECRET'))) {
    errors.push('MAPMYINDIA_CLIENT_ID and MAPMYINDIA_CLIENT_SECRET must be set together (Mappls OAuth)');
  }
  const effort = str('OPENAI_REASONING_EFFORT');
  if (effort && !['none', 'minimal', 'low', 'medium', 'high'].includes(effort)) {
    errors.push('OPENAI_REASONING_EFFORT must be none, minimal, low, medium or high');
  }
  for (const k of ['DISPATCH_INTERVAL_MS', 'DISPATCH_GRACE_MINUTES', 'OPENAI_TIMEOUT_MS', 'SARVAM_LLM_TIMEOUT_MS', 'SARVAM_TTS_SAMPLE_RATE', 'API_PORT', 'PORT']) {
    if (str(k) && !/^\d+$/.test(str(k))) errors.push(`${k} must be a positive integer`);
  }
  if (str('DISPATCH_ENABLED') && !['true', 'false'].includes(str('DISPATCH_ENABLED'))) {
    errors.push('DISPATCH_ENABLED must be true or false');
  }

  if (errors.length) {
    throw new Error(`Invalid environment configuration:\n  - ${errors.join('\n  - ')}`);
  }
  return env;
}
