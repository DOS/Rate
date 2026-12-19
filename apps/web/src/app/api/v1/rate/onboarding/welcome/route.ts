import { type NextRequest, NextResponse } from 'next/server';
import { createLogger } from '@/lib/logger';
import {
  ONBOARDING_WELCOME_HEADERS,
  handleOnboardingWelcomePost,
} from '@/lib/email/onboarding-welcome-handler';

const log = createLogger('api.onboarding.welcome');

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: {
      ...ONBOARDING_WELCOME_HEADERS,
      Allow: 'POST, OPTIONS',
    },
  });
}

/**
 * POST /api/v1/rate/onboarding/welcome
 * Authenticated first-login trigger for Rate.vn standalone onboarding email.
 * Always fail-open for disabled/unconfigured/missing-RPC/Brevo-error paths so
 * user sign-in is never blocked.
 */
export async function POST(request: NextRequest) {
  try {
    return await handleOnboardingWelcomePost(request);
  } catch {
    log.error('POST /onboarding/welcome failed unexpectedly');
    return NextResponse.json(
      {
        ok: true,
        status: 'deferred',
        reason: 'internal_error',
      },
      {
        status: 202,
        headers: ONBOARDING_WELCOME_HEADERS,
      }
    );
  }
}
