'use strict';

// TOTP(RFC 6238): HMAC-SHA1、默认 6 位、30 秒一步。密钥是 base32,大小写、空格和分隔符都忽略。
const crypto = require('node:crypto');

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Decode(secret) {
  const clean = String(secret).toUpperCase().replace(/[^A-Z2-7]/g, '');
  const bits = [...clean].map((c) => B32.indexOf(c).toString(2).padStart(5, '0')).join('');
  const bytes = bits.match(/.{8}/g) || [];
  if (bytes.length < 10) throw new Error('TOTP 密钥太短(至少 16 个 base32 字符)');
  return Buffer.from(bytes.map((b) => parseInt(b, 2)));
}

function totp(secretB32, now = Date.now(), digits = 6) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(now / 30000)));
  const h = crypto.createHmac('sha1', base32Decode(secretB32)).update(counter).digest();
  const o = h[h.length - 1] & 0xf;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 10 ** digits).padStart(digits, '0');
}

// 当前 30 秒窗口还剩几秒;快到头时先等一下再算码,免得提交时已过期
const secondsLeft = (now = Date.now()) => 30 - Math.floor(now / 1000) % 30;

// 从页面文字里找种子: 先找 otpauth:// 链接里的 secret=,再找 16 位以上的大写 base32 串(可按 4 位分组带空格)。
// shortcut: 只认大写显示的种子; 门户若改成小写显示,这里要放宽。
const RUN = /(?<![A-Za-z0-9])(?:[A-Z2-7]{16,}|(?:[A-Z2-7]{4} ){3,}[A-Z2-7]{1,4})(?![A-Za-z0-9])/;

function findSecret(texts) {
  for (const t of texts) {
    const m = String(t).match(/otpauth:\/\/totp\/[^\s"'<>]*[?&]secret=([A-Za-z2-7]+)/i);
    if (m) return m[1].toUpperCase();
  }
  for (const t of texts) {
    const m = String(t).match(RUN);
    const s = m ? m[0].replace(/ /g, '') : '';
    if (s.length >= 16) return s;
  }
  return '';
}

module.exports = { totp, base32Decode, secondsLeft, findSecret };
