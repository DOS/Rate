import assert from 'node:assert/strict';
import { buildAffiliateOutboundLink } from '../affiliate-outbound';

const PUB_ID = '4765292249722849072';

// 1. Tier 1: Shopee direct affiliate when configured
{
  const res = buildAffiliateOutboundLink('https://shopee.vn/product/123/456', {
    placement: 'product_offers',
    env: {
      shopeeAffiliateId: '17357320136',
      accesstradePubId: PUB_ID,
      accesstradeExtraDomains: 'shopee.vn',
    },
  });
  assert.equal(res.isAffiliate, true);
  assert.equal(res.network, 'shopee_direct');
  assert.equal(res.rel, 'noopener noreferrer sponsored');
  assert.ok(res.href.startsWith('https://shopee.vn/universal-link?url='));
  assert.ok(res.href.includes('utm_source=an_17357320136'));
  assert.ok(res.href.includes('utm_medium=affiliates'));
  assert.ok(res.href.includes('utm_content=product_offers'));
}

// 2. Tier 1 guard: Shopee NEVER falls back to Accesstrade when direct ID is unset
{
  const res = buildAffiliateOutboundLink('https://shopee.vn/product/123/456', {
    placement: 'product_offers',
    env: {
      shopeeAffiliateId: null,
      accesstradePubId: PUB_ID,
      accesstradeExtraDomains: 'shopee.vn',
    },
  });
  assert.equal(res.isAffiliate, false);
  assert.equal(res.network, null);
  assert.equal(res.href, 'https://shopee.vn/product/123/456');
  assert.equal(res.rel, 'noopener noreferrer');
}

// 3. Tier 1B -> Tier 2 fallback for Lazada (uses Accesstrade lazada_kol when direct prefix unset)
{
  const res = buildAffiliateOutboundLink(
    'https://www.lazada.vn/products/iphone-16-i123.html',
    {
      placement: 'product_offers',
      env: { accesstradePubId: PUB_ID },
    }
  );
  assert.equal(res.isAffiliate, true);
  assert.equal(res.network, 'accesstrade');
  assert.ok(
    res.href.startsWith(`https://go.isclix.com/deep_link/${PUB_ID}?url=`)
  );
}

// 4. Tier 2: Approved Accesstrade merchants (CellphoneS, FPT Shop, Tiki, Con Cung)
for (const url of [
  'https://cellphones.com.vn/iphone-16-pro-max.html',
  'https://fptshop.com.vn/dien-thoai/iphone-16-pro-max',
  'https://tiki.vn/product-p12345.html',
  'https://concung.com/sua-bot/aptamil.html',
]) {
  const res = buildAffiliateOutboundLink(url, {
    placement: 'combo_cart',
    baseRel: 'noopener noreferrer nofollow',
    env: { accesstradePubId: PUB_ID },
  });
  assert.equal(res.isAffiliate, true);
  assert.equal(res.network, 'accesstrade');
  assert.equal(res.rel, 'noopener noreferrer nofollow sponsored');
  assert.ok(
    res.href.startsWith(
      `https://go.isclix.com/deep_link/${PUB_ID}?url=${encodeURIComponent(url)}`
    )
  );
}

// 5. Extra domains from env allow dynamic onboarding without code changes
{
  const res = buildAffiliateOutboundLink(
    'https://www.thegioididong.com/dtdd/iphone-16',
    {
      env: {
        accesstradePubId: PUB_ID,
        accesstradeExtraDomains: 'thegioididong.com, dienmayxanh.com',
      },
    }
  );
  assert.equal(res.isAffiliate, true);
  assert.equal(res.network, 'accesstrade');
}

// 6. Tier 3: Non-approved merchant stays clean
{
  const res = buildAffiliateOutboundLink(
    'https://hoanghamobile.com/dien-thoai/iphone-16',
    {
      env: { accesstradePubId: PUB_ID },
    }
  );
  assert.equal(res.isAffiliate, false);
  assert.equal(res.network, null);
  assert.equal(res.href, 'https://hoanghamobile.com/dien-thoai/iphone-16');
  assert.equal(res.rel, 'noopener noreferrer');
}

// 7. Already-wrapped affiliate links are not double-wrapped
{
  const wrapped = `https://go.isclix.com/deep_link/${PUB_ID}?url=https%3A%2F%2Ftiki.vn%2Fp1`;
  const res = buildAffiliateOutboundLink(wrapped, {
    env: { accesstradePubId: PUB_ID },
  });
  assert.equal(res.href, wrapped);
  assert.equal(res.isAffiliate, true);
  assert.equal(res.rel, 'noopener noreferrer sponsored');
}

// 8. Invalid or unsafe protocols stay untouched
{
  const res = buildAffiliateOutboundLink('javascript:alert(1)', {
    env: { accesstradePubId: PUB_ID, shopeeAffiliateId: '17357320136' },
  });
  assert.equal(res.isAffiliate, false);
  assert.equal(res.href, 'javascript:alert(1)');
}

console.log('✅ affiliate-outbound unit tests passed');
