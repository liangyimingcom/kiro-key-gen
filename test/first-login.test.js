'use strict';

// 用一个假门户页面跑 create-users.js 的首次登录(含自动注册 TOTP)。只验证脚本自己的流程,
// 假页面的文字照 AWS 文档写,不代表真实门户的页面结构。
// 需要 Playwright 自带的 Chromium,在 mcr.microsoft.com/playwright:v1.48.0-noble 里跑,没有就跳过。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const { chromium } = require('playwright');
const { firstLogin } = require('../create-users');
const { totp } = require('../lib/totp');

const SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';

// 页面上每个提交都同步 POST 到 /log,测试据此检查脚本填了什么
const PAGE = `<!doctype html><html><body><div id="app"></div><script>
const order = location.pathname.split('/')[2];          // /s/<order>/start/
const SECRET = '${SECRET.match(/.{4}/g).join(' ')}';
let shown = false;
function rec(x) { const r = new XMLHttpRequest(); r.open('POST', '/log', false); r.send(JSON.stringify(x)); }
const S = {
  user: () => '<label for="username">Username</label><input id="username" type="text"><button onclick="go(\\'pass\\')">Next</button>',
  pass: () => '<label for="p">Password</label><input id="p" type="password">'
    + '<button onclick="rec([\\'otp\\', p.value]); go(order === \\'mfa-first\\' ? \\'reg\\' : \\'newpw\\')">Sign in</button>',
  newpw: () => '<label for="np">New password</label><input id="np" type="password"><label for="cp">Confirm new password</label><input id="cp" type="password">'
    + '<button onclick="rec([\\'newpw\\', np.value, cp.value]); go(order === \\'mfa-first\\' ? \\'home\\' : (order === \\'known\\' ? \\'code\\' : \\'reg\\'))">Set new password</button>',
  reg: () => '<h1>Register MFA device</h1><input type="radio" name="t" id="a"><label for="a">Authenticator app</label>'
    + '<input type="radio" name="t" id="k"><label for="k">Security key</label><button onclick="if (a.checked) go(\\'setup\\')">Next</button>',
  setup: () => '<h1>Set up the authenticator app</h1><button onclick="shown = true; go(\\'setup\\')">' + (shown ? 'Hide' : 'Show') + ' secret key</button>'
    + (shown ? '<code>' + SECRET + '</code>' : '') + '<label for="c">Authenticator code</label><input id="c">'
    + '<button onclick="rec([\\'assign\\', c.value, Date.now()]); go(\\'done\\')">Assign MFA</button>',
  done: () => '<p>Authenticator app registered</p><label for="n">Device name</label><input id="n">'
    + '<button onclick="go(order === \\'mfa-first\\' ? \\'newpw\\' : \\'home\\')">Done</button>',
  code: () => '<h1>Multi-factor authentication</h1><label for="m">MFA code</label><input id="m">'
    + '<button onclick="rec([\\'code\\', m.value, Date.now()]); go(\\'home\\')">Sign in</button>',
};
function go(s) { if (s === 'home') { location.hash = '#/'; app.innerHTML = 'Your applications'; } else app.innerHTML = S[s](); }
go('user');
</script></body></html>`;

const haveBrowser = fs.existsSync(chromium.executablePath());
const skip = haveBrowser ? false : '没有 Playwright 自带的 Chromium(在 playwright 镜像里跑)';

// 提交时刻的码,或者前一个窗口的码(算码和提交之间可能跨窗口)
const codeOk = (secret, code, at) => [at, at - 30000].some((t) => totp(secret, t) === code);

async function run(order, knownSecret) {
  const log = [];
  const server = http.createServer((req, res) => {
    if (req.method === 'POST') { let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => { log.push(JSON.parse(b)); res.end(); }); return; }
    res.setHeader('content-type', 'text/html'); res.end(PAGE);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const browser = await chromium.launch();
  const saved = [];
  const mfa = { knownSecret, onSecret: (s) => saved.push(s) };
  try {
    await firstLogin(browser, `http://127.0.0.1:${server.address().port}/s/${order}/start/`, 'u1', 'otp-1', 'NewPass-1!', mfa);
    return { saved, log, mfa };
  } finally {
    await browser.close();
    server.close();
  }
}

test('先设新密码、再注册 TOTP: 种子交给 onSecret,提交的码正确', { skip }, async () => {
  const { saved, log, mfa } = await run('pw-first', '');
  assert.deepStrictEqual(saved, [SECRET]);
  assert.deepStrictEqual(log.find((x) => x[0] === 'otp'), ['otp', 'otp-1']);
  assert.deepStrictEqual(log.find((x) => x[0] === 'newpw'), ['newpw', 'NewPass-1!', 'NewPass-1!']);
  const [, code, at] = log.find((x) => x[0] === 'assign');
  assert.ok(codeOk(SECRET, code, at), '提交的码不对');
  assert.strictEqual(log.filter((x) => x[0] === 'assign').length, 1, '注册只提交一次');
  assert.strictEqual(mfa.shown, true);
});

test('先注册 TOTP、再设新密码: 也能走完', { skip }, async () => {
  const { saved, log } = await run('mfa-first', '');
  assert.deepStrictEqual(saved, [SECRET]);
  assert.ok(log.some((x) => x[0] === 'newpw'));
});

test('已注册过: 用 knownSecret 答验证码页,不再注册', { skip }, async () => {
  const { saved, log } = await run('known', SECRET);
  assert.deepStrictEqual(saved, []);
  const [, code, at] = log.find((x) => x[0] === 'code');
  assert.ok(codeOk(SECRET, code, at), '提交的码不对');
});

test('已注册过但没有种子: 报错说明原因', { skip }, async () => {
  await assert.rejects(run('known', ''), /没有 totpSecret/);
});
