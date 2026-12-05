import assert from 'node:assert/strict';
import dns from 'node:dns';
import {
  isPrivateOrLocalIpLiteral,
  isSafeUnsubscribeWebhookUrl,
  validatePublicWebhookUrl,
  type WebhookDnsLookupAllFn,
} from '../alert-unsubscribe-webhook';

const TEST_WEBHOOK_URL = 'https://hooks.example.com/rate/unsubscribe';

function nullProtoRecord<T extends Record<string, unknown>>(
  entries: T
): T & Record<string, unknown> {
  return Object.assign(
    Object.create(null) as Record<string, unknown>,
    entries
  ) as T & Record<string, unknown>;
}

async function withPollutedPrototypes(
  objectProps: Record<string, unknown>,
  arrayIndexProps: Record<number, unknown>,
  fn: () => Promise<void>
): Promise<void> {
  const prevObj = new Map<string, PropertyDescriptor | undefined>();
  for (const key of Object.keys(objectProps)) {
    prevObj.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
    Object.defineProperty(Object.prototype, key, {
      value: objectProps[key],
      configurable: true,
      writable: true,
      enumerable: false,
    });
  }

  const prevArr = new Map<number, PropertyDescriptor | undefined>();
  for (const rawIndex of Object.keys(arrayIndexProps)) {
    const idx = Number(rawIndex);
    prevArr.set(idx, Object.getOwnPropertyDescriptor(Array.prototype, idx));
    Object.defineProperty(Array.prototype, idx, {
      value: arrayIndexProps[idx],
      configurable: true,
      writable: true,
      enumerable: false,
    });
  }

  try {
    await fn();
  } finally {
    for (const [key, desc] of prevObj.entries()) {
      if (desc) {
        Object.defineProperty(Object.prototype, key, desc);
      } else {
        delete (Object.prototype as Record<string, unknown>)[key];
      }
    }
    for (const [idx, desc] of prevArr.entries()) {
      if (desc) {
        Object.defineProperty(Array.prototype, idx, desc);
      } else {
        delete (Array.prototype as unknown as Record<number, unknown>)[idx];
      }
    }
  }
}

async function runTests(): Promise<void> {
  // 1. isPrivateOrLocalIpLiteral: public vs private/reserved/malformed literals
  for (const publicIp of [
    '8.8.8.8',
    '1.1.1.1',
    '93.184.216.34',
    '11.0.0.1',
    '100.63.255.255',
    '100.128.0.1',
    '172.15.255.255',
    '172.32.0.1',
    '192.167.1.1',
    '192.169.1.1',
    '198.17.255.255',
    '198.20.0.1',
    '2606:2800:220:1:248:1893:25c8:1946',
    '2001:4860:4860::8888',
    '[2606:4700:4700::1111]',
    '::ffff:8.8.8.8',
    '::ffff:93.184.216.34',
    '2002:0808:0808::1',
  ]) {
    assert.equal(
      isPrivateOrLocalIpLiteral(publicIp),
      false,
      `expected public IP to pass: ${publicIp}`
    );
  }

  for (const blockedIp of [
    undefined,
    null,
    123,
    true,
    {},
    [],
    '',
    '   ',
    'not-an-ip',
    '0.0.0.0',
    '0.1.2.3',
    '10.0.0.1',
    '10.255.255.255',
    '100.64.0.1',
    '100.127.255.255',
    '127.0.0.1',
    '127.255.255.254',
    '169.254.0.1',
    '169.254.169.254',
    '172.16.0.1',
    '172.31.255.255',
    '192.0.0.1',
    '192.0.2.1',
    '192.88.99.1',
    '192.168.1.1',
    '198.18.0.1',
    '198.19.255.255',
    '198.51.100.1',
    '203.0.113.1',
    '224.0.0.1',
    '240.0.0.1',
    '255.255.255.255',
    '010.0.0.1',
    '1.2.3',
    '999.0.0.1',
    '::',
    '::1',
    '[::1]',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:10.0.0.1',
    '::ffff:169.254.169.254',
    '::ffff:192.168.1.1',
    '::ffff:0.0.0.0',
    '2001::1',
    '2001:1ff::1',
    '2001:db8::1',
    '3fff::1',
    '2002:7f00:1::1',
    '2002:0a00:0001::1',
    '64:ff9b::10.0.0.1',
    '64:ff9b::8.8.8.8',
    'fc00::1',
    'fd12:3456:789a::1',
    'fe80::1',
    'fe80::1%lo0',
    '2606:4700:4700::1111%eth0',
    'ff02::1',
  ]) {
    assert.equal(
      isPrivateOrLocalIpLiteral(blockedIp),
      true,
      `expected non-public/malformed IP to fail closed: ${String(blockedIp)}`
    );
  }

  // 2. isSafeUnsubscribeWebhookUrl: syntax, scheme, port, suffixes, literals
  for (const validUrl of [
    TEST_WEBHOOK_URL,
    'https://hooks.example.com:443/rate/unsubscribe?v=1',
    '  https://Sub.Example.COM/hook  ',
  ]) {
    assert.equal(
      isSafeUnsubscribeWebhookUrl(validUrl),
      true,
      `expected safe webhook URL: ${validUrl}`
    );
  }

  for (const invalidUrl of [
    undefined,
    null,
    123,
    {},
    [],
    '',
    '   ',
    `https://hooks.example.com/${'a'.repeat(1024)}`,
    'https://hooks.example.com/with space',
    'https://hooks.example.com/with\nnewline',
    'http://hooks.example.com/rate/unsubscribe',
    'ftp://hooks.example.com/rate/unsubscribe',
    'https://user:pass@hooks.example.com/hook',
    'https://user@hooks.example.com/hook',
    'https://hooks.example.com/hook#fragment',
    'https://hooks.example.com:8443/hook',
    'https://hooks.example.com:80/hook',
    'https://localhost/hook',
    'https://intranet/hook',
    'https://hooks.example.com./hook',
    'https://hooks..example.com/hook',
    'https://127.0.0.1/hook',
    'https://8.8.8.8/hook',
    'https://[::1]/hook',
    'https://[2606:4700:4700::1111]/hook',
    'https://2130706433/hook',
    'https://example.123/hook',
    'https://api.localhost/hook',
    'https://printer.local/hook',
    'https://service.internal/hook',
    'https://reverse.arpa/hook',
    'https://nas.lan/hook',
    'https://app.corp/hook',
    'https://router.home/hook',
    'https://wiki.intranet/hook',
    'https://127.0.0.1.nip.io/hook',
    'https://127-0-0-1.sslip.io/hook',
    'https://127.0.0.1.xip.io/hook',
    'https://app.lvh.me/hook',
    'https://app.localtest.me/hook',
  ]) {
    assert.equal(
      isSafeUnsubscribeWebhookUrl(invalidUrl),
      false,
      `expected unsafe webhook URL to be rejected: ${String(invalidUrl)}`
    );
  }

  // 3. validatePublicWebhookUrl: valid resolution, private/rebinding, timeouts, DNS errors
  let lookupCalls = 0;
  const invalidUrlRes = await validatePublicWebhookUrl(
    'http://hooks.example.com/hook',
    {
      lookup: async () => {
        lookupCalls += 1;
        return [{ address: '93.184.216.34', family: 4 }];
      },
    }
  );
  assert.equal(invalidUrlRes.ok, false);
  if (!invalidUrlRes.ok) assert.equal(invalidUrlRes.reason, 'invalid_url');
  assert.equal(lookupCalls, 0);

  const publicPlainRes = await validatePublicWebhookUrl(
    `  ${TEST_WEBHOOK_URL}  `,
    {
      lookup: async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
        { address: '::ffff:8.8.8.8' },
      ],
    }
  );
  assert.equal(publicPlainRes.ok, true);
  if (publicPlainRes.ok) {
    assert.equal(publicPlainRes.url, TEST_WEBHOOK_URL);
    assert.equal(new URL(publicPlainRes.url).hostname, 'hooks.example.com');
    assert.equal(publicPlainRes.hostname, 'hooks.example.com');
  }

  // Object.create(null) parity for both options and DNS records
  const publicNullProtoRes = await validatePublicWebhookUrl(
    TEST_WEBHOOK_URL,
    nullProtoRecord({
      timeoutMs: 500,
      lookup: (async () => [
        nullProtoRecord({ address: '93.184.216.34', family: 4 }),
        nullProtoRecord({
          address: '2001:4860:4860::8888',
          family: 6,
        }),
        nullProtoRecord({ address: '1.1.1.1' }),
      ]) as unknown as WebhookDnsLookupAllFn,
    })
  );
  assert.equal(publicNullProtoRes.ok, true);
  if (publicNullProtoRes.ok) {
    assert.equal(publicNullProtoRes.url, TEST_WEBHOOK_URL);
    assert.equal(new URL(publicNullProtoRes.url).hostname, 'hooks.example.com');
    assert.equal(publicNullProtoRes.hostname, 'hooks.example.com');
  }

  // Dual-stack DNS rebinding / private IP must fail closed with private_ip
  for (const privateAddr of [
    '127.0.0.1',
    '10.0.0.5',
    '169.254.169.254',
    '::1',
    '::ffff:127.0.0.1',
    'fe80::1',
    '2002:7f00:1::1',
    '',
    'not-an-ip',
  ]) {
    const rebindRes = await validatePublicWebhookUrl(TEST_WEBHOOK_URL, {
      lookup: async () => [
        { address: '93.184.216.34', family: 4 },
        { address: privateAddr, family: 4 },
      ],
    });
    assert.equal(rebindRes.ok, false);
    if (!rebindRes.ok) {
      assert.equal(
        rebindRes.reason,
        'private_ip',
        `expected private_ip for ${privateAddr}`
      );
    }
  }

  // Rejections, synchronous throws, and timeouts
  const rejectedDnsRes = await validatePublicWebhookUrl(TEST_WEBHOOK_URL, {
    lookup: async () => {
      throw new Error('ENOTFOUND');
    },
  });
  assert.equal(rejectedDnsRes.ok, false);
  if (!rejectedDnsRes.ok) assert.equal(rejectedDnsRes.reason, 'dns_error');

  const syncThrowDnsRes = await validatePublicWebhookUrl(TEST_WEBHOOK_URL, {
    lookup: () => {
      throw new Error('sync dns boom');
    },
  });
  assert.equal(syncThrowDnsRes.ok, false);
  if (!syncThrowDnsRes.ok) assert.equal(syncThrowDnsRes.reason, 'dns_error');

  const timedOutRes = await validatePublicWebhookUrl(TEST_WEBHOOK_URL, {
    timeoutMs: 100,
    lookup: () => new Promise(() => {}),
  });
  assert.equal(timedOutRes.ok, false);
  if (!timedOutRes.ok) assert.equal(timedOutRes.reason, 'dns_error');

  // 4. Malformed / array / non-plain options must fail closed without invoking dns.promises.lookup
  const origDnsLookup = dns.promises.lookup;
  let defaultDnsCalls = 0;
  try {
    dns.promises.lookup = (async () => {
      defaultDnsCalls += 1;
      return [{ address: '93.184.216.34', family: 4 }];
    }) as unknown as typeof dns.promises.lookup;

    class CustomOptions {
      lookup: WebhookDnsLookupAllFn = async () => [
        { address: '93.184.216.34', family: 4 },
      ];
    }

    const inheritedOptions = Object.create({
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    });

    for (const badOptions of [
      null,
      [],
      ['lookup'],
      'options',
      123,
      true,
      new Date(),
      new Map(),
      new CustomOptions(),
      inheritedOptions,
      { lookup: 'not-a-function' },
      { lookup: 42 },
      nullProtoRecord({ lookup: {} }),
    ]) {
      const res = await validatePublicWebhookUrl(
        TEST_WEBHOOK_URL,
        badOptions as never
      );
      assert.equal(res.ok, false);
      if (!res.ok) assert.equal(res.reason, 'dns_error');
    }
    assert.equal(
      defaultDnsCalls,
      0,
      'malformed options must fail closed before calling default dns.promises.lookup'
    );

    // 5. Malformed / non-array / sparse / non-plain DNS lookup results
    class CustomDnsRecord {
      address = '93.184.216.34';
      family = 4;
    }

    const sparseSingle = new Array<{ address: string; family?: number }>(1);
    const sparseTrailing: Array<{ address: string; family?: number }> = [
      { address: '93.184.216.34', family: 4 },
    ];
    sparseTrailing.length = 2;
    const sparseLeading: Array<{ address: string; family?: number }> = [];
    sparseLeading[1] = { address: '93.184.216.34', family: 4 };

    const arrayLikeObj = {
      length: 1,
      0: { address: '93.184.216.34', family: 4 },
    };

    for (const badLookupResult of [
      null,
      undefined,
      {},
      '93.184.216.34',
      123,
      [],
      arrayLikeObj,
      sparseSingle,
      sparseTrailing,
      sparseLeading,
      [null],
      [undefined],
      ['93.184.216.34'],
      [['93.184.216.34']],
      [new Date()],
      [new CustomDnsRecord()],
      [Object.create({ address: '93.184.216.34', family: 4 })],
      [{}],
      [{ family: 4 }],
      [{ address: 123, family: 4 }],
      [{ address: null, family: 4 }],
      [{ address: '93.184.216.34', family: '4' }],
      [{ address: '93.184.216.34', family: 99 }],
      [nullProtoRecord({ family: 4 })],
      [
        { address: '93.184.216.34', family: 4 },
        Object.create({ address: '8.8.8.8', family: 4 }),
      ],
    ]) {
      const res = await validatePublicWebhookUrl(TEST_WEBHOOK_URL, {
        lookup: async () => badLookupResult as never,
      });
      assert.equal(res.ok, false);
      if (!res.ok) assert.equal(res.reason, 'dns_error');
    }

    // 6. Object.prototype + Array.prototype[0]/[1] pollution resistance (cleaned in try/finally)
    await withPollutedPrototypes(
      {
        lookup: async () => [{ address: '8.8.8.8', family: 4 }],
        timeoutMs: 100,
        address: '8.8.8.8',
        family: 99,
      },
      {
        0: { address: '8.8.8.8', family: 4 },
        1: { address: '8.8.8.8', family: 4 },
      },
      async () => {
        // Sparse arrays cannot spoof valid records via Array.prototype[0] or [1]
        const pollutedSparse0 = new Array<{ address: string; family?: number }>(
          1
        );
        const sparse0Res = await validatePublicWebhookUrl(TEST_WEBHOOK_URL, {
          lookup: async () => pollutedSparse0,
        });
        assert.equal(sparse0Res.ok, false);
        if (!sparse0Res.ok) assert.equal(sparse0Res.reason, 'dns_error');

        const pollutedSparse1: Array<{ address: string; family?: number }> = [
          { address: '93.184.216.34', family: 4 },
        ];
        pollutedSparse1.length = 2;
        const sparse1Res = await validatePublicWebhookUrl(TEST_WEBHOOK_URL, {
          lookup: async () => pollutedSparse1,
        });
        assert.equal(sparse1Res.ok, false);
        if (!sparse1Res.ok) assert.equal(sparse1Res.reason, 'dns_error');

        // Missing own address cannot spoof via Object.prototype.address
        const emptyRecordRes = await validatePublicWebhookUrl(
          TEST_WEBHOOK_URL,
          {
            lookup: async () => [{} as never],
          }
        );
        assert.equal(emptyRecordRes.ok, false);
        if (!emptyRecordRes.ok) {
          assert.equal(emptyRecordRes.reason, 'dns_error');
        }

        const nullProtoMissingAddrRes = await validatePublicWebhookUrl(
          TEST_WEBHOOK_URL,
          {
            lookup: async () => [nullProtoRecord({}) as never],
          }
        );
        assert.equal(nullProtoMissingAddrRes.ok, false);
        if (!nullProtoMissingAddrRes.ok) {
          assert.equal(nullProtoMissingAddrRes.reason, 'dns_error');
        }

        // Valid record omitting family ignores polluted Object.prototype.family = 99
        const validWithoutFamilyRes = await validatePublicWebhookUrl(
          TEST_WEBHOOK_URL,
          {
            lookup: async () => [{ address: '93.184.216.34' }],
          }
        );
        assert.equal(validWithoutFamilyRes.ok, true);

        // options without own lookup ignores polluted Object.prototype.lookup (uses defaultDnsLookupAll)
        defaultDnsCalls = 0;
        dns.promises.lookup = (async () => {
          defaultDnsCalls += 1;
          return [{ address: '127.0.0.1', family: 4 }];
        }) as unknown as typeof dns.promises.lookup;

        const plainEmptyOptsRes = await validatePublicWebhookUrl(
          TEST_WEBHOOK_URL,
          {}
        );
        assert.equal(plainEmptyOptsRes.ok, false);
        if (!plainEmptyOptsRes.ok) {
          assert.equal(plainEmptyOptsRes.reason, 'private_ip');
        }
        assert.equal(defaultDnsCalls, 1);

        const nullProtoEmptyOptsRes = await validatePublicWebhookUrl(
          TEST_WEBHOOK_URL,
          nullProtoRecord({})
        );
        assert.equal(nullProtoEmptyOptsRes.ok, false);
        if (!nullProtoEmptyOptsRes.ok) {
          assert.equal(nullProtoEmptyOptsRes.reason, 'private_ip');
        }
        assert.equal(defaultDnsCalls, 2);

        // options without own timeoutMs ignores polluted Object.prototype.timeoutMs = 100
        const delayedPublicRes = await validatePublicWebhookUrl(
          TEST_WEBHOOK_URL,
          {
            lookup: async () => {
              await new Promise((resolve) => setTimeout(resolve, 180));
              return [{ address: '93.184.216.34', family: 4 }];
            },
          }
        );
        assert.equal(
          delayedPublicRes.ok,
          true,
          'inherited Object.prototype.timeoutMs must not override default DNS timeout'
        );
      }
    );
  } finally {
    dns.promises.lookup = origDnsLookup;
  }

  console.warn('All alert-unsubscribe-webhook guard tests passed!');
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
