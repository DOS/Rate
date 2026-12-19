import { type NextRequest, NextResponse } from 'next/server';
import { createLogger, serializeError } from '@/lib/logger';
import {
  EMAIL_UNSUBSCRIBE_NO_STORE_HEADERS,
  handleEmailUnsubscribeGet,
  handleEmailUnsubscribePost,
} from '@/lib/email/email-unsubscribe-handler';

const log = createLogger('api.email.unsubscribe');

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: {
      ...EMAIL_UNSUBSCRIBE_NO_STORE_HEADERS,
      Allow: 'GET, POST, OPTIONS',
    },
  });
}

/**
 * GET /api/v1/rate/email/unsubscribe?token=<token>
 * RFC 8058 Section 3.1 mail-scanner safe landing handler: never mutates state
 * on GET. Verifies signature and redirects (303) to the localized confirmation
 * page without exposing PII in the URL.
 */
export async function GET(request: NextRequest) {
  try {
    return await handleEmailUnsubscribeGet(request);
  } catch (error) {
    try {
      log.error('GET /email/unsubscribe failed', {
        error: serializeError(error),
      });
    } catch {
      // Ignore logger failure on adversarial error objects.
    }
    return NextResponse.json(
      {
        ok: false,
        code: 'INTERNAL_ERROR',
        error: 'Internal server error',
      },
      {
        status: 500,
        headers: EMAIL_UNSUBSCRIBE_NO_STORE_HEADERS,
      }
    );
  }
}

/**
 * POST /api/v1/rate/email/unsubscribe
 * Executes RFC 8058 one-click email suppression (`List-Unsubscribe=One-Click`
 * form body + `?token=<token>`) or same-origin confirmation POST, forwarding a
 * `rate-email-unsub-webhook-v1.` HMAC-signed payload to
 * `RATE_EMAIL_UNSUBSCRIBE_WEBHOOK_URL`.
 */
export async function POST(request: NextRequest) {
  try {
    return await handleEmailUnsubscribePost(request);
  } catch (error) {
    try {
      log.error('POST /email/unsubscribe failed', {
        error: serializeError(error),
      });
    } catch {
      // Ignore logger failure on adversarial error objects.
    }
    return NextResponse.json(
      {
        ok: false,
        code: 'INTERNAL_ERROR',
        error: 'Internal server error',
      },
      {
        status: 500,
        headers: EMAIL_UNSUBSCRIBE_NO_STORE_HEADERS,
      }
    );
  }
}
