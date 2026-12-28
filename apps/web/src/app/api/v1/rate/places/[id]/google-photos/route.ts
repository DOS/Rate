import { NextResponse } from 'next/server';
import {
  isPlainRecord,
  sanitizeLoneSurrogates,
  setOwnProperty,
  UNSAFE_OBJECT_KEYS,
} from '@/lib/client-guards';
import { handleGooglePhotosRequest } from '@/server/rate/place-google-photos-api';

// Opened by a user, never prerendered or cached: a Google `photoUri` is short lived.
export const dynamic = 'force-dynamic';

const MAX_PROTO_DEPTH = 32;

function buildNoStoreHeaders(): Record<string, string> {
  const headers = Object.create(null) as Record<string, string>;
  setOwnProperty(headers, 'Cache-Control', 'private, no-store, max-age=0');
  setOwnProperty(headers, 'X-Content-Type-Options', 'nosniff');
  return headers;
}

function buildNullProtoResponseInit(
  status: number,
  headers: Record<string, string>
): ResponseInit {
  const init = Object.create(null) as Record<string, unknown>;
  setOwnProperty(init, 'status', status);
  setOwnProperty(init, 'headers', headers);
  return init as ResponseInit;
}

function buildNotFoundResponse(): NextResponse {
  const body = Object.create(null) as Record<string, unknown>;
  setOwnProperty(body, 'error', 'Not found');
  return NextResponse.json(
    body,
    buildNullProtoResponseInit(404, buildNoStoreHeaders())
  );
}

function buildEmptyGalleryResponse(): NextResponse {
  const body = Object.create(null) as Record<string, unknown>;
  setOwnProperty(body, 'photos', []);
  setOwnProperty(body, 'mapsUri', null);
  return NextResponse.json(
    body,
    buildNullProtoResponseInit(200, buildNoStoreHeaders())
  );
}

function isUnsafeKey(key: string): boolean {
  if (UNSAFE_OBJECT_KEYS.has(key.toLowerCase())) {
    return true;
  }
  const cleaned = sanitizeLoneSurrogates(key);
  return cleaned !== key && UNSAFE_OBJECT_KEYS.has(cleaned.toLowerCase());
}

function hasUnsafeOwnStringKey(value: object): boolean {
  try {
    const keys = Reflect.ownKeys(value);
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      if (typeof key === 'string' && isUnsafeKey(key)) {
        return true;
      }
    }
    return false;
  } catch {
    return true;
  }
}

function isSafePlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) {
    return false;
  }
  return !hasUnsafeOwnStringKey(value);
}

function safeReadOwnProp(
  obj: Record<string, unknown>,
  key: string
):
  | { readonly ok: true; readonly present: boolean; readonly value: unknown }
  | { readonly ok: false } {
  if (isUnsafeKey(key)) {
    return { ok: false };
  }
  try {
    const present = Object.hasOwn(obj, key);
    return {
      ok: true,
      present,
      value: present ? obj[key] : undefined,
    };
  } catch {
    return { ok: false };
  }
}

function hasNonObjectProtoProp(obj: object, key: string): boolean {
  let cur: object | null = obj;
  let depth = 0;
  while (cur !== null && cur !== Object.prototype && depth < MAX_PROTO_DEPTH) {
    if (Object.prototype.hasOwnProperty.call(cur, key)) {
      return true;
    }
    cur = Object.getPrototypeOf(cur);
    depth += 1;
  }
  return false;
}

async function resolveRoutePlaceId(context: unknown): Promise<string | null> {
  try {
    if (!isSafePlainRecord(context)) {
      return null;
    }
    const paramsProp = safeReadOwnProp(context, 'params');
    if (
      !paramsProp.ok ||
      !paramsProp.present ||
      paramsProp.value === null ||
      paramsProp.value === undefined
    ) {
      return null;
    }
    const rawParams = paramsProp.value;
    let resolved: unknown;
    if (
      rawParams !== null &&
      typeof rawParams === 'object' &&
      hasNonObjectProtoProp(rawParams, 'then')
    ) {
      const thenFn = (rawParams as { then?: unknown }).then;
      resolved =
        typeof thenFn === 'function'
          ? await (rawParams as PromiseLike<unknown>)
          : rawParams;
    } else {
      resolved = rawParams;
    }
    if (!isSafePlainRecord(resolved)) {
      return null;
    }
    const idProp = safeReadOwnProp(resolved, 'id');
    if (!idProp.ok || !idProp.present || typeof idProp.value !== 'string') {
      return null;
    }
    return idProp.value;
  } catch {
    return null;
  }
}

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const id = await resolveRoutePlaceId(context);
  if (id === null) {
    return buildNotFoundResponse();
  }
  try {
    return await handleGooglePhotosRequest(request, id);
  } catch {
    return buildEmptyGalleryResponse();
  }
}
