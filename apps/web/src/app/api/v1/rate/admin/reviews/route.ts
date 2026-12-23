import { NextRequest } from 'next/server';
import { createLogger, serializeError } from '@/lib/logger';
import {
  adminReviewsInternalErrorResponse,
  ensureAdminReviewsPrivateNoStore,
  handleAdminReviewsGet,
  handleAdminReviewsOptions,
  handleAdminReviewsPatch,
} from '@/server/rate/admin-reviews-handler';

const log = createLogger('api.admin.reviews');

export async function OPTIONS(request: NextRequest) {
  try {
    return ensureAdminReviewsPrivateNoStore(
      await handleAdminReviewsOptions(request)
    );
  } catch (error) {
    log.error('unexpected error handling admin reviews OPTIONS', {
      error: serializeError(error),
    });
    return adminReviewsInternalErrorResponse();
  }
}

export async function GET(request: NextRequest) {
  try {
    return ensureAdminReviewsPrivateNoStore(
      await handleAdminReviewsGet(request)
    );
  } catch (error) {
    log.error('unexpected error handling admin reviews GET', {
      error: serializeError(error),
    });
    return adminReviewsInternalErrorResponse();
  }
}

export async function PATCH(request: NextRequest) {
  try {
    return ensureAdminReviewsPrivateNoStore(
      await handleAdminReviewsPatch(request)
    );
  } catch (error) {
    log.error('unexpected error handling admin reviews PATCH', {
      error: serializeError(error),
    });
    return adminReviewsInternalErrorResponse();
  }
}
