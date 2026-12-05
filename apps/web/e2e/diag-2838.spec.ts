import { gzipSync } from 'node:zlib';
import { devices, test } from '@playwright/test';

// TEMPORARY diagnostic for DOS/Rate#2838: what the HTML of two pages is made of.
const { defaultBrowserType: _, ...phone } = devices['Pixel 7'];
test.use(phone);

const PAGES = {
  category: '/smartphones',
  merchant: '/merchants/11111111-1111-4111-8111-111111111111',
};
const gz = (s: string) => gzipSync(Buffer.from(s)).length;

for (const [name, path] of Object.entries(PAGES)) {
  test(`diag ${name}`, async ({ page }) => {
    const res = await page.goto(path);
    const html = (await res!.body()).toString('utf8');
    const note = (msg: string) =>
      test.info().annotations.push({ type: 'perf-diag', description: `${name}: ${msg}` });
    const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
    const rscPush = scripts.filter((x) => x.includes('self.__next_f'));
    const ld = [...html.matchAll(/<script type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
    const svgs = [...html.matchAll(/<svg[\s\S]*?<\/svg>/g)].map((m) => m[0]);
    const body = html.replace(/<script[\s\S]*?<\/script>/g, '');
    note(`total ${html.length} gz ${gz(html)} | scripts ${scripts.join('').length} gz ${gz(scripts.join(''))} | rsc ${rscPush.join('').length} gz ${gz(rscPush.join(''))} | ldjson ${ld.join('').length} gz ${gz(ld.join(''))} | svg n=${svgs.length} ${svgs.join('').length} gz ${gz(svgs.join(''))} | body(no scripts) ${body.length} gz ${gz(body)}`);
    // RSC payload rows
    const flight = rscPush
      .map((x) => { const m = /self\.__next_f\.push\(\[1,"([\s\S]*)"\]\)/.exec(x); try { return m ? (JSON.parse(`"${m[1]}"`) as string) : ''; } catch { return ''; } })
      .join('');
    const rows = flight.split('\n').map((l) => ({ n: l.length, g: gz(l), h: l.slice(0, 110) })).sort((a, b) => b.g - a.g).slice(0, 14);
    note(`flight ${flight.length} gz ${gz(flight)}; top rows by gz: ` + rows.map((r) => `[${r.n}/${r.g}] ${r.h}`).join(' || '));
    // class strings
    const cls = new Map<string, number>();
    for (const m of body.matchAll(/class="([^"]*)"/g)) cls.set(m[1]!, (cls.get(m[1]!) ?? 0) + 1);
    const topCls = [...cls.entries()].sort((a, b) => b[0].length * b[1] - a[0].length * a[1]).slice(0, 8);
    note(`class attrs n=${[...cls.values()].reduce((a, b) => a + b, 0)} bytes=${[...cls.entries()].reduce((a, [k, v]) => a + (k.length + 9) * v, 0)}; top: ` + topCls.map(([k, v]) => `${v}x${k.length} ${k.slice(0, 70)}`).join(' || '));
    // largest svgs, inline style, hidden
    note('largest svgs: ' + svgs.map((s) => s.length).sort((a, b) => b - a).slice(0, 6).join(',') + ` | style attrs ${[...body.matchAll(/ style="[^"]*"/g)].reduce((a, m) => a + m[0].length, 0)} | data- attrs ${[...body.matchAll(/ data-[a-z-]+="[^"]*"/g)].reduce((a, m) => a + m[0].length, 0)} | hidden ${(body.match(/\bhidden\b/g) ?? []).length} | srcset ${[...body.matchAll(/ srcset="[^"]*"/g)].reduce((a, m) => a + m[0].length, 0)} | href ${[...body.matchAll(/ href="[^"]*"/g)].reduce((a, m) => a + m[0].length, 0)}`);
    // big text chunks of body
    const chunks = body.replace(/<[^>]+>/g, '\n').split('\n').map((t) => t.trim()).filter((t) => t.length > 200).slice(0, 5);
    note('long text: ' + chunks.map((t) => `[${t.length}] ${t.slice(0, 80)}`).join(' || '));
    note('head: ' + (/<head>([\s\S]*?)<\/head>/.exec(html)?.[1]?.length ?? 0) + ' bytes, links/preload: ' + [...html.matchAll(/<link[^>]*>/g)].length + ', meta: ' + [...html.matchAll(/<meta[^>]*>/g)].reduce((a, m) => a + m[0].length, 0));
  });
}
