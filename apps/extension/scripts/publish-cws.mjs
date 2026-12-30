import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DEFAULT_RELEASE_DIR = path.resolve(__dirname, '..', 'release');
export const OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const CWS_API_ORIGIN = 'https://chromewebstore.googleapis.com';
export const CWS_OAUTH_SCOPE = 'https://www.googleapis.com/auth/chromewebstore';

export const REQUIRED_SECRET_ENV_VARS = Object.freeze([
  'CWS_PUBLISHER_ID',
  'CWS_EXTENSION_ID',
  'CWS_CLIENT_ID',
  'CWS_CLIENT_SECRET',
  'CWS_REFRESH_TOKEN',
]);

export const EXTENSION_ID_RE = /^[a-p]{32}$/;
export const PUBLISHER_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const SAFE_ZIP_NAME_RE = /^[A-Za-z0-9._-]+\.zip$/;

const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04];
const MIN_ZIP_BYTES = 22;
// Kept well below Node.js buffered Buffer limits (2 GiB) for safe in-memory uploads.
const MAX_ZIP_BYTES = 512 * 1024 * 1024;
const ALLOWED_MODES = new Set(['draft', 'publish']);
const ALLOWED_PUBLISH_TYPES = new Set(['DEFAULT_PUBLISH', 'STAGED_PUBLISH']);
const ACCEPTED_PUBLISH_STATES = new Set([
  'PENDING_REVIEW',
  'STAGED',
  'PUBLISHED',
  'PUBLISHED_TO_TESTERS',
]);

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_UPLOAD_TIMEOUT_MS = 120_000;
const DEFAULT_POLL_INTERVAL_MS = 10_000;
const DEFAULT_MAX_POLL_ATTEMPTS = 12;
const MAX_ERROR_SNIPPET_LEN = 300;

function hasControlCharOrNull(value) {
  if (typeof value !== 'string') return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function truncateSafe(text, maxLen = MAX_ERROR_SNIPPET_LEN) {
  if (text.length <= maxLen) return text;
  let end = maxLen;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    end -= 1;
  }
  return `${text.slice(0, end)}...`;
}

export function redactSecrets(input, secrets = []) {
  let output = typeof input === 'string' ? input : String(input ?? '');

  for (const secret of secrets) {
    if (typeof secret !== 'string' || secret.length === 0) continue;
    const variants = new Set([secret]);
    const urlEncoded = encodeURIComponent(secret);
    variants.add(urlEncoded);
    variants.add(urlEncoded.replace(/%20/g, '+'));
    variants.add(JSON.stringify(secret).slice(1, -1));
    for (const variant of variants) {
      if (variant.length > 0) {
        output = output.split(variant).join('[REDACTED]');
      }
    }
  }

  output = output
    .replace(/(bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]')
    .replace(
      /("(?:access_token|refresh_token|id_token|client_secret|client_id)"\s*:\s*")(?:\\.|[^"\\])*(")/gi,
      '$1[REDACTED]$2'
    )
    .replace(
      /((?:access_token|refresh_token|id_token|client_secret|client_id)=)[^&\s"']+/gi,
      '$1[REDACTED]'
    );

  // eslint-disable-next-line no-control-regex
  output = output.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return truncateSafe(output);
}

function extractSafeErrorMessage(rawText, secrets = []) {
  if (typeof rawText !== 'string' || rawText.trim() === '') {
    return 'empty response body';
  }
  try {
    const parsed = JSON.parse(rawText);
    if (parsed && typeof parsed === 'object') {
      if (typeof parsed.error === 'string') {
        const parts = [parsed.error];
        if (typeof parsed.error_description === 'string') {
          parts.push(parsed.error_description);
        }
        return redactSecrets(parts.join(': '), secrets);
      }
      if (parsed.error && typeof parsed.error === 'object') {
        const parts = [];
        if (parsed.error.status) parts.push(String(parsed.error.status));
        if (parsed.error.code !== undefined) parts.push(`code=${String(parsed.error.code)}`);
        if (typeof parsed.error.message === 'string') {
          parts.push(parsed.error.message);
        }
        if (parts.length > 0) {
          return redactSecrets(parts.join(' '), secrets);
        }
      }
    }
  } catch {
    // Non-JSON response falls through to redacted text snippet.
  }
  return redactSecrets(rawText, secrets);
}

function readTrimmedEnv(env, name) {
  const raw = env?.[name];
  if (typeof raw !== 'string') return '';
  return raw.trim();
}

export function parseBooleanFlag(raw, defaultValue, name) {
  if (raw === undefined || raw === null) return defaultValue;
  if (typeof raw === 'boolean') return raw;
  if (typeof raw !== 'string') {
    throw new Error(`${name} must be "true" or "false"`);
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === '') return defaultValue;
  if (normalized === 'true' || normalized === '1') return true;
  if (normalized === 'false' || normalized === '0') return false;
  throw new Error(`${name} must be "true" or "false" (got "${redactSecrets(raw)}")`);
}

function openValidatedZipFd(fullPath, label) {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let fd;
  try {
    fd = fs.openSync(fullPath, flags);
  } catch (err) {
    if (err && typeof err === 'object' && err.code === 'ELOOP') {
      throw new Error(`ZIP path must not be a symlink: ${label}`);
    }
    throw err;
  }

  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error(`ZIP path is not a regular file: ${label}`);
    }
    if (stat.size < MIN_ZIP_BYTES) {
      throw new Error(`ZIP file is empty or truncated (${stat.size} bytes): ${label}`);
    }
    if (stat.size > MAX_ZIP_BYTES) {
      throw new Error(`ZIP file exceeds upload size limit (${MAX_ZIP_BYTES} bytes): ${label}`);
    }

    const header = Buffer.alloc(ZIP_MAGIC.length);
    const readCount = fs.readSync(fd, header, 0, ZIP_MAGIC.length, 0);
    if (
      readCount < ZIP_MAGIC.length ||
      !ZIP_MAGIC.every((byte, idx) => header[idx] === byte)
    ) {
      throw new Error(`File does not have a valid ZIP header: ${label}`);
    }

    return { fd, size: stat.size };
  } catch (err) {
    fs.closeSync(fd);
    throw err;
  }
}

function assertZipFileValid(fullPath, label) {
  const { fd, size } = openValidatedZipFd(fullPath, label);
  fs.closeSync(fd);
  return size;
}

function readValidatedZipBuffer(fullPath, label) {
  const { fd, size } = openValidatedZipFd(fullPath, label);
  try {
    const buffer = Buffer.allocUnsafe(size);
    let offset = 0;
    while (offset < size) {
      const n = fs.readSync(fd, buffer, offset, size - offset, offset);
      if (n === 0) break;
      offset += n;
    }
    if (offset !== size) {
      throw new Error(`ZIP file changed while reading: ${label}`);
    }
    return buffer;
  } finally {
    fs.closeSync(fd);
  }
}

export function resolveReleaseZipPath({ releaseDir = DEFAULT_RELEASE_DIR, zipPath } = {}) {
  const resolvedReleaseDir = path.resolve(releaseDir);
  if (
    !fs.existsSync(resolvedReleaseDir) ||
    !fs.statSync(resolvedReleaseDir).isDirectory()
  ) {
    throw new Error(`Release directory not found: ${resolvedReleaseDir}`);
  }
  const realReleaseDir = fs.realpathSync(resolvedReleaseDir);

  let candidateName;
  if (zipPath !== undefined && zipPath !== null && String(zipPath).trim() !== '') {
    const rawZip = String(zipPath);
    if (hasControlCharOrNull(rawZip) || rawZip.includes('\\')) {
      throw new Error('ZIP_PATH contains forbidden characters');
    }
    const trimmed = rawZip.trim();
    const isBareFilename = !trimmed.includes('/');
    let candidatePath;
    if (isBareFilename) {
      candidatePath = path.join(realReleaseDir, trimmed);
    } else {
      const resolvedInput = path.resolve(trimmed);
      const parentDir = path.dirname(resolvedInput);
      const resolvedParent = fs.existsSync(parentDir)
        ? fs.realpathSync(parentDir)
        : parentDir;
      candidatePath = path.join(resolvedParent, path.basename(resolvedInput));
    }
    const rel = path.relative(realReleaseDir, candidatePath);
    if (
      rel === '' ||
      rel === '..' ||
      rel.startsWith(`..${path.sep}`) ||
      rel.includes(path.sep) ||
      path.isAbsolute(rel)
    ) {
      throw new Error(
        `ZIP_PATH must be a single .zip file directly inside ${realReleaseDir}`
      );
    }
    if (!SAFE_ZIP_NAME_RE.test(rel)) {
      throw new Error(`ZIP filename must match ${SAFE_ZIP_NAME_RE}: ${rel}`);
    }
    candidateName = rel;
  } else {
    const entries = fs
      .readdirSync(realReleaseDir)
      .filter((entry) => entry.toLowerCase().endsWith('.zip'))
      .sort((a, b) => a.localeCompare(b));
    if (entries.length !== 1) {
      throw new Error(
        `Expected exactly 1 .zip file in ${realReleaseDir}, found ${entries.length}`
      );
    }
    if (!SAFE_ZIP_NAME_RE.test(entries[0])) {
      throw new Error(`Unsafe .zip filename in release directory: ${entries[0]}`);
    }
    candidateName = entries[0];
  }

  const candidatePath = path.join(realReleaseDir, candidateName);
  if (!fs.existsSync(candidatePath)) {
    throw new Error(`ZIP file not found: ${candidateName}`);
  }
  const bytes = assertZipFileValid(candidatePath, candidateName);
  const realZipPath = fs.realpathSync(candidatePath);
  const realRel = path.relative(realReleaseDir, realZipPath);
  if (
    realRel !== candidateName ||
    realRel.includes(path.sep) ||
    path.isAbsolute(realRel)
  ) {
    throw new Error(`ZIP path escapes release directory: ${candidateName}`);
  }

  return {
    zipPath: realZipPath,
    zipName: candidateName,
    bytes,
  };
}

export function validateCwsConfig(env = process.env, options = {}) {
  const dryRun = parseBooleanFlag(env?.DRY_RUN, true, 'DRY_RUN');
  const rawMode = readTrimmedEnv(env, 'PUBLISH_MODE').toLowerCase();
  const mode = rawMode === '' ? 'draft' : rawMode;
  if (!ALLOWED_MODES.has(mode)) {
    throw new Error(
      `PUBLISH_MODE must be "draft" or "publish" (got "${redactSecrets(rawMode)}")`
    );
  }

  const publisherId = readTrimmedEnv(env, 'CWS_PUBLISHER_ID');
  const extensionId = readTrimmedEnv(env, 'CWS_EXTENSION_ID');
  const clientId = readTrimmedEnv(env, 'CWS_CLIENT_ID');
  const clientSecret = readTrimmedEnv(env, 'CWS_CLIENT_SECRET');
  const refreshToken = readTrimmedEnv(env, 'CWS_REFRESH_TOKEN');

  const secretMap = {
    CWS_PUBLISHER_ID: publisherId,
    CWS_EXTENSION_ID: extensionId,
    CWS_CLIENT_ID: clientId,
    CWS_CLIENT_SECRET: clientSecret,
    CWS_REFRESH_TOKEN: refreshToken,
  };

  const missingVars = REQUIRED_SECRET_ENV_VARS.filter(
    (name) => secretMap[name] === ''
  );

  if (!dryRun && missingVars.length > 0) {
    throw new Error(
      `Missing required Chrome Web Store environment variable(s): ${missingVars.join(', ')}`
    );
  }

  if (publisherId !== '' && !PUBLISHER_ID_RE.test(publisherId)) {
    throw new Error(
      'CWS_PUBLISHER_ID must be a UUID (xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx)'
    );
  }

  if (extensionId !== '' && !EXTENSION_ID_RE.test(extensionId)) {
    throw new Error(
      'CWS_EXTENSION_ID must be a 32-character lowercase [a-p] string'
    );
  }

  const zipInfo = resolveReleaseZipPath({
    releaseDir: options.releaseDir ?? DEFAULT_RELEASE_DIR,
    zipPath: options.zipPath ?? env?.ZIP_PATH,
  });

  return {
    dryRun,
    mode,
    missingVars,
    publisherId,
    extensionId,
    clientId,
    clientSecret,
    refreshToken,
    zipPath: zipInfo.zipPath,
    zipName: zipInfo.zipName,
    bytes: zipInfo.bytes,
  };
}

function buildItemEndpoint({ upload = false, publisherId, extensionId, action }) {
  const prefix = upload ? `${CWS_API_ORIGIN}/upload/v2` : `${CWS_API_ORIGIN}/v2`;
  const pub = encodeURIComponent(publisherId);
  const item = encodeURIComponent(extensionId);
  return `${prefix}/publishers/${pub}/items/${item}:${action}`;
}

export async function exchangeOAuthAccessToken({
  clientId,
  clientSecret,
  refreshToken,
  fetchImpl = fetch,
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
}) {
  const secrets = [clientId, clientSecret, refreshToken].filter(Boolean);
  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: refreshToken,
    grant_type: 'refresh_token',
  });

  const response = await fetchImpl(OAUTH_TOKEN_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: body.toString(),
    signal: AbortSignal.timeout(timeoutMs),
  });

  const rawText = await response.text();
  if (!response.ok) {
    throw new Error(
      `OAuth token exchange failed (HTTP ${response.status}): ${extractSafeErrorMessage(rawText, secrets)}`
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error('OAuth token exchange returned invalid JSON');
  }

  const accessToken =
    typeof parsed?.access_token === 'string' ? parsed.access_token.trim() : '';
  if (!accessToken || hasControlCharOrNull(accessToken) || /\s/.test(accessToken)) {
    throw new Error('OAuth token exchange response is missing a valid access_token');
  }

  return { accessToken };
}

export async function fetchCwsUploadStatus({
  publisherId,
  extensionId,
  accessToken,
  fetchImpl = fetch,
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  secrets = [],
}) {
  const allSecrets = [accessToken, ...secrets].filter(Boolean);
  const url = buildItemEndpoint({
    publisherId,
    extensionId,
    action: 'fetchStatus',
  });

  const response = await fetchImpl(url, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
    signal: AbortSignal.timeout(timeoutMs),
  });

  const rawText = await response.text();
  if (!response.ok) {
    throw new Error(
      `CWS fetchStatus failed (HTTP ${response.status}): ${extractSafeErrorMessage(rawText, allSecrets)}`
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error('CWS fetchStatus returned invalid JSON');
  }

  return {
    name: typeof parsed?.name === 'string' ? parsed.name : '',
    itemId: typeof parsed?.itemId === 'string' ? parsed.itemId : extensionId,
    lastAsyncUploadState:
      typeof parsed?.lastAsyncUploadState === 'string'
        ? parsed.lastAsyncUploadState
        : 'UPLOAD_STATE_UNSPECIFIED',
    takenDown: Boolean(parsed?.takenDown),
    warned: Boolean(parsed?.warned),
  };
}

function defaultSleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export async function uploadCwsPackage({
  publisherId,
  extensionId,
  accessToken,
  zipPath,
  fetchImpl = fetch,
  sleepImpl = defaultSleep,
  timeoutMs = DEFAULT_UPLOAD_TIMEOUT_MS,
  pollTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  maxPollAttempts = DEFAULT_MAX_POLL_ATTEMPTS,
  secrets = [],
  logger = console,
}) {
  const allSecrets = [accessToken, ...secrets].filter(Boolean);
  const zipBytes = readValidatedZipBuffer(zipPath, path.basename(zipPath));
  const url = buildItemEndpoint({
    upload: true,
    publisherId,
    extensionId,
    action: 'upload',
  });

  const response = await fetchImpl(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/zip',
      'Content-Length': String(zipBytes.length),
    },
    body: zipBytes,
    signal: AbortSignal.timeout(timeoutMs),
  });

  const rawText = await response.text();
  if (!response.ok) {
    throw new Error(
      `CWS upload failed (HTTP ${response.status}): ${extractSafeErrorMessage(rawText, allSecrets)}`
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error('CWS upload returned invalid JSON');
  }

  const initialState =
    typeof parsed?.uploadState === 'string'
      ? parsed.uploadState
      : 'UPLOAD_STATE_UNSPECIFIED';
  const crxVersion =
    typeof parsed?.crxVersion === 'string' ? parsed.crxVersion : '';
  const itemId =
    typeof parsed?.itemId === 'string' ? parsed.itemId : extensionId;
  const name = typeof parsed?.name === 'string' ? parsed.name : '';

  if (initialState === 'SUCCEEDED') {
    return {
      name,
      itemId,
      crxVersion,
      uploadState: 'SUCCEEDED',
      polledAttempts: 0,
    };
  }

  if (initialState !== 'IN_PROGRESS') {
    throw new Error(
      `CWS upload did not succeed (uploadState=${redactSecrets(initialState, allSecrets)})`
    );
  }

  for (let attempt = 1; attempt <= maxPollAttempts; attempt += 1) {
    if (logger && typeof logger.log === 'function') {
      logger.log(
        `Upload processing in progress; polling fetchStatus (${attempt}/${maxPollAttempts})...`
      );
    }
    await sleepImpl(pollIntervalMs);
    const status = await fetchCwsUploadStatus({
      publisherId,
      extensionId,
      accessToken,
      fetchImpl,
      timeoutMs: pollTimeoutMs,
      secrets: allSecrets,
    });
    if (status.lastAsyncUploadState === 'SUCCEEDED') {
      return {
        name: status.name || name,
        itemId: status.itemId || itemId,
        crxVersion,
        uploadState: 'SUCCEEDED',
        polledAttempts: attempt,
      };
    }
    if (status.lastAsyncUploadState !== 'IN_PROGRESS') {
      throw new Error(
        `CWS async upload failed (lastAsyncUploadState=${redactSecrets(status.lastAsyncUploadState, allSecrets)})`
      );
    }
  }

  throw new Error(
    `CWS upload remained IN_PROGRESS after ${maxPollAttempts} poll attempts`
  );
}

export async function publishCwsPackage({
  publisherId,
  extensionId,
  accessToken,
  publishType = 'DEFAULT_PUBLISH',
  fetchImpl = fetch,
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  secrets = [],
}) {
  if (!ALLOWED_PUBLISH_TYPES.has(publishType)) {
    throw new Error(
      `Unsupported publishType: ${redactSecrets(String(publishType), secrets)}`
    );
  }

  const allSecrets = [accessToken, ...secrets].filter(Boolean);
  const url = buildItemEndpoint({
    publisherId,
    extensionId,
    action: 'publish',
  });

  const response = await fetchImpl(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ publishType }),
    signal: AbortSignal.timeout(timeoutMs),
  });

  const rawText = await response.text();
  if (!response.ok) {
    throw new Error(
      `CWS publish failed (HTTP ${response.status}): ${extractSafeErrorMessage(rawText, allSecrets)}`
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error('CWS publish returned invalid JSON');
  }

  const state =
    typeof parsed?.state === 'string' ? parsed.state : 'ITEM_STATE_UNSPECIFIED';
  if (!ACCEPTED_PUBLISH_STATES.has(state)) {
    throw new Error(
      `CWS publish returned unexpected state: ${redactSecrets(state, allSecrets)}`
    );
  }

  const hasWarnings = Boolean(parsed?.warningInfo);
  const warningSummary = hasWarnings
    ? redactSecrets(JSON.stringify(parsed.warningInfo), allSecrets)
    : '';

  return {
    name: typeof parsed?.name === 'string' ? parsed.name : '',
    itemId: typeof parsed?.itemId === 'string' ? parsed.itemId : extensionId,
    state,
    hasWarnings,
    warningSummary,
  };
}

export async function runCwsPublish({
  env = process.env,
  releaseDir = DEFAULT_RELEASE_DIR,
  zipPath,
  fetchImpl = fetch,
  sleepImpl = defaultSleep,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  maxPollAttempts = DEFAULT_MAX_POLL_ATTEMPTS,
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  uploadTimeoutMs = DEFAULT_UPLOAD_TIMEOUT_MS,
  logger = console,
} = {}) {
  const config = validateCwsConfig(env, { releaseDir, zipPath });

  if (logger && typeof logger.log === 'function') {
    logger.log(
      `Chrome Web Store API v2 plan: dryRun=${config.dryRun}, mode=${config.mode}, zip=${config.zipName} (${config.bytes} bytes)`
    );
    if (config.dryRun && config.missingVars.length > 0) {
      logger.log(
        `Dry-run check: missing secret env var(s) required for live runs: ${config.missingVars.join(', ')}`
      );
    }
  }

  if (config.dryRun) {
    if (logger && typeof logger.log === 'function') {
      logger.log('Dry-run complete. Zero OAuth or Chrome Web Store API calls made.');
    }
    return {
      status: 'dry-run',
      apiVersion: 'v2',
      mode: config.mode,
      zipName: config.zipName,
      bytes: config.bytes,
      missingVars: config.missingVars,
    };
  }

  const allSecrets = [config.clientId, config.clientSecret, config.refreshToken];
  try {
    const { accessToken } = await exchangeOAuthAccessToken({
      clientId: config.clientId,
      clientSecret: config.clientSecret,
      refreshToken: config.refreshToken,
      fetchImpl,
      timeoutMs,
    });
    allSecrets.push(accessToken);

    if (
      env?.GITHUB_ACTIONS === 'true' &&
      logger &&
      typeof logger.log === 'function'
    ) {
      logger.log(`::add-mask::${accessToken}`);
    }

    const uploadResult = await uploadCwsPackage({
      publisherId: config.publisherId,
      extensionId: config.extensionId,
      accessToken,
      zipPath: config.zipPath,
      fetchImpl,
      sleepImpl,
      timeoutMs: uploadTimeoutMs,
      pollTimeoutMs: timeoutMs,
      pollIntervalMs,
      maxPollAttempts,
      secrets: allSecrets,
      logger,
    });

    if (logger && typeof logger.log === 'function') {
      logger.log(
        `Uploaded ${config.zipName} (uploadState=${uploadResult.uploadState}, crxVersion=${uploadResult.crxVersion || 'unknown'})`
      );
    }

    if (config.mode === 'draft') {
      return {
        status: 'uploaded-draft',
        apiVersion: 'v2',
        mode: config.mode,
        zipName: config.zipName,
        bytes: config.bytes,
        upload: uploadResult,
      };
    }

    const publishResult = await publishCwsPackage({
      publisherId: config.publisherId,
      extensionId: config.extensionId,
      accessToken,
      publishType: 'DEFAULT_PUBLISH',
      fetchImpl,
      timeoutMs,
      secrets: allSecrets,
    });

    if (logger && typeof logger.log === 'function') {
      const warningSuffix = publishResult.warningSummary
        ? `, warningInfo=${publishResult.warningSummary}`
        : '';
      logger.log(
        `Published item (state=${publishResult.state}, hasWarnings=${publishResult.hasWarnings}${warningSuffix})`
      );
    }

    return {
      status: 'published',
      apiVersion: 'v2',
      mode: config.mode,
      zipName: config.zipName,
      bytes: config.bytes,
      upload: uploadResult,
      publish: publishResult,
    };
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    throw new Error(redactSecrets(rawMsg, allSecrets));
  }
}

const isMain =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  runCwsPublish().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
