// E2E stacks are named after the PID of the run that started them
// (scripts/e2e/run.mjs): containers `rate-e2e-<pid>-db` and `rate-e2e-<pid>-rest`
// on network `rate-e2e-<pid>`. A run killed without running its cleanup (no
// signal handler fires on Windows TerminateProcess or a command timeout) leaves
// them running. These helpers find stacks whose owning process is gone.

import { spawnSync } from 'node:child_process';

const STACK_NAME = /^rate-e2e-([1-9]\d*)(?:-(?:db|rest))?$/;
const CONTAINER_NAME = /^rate-e2e-([1-9]\d*)-(?:db|rest)$/;
const NETWORK_NAME = /^rate-e2e-([1-9]\d*)$/;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F-\u009F]/;

function hasLoneSurrogate(str) {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function isValidStackPid(pid) {
  return (
    typeof pid === 'number' &&
    Number.isSafeInteger(pid) &&
    pid > 1 &&
    !Object.is(pid, -0)
  );
}

function isValidSelfPid(pid) {
  return (
    typeof pid === 'number' &&
    Number.isSafeInteger(pid) &&
    pid >= 1 &&
    !Object.is(pid, -0)
  );
}

function normalizeDockerName(raw) {
  if (typeof raw !== 'string') return null;
  // Strip outer spaces/tabs and trailing CR from Windows CRLF docker output
  // while keeping embedded or other control chars intact so they are rejected.
  const trimmed = raw.replace(/^[ \t]+|[ \t\r]+$/g, '');
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed) || hasLoneSurrogate(trimmed)) {
    return null;
  }
  return trimmed;
}

function parseStackPid(name, pattern) {
  const normalized = normalizeDockerName(name);
  if (!normalized) return null;
  const match = pattern.exec(normalized);
  if (!match) return null;
  const pid = Number(match[1]);
  if (!isValidStackPid(pid) || String(pid) !== match[1]) return null;
  return { name: normalized, pid };
}

/** PIDs of stacks among `names` whose owner is not alive, excluding `selfPid`. */
export function staleStackPids(names, isAlive, selfPid) {
  const effectiveSelfPid = arguments.length >= 3 ? selfPid : process.pid;
  if (!isValidSelfPid(effectiveSelfPid)) return [];
  if (typeof isAlive !== 'function') return [];

  let len;
  try {
    if (!Array.isArray(names)) return [];
    len = names.length;
  } catch {
    return [];
  }
  if (!Number.isSafeInteger(len) || len <= 0) return [];

  const pids = new Set();
  for (let i = 0; i < len; i += 1) {
    let raw;
    try {
      if (!(i in names)) continue;
      raw = names[i];
    } catch {
      continue;
    }
    const parsed = parseStackPid(raw, STACK_NAME);
    if (!parsed) continue;
    const { pid } = parsed;
    if (pid === effectiveSelfPid) continue;
    let alive;
    try {
      alive = Boolean(isAlive(pid));
    } catch {
      // Fail closed: treat throwing liveness probe as alive so we never prune
      // a stack whose owner status is unknown.
      alive = true;
    }
    if (!alive) pids.add(pid);
  }
  return [...pids].sort((a, b) => a - b);
}

/** Whether a process with this PID exists on this machine. */
export function isProcessAlive(pid) {
  if (!isValidStackPid(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: it exists but belongs to another user.
    return err !== null && typeof err === 'object' && err.code === 'EPERM';
  }
}

function runDocker(runner, args, options) {
  try {
    return runner('docker', args, options);
  } catch {
    return null;
  }
}

function dockerNames(runner, args, pattern) {
  const result = runDocker(runner, args, {
    encoding: 'utf8',
    timeout: 30_000,
  });
  if (
    !result ||
    typeof result !== 'object' ||
    result.error ||
    result.status !== 0 ||
    typeof result.stdout !== 'string'
  ) {
    return [];
  }
  const valid = [];
  for (const line of result.stdout.split('\n')) {
    const parsed = parseStackPid(line, pattern);
    if (parsed) valid.push(parsed.name);
  }
  return valid;
}

function isPlainObject(value) {
  try {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return false;
    }
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

/** Removes stacks left by dead runs; returns the PIDs whose stacks it removed. */
export function pruneStaleStacks(options) {
  if (arguments.length > 0 && options !== undefined && !isPlainObject(options)) {
    return [];
  }

  let log = console.log;
  let runner = spawnSync;
  let isAlive = isProcessAlive;
  let selfPid = process.pid;

  if (options !== undefined) {
    try {
      if (typeof options.log === 'function') log = options.log;
      if (typeof options.runner === 'function') runner = options.runner;
      if (typeof options.isAlive === 'function') isAlive = options.isAlive;
      if (Object.prototype.hasOwnProperty.call(options, 'selfPid')) {
        selfPid = options.selfPid;
      }
    } catch {
      return [];
    }
  }
  if (!isValidSelfPid(selfPid)) return [];

  const containers = dockerNames(
    runner,
    [
      'ps',
      '--all',
      '--filter',
      'name=^rate-e2e-',
      '--format',
      '{{.Names}}',
    ],
    CONTAINER_NAME
  );
  const networks = dockerNames(
    runner,
    [
      'network',
      'ls',
      '--filter',
      'name=^rate-e2e-',
      '--format',
      '{{.Name}}',
    ],
    NETWORK_NAME
  );
  const pids = staleStackPids([...containers, ...networks], isAlive, selfPid);
  for (const pid of pids) {
    const id = `rate-e2e-${pid}`;
    try {
      log(`Removing E2E stack ${id}: the run that started it is gone`);
    } catch {
      // Ignore logger errors so cleanup still finishes.
    }
    const dbName = `${id}-db`;
    const restName = `${id}-rest`;
    const names = containers.filter((n) => n === dbName || n === restName);
    if (names.length) {
      runDocker(runner, ['rm', '--force', ...names], { timeout: 30_000 });
    }
    if (networks.includes(id)) {
      runDocker(runner, ['network', 'rm', id], { timeout: 30_000 });
    }
  }
  return pids;
}
