'use strict';

// node --test test/   (不联网、不起浏览器)
const test = require('node:test');
const assert = require('node:assert');
const { totp, base32Decode, secondsLeft, findSecret } = require('../lib/totp');

// RFC 6238 附录 B 的 SHA1 测试向量: 密钥是 ASCII "12345678901234567890",8 位码
const RFC_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
const RFC_VECTORS = [
  [59, '94287082'],
  [1111111109, '07081804'],
  [1111111111, '14050471'],
  [1234567890, '89005924'],
  [2000000000, '69279037'],
  [20000000000, '65353130'],
];

test('totp: RFC 6238 SHA1 向量(8 位)', () => {
  for (const [t, code] of RFC_VECTORS) assert.strictEqual(totp(RFC_SECRET, t * 1000, 8), code, `T=${t}`);
});

test('totp: 默认 6 位就是 8 位码的后 6 位', () => {
  for (const [t, code] of RFC_VECTORS) assert.strictEqual(totp(RFC_SECRET, t * 1000), code.slice(-6), `T=${t}`);
});

test('totp: 同一 30 秒窗口内码不变,下一窗口变', () => {
  assert.strictEqual(totp(RFC_SECRET, 60000), totp(RFC_SECRET, 89999));
  assert.notStrictEqual(totp(RFC_SECRET, 89999), totp(RFC_SECRET, 90000));
});

test('base32Decode: 忽略大小写、空格和横线;太短就拒绝', () => {
  assert.strictEqual(base32Decode('gezd gnbv-gy3t qojq gezd gnbv gy3t qojq').toString(), '12345678901234567890');
  assert.throws(() => base32Decode('ABCD EFGH'), /太短/);
  assert.throws(() => base32Decode(''), /太短/);
});

test('secondsLeft: 窗口剩余秒数', () => {
  assert.strictEqual(secondsLeft(0), 30);
  assert.strictEqual(secondsLeft(29500), 1);
  assert.strictEqual(secondsLeft(31000), 29);
});

test('findSecret: otpauth 链接、分组显示、连续显示;找不到返回空串', () => {
  const s = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
  assert.strictEqual(findSecret([`otpauth://totp/AWS:u1?secret=${s.toLowerCase()}&issuer=AWS`]), s);
  assert.strictEqual(findSecret(['Secret key', 'JBSW Y3DP EHPK 3PXP JBSW Y3DP EHPK 3PXP', 'Hide secret key']), s);
  assert.strictEqual(findSecret([`Your secret key: ${s}\nAuthenticator code`]), s);
  assert.strictEqual(findSecret(['Set up the authenticator app', 'SHOW SECRET KEY', 'Assign MFA']), '');
  assert.strictEqual(findSecret(['ABCD EFGH']), '');
});
