/**
 * Opt-in `rate_worker` sign-in through the DOS.Me `rate-worker-session` broker (DOS/Rate#6482).
 *
 * Supabase Auth CAPTCHA refuses `signInWithPassword` from a job with no browser. When both
 * RATE_WORKER_BROKER_URL and RATE_WORKER_BROKER_SECRET are set, a job asks the broker for a one-time
 * token hash and exchanges it with `verifyOtp` instead. When neither is set, callers keep their
 * password sign-in unchanged; when only one is set, the job stops.
 *
 * Contract (DOS/DOS.Me#3477): `POST` with header `x-rate-worker-broker-key` and the exact body
 * `{"role":"rate_worker"}`; 200 answers `{"hashed_token":"...","verification_type":"magiclink"}`.
 *
 * Errors name a variable, an HTTP status or an allowlisted code. They never carry the broker secret,
 * a token, a response body or the original error (which could hold one of them).
 */
import {
  isPlainRecord,
  readBoundedResponseText,
  releaseBoundedResponseBody,
} from './http-bounded-body.js';

export const BROKER_KEY_HEADER = 'x-rate-worker-broker-key';
export const MIN_BROKER_SECRET_LENGTH = 32;
export const MAX_BROKER_SECRET_LENGTH = 1024;
export const MAX_BROKER_RESPONSE_BYTES = 16 * 1024;
/** Above undici's 10 s connect timeout, so a connect timeout is seen as one and can be resent. */
export const BROKER_TIMEOUT_MS = 15_000;
/** Waits before each resend of a request that never connected. */
export const BROKER_CONNECT_RETRY_DELAYS_MS: readonly number[] = [1_000, 3_000];
export const OTP_EXPIRED_MAX_ATTEMPTS = 3;
export const OTP_EXPIRED_MIN_DELAY_MS = 250;
export const OTP_EXPIRED_MAX_DELAY_MS = 750;

/**
 * How a broker session is closed. The SDK's default scope is global, which would revoke the sessions of
 * every other job running as the same user.
 */
export const BROKER_SIGN_OUT_OPTIONS = { scope: 'local' } as const;

const RATE_WORKER_ROLE = 'rate_worker';
const VERIFICATION_TYPE = 'magiclink';
const MAX_BROKER_URL_LENGTH = 2048;
const MIN_HASHED_TOKEN_LENGTH = 16;
const MAX_HASHED_TOKEN_LENGTH = 1024;
const MAX_ACCESS_TOKEN_LENGTH = 16_384;
const PRINTABLE_ASCII_RE = /^[\x21-\x7e]+$/;

/** Raised before the connection was made: the broker saw nothing, so even a POST may be sent again. */
const CONNECT_PHASE_ERROR_CODES: ReadonlySet<string> = new Set([
  'UND_ERR_CONNECT_TIMEOUT',
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
]);
const REPORTABLE_NETWORK_CODES: ReadonlySet<string> = new Set([
  ...CONNECT_PHASE_ERROR_CODES,
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
]);
const REPORTABLE_AUTH_CODES: ReadonlySet<string> = new Set([
  'otp_expired',
  'otp_disabled',
  'user_not_found',
  'user_banned',
  'captcha_failed',
  'over_request_rate_limit',
  'request_timeout',
  'unexpected_failure',
  'validation_failed',
  // Error names, for a failure with no code: a retryable fetch error is a network fault.
  'AuthRetryableFetchError',
  'AuthUnknownError',
]);

export interface RateWorkerBrokerConfig {
  readonly brokerUrl: string;
  readonly brokerSecret: string;
}

/** Replaceable parts, for tests only. */
export interface RateWorkerBrokerDeps {
  readonly fetchImpl?: typeof fetch;
  readonly sleepImpl?: (ms: number) => Promise<void>;
  readonly randomImpl?: () => number;
  readonly timeoutMs?: number;
}

/** The part of a Supabase client the broker sign-in uses. */
export interface RateWorkerBrokerAuthClient {
  readonly auth: {
    verifyOtp(params: { token_hash: string; type: 'magiclink' }): PromiseLike<unknown>;
    signOut(options?: { scope: 'local' }): PromiseLike<unknown>;
  };
}

function brokerError(message: string): Error {
  return new Error(`[rate_worker_broker] ${message}`);
}

function readEnvValue(env: NodeJS.ProcessEnv, name: string): string {
  const value: unknown = Object.hasOwn(env, name) ? env[name] : undefined;
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw brokerError(`${name} must be a string.`);
  return value;
}

function validateBrokerUrl(raw: string): string {
  const invalid = () =>
    brokerError(
      'RATE_WORKER_BROKER_URL must be an https:// URL without credentials or a fragment.'
    );
  if (typeof raw !== 'string' || raw.length > MAX_BROKER_URL_LENGTH || /[\s\p{Cc}#]/u.test(raw))
    throw invalid();
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw invalid();
  }
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) throw invalid();
  return url.href;
}

function validateBrokerSecret(raw: string): string {
  if (
    typeof raw !== 'string' ||
    !PRINTABLE_ASCII_RE.test(raw) ||
    raw.length < MIN_BROKER_SECRET_LENGTH ||
    raw.length > MAX_BROKER_SECRET_LENGTH
  ) {
    throw brokerError(
      `RATE_WORKER_BROKER_SECRET must be ${MIN_BROKER_SECRET_LENGTH} to ${MAX_BROKER_SECRET_LENGTH} printable ASCII characters without whitespace.`
    );
  }
  return raw;
}

/**
 * The broker settings of `env`, or null when neither variable is set (an empty string is unset: GitHub
 * Actions passes one for a missing secret). Throws when only one is set or a value is not usable.
 */
export function resolveRateWorkerBrokerConfig(
  env: NodeJS.ProcessEnv
): RateWorkerBrokerConfig | null {
  const rawUrl = readEnvValue(env, 'RATE_WORKER_BROKER_URL').trim();
  const rawSecret = readEnvValue(env, 'RATE_WORKER_BROKER_SECRET');
  if (!rawUrl && !rawSecret) return null;
  if (!rawUrl || !rawSecret) {
    throw brokerError(
      `RATE_WORKER_BROKER_URL and RATE_WORKER_BROKER_SECRET must be set together; ${
        rawUrl ? 'RATE_WORKER_BROKER_SECRET' : 'RATE_WORKER_BROKER_URL'
      } is missing.`
    );
  }
  return { brokerUrl: validateBrokerUrl(rawUrl), brokerSecret: validateBrokerSecret(rawSecret) };
}

/**
 * Removes the broker secret from this process's environment once a job has read it, so later code and
 * child processes cannot see it. An `env` passed in by a caller is left alone.
 */
export function scrubRateWorkerBrokerSecret(env: NodeJS.ProcessEnv): void {
  if (env === process.env) delete process.env.RATE_WORKER_BROKER_SECRET;
}

/** `resolveRateWorkerBrokerConfig`, then the scrub, also when the settings are refused. */
export function takeRateWorkerBrokerConfig(env: NodeJS.ProcessEnv): RateWorkerBrokerConfig | null {
  try {
    return resolveRateWorkerBrokerConfig(env);
  } finally {
    scrubRateWorkerBrokerSecret(env);
  }
}

function errorCauseCodes(err: unknown): unknown[] {
  const cause = (err as { cause?: unknown } | null | undefined)?.cause as
    { code?: unknown; errors?: unknown } | null | undefined;
  // A connect to several addresses fails with an AggregateError, whose own code is only the first one's.
  if (Array.isArray(cause?.errors) && cause.errors.length > 0) {
    return cause.errors.map(entry => (entry as { code?: unknown } | null | undefined)?.code);
  }
  return [cause?.code];
}

function isConnectPhaseError(err: unknown): boolean {
  return (
    err instanceof TypeError &&
    errorCauseCodes(err).every(
      code => typeof code === 'string' && CONNECT_PHASE_ERROR_CODES.has(code)
    )
  );
}

function transportError(err: unknown): Error {
  const name = (err as { name?: unknown } | null | undefined)?.name;
  if (name === 'TimeoutError' || name === 'AbortError') return brokerError('request timed out.');
  const code = errorCauseCodes(err).find(
    entry => typeof entry === 'string' && REPORTABLE_NETWORK_CODES.has(entry)
  );
  return brokerError(`request failed${typeof code === 'string' ? ` (${code})` : ''}.`);
}

const defaultSleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

async function postToBroker(
  config: RateWorkerBrokerConfig,
  deps: RateWorkerBrokerDeps
): Promise<{ response: Response; signal: AbortSignal }> {
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  for (let attempt = 0; ; attempt += 1) {
    const signal = AbortSignal.timeout(deps.timeoutMs ?? BROKER_TIMEOUT_MS);
    try {
      const response = await fetchImpl(config.brokerUrl, {
        method: 'POST',
        redirect: 'error',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          [BROKER_KEY_HEADER]: config.brokerSecret,
        },
        body: JSON.stringify({ role: RATE_WORKER_ROLE }),
        signal,
      });
      return { response, signal };
    } catch (err) {
      const delayMs = BROKER_CONNECT_RETRY_DELAYS_MS[attempt];
      if (delayMs === undefined || signal.aborted || !isConnectPhaseError(err)) {
        // The cause is dropped on purpose: it may describe the request, whose headers hold the secret.
        throw transportError(err);
      }
      await (deps.sleepImpl ?? defaultSleep)(delayMs);
    }
  }
}

/** Asks the broker for a one-time token hash. */
async function requestHashedToken(
  config: RateWorkerBrokerConfig,
  deps: RateWorkerBrokerDeps
): Promise<string> {
  const { response, signal } = await postToBroker(config, deps);
  if (response.status !== 200) {
    releaseBoundedResponseBody(response);
    throw brokerError(`request failed with HTTP ${response.status}.`);
  }
  const mediaType = (response.headers.get('content-type') ?? '').split(';', 1)[0]!.trim();
  if (mediaType.toLowerCase() !== 'application/json') {
    releaseBoundedResponseBody(response);
    throw brokerError('response is not JSON.');
  }

  let payload: unknown;
  try {
    payload = JSON.parse(
      await readBoundedResponseText(response, { maxBytes: MAX_BROKER_RESPONSE_BYTES, signal })
    );
  } catch {
    // A JSON.parse message quotes its input, which would be the token.
    throw brokerError('response could not be read as JSON within the size and time limits.');
  }
  const token =
    isPlainRecord(payload) && Object.hasOwn(payload, 'hashed_token') ? payload.hashed_token : null;
  if (
    typeof token !== 'string' ||
    !PRINTABLE_ASCII_RE.test(token) ||
    token.length < MIN_HASHED_TOKEN_LENGTH ||
    token.length > MAX_HASHED_TOKEN_LENGTH
  ) {
    throw brokerError('response has no usable hashed_token.');
  }
  if ((payload as Record<string, unknown>).verification_type !== VERIFICATION_TYPE) {
    throw brokerError('response has an unexpected verification_type.');
  }
  return token;
}

/** The claims of a JWT, not verified: Supabase checks the signature on every request. */
function decodeJwtClaims(token: unknown): Record<string, unknown> | null {
  if (typeof token !== 'string' || token.length > MAX_ACCESS_TOKEN_LENGTH) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const claims: unknown = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8'));
    return isPlainRecord(claims) ? claims : null;
  } catch {
    return null;
  }
}

/** Why a session is not a live rate_worker one, or null when it is. */
function sessionProblem(authResponse: unknown): string | null {
  const session = (
    authResponse as { data?: { session?: { access_token?: unknown } | null } | null }
  )?.data?.session;
  if (!session) return 'verifyOtp returned no session.';
  const claims = decodeJwtClaims(session.access_token);
  if (!claims) return 'verifyOtp returned a malformed access token.';
  if (typeof claims.exp !== 'number' || claims.exp * 1000 <= Date.now()) {
    return 'verifyOtp returned an expired access token.';
  }
  if (
    claims.nbf !== undefined &&
    (typeof claims.nbf !== 'number' || claims.nbf * 1000 > Date.now())
  ) {
    return 'verifyOtp returned an access token that is not valid yet.';
  }
  if (claims.role !== RATE_WORKER_ROLE) {
    return `the access token does not carry the ${RATE_WORKER_ROLE} role; refusing to run.`;
  }
  return null;
}

/**
 * Signs `client` in through the broker and returns the `verifyOtp` response, which has the shape of a
 * `signInWithPassword` one, so a job validates it the same way. The access token must carry the
 * rate_worker role; anything else signs out locally and throws.
 *
 * Supabase Auth keeps one live one-time token per user, so jobs that start together can replace each
 * other's token: `otp_expired` alone is retried, with a new token after a random wait.
 */
export async function signInWithRateWorkerBroker(
  client: RateWorkerBrokerAuthClient,
  config: RateWorkerBrokerConfig,
  deps: RateWorkerBrokerDeps = {}
): Promise<unknown> {
  const signOutLocally = async (): Promise<void> => {
    try {
      await client.auth.signOut(BROKER_SIGN_OUT_OPTIONS);
    } catch {
      // Best effort: the sign-in error below is the one to report.
    }
  };

  // Again here, for a caller that did not build `config` from the environment.
  const checkedConfig = {
    brokerUrl: validateBrokerUrl(config.brokerUrl),
    brokerSecret: validateBrokerSecret(config.brokerSecret),
  };

  for (let attempt = 1; ; attempt += 1) {
    const hashedToken = await requestHashedToken(checkedConfig, deps);
    let authResponse: unknown;
    try {
      authResponse = await client.auth.verifyOtp({
        token_hash: hashedToken,
        type: VERIFICATION_TYPE,
      });
    } catch {
      await signOutLocally();
      throw brokerError('verifyOtp failed unexpectedly.');
    }

    const authError = (
      authResponse as
        { error?: { code?: unknown; name?: unknown; status?: unknown } | null } | null | undefined
    )?.error;
    if (!authError) {
      const problem = sessionProblem(authResponse);
      if (problem === null) return authResponse;
      await signOutLocally();
      throw brokerError(problem);
    }

    await signOutLocally();
    if (authError.code === 'otp_expired' && attempt < OTP_EXPIRED_MAX_ATTEMPTS) {
      const span = OTP_EXPIRED_MAX_DELAY_MS - OTP_EXPIRED_MIN_DELAY_MS;
      const jitterMs = Math.round((deps.randomImpl ?? Math.random)() * span);
      await (deps.sleepImpl ?? defaultSleep)(OTP_EXPIRED_MIN_DELAY_MS + jitterMs);
      continue;
    }
    const status = typeof authError.status === 'number' ? authError.status : 'no status';
    const code =
      [authError.code, authError.name].find(
        value => typeof value === 'string' && REPORTABLE_AUTH_CODES.has(value)
      ) ?? 'unknown error';
    throw brokerError(`verifyOtp failed: ${status} ${code}.`);
  }
}
