import {
  handleOpenApiGet,
  handleOpenApiOptions,
} from '@/server/rate/openapi-route';

export async function OPTIONS() {
  return handleOpenApiOptions();
}

export async function GET(request: Request) {
  return handleOpenApiGet(request);
}
