import { cancelUnreadResponseBody } from '@/lib/fetch-response';
import type { OnboardingEmailLocale } from './onboarding-template';

export const BREVO_SMTP_EMAIL_URL = 'https://api.brevo.com/v3/smtp/email';
export const BREVO_DEFAULT_TIMEOUT_MS = 5_000;
export const DEFAULT_ONBOARDING_EMAIL_FROM = 'Rate.vn <hello@rate.vn>';
export const DEFAULT_ONBOARDING_EMAIL_REPLY_TO = 'support@rate.vn';

export interface BrevoSendInput {
  apiKey: string;
  from?: string;
  replyTo?: string;
  toEmail: string;
  toName?: string | null;
  subject: string;
  htmlContent: string;
  textContent: string;
  unsubscribeUrl: string;
  locale: OnboardingEmailLocale;
}

export interface BrevoSendOptions {
  endpointUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export type BrevoSendOutcome =
  | {
      status: 'sent';
      httpStatus: number;
      providerMessageId: string | null;
    }
  | {
      status: 'failed';
      errorCode: string;
      httpStatus?: number;
    }
  | {
      status: 'unknown';
      errorCode: string;
      httpStatus?: number;
    };

export interface ParsedEmailAddress {
  name: string;
  email: string;
}

const MAX_RESPONSE_BODY_BYTES = 4_096;
const MAX_PROVIDER_MESSAGE_ID_LEN = 256;
const CONTROL_CHARS_RE = /\p{Cc}/u;
const CONTROL_CHARS_GLOBAL_RE = /\p{Cc}+/gu;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const SIMPLE_EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]{2,}$/;
const NAMED_ADDRESS_RE = /^([^<>]{1,120})<([^<>\s]+)>$/;

const PRE_SEND_DNS_CODES: ReadonlySet<string> = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'EAI_NONAME',
]);
const PRE_SEND_CONNECT_CODES: ReadonlySet<string> = new Set([
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EHOSTDOWN',
]);
const PRE_SEND_TLS_CODES: ReadonlySet<string> = new Set([
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);
const TIMEOUT_CODES: ReadonlySet<string> = new Set([
  'ABORT_ERR',
  'ETIMEDOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_CONNECT_TIMEOUT',
]);

function stripLoneSurrogates(value: string): string {
  if (!HAS_LONE_SURROGATE_RE.test(value)) return value;
  return value.replace(LONE_SURROGATE_GLOBAL_RE, '');
}

function isValidPlainEmail(email: string): boolean {
  return (
    email.length >= 3 &&
    email.length <= 254 &&
    !CONTROL_CHARS_RE.test(email) &&
    !HAS_LONE_SURROGATE_RE.test(email) &&
    SIMPLE_EMAIL_RE.test(email)
  );
}

/**
 * Parses `Rate.vn <hello@rate.vn>` or `hello@rate.vn` safely without allowing
 * CR/LF header injection.
 */
export function parseEmailAddress(
  raw: unknown,
  defaultName = 'Rate.vn'
): ParsedEmailAddress | null {
  if (typeof raw !== 'string') return null;
  if (CONTROL_CHARS_RE.test(raw) || HAS_LONE_SURROGATE_RE.test(raw)) {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 320) return null;

  const named = NAMED_ADDRESS_RE.exec(trimmed);
  if (named) {
    const name = named[1]!.replace(/^["']|["']$/g, '').trim();
    const email = named[2]!.trim().toLowerCase();
    if (!isValidPlainEmail(email)) return null;
    return { name: name || defaultName, email };
  }

  const email = trimmed.toLowerCase();
  if (!isValidPlainEmail(email)) return null;
  return { name: defaultName, email };
}

function isValidHttpsUnsubscribeUrl(rawUrl: unknown): rawUrl is string {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (
    !trimmed ||
    trimmed.length > 2048 ||
    /[\s<>]/.test(trimmed) ||
    CONTROL_CHARS_RE.test(trimmed) ||
    HAS_LONE_SURROGATE_RE.test(trimmed)
  ) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    return (
      parsed.protocol === 'https:' &&
      !parsed.username &&
      !parsed.password &&
      Boolean(parsed.hostname)
    );
  } catch {
    return false;
  }
}

function sanitizeProviderMessageId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = stripLoneSurrogates(raw)
    .replace(CONTROL_CHARS_GLOBAL_RE, '')
    .trim();
  if (!cleaned) return null;
  return cleaned.slice(0, MAX_PROVIDER_MESSAGE_ID_LEN);
}

async function readBrevoMessageId(res: Response): Promise<string | null> {
  try {
    const text = await res.text();
    if (!text || text.length > MAX_RESPONSE_BODY_BYTES) return null;
    const parsed: unknown = JSON.parse(text);
    if (
      parsed !== null &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      Object.hasOwn(parsed, 'messageId')
    ) {
      return sanitizeProviderMessageId(
        (parsed as Record<string, unknown>).messageId
      );
    }
    return null;
  } catch {
    return null;
  }
}

function classifyNetworkException(err: unknown): {
  status: 'failed' | 'unknown';
  errorCode: string;
} {
  let current: unknown = err;
  for (
    let depth = 0;
    depth < 4 && current !== null && current !== undefined;
    depth += 1
  ) {
    if (typeof current === 'object') {
      const rec = current as Record<string, unknown>;
      const name = typeof rec.name === 'string' ? rec.name : '';
      const code =
        typeof rec.code === 'string' ? rec.code.trim().toUpperCase() : '';

      if (
        name === 'TimeoutError' ||
        name === 'AbortError' ||
        TIMEOUT_CODES.has(code)
      ) {
        return { status: 'unknown', errorCode: 'TIMEOUT' };
      }
      if (PRE_SEND_DNS_CODES.has(code)) {
        return { status: 'failed', errorCode: 'DNS_ERROR' };
      }
      if (PRE_SEND_CONNECT_CODES.has(code)) {
        return { status: 'failed', errorCode: 'CONNECT_REFUSED' };
      }
      if (PRE_SEND_TLS_CODES.has(code)) {
        return { status: 'failed', errorCode: 'TLS_ERROR' };
      }
      if (code === 'ERR_INVALID_URL') {
        return { status: 'failed', errorCode: 'INVALID_ENDPOINT' };
      }

      current = Object.hasOwn(rec, 'cause') ? rec.cause : undefined;
    } else {
      break;
    }
  }
  return { status: 'unknown', errorCode: 'NETWORK_AMBIGUOUS' };
}

/**
 * Sends a Rate.vn onboarding email via Brevo `/v3/smtp/email` with strict
 * at-most-once outcome classification:
 * - `2xx` -> `sent` (with normalized `providerMessageId`)
 * - `4xx` or pre-request validation / pre-send DNS/connect/TLS error -> `failed`
 * - `5xx`, timeout, or ambiguous socket/network abort -> `unknown` (never auto-retried)
 *
 * Returns zero PII in error codes or outcomes.
 */
export async function sendBrevoOnboardingEmail(
  input: BrevoSendInput,
  options?: BrevoSendOptions
): Promise<BrevoSendOutcome> {
  const apiKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
  if (
    !apiKey ||
    /[\s\p{Cc}]/u.test(apiKey) ||
    HAS_LONE_SURROGATE_RE.test(apiKey)
  ) {
    return { status: 'failed', errorCode: 'INVALID_CONFIG' };
  }

  const sender = parseEmailAddress(
    input.from ?? DEFAULT_ONBOARDING_EMAIL_FROM,
    'Rate.vn'
  );
  const replyTo = parseEmailAddress(
    input.replyTo ?? DEFAULT_ONBOARDING_EMAIL_REPLY_TO,
    'Rate.vn Support'
  );
  if (!sender || !replyTo) {
    return { status: 'failed', errorCode: 'INVALID_CONFIG' };
  }

  const recipientEmail =
    typeof input.toEmail === 'string' ? input.toEmail.trim().toLowerCase() : '';
  if (!isValidPlainEmail(recipientEmail)) {
    return { status: 'failed', errorCode: 'INVALID_RECIPIENT' };
  }

  if (!isValidHttpsUnsubscribeUrl(input.unsubscribeUrl)) {
    return { status: 'failed', errorCode: 'INVALID_UNSUBSCRIBE_URL' };
  }

  const cleanSubject = stripLoneSurrogates(input.subject ?? '')
    .replace(CONTROL_CHARS_GLOBAL_RE, '')
    .trim();
  if (!cleanSubject || !input.htmlContent || !input.textContent) {
    return { status: 'failed', errorCode: 'INVALID_CONTENT' };
  }

  const cleanToName =
    typeof input.toName === 'string'
      ? stripLoneSurrogates(input.toName)
          .replace(CONTROL_CHARS_GLOBAL_RE, '')
          .trim()
          .slice(0, 80)
      : '';

  const endpointUrl = options?.endpointUrl ?? BREVO_SMTP_EMAIL_URL;
  const timeoutMs =
    typeof options?.timeoutMs === 'number' &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
      ? Math.floor(options.timeoutMs)
      : BREVO_DEFAULT_TIMEOUT_MS;
  const fetchImpl = options?.fetchImpl ?? fetch;

  const payload = {
    sender: {
      name: sender.name,
      email: sender.email,
    },
    to: [
      cleanToName
        ? { email: recipientEmail, name: cleanToName }
        : { email: recipientEmail },
    ],
    replyTo: {
      email: replyTo.email,
    },
    subject: cleanSubject,
    htmlContent: input.htmlContent,
    textContent: input.textContent,
    headers: {
      'List-Unsubscribe': `<${input.unsubscribeUrl.trim()}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    },
    tags: ['rate-onboarding', `locale-${input.locale}`],
  };

  let res: Response;
  try {
    res = await fetchImpl(endpointUrl, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        'api-key': apiKey,
      },
      body: JSON.stringify(payload),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err: unknown) {
    return classifyNetworkException(err);
  }

  const httpStatus = res.status;
  if (httpStatus >= 200 && httpStatus < 300) {
    const providerMessageId = await readBrevoMessageId(res);
    return {
      status: 'sent',
      httpStatus,
      providerMessageId,
    };
  }

  // Never read or log error response bodies that may echo recipient PII.
  cancelUnreadResponseBody(res);

  if (httpStatus >= 400 && httpStatus < 500) {
    return {
      status: 'failed',
      httpStatus,
      errorCode: `HTTP_${httpStatus}`,
    };
  }

  return {
    status: 'unknown',
    httpStatus,
    errorCode: `HTTP_${httpStatus}`,
  };
}
