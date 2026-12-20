import { type NextRequest, NextResponse } from 'next/server';
import { createLogger, serializeError } from '@/lib/logger';
import {
  EMAIL_PREFERENCES_HEADERS,
  handleEmailPreferencesGet,
  handleEmailPreferencesPatch,
} from '@/lib/email/email-preferences-handler';

const log = createLogger('api.email.preferences');

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: {
      ...EMAIL_PREFERENCES_HEADERS,
      Allow: 'GET, PATCH, OPTIONS',
    },
  });
}

/**
 * GET /api/v1/rate/email/preferences
 * Returns the signed-in user's Rate.vn email preferences, onboarding email
 * delivery status (zero PII, never exposing claim_nonce or provider_message_id),
 * and active price alert count. Always emits `Cache-Control: private, no-store`.
 */
export async function GET(request: NextRequest) {
  try {
    return await handleEmailPreferencesGet(request);
  } catch (error) {
    try {
      log.error('GET /email/preferences failed', {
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
        headers: EMAIL_PREFERENCES_HEADERS,
      }
    );
  }
}

/**
 * PATCH /api/v1/rate/email/preferences
 * Updates the signed-in user's `marketingOptIn` preference via the
 * `rate.set_email_preferences` RPC, with signed webhook fallback for opt-out
 * (`marketingOptIn: false`) while schema rollout completes. Always emits
 * `Cache-Control: private, no-store`.
 */
export async function PATCH(request: NextRequest) {
  try {
    return await handleEmailPreferencesPatch(request);
  } catch (error) {
    try {
      log.error('PATCH /email/preferences failed', {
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
        headers: EMAIL_PREFERENCES_HEADERS,
      }
    );
  }
}
