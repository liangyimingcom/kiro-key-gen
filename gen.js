#!/usr/bin/env node
'use strict';

// 第 3 步: 为 csv 中的每个 IAM Identity Center 用户登录 Kiro 控制台,生成 1 把 API key(浏览器自动化)。
//
// 用法: node gen.js users.csv [--force] [--only u1,u2] [--headed] [--gap 秒] [--name 前缀]
//   云上幂等: --exact-name --name <确定名称> --replace-existing,重试时先删同名旧 key 再建。
//   对 csv 中 apiKey 列为空的每个用户: 登录 app.kiro.dev -> 新建 1 把 API key -> 写回该行 apiKey 列。
//   --force   apiKey 已有值也重新生成(覆盖)
//   --only    只处理指定用户名,逗号分隔
//   --headed  显示浏览器窗口,便于观察排错
//   --gap     账号之间的间隔秒数,默认 15(实际为 1~2 倍随机)
//   --name    key 名称前缀,默认 apikey
//
// csv 首行为表头,必填 username,password;可选 apiKey,totpSecret,startUrl,region。
// startUrl/region 由第 1 步写入;手工准备的 csv 可改用环境变量 IDC_START_URL / IDC_REGION。
// 前提: 用户已有 Kiro 订阅,且 Kiro 控制台已开启 "Enable users to generate API keys"。

const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const { loadCsv } = require('./lib/csv');
const { parseArgs, usage, sleep } = require('./lib/cli');
const { totp } = require('./lib/totp');
const { cloudMode, browserArgs, restrictCloudBrowser } = require('./lib/cloud');

// Kiro 控制台按 Kiro profile 所在区域分站: us-east-1 为 app.kiro.dev,eu-central-1 为 eu-central-1.app.kiro.dev
// 默认按 csv 的 region 列选择,可用环境变量 KIRO_CONSOLE_URL 覆盖(Kiro profile 与 Identity Center 不在同一区域时)
const consoleUrl = (acct) => process.env.KIRO_CONSOLE_URL
  || (acct.region === 'eu-central-1' ? 'https://eu-central-1.app.kiro.dev' : 'https://app.kiro.dev');
const KIRO_HOST = /^https:\/\/([a-z0-9-]+\.)?app\.kiro\.dev(\/|$)/;
const OUT = path.join(__dirname, 'out');
const PROFILES = path.join(__dirname, 'profiles');
const KEY_RE = /ksk_[A-Za-z0-9_\-]{16,}/;

// 页面元素定位,每项按顺序尝试直到命中。页面改版时只需改这里。
const SEL = {
  createBtn: [
    (p) => p.getByRole('button', { name: /^create key$/i }),
    (p) => p.getByRole('button', { name: /create (new )?api key/i }),
    (p) => p.getByRole('button', { name: /^(create|generate)/i }),
  ],
  nameInput: [
    (p) => p.getByPlaceholder(/name for the new key/i),
    (p) => p.getByLabel(/key name/i),
    (p) => p.getByPlaceholder(/name/i),
  ],
  confirmBtn: [(p) => p.getByRole('dialog').getByRole('button', { name: /^(create|generate|save|confirm)/i })],
  closeBtn: [(p) => p.getByRole('button', { name: /^(done|close|ok|got it)$/i })],
  // Kiro 登录页 -> 组织登录
  showAll: [(p) => p.getByRole('button', { name: /show all options/i })],
  yourOrg: [(p) => p.getByRole('button', { name: /your organization/i })],
  startUrl: [(p) => p.getByRole('textbox', { name: /work email or start url/i })],
  regionBtn: [(p) => p.getByRole('button', { name: /show region|select aws region/i })],
  regionInput: [(p) => p.getByRole('textbox', { name: /region/i }), (p) => p.getByPlaceholder(/us-east-1/i)],
  continueBtn: [(p) => p.getByRole('button', { name: /^continue$/i })],
  // Identity Center 登录页
  username: [
    (p) => p.getByRole('textbox', { name: /username/i }),
    (p) => p.locator('input[name="username"], input#username, input[type="email"]'),
  ],
  nextBtn: [(p) => p.getByRole('button', { name: /^(next|continue)$/i })],
  password: [(p) => p.locator('input[type="password"]')],
  signInBtn: [(p) => p.getByRole('button', { name: /^(sign in|log in|continue)$/i })],
  mfaCode: [
    (p) => p.locator('input[name*="mfa" i], input[name*="code" i], input[autocomplete="one-time-code"]'),
    (p) => p.getByRole('textbox', { name: /code/i }),
  ],
  mfaSubmit: [(p) => p.getByRole('button', { name: /^(sign in|continue|submit|verify)$/i })],
  allowBtn: [(p) => p.getByRole('button', { name: /^(allow|allow access|confirm and continue|accept)$/i })],
};



async function find(page, candidates, timeout = 8000) {
  const deadline = Date.now() + timeout;
  do {
    for (const mk of candidates) {
      const loc = mk(page).first();
      if (await loc.isVisible().catch(() => false)) return loc;
    }
    await page.waitForTimeout(250);
  } while (Date.now() < deadline);
  return null;
}

async function clickIf(page, candidates, timeout) {
  const el = await find(page, candidates, timeout);
  if (el) await el.click();
  return !!el;
}

const onConsole = (page) => KIRO_HOST.test(page.url()) && !/\/signin/.test(page.url());

// 每个用户一份浏览器配置目录,登录态可复用,重跑时免登录
async function launch(user, headed) {
  const dir = path.join(PROFILES, user.replace(/[^\w.@-]/g, '_'));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const context = await chromium.launchPersistentContext(dir, {
    chromiumSandbox: true,
    serviceWorkers: 'block',
    headless: !headed,
    channel: process.env.KIRO_BROWSER_CHANNEL || 'chrome', // 默认用本机 Google Chrome
    viewport: null,
    locale: 'en-US',
    args: browserArgs(['--window-size=1280,900']),
  });
  await restrictCloudBrowser(context);
  return context;
}

// Kiro 登录页 -> 填 Start URL -> Identity Center 用户名/密码 -> (MFA) -> 授权 -> 回到控制台
async function login(page, acct) {
  await page.goto(consoleUrl(acct) + '/signin', { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle').catch(() => {});
  if (onConsole(page)) return { mfaVerified: false }; // 已登录，当前调用没有 MFA 证据

  if (!acct.startUrl) throw new Error('缺少 Start URL(csv 的 startUrl 列或环境变量 IDC_START_URL)');
  if (!(await find(page, SEL.startUrl, 3000))) {
    await clickIf(page, SEL.showAll, 3000);
    if (!(await clickIf(page, SEL.yourOrg))) throw new Error('登录页找不到组织登录入口');
  }
  await (await find(page, SEL.startUrl)).fill(acct.startUrl);
  // 区域: 先展开"Show region",再填文本框;旧版页面是下拉选项
  if (acct.region) {
    let box = await find(page, SEL.regionInput, 1000);
    if (!box) {
      const rb = await find(page, SEL.regionBtn, 3000);
      if (rb && await rb.isEnabled().catch(() => false)) await rb.click();
      box = await find(page, SEL.regionInput, 3000);
    }
    if (box) {
      await box.fill(acct.region);
      // 输入后会弹出自动补全列表盖住 Continue,选中匹配项或按 Esc 收起
      const opt = page.getByRole('option', { name: acct.region, exact: true }).first();
      if (await opt.isVisible({ timeout: 1500 }).catch(() => false)) await opt.click();
      else await box.press('Escape');
    } else await page.getByRole('option', { name: new RegExp(acct.region, 'i') }).first().click({ timeout: 3000 }).catch(() => {});
  }
  await clickIf(page, SEL.continueBtn);

  await page.waitForURL((u) => !KIRO_HOST.test(u.toString()), { timeout: 30000 });
  const user = await find(page, SEL.username, 20000);
  if (!user) throw new Error('未找到 Identity Center 用户名输入框');
  await user.fill(acct.username);
  await clickIf(page, SEL.nextBtn, 3000);
  const pwd = await find(page, SEL.password, 20000);
  if (!pwd) throw new Error('未找到密码输入框');
  await pwd.fill(acct.password);
  await clickIf(page, SEL.signInBtn, 5000);

  // 之后可能依次出现 MFA、授权确认,循环处理直到回到控制台
  const deadline = Date.now() + 90000;
  let mfaVerified = false;
  while (Date.now() < deadline) {
    if (onConsole(page)) return { mfaVerified };
    const mfa = await find(page, SEL.mfaCode, 1000);
    if (mfa) {
      if (!acct.totpSecret) throw new Error('登录要求 MFA 验证码,但该用户没有填 totpSecret');
      await mfa.fill(totp(acct.totpSecret));
      await clickIf(page, SEL.mfaSubmit, 3000);
      mfaVerified = true;
      await page.waitForTimeout(2000);
      continue;
    }
    if (await clickIf(page, SEL.allowBtn, 1000)) { await page.waitForTimeout(2000); continue; }
    const err = await page.locator('[role="alert"]').first().innerText({ timeout: 500 }).catch(() => '');
    if (/incorrect|invalid|not recognized|wrong/i.test(err)) throw new Error(`登录被拒: ${err.trim().slice(0, 120)}`);
  }
  throw new Error(`登录 90 秒未完成,停在: ${page.url()}`);
}

async function deleteKeyByLabel(page, label, acct) {
  await page.goto(consoleUrl(acct) + '/settings/api-keys', { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle').catch(() => {});
  if (!onConsole(page)) throw new Error('清理旧 key 时登录失效');
  const rows = page.locator('tr,[role="row"]');
  const n = await rows.count();
  const empty = typeof page.getByText === 'function'
    ? await page.getByText(/no api keys|no keys|you have not created/i).first().isVisible({ timeout: 1500 }).catch(() => false)
    : false;
  if (n === 0 && !empty) throw new Error('无法识别 API keys 页面(subscription_ui_changed)');
  const hits = [];
  for (let i = 0; i < n; i++) {
    const row = rows.nth(i);
    const text = await row.innerText().catch(() => '');
    if (text.split(/\s+/).includes(label)) hits.push(row);
  }
  if (hits.length > 1) throw new Error('发现多个同名 key(subscription_ui_changed)');
  if (hits.length === 0) throw new Error('API keys 页面有行但找不到目标 key(key_cleanup_not_confirmed)');
  const row = hits[0];
  const del = row.getByRole('button', { name: /delete|remove|revoke/i }).first();
  if (!(await del.isVisible().catch(() => false))) throw new Error('旧 key 在页面上,但找不到删除按钮(subscription_ui_changed)');
  await del.click();
  const confirm = page.getByRole('dialog').getByRole('button', { name: /delete|remove|revoke|confirm/i }).first();
  if (!(await confirm.isVisible({ timeout: 5000 }).catch(() => false))) throw new Error('旧 key 删除确认框已变化(subscription_ui_changed)');
  await confirm.click();
  await row.waitFor({ state: 'detached', timeout: 15000 });
  if (typeof page.reload === 'function') {
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForLoadState('networkidle').catch(() => {});
    const after = page.locator('tr,[role="row"]');
    const afterCount = await after.count();
    const emptyAfter = typeof page.getByText === 'function'
      ? await page.getByText(/no api keys|no keys|you have not created/i).first().isVisible({ timeout: 1500 }).catch(() => false)
      : false;
    if (afterCount === 0 && !emptyAfter) throw new Error('删除后 API keys 页面未确认渲染(key_cleanup_not_confirmed)');
    for (let i = 0; i < afterCount; i++) {
      const text = await after.nth(i).innerText().catch(() => '');
      if (text.split(/\s+/).includes(label)) throw new Error('删除后 key 仍在页面上(key_cleanup_not_confirmed)');
    }
  }
  return true;
}

async function createKey(page, label, acct) {
  await page.goto(consoleUrl(acct) + '/settings/api-keys', { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle').catch(() => {});
  if (!onConsole(page)) throw new Error(`登录后仍被重定向到登录页,停在: ${page.url().split('?')[0]}`);

  const btn = await find(page, SEL.createBtn, 15000);
  if (!btn && /no profiles available/i.test(await page.locator('body').innerText().catch(() => '')))
    throw new Error('该用户没有 Kiro 订阅(No profiles available),请先在 Kiro 控制台为其分配订阅');
  if (!btn) throw new Error('找不到创建按钮(请确认 Kiro 控制台已开启 "Enable users to generate API keys")');
  // 两种页面形态: 名称框与按钮同在页面上(名称为空时按钮禁用),或先点按钮再弹对话框
  let input = await find(page, SEL.nameInput, 3000);
  // 记录创建接口的报错(如 API key limit exceeded),失败时直接给出服务端原因
  let apiError = null;
  page.on('response', async (r) => {
    if (r.status() >= 400 && /CreateApiKey/.test(r.request().headers()['x-amz-target'] || '')) {
      const body = await r.json().catch(() => ({}));
      apiError = `${(body.__type || '').split('#').pop()} ${body.message || r.status()}`.trim();
    }
  });
  if (input) {
    await input.fill(label);
    await btn.click({ timeout: 10000 }); // click 会等到按钮从禁用变为可用
  } else {
    await btn.click();
    input = await find(page, SEL.nameInput);
    if (input) await input.fill(label);
    if (!(await clickIf(page, SEL.confirmBtn))) throw new Error('找不到创建对话框的确认按钮');
  }

  // 在页面文本和输入框里找 ksk_ 值
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (apiError) throw new Error(`创建 key 被拒: ${apiError}${/limit/i.test(apiError) ? '(该用户 key 数已达上限,请先在控制台删除旧 key)' : ''}`);
    const key = await page.evaluate((re) => {
      const texts = [...document.querySelectorAll('input,textarea')].map((e) => e.value || '');
      texts.push(document.body.innerText || '');
      for (const s of texts) { const m = s.match(new RegExp(re)); if (m) return m[0]; }
      return null;
    }, KEY_RE.source);
    if (key) { await clickIf(page, SEL.closeBtn, 3000).catch(() => {}); return key; }
    await page.waitForTimeout(300);
  }
  throw new Error('创建后未读到 ksk_ 值,可加 --headed 观察页面');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const file = opts._[0];
  if (!file) usage(__filename);
  const { rows, set } = loadCsv(file, ['username', 'password']);
  for (const r of rows) {
    if (!r.username) throw new Error(`第 ${r.line + 1} 行缺少 username`);
    r.startUrl ||= process.env.IDC_START_URL || '';
    r.region ||= process.env.IDC_REGION || '';
  }
  const only = opts.only ? new Set(String(opts.only).split(',')) : null;
  const gapMs = Number(opts.gap ?? 15) * 1000;
  const summary = { ok: [], skipped: [], failed: [] };
  fs.mkdirSync(OUT, { recursive: true, mode: 0o700 });

  const todo = rows.filter((r) => !only || only.has(r.username));
  for (const [i, acct] of todo.entries()) {
    if (acct.apiKey && !opts.force) { summary.skipped.push(acct.username); continue; }
    if (!acct.password) { summary.failed.push({ username: acct.username, error: '没有密码' }); continue; }
    const ctx = await launch(acct.username, !!opts.headed);
    const page = ctx.pages()[0] || await ctx.newPage();
    try {
      await login(page, acct);
      const label = opts['exact-name'] ? String(opts.name || '') : `${opts.name || 'apikey'}-${acct.username}-${new Date().toISOString().slice(0, 10)}`;
      if (!label || !/^[A-Za-z0-9._:-]{1,120}$/.test(label)) throw new Error('key 名称不合法');
      // 云上幂等: 上次页面已建 key、但 Secrets Manager 写失败时,值无法再次读取。
      // 重试先按同一确定名称删掉旧 key,再创建,不会不断消耗每人 10 把的额度。
      if (cloudMode() && opts['replace-existing']) await deleteKeyByLabel(page, label, acct);
      const apiKey = await createKey(page, label, acct);
      set(acct, 'apiKey', apiKey);
      set(acct, 'keyLabel', label);
      // 追加一份历史记录,--force 覆盖 csv 时旧 key 仍可在这里找到(云上模式不写: 旧 key 在调用方自己的存储里)
      if (!cloudMode()) {
        const hist = path.join(OUT, 'keys.csv');
        if (!fs.existsSync(hist)) fs.writeFileSync(hist, 'username,label,apiKey,createdAt\n', { mode: 0o600 });
        fs.appendFileSync(hist, `${acct.username},${label},${apiKey},${new Date().toISOString()}\n`);
      }
      console.log(`[${acct.username}] 成功  ${label}  ...${apiKey.slice(-4)}`);
      summary.ok.push(acct.username);
    } catch (e) {
      let shot = '';
      if (!cloudMode()) {
        const file = path.join(OUT, `error-${acct.username}-${Date.now()}.png`);
        await page.screenshot({ path: file, fullPage: true }).catch(() => {});
        shot = `  截图: ${file}`;
      }
      console.error(`[${acct.username}] 失败: ${e.message}${shot}`);
      summary.failed.push({ username: acct.username, error: e.message });
    } finally {
      await ctx.close().catch(() => {});
    }
    if (gapMs > 0 && i < todo.length - 1) await sleep(gapMs + Math.random() * gapMs);
  }
  console.log('\n汇总:', JSON.stringify(summary, null, 2));
  process.exitCode = summary.failed.length ? 1 : 0;
}

if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });

module.exports = { login, createKey, deleteKeyByLabel, launch, consoleUrl };
