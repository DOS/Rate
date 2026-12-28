import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildMerchantAssistantPrompt,
  getMerchantAssistantCopy,
} from '../MerchantDirectoryExplorer';

const here = dirname(fileURLToPath(import.meta.url));
const explorerPath = join(here, '..', 'MerchantDirectoryExplorer.tsx');

describe('MerchantDirectoryExplorer Wave 194 AI entry point (DOS/Rate#6022)', () => {
  it('imports only lightweight LazyAssistantHost helpers (never AssistantSidebar) and meets touch target/hygiene rules', () => {
    const src = readFileSync(explorerPath, 'utf8');
    assert.match(
      src,
      /import\s*\{[\s\S]*isRateAssistantEnabled[\s\S]*openAssistantWithPrompt[\s\S]*\}\s*from\s*['"]@\/components\/assistant\/LazyAssistantHost['"]/
    );
    assert.doesNotMatch(src, /AssistantSidebar/);
    assert.equal(/[\u2013\u2014]|&[mn]dash;/i.test(src), false);
    assert.equal(
      src.includes('data-testid="merchants-ask-assistant-btn"'),
      true
    );
    assert.match(
      src,
      /data-testid="merchants-ask-assistant-btn"[\s\S]{0,400}min-h-\[44px\]/
    );
  });

  it('keeps bilingual copy on the 5-star scale with full Vietnamese diacritics and Brand = Rate', () => {
    const vi = getMerchantAssistantCopy('vi');
    const en = getMerchantAssistantCopy('en');
    assert.equal(vi.label, 'Nhờ DOS Claw so sánh gian hàng uy tín');
    assert.equal(en.label, 'Ask DOS Claw to compare trusted stores');
    assert.ok(vi.ariaLabel.includes('Rate'));
    assert.ok(en.ariaLabel.includes('Rate'));
    assert.doesNotMatch(JSON.stringify({ vi, en }), /[\u2013\u2014]|\/\s*10/i);
  });

  it('scopes trusted-store comparison prompts to active filters and visible stores with sanitization', () => {
    const viPrompt = buildMerchantAssistantPrompt({
      locale: 'vi',
      platform: 'shopee',
      query: 'Apple\u2014Flagship 9/10',
      officialOnly: true,
      verifiedSafeOnly: true,
      riskTier: 'safe',
      seedingTier: 'low',
      sortBy: 'seeding_asc',
      visibleStoreNames: ['Apple Flagship Store', 'ShopDunk Official'],
    });
    assert.ok(viPrompt.includes('sàn Shopee'));
    assert.ok(viPrompt.includes('chỉ gian hàng chính hãng'));
    assert.ok(viPrompt.includes('chỉ gian hàng đã xác minh an toàn'));
    assert.ok(viPrompt.includes('mức rủi ro: an toàn'));
    assert.ok(viPrompt.includes('nguy cơ seeding: thấp'));
    assert.ok(viPrompt.includes('ít seeding nhất'));
    assert.ok(viPrompt.includes('Apple Flagship Store, ShopDunk Official'));
    assert.ok(viPrompt.includes('thang 5 sao'));
    assert.doesNotMatch(viPrompt, /[\u2013\u2014]|\/\s*10|thang\s*10/i);

    const enPrompt = buildMerchantAssistantPrompt({
      locale: 'en',
      platform: 'lazada',
      query: 'Sony',
      officialOnly: false,
      verifiedSafeOnly: true,
      riskTier: 'all',
      seedingTier: 'all',
      sortBy: 'products_desc',
      visibleStoreNames: ['Sony Official Store'],
    });
    assert.ok(enPrompt.includes('platform Lazada'));
    assert.ok(enPrompt.includes('matching "Sony"'));
    assert.ok(enPrompt.includes('verified safe stores only'));
    assert.ok(enPrompt.includes('sorted by most products'));
    assert.ok(enPrompt.includes('Sony Official Store'));
    assert.ok(enPrompt.includes('5-star'));
    assert.doesNotMatch(enPrompt, /[\u2013\u2014]|\/\s*10/i);
  });
});
