const LINE_SEPARATOR = String.fromCharCode(0x2028);
const PARAGRAPH_SEPARATOR = String.fromCharCode(0x2029);

/**
 * The text of an inline `application/ld+json` block: HTML delimiters, ampersands and the
 * Unicode line separators are escaped, so the data can never close the script tag.
 * Returns `'null'` for `undefined` or unserializable inputs (circular references,
 * throwing getters, revoked Proxies, BigInt) so SSR never crashes.
 */
export function serializeJsonLd(value: unknown): string {
  let raw: string | undefined;
  try {
    raw = JSON.stringify(value);
  } catch {
    return 'null';
  }
  if (typeof raw !== 'string') {
    return 'null';
  }
  return raw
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
