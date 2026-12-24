'use strict';

// 云上模式的浏览器参数(不起浏览器)
const test = require('node:test');
const assert = require('node:assert');
const { CLOUD_ARGS, cloudMode, browserArgs } = require('../lib/cloud');
const { login } = require('../gen');

test('browserArgs: 只有 KKG_CLOUD=1 才加云上参数,不改传入的数组', () => {
  const saved = process.env.KKG_CLOUD;
  try {
    const base = ['--window-size=1280,900'];
    delete process.env.KKG_CLOUD;
    assert.strictEqual(cloudMode(), false);
    assert.deepStrictEqual(browserArgs(base), base);
    process.env.KKG_CLOUD = '0';
    assert.deepStrictEqual(browserArgs(base), base);
    process.env.KKG_CLOUD = '1';
    assert.strictEqual(cloudMode(), true);
    const args = browserArgs(base);
    assert.deepStrictEqual(args, [...base, ...CLOUD_ARGS]);
    assert.ok(args.includes('--disable-dev-shm-usage'));
    assert.ok(!args.includes('--no-sandbox'), 'cloud mode must keep the Chromium sandbox enabled');
    assert.deepStrictEqual(base, ['--window-size=1280,900']);
  } finally {
    if (saved === undefined) delete process.env.KKG_CLOUD; else process.env.KKG_CLOUD = saved;
  }
});

test('login: 已有会话不算本次完成 MFA', async () => {
  const page = { goto: async () => {}, waitForLoadState: async () => {}, url: () => 'https://app.kiro.dev/' };
  assert.deepStrictEqual(await login(page, {}), { mfaVerified: false });
});
