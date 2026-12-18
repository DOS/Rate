import { expect, type Locator, type Page } from '@playwright/test';

export type ContrastMeasure = {
  text: string;
  ratio: number;
  color: string;
  ground: string;
};

/**
 * Measures each visible control's text color against the ground it sits on,
 * composited the way the browser paints it: every element from <html> down to
 * the control lays its background color, then its gradient (counted as its
 * lightest stop, the worst case for light ink), over what is below; an
 * element's opacity fades its whole group (ground and text) into the backdrop.
 * The text's own alpha is composited last.
 */
export async function contrastOf(
  controls: Locator
): Promise<ContrastMeasure[]> {
  return controls.evaluateAll((els) => {
    type Rgb = [number, number, number];
    type Rgba = [number, number, number, number];
    const parseChannel = (raw: string, isAlpha: boolean): number => {
      if (raw.endsWith('%')) {
        const pct = Number.parseFloat(raw.slice(0, -1));
        if (!Number.isFinite(pct)) return isAlpha ? 1 : 0;
        return isAlpha ? pct / 100 : (pct / 100) * 255;
      }
      const n = Number(raw);
      return Number.isFinite(n) ? n : isAlpha ? 1 : 0;
    };
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const parseViaCanvas = (token: string): Rgba | null => {
      if (!ctx) return null;
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = 'rgba(0, 0, 0, 0)';
      ctx.fillStyle = token;
      ctx.fillRect(0, 0, 1, 1);
      const data = ctx.getImageData(0, 0, 1, 1).data;
      return [data[0] ?? 0, data[1] ?? 0, data[2] ?? 0, (data[3] ?? 0) / 255];
    };
    const parseColorToken = (token: string): Rgba | null => {
      if (/^rgba?\(/i.test(token)) {
        const parts = token
          .replace(/^rgba?\(|\)$/gi, '')
          .split(/[,\s/]+/)
          .filter(Boolean);
        return [
          parseChannel(parts[0] ?? '0', false),
          parseChannel(parts[1] ?? '0', false),
          parseChannel(parts[2] ?? '0', false),
          parts[3] !== undefined ? parseChannel(parts[3], true) : 1,
        ];
      }
      return parseViaCanvas(token);
    };
    const parse = (css: string): Rgba[] =>
      (css.match(/(?:rgba?|hsla?|oklab|oklch|lab|lch|color)\([^()]+\)/gi) ?? [])
        .map((token) => parseColorToken(token))
        .filter((c): c is Rgba => c !== null);
    const lum = ([r, g, b]: Rgb | Rgba) => {
      const ch = (v: number) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
    };
    const mix = (base: Rgb, top: Rgb | Rgba, alpha: number): Rgb => [
      top[0] * alpha + base[0] * (1 - alpha),
      top[1] * alpha + base[1] * (1 - alpha),
      top[2] * alpha + base[2] * (1 - alpha),
    ];
    type Node = { fill?: Rgba; stop?: Rgba; opacity: number };
    const paint = (path: Node[], text: Rgba | null): Rgb => {
      const render = (i: number, backdrop: Rgb): Rgb => {
        const node = path[i]!;
        let c = backdrop;
        if (node.fill) c = mix(c, node.fill, node.fill[3]);
        if (node.stop) c = mix(c, node.stop, node.stop[3]);
        const inner =
          i + 1 < path.length
            ? render(i + 1, c)
            : text
              ? mix(c, text, text[3])
              : c;
        return mix(backdrop, inner, node.opacity);
      };
      return render(0, [255, 255, 255]);
    };
    return els
      .filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      })
      .map((el) => {
        const path: Node[] = [];
        for (let n: Element | null = el; n; n = n.parentElement) {
          const s = getComputedStyle(n);
          const stops = parse(s.backgroundImage).filter((c) => c[3] > 0);
          path.unshift({
            fill: parse(s.backgroundColor).find((c) => c[3] > 0),
            stop: stops.sort((a, b) => lum(b) - lum(a))[0],
            opacity: Number(s.opacity),
          });
        }
        const color = getComputedStyle(el).color;
        const fg = parse(color)[0] ?? [0, 0, 0, 1];
        const ground = paint(path, null);
        const seen = paint(path, fg);
        const a = lum(seen);
        const b = lum(ground);
        return {
          text: (
            el.textContent?.trim() ||
            el.getAttribute('aria-label')?.trim() ||
            ''
          ).slice(0, 40),
          ratio: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05),
          color,
          ground: `rgb(${ground.map((v) => Math.round(v)).join(', ')})`,
        };
      });
  });
}

// Controls fade their color in: wait until transitions and network have settled.
export async function settled(page: Page) {
  await page.waitForLoadState('networkidle');
  await page.waitForTimeout(400);
}

export function expectReadable(
  measures: ContrastMeasure[],
  where: string,
  minRatio = 4.5
) {
  const low = measures.filter((m) => m.ratio < minRatio);
  expect(
    low.map(
      (m) => `${m.text}: ${m.color} on ${m.ground} = ${m.ratio.toFixed(2)}:1`
    ),
    `${where}: controls below ${minRatio}:1`
  ).toEqual([]);
}
