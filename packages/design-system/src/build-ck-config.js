/**
 * This script reads the theme.css, finds all the color and font size variables, and extracts them into a JSON array
 *
 * This array is then imported in Strapi
 */
const path = require('path');
const fs = require('fs');

const DEFAULT_ROOT_DIR = path.resolve(__dirname, '..');
const DEFAULT_INPUT_PATH = path.resolve(__dirname, './theme.css');
const DEFAULT_COLOR_OUTPUT_PATH = path.resolve(
  __dirname,
  '../dist/ckeditor-color-config.json'
);
const DEFAULT_FONT_SIZE_OUTPUT_PATH = path.resolve(
  __dirname,
  '../dist/ckeditor-fontSize-config.json'
);
const DEFAULT_MAX_VARS = 10000;

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
// eslint-disable-next-line no-control-regex
const PATH_CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
// Allow tab (\x09), LF (\x0a), and CR (\x0d) in CSS text; reject NUL and other control chars.
// eslint-disable-next-line no-control-regex
const CSS_CONTROL_CHAR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const COLOR_VAR_REGEX = /(--color-[\w-]+)\s*:\s*([^;]+);/g;
const FONT_SIZE_VAR_REGEX = /(--text-[\w-]+)\s*:\s*([^;]+);/g;

function hasLoneSurrogate(value) {
  if (typeof value !== 'string') return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
      } else {
        return true;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function hasControlCharOrNull(value) {
  return typeof value === 'string' && PATH_CONTROL_CHAR_RE.test(value);
}

function isPositiveSafeInt(value) {
  return (
    typeof value === 'number' &&
    !Object.is(value, -0) &&
    Number.isSafeInteger(value) &&
    value > 0
  );
}

function truncateSurrogateSafe(value, maxCodeUnits = 200) {
  if (!isPositiveSafeInt(maxCodeUnits)) {
    throw new RangeError('maxCodeUnits must be a positive safe integer');
  }
  const text = typeof value === 'string' ? value : String(value);
  if (text.length <= maxCodeUnits) {
    return text;
  }
  let end = maxCodeUnits;
  const lastCode = text.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return `${text.slice(0, end)}...`;
}

function isForbiddenObjectKey(key) {
  return typeof key === 'string' && FORBIDDEN_KEYS.has(key);
}

function assertPlainSafeObject(obj, label = 'object') {
  if (obj === null || typeof obj !== 'object') {
    throw new TypeError(`${label} must be a non-null plain object`);
  }
  let isArr;
  let keys;
  try {
    isArr = Array.isArray(obj);
    if (!isArr) {
      keys = Object.getOwnPropertyNames(obj);
    }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `${label} is not inspectable: ${truncateSurrogateSafe(detail, 120)}`
    );
  }
  if (isArr) {
    throw new TypeError(`${label} must be a non-null plain object`);
  }
  for (const key of keys) {
    if (isForbiddenObjectKey(key)) {
      throw new Error(`${label} contains forbidden prototype key: ${key}`);
    }
  }
  return keys;
}

function safeReadOwnProperty(obj, key, label = 'options') {
  if (obj === null || typeof obj !== 'object') {
    throw new TypeError(`${label} must be a non-null object`);
  }
  if (isForbiddenObjectKey(key)) {
    throw new Error(`${label} contains forbidden key: ${key}`);
  }
  try {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) {
      return undefined;
    }
    return obj[key];
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Failed reading ${label}.${key}: ${truncateSurrogateSafe(detail, 120)}`
    );
  }
}

function validateSafePath(input, label = 'path') {
  if (typeof input !== 'string' || input.trim().length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  if (hasControlCharOrNull(input)) {
    throw new Error(
      `${label} must not contain control characters or NUL bytes`
    );
  }
  if (hasLoneSurrogate(input)) {
    throw new Error(`${label} must not contain lone UTF-16 surrogates`);
  }
  return input;
}

function resolveWithinRoot(
  rootDir,
  targetPath,
  label = 'targetPath',
  { allowEqual = false } = {}
) {
  validateSafePath(rootDir, 'rootDir');
  validateSafePath(targetPath, label);
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(resolvedRoot, targetPath);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (rel === '' && !allowEqual) {
    throw new Error(`${label} must resolve inside rootDir, not rootDir itself`);
  }
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(
      `${label} escapes rootDir: ${truncateSurrogateSafe(targetPath, 120)}`
    );
  }
  return resolvedTarget;
}

function validateCssInput(css) {
  if (typeof css !== 'string') {
    throw new TypeError('css must be a string');
  }
  if (CSS_CONTROL_CHAR_RE.test(css)) {
    throw new Error('css must not contain NUL bytes or control characters');
  }
  if (hasLoneSurrogate(css)) {
    throw new Error('css must not contain lone UTF-16 surrogates');
  }
  return css;
}

function validateMaxVars(maxVars = DEFAULT_MAX_VARS) {
  if (!isPositiveSafeInt(maxVars)) {
    throw new RangeError('maxVars must be a positive safe integer');
  }
  return maxVars;
}

/**
 * Read all color vars and return CkEditor format entries.
 * Reads declarations starting with `--color-`.
 */
function extractColorVars(css, options = {}) {
  validateCssInput(css);
  assertPlainSafeObject(options, 'options');
  const maxVars = validateMaxVars(
    safeReadOwnProperty(options, 'maxVars', 'options') ?? DEFAULT_MAX_VARS
  );
  const colorVars = [];
  const regex = new RegExp(COLOR_VAR_REGEX.source, 'g');
  let colorMatch;
  while ((colorMatch = regex.exec(css)) !== null) {
    if (colorVars.length >= maxVars) {
      throw new RangeError(`Color variable count exceeds maxVars (${maxVars})`);
    }
    const [, varName] = colorMatch;
    const label = varName.replaceAll(/--/g, '');
    if (isForbiddenObjectKey(varName) || isForbiddenObjectKey(label)) {
      throw new Error(`Forbidden CSS variable name: ${varName}`);
    }
    colorVars.push({
      color: `var(${varName})`,
      label,
    });
  }
  return colorVars;
}

/**
 * Read all font size vars and return CkEditor format entries.
 * Reads declarations starting with `--text-`.
 * Unfortunately CkEditor does not support CSS variables as typography sizes,
 * so we export pixel/unit values here.
 */
function extractFontSizeVars(css, options = {}) {
  validateCssInput(css);
  assertPlainSafeObject(options, 'options');
  const maxVars = validateMaxVars(
    safeReadOwnProperty(options, 'maxVars', 'options') ?? DEFAULT_MAX_VARS
  );
  const fontSizeVars = [];
  const regex = new RegExp(FONT_SIZE_VAR_REGEX.source, 'g');
  let fontSizeMatch;
  while ((fontSizeMatch = regex.exec(css)) !== null) {
    if (fontSizeVars.length >= maxVars) {
      throw new RangeError(
        `Font size variable count exceeds maxVars (${maxVars})`
      );
    }
    const [, varName, varValue] = fontSizeMatch;
    const title = varName.replaceAll(/--/g, '');
    if (isForbiddenObjectKey(varName) || isForbiddenObjectKey(title)) {
      throw new Error(`Forbidden CSS variable name: ${varName}`);
    }
    fontSizeVars.push({
      model: `${varValue}`,
      title,
    });
  }
  return fontSizeVars;
}

function isMainModule(mainModule = require.main, currentModule = module) {
  return Boolean(mainModule && currentModule && mainModule === currentModule);
}

function buildCkConfig(options = {}) {
  assertPlainSafeObject(options, 'options');
  const rootDir = path.resolve(
    validateSafePath(
      safeReadOwnProperty(options, 'rootDir', 'options') ?? DEFAULT_ROOT_DIR,
      'rootDir'
    )
  );
  const inputPath = resolveWithinRoot(
    rootDir,
    safeReadOwnProperty(options, 'inputPath', 'options') ??
      path.join(rootDir, 'src', 'theme.css'),
    'inputPath'
  );
  const colorOutputJsonPath = resolveWithinRoot(
    rootDir,
    safeReadOwnProperty(options, 'colorOutputJsonPath', 'options') ??
      path.join(rootDir, 'dist', 'ckeditor-color-config.json'),
    'colorOutputJsonPath'
  );
  const fontSizeOutputJsonPath = resolveWithinRoot(
    rootDir,
    safeReadOwnProperty(options, 'fontSizeOutputJsonPath', 'options') ??
      path.join(rootDir, 'dist', 'ckeditor-fontSize-config.json'),
    'fontSizeOutputJsonPath'
  );
  const maxVars = validateMaxVars(
    safeReadOwnProperty(options, 'maxVars', 'options') ?? DEFAULT_MAX_VARS
  );
  const fsModule = safeReadOwnProperty(options, 'fsModule', 'options') ?? fs;

  const css = fsModule.readFileSync(inputPath, 'utf8');
  const colorVars = extractColorVars(css, { maxVars });
  const fontSizeVars = extractFontSizeVars(css, { maxVars });

  fsModule.mkdirSync(path.dirname(colorOutputJsonPath), { recursive: true });
  fsModule.mkdirSync(path.dirname(fontSizeOutputJsonPath), { recursive: true });

  fsModule.writeFileSync(
    colorOutputJsonPath,
    JSON.stringify(colorVars, null, 2),
    'utf8'
  );
  fsModule.writeFileSync(
    fontSizeOutputJsonPath,
    JSON.stringify(fontSizeVars, null, 2),
    'utf8'
  );

  return {
    colorVars,
    fontSizeVars,
    colorOutputJsonPath,
    fontSizeOutputJsonPath,
  };
}

if (isMainModule()) {
  buildCkConfig();
}

module.exports = {
  DEFAULT_ROOT_DIR,
  DEFAULT_INPUT_PATH,
  DEFAULT_COLOR_OUTPUT_PATH,
  DEFAULT_FONT_SIZE_OUTPUT_PATH,
  DEFAULT_MAX_VARS,
  hasLoneSurrogate,
  hasControlCharOrNull,
  isPositiveSafeInt,
  truncateSurrogateSafe,
  isForbiddenObjectKey,
  assertPlainSafeObject,
  safeReadOwnProperty,
  validateSafePath,
  resolveWithinRoot,
  validateCssInput,
  validateMaxVars,
  extractColorVars,
  extractFontSizeVars,
  isMainModule,
  buildCkConfig,
};
