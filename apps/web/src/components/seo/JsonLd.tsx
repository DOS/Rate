const LINE_SEPARATOR = String.fromCharCode(0x2028);
const PARAGRAPH_SEPARATOR = String.fromCharCode(0x2029);

function parseHex4(str: string, offset: number): number {
  if (offset + 4 > str.length) return -1;
  let value = 0;
  for (let j = 0; j < 4; j += 1) {
    const code = str.charCodeAt(offset + j);
    let digit = -1;
    if (code >= 0x30 && code <= 0x39) digit = code - 0x30;
    else if (code >= 0x41 && code <= 0x46) digit = code - 0x41 + 10;
    else if (code >= 0x61 && code <= 0x66) digit = code - 0x61 + 10;
    else return -1;
    value = (value << 4) | digit;
  }
  return value;
}

function stripLoneSurrogates(input: string): string {
  let result = '';
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < input.length ? input.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        result += input.slice(i, i + 2);
        i += 1;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      // Strip lone low surrogate.
    } else {
      result += input.charAt(i);
    }
  }
  return result;
}

function stripSerializedLoneSurrogates(raw: string): string {
  let result = '';
  for (let i = 0; i < raw.length; i += 1) {
    if (raw[i] === '\\') {
      if (i + 1 < raw.length && raw[i + 1] === 'u') {
        const code = parseHex4(raw, i + 2);
        if (code >= 0xd800 && code <= 0xdbff) {
          if (i + 6 < raw.length && raw[i + 6] === '\\' && raw[i + 7] === 'u') {
            const next = parseHex4(raw, i + 8);
            if (next >= 0xdc00 && next <= 0xdfff) {
              result += raw.slice(i, i + 12);
              i += 11;
              continue;
            }
          }
          i += 5;
          continue;
        }
        if (code >= 0xdc00 && code <= 0xdfff) {
          i += 5;
          continue;
        }
      }
      if (i + 1 < raw.length) {
        result += raw.slice(i, i + 2);
        i += 1;
      } else {
        result += raw.charAt(i);
      }
      continue;
    }

    const code = raw.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < raw.length ? raw.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        result += raw.slice(i, i + 2);
        i += 1;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      // Strip lone low surrogate.
    } else {
      result += raw.charAt(i);
    }
  }
  return result;
}

/**
 * The text of an inline `application/ld+json` block: HTML delimiters, ampersands,
 * lone UTF-16 surrogates, and Unicode line separators are neutralized so the data
 * is always well-formed Unicode and can never close the script tag.
 * Returns `'null'` for `undefined` or unserializable inputs (circular references,
 * throwing getters, revoked Proxies, BigInt) so SSR never crashes.
 */
export function serializeJsonLd(value: unknown): string {
  let raw: string | undefined;
  try {
    raw = JSON.stringify(value, (_key, entry: unknown) =>
      typeof entry === 'string' ? stripLoneSurrogates(entry) : entry
    );
  } catch {
    return 'null';
  }
  if (typeof raw !== 'string') {
    return 'null';
  }
  return stripSerializedLoneSurrogates(raw)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replaceAll(LINE_SEPARATOR, '\\u2028')
    .replaceAll(PARAGRAPH_SEPARATOR, '\\u2029');
}

export default function JsonLd({ data }: { data: unknown }) {
  return (
    <script
      type="application/ld+json"
      dangerouslySetInnerHTML={{ __html: serializeJsonLd(data) }}
    />
  );
}
