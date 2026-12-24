#!/usr/bin/env node
'use strict';

// 第 1 步: 批量创建 IAM Identity Center 用户,并为每个用户设置好密码,写回 csv。
//
// 用法: node create-users.js users.csv [--headed] [--gap 秒]
//   对 csv 中 password 列为空的每个用户:
//     1. 调用 identitystore CreateUser 创建用户(已存在则复用)
//     2. 以管理员身份打开 Identity Center 控制台,对该用户"重置密码 -> 生成一次性密码"
//     3. 用一次性密码首次登录 AWS access portal,设置一个随机强密码;
//        门户要求注册 MFA 设备时,自动注册验证器应用(TOTP),密钥写进该行 totpSecret 列
//     4. 把密码写回该行 password 列,并补上 startUrl、region 两列
//   下一步: node add-to-group.js users.csv --group 组名
//   --headed  显示浏览器窗口,便于观察排错
//   --gap     用户之间的间隔秒数,默认 3
//
// users.csv 首行为表头,必填 username;可选 email,givenName,familyName,displayName,password,totpSecret。
// 已注册过 TOTP 的用户重跑时,门户会要验证码,用该行 totpSecret 计算。
// email 不填时用 <username>@example.invalid 占位(不会真正发信)。
// 管理员凭证走 AWS CLI 默认凭证链(AWS_PROFILE 等),区域用 AWS_REGION,
// 需要 sso:ListInstances、identitystore:*User*、以及控制台重置密码所需权限。

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { chromium } = require('playwright');
const { loadCsv } = require('./lib/csv');
const { aws, REGION, identityCenter, lookupId } = require('./lib/aws-cli');
const { parseArgs, usage, sleep } = require('./lib/cli');
const { totp, secondsLeft, findSecret } = require('./lib/totp');
const { cloudMode, browserArgs, restrictCloudBrowser } = require('./lib/cloud');

const OUT = path.join(__dirname, 'out');

// 控制台按钮文字随账号语言变化,这里覆盖英文/简繁中文/日文/韩文
const TXT = {
  resetPassword: /^(reset password|重置密码|重設密碼|パスワードをリセット|암호 재설정)$/i,
  showPassword: /^(show password|显示密码|顯示密碼|パスワードを表示|암호 표시)$/i,
  close: /^(close|关闭|關閉|閉じる|닫기)$/i,
  otpCopy: /one-time password|一次性密码|一次性密碼|ワンタイムパスワード|일회용 암호/i,
};



// 至少各含一个大写、小写、数字、符号,满足 Identity Center 默认密码策略;不含逗号便于写 csv
function randomPassword(len = 20) {
  const sets = ['ABCDEFGHJKLMNPQRSTUVWXYZ', 'abcdefghijkmnopqrstuvwxyz', '23456789', '!@#%^*-_=+'];
  const all = sets.join('');
  const chars = sets.map((s) => s[crypto.randomInt(s.length)]);
  while (chars.length < len) chars.push(all[crypto.randomInt(all.length)]);
  for (let i = chars.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [chars[i], chars[j]] = [chars[j], chars[i]]; }
  return chars.join('');
}

function ensureUser(storeId, row) {
  const existing = lookupId(storeId, 'user', 'userName', row.username);
  if (existing) return existing;
  const given = row.givenName || row.username;
  const family = row.familyName || row.username;
  return aws('identitystore', 'create-user', '--identity-store-id', storeId,
    '--user-name', row.username,
    '--display-name', row.displayName || `${given} ${family}`,
    '--name', JSON.stringify({ GivenName: given, FamilyName: family }),
    '--emails', JSON.stringify([{ Value: row.email || `${row.username}@example.invalid`, Type: 'work', Primary: true }])).UserId;
}

// 用当前 CLI 凭证换一个控制台登录链接(联合登录),免去手工登录和 MFA
async function consoleSigninUrl(dest, credentials) {
  let c = credentials || JSON.parse(execFileSync('aws', ['configure', 'export-credentials', '--format', 'process'], { encoding: 'utf8' }));
  if (!c.SessionToken) { // IAM 用户长期密钥: 先换成联合令牌
    const policy = JSON.stringify({ Version: '2012-10-17', Statement: [{ Effect: 'Allow', Action: ['sso:*', 'sso-directory:*', 'identitystore:*'], Resource: '*' }] });
    const t = aws('sts', 'get-federation-token', '--name', 'create-users', '--policy', policy, '--duration-seconds', '3600').Credentials;
    c = { AccessKeyId: t.AccessKeyId, SecretAccessKey: t.SecretAccessKey, SessionToken: t.SessionToken };
  }
  const session = JSON.stringify({ sessionId: c.AccessKeyId, sessionKey: c.SecretAccessKey, sessionToken: c.SessionToken });
  const r = await fetch('https://signin.aws.amazon.com/federation?Action=getSigninToken&Session=' + encodeURIComponent(session));
  if (!r.ok) throw new Error(`获取控制台登录令牌失败 HTTP ${r.status}`);
  const { SigninToken } = await r.json();
  return `https://signin.aws.amazon.com/federation?Action=login&Issuer=create-users&Destination=${encodeURIComponent(dest)}&SigninToken=${SigninToken}`;
}

// 控制台: 用户详情页 -> 重置密码 -> 生成一次性密码 -> 读出密码
async function generateOtp(page, consoleHome, instanceShortId, userId) {
  await page.goto(`${consoleHome}#/instances/${instanceShortId}/users/userDetails/userId=${userId}&directoryId=&realm=`);
  const resetBtn = page.getByRole('button', { name: TXT.resetPassword }).first();
  await resetBtn.waitFor({ timeout: 30000 });
  await resetBtn.click();
  const dlg = page.getByRole('dialog').filter({ has: page.locator('input[type=radio][value=OTP]') });
  await dlg.locator('input[type=radio][value=OTP]').check({ force: true });
  await dlg.getByRole('button', { name: TXT.resetPassword }).click();

  // 结果对话框里密码默认被遮住,打开"显示密码"后从复制按钮旁读取
  const result = page.getByRole('dialog').filter({ has: page.getByRole('button', { name: TXT.otpCopy }) });
  await result.getByText(TXT.showPassword).click({ timeout: 30000 });
  await page.waitForTimeout(500);
  const otp = await result.evaluate((el, src) => {
    const re = new RegExp(src, 'i');
    const btn = [...el.querySelectorAll('button[aria-label]')].find((b) => re.test(b.getAttribute('aria-label')));
    if (!btn) return '';
    const box = btn.closest('span')?.parentElement?.parentElement || btn.parentElement;
    return [...box.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join('').trim();
  }, TXT.otpCopy.source);
  if (!otp || /^\*+$/.test(otp)) throw new Error('没能从控制台读到一次性密码');
  await result.getByRole('button', { name: TXT.close }).click().catch(() => {});
  return otp;
}

// 门户 MFA 页的文字和元素(按 AWS 文档 "Registering your device for MFA" 的界面文字写,未在真实页面验证)
const MFA = {
  registerPage: /register (an )?mfa device|choose (your )?mfa device type/i,
  authApp: /authenticator app/i,
  setupPage: /set up (the |your )?authenticator app|show secret key|assign mfa/i,
  showSecret: /show secret key/i,
  registered: /(device|authenticator app) (is |was )?(successfully )?registered|friendly name/i,
  codePrompt: /(mfa|authenticator|verification) code/i,
  email: /email/i,
};
const CODE_INPUT = [
  (p) => p.getByLabel(/authenticator code|mfa code|verification code/i),
  (p) => p.locator('input[autocomplete="one-time-code"], input[name*="code" i], input[name*="mfa" i]'),
  (p) => p.getByRole('textbox', { name: /code/i }),
];

async function firstVisible(page, candidates, timeout) {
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

async function clickFirst(page, candidates, timeout, what) {
  const el = await firstVisible(page, candidates, timeout);
  if (!el) throw new Error(`注册 MFA: 找不到${what}`);
  await el.click();
}

// 点了按钮之后,等这一页的文字消失(最多 15 秒),免得下一轮把同一页再处理一遍
const waitGone = (page, re) => page.waitForFunction(([src, flags]) => !new RegExp(src, flags).test(document.body.innerText),
  [re.source, re.flags], { timeout: 15000 }).catch(() => {});

// 处理门户的一页 MFA,返回 true 表示处理了一页,false 表示不是 MFA 页。
//   注册页: 选"验证器应用" -> 显示密钥 -> mfa.onSecret(密钥) -> 算码 -> Assign MFA。
//          密钥在提交前就交给 onSecret 存起来,提交后哪一步失败,重跑时都能答验证码页。
//   验证码页(已注册过): 用 mfa.knownSecret 算码提交。
async function handleMfa(page, body, mfa) {
  if (MFA.setupPage.test(body)) {
    const show = await firstVisible(page, [
      (p) => p.getByRole('button', { name: MFA.showSecret }),
      (p) => p.getByRole('link', { name: MFA.showSecret }),
      (p) => p.getByText(MFA.showSecret),
    ], 5000);
    if (show) await show.click();
    mfa.shown = true; // 页面上有密钥(或二维码),出错时不截图
    await page.waitForTimeout(500);
    // 逐个元素取文字: 整页 innerText 会把相邻的行内元素连成一串,密钥两头会粘上别的字
    const texts = await page.evaluate(() => [
      ...[...document.querySelectorAll('[href^="otpauth:"],[value^="otpauth:"],[data-otpauth]')]
        .map((e) => e.getAttribute('href') || e.getAttribute('value') || e.getAttribute('data-otpauth') || ''),
      ...[...document.querySelectorAll('input,textarea')].map((e) => e.value || ''),
      ...[...document.querySelectorAll('body *')].filter((e) => !e.children.length).map((e) => e.textContent || ''),
    ]);
    const secret = findSecret(texts);
    if (!secret) throw new Error('注册 MFA: 页面上找不到验证器密钥');
    mfa.onSecret(secret);
    if (secondsLeft() < 5) await page.waitForTimeout(secondsLeft() * 1000 + 500); // 窗口快到头,等下一个
    const code = await firstVisible(page, CODE_INPUT, 10000);
    if (!code) throw new Error('注册 MFA: 找不到验证码输入框');
    await code.fill(totp(secret));
    await clickFirst(page, [(p) => p.getByRole('button', { name: /^(assign mfa|register mfa( device)?|continue|next|submit|verify)$/i })], 5000, ' Assign MFA 按钮');
    await waitGone(page, MFA.setupPage);
    return true;
  }
  if (MFA.registerPage.test(body)) {
    const app = await firstVisible(page, [
      (p) => p.getByRole('radio', { name: MFA.authApp }),
      (p) => p.getByLabel(MFA.authApp),
      (p) => p.getByText(MFA.authApp),
    ], 5000);
    if (!app) throw new Error('注册 MFA: 没有"验证器应用"选项(IdC 可能只允许安全密钥)');
    await app.check({ force: true }).catch(() => app.click());
    await clickFirst(page, [(p) => p.getByRole('button', { name: /^(next|continue)$/i })], 5000, ' Next 按钮');
    await waitGone(page, MFA.registerPage);
    return true;
  }
  if (MFA.registered.test(body)) {
    const done = await firstVisible(page, [(p) => p.getByRole('button', { name: /^(done|continue|skip|save|close)$/i })], 2000);
    if (done) { await done.click(); await waitGone(page, MFA.registered); return true; }
    return false;
  }
  if (MFA.codePrompt.test(body)) {
    const code = await firstVisible(page, CODE_INPUT, 1000);
    if (!code) return false;
    if (!mfa.knownSecret) {
      if (MFA.email.test(body)) throw new Error('登录要求邮件验证码(IdC 的 MFA 设为"邮件验证码"),本工具不支持');
      throw new Error('登录要求 MFA 验证码,但该用户没有 totpSecret');
    }
    await code.fill(totp(mfa.knownSecret));
    await clickFirst(page, [(p) => p.getByRole('button', { name: /^(sign in|continue|submit|verify|next)$/i })], 3000, '验证码页的提交按钮');
    await waitGone(page, MFA.codePrompt);
    return true;
  }
  return false;
}

// 门户: 用户名 -> 一次性密码 -> 设置新密码 -> (注册 MFA) -> 回到门户首页
async function firstLogin(browser, portalUrl, username, otp, newPassword, mfa) {
  const ctx = await browser.newContext({ locale: 'en-US', serviceWorkers: 'block' });
  await restrictCloudBrowser(ctx);
  const page = await ctx.newPage();
  try {
    await page.goto(portalUrl);
    const user = page.locator('input[name="username"], input#username, input[type="email"], input[type="text"]').first();
    await user.waitFor({ timeout: 30000 });
    await user.fill(username);
    await page.getByRole('button', { name: /^(next|continue)$/i }).first().click();
    const pwd = page.locator('input[type="password"]').first();
    await pwd.waitFor({ timeout: 30000 });
    await pwd.fill(otp);
    await page.getByRole('button', { name: /^(sign in|next|continue)$/i }).first().click();

    // 通常接着是"设置新密码"页; 门户若先要 MFA,先处理 MFA
    const setBtn = page.getByRole('button', { name: /set new password/i });
    for (const until = Date.now() + 60000; !(await setBtn.isVisible().catch(() => false));) {
      if (Date.now() > until) throw new Error('一次性密码登录后没出现"设置新密码"页');
      const body = await page.locator('body').innerText().catch(() => '');
      if (!(await handleMfa(page, body, mfa))) await page.waitForTimeout(500);
    }
    // 新密码页刚出现时会重新渲染,稍等并逐个确认填进去了
    await page.waitForTimeout(1500);
    for (const label of [/^new password$/i, /^confirm new password$/i]) {
      const box = page.getByLabel(label).first();
      await box.fill(newPassword);
      if ((await box.inputValue()) !== newPassword) throw new Error('新密码没有填入输入框');
    }
    await page.getByRole('button', { name: /set new password/i }).click();

    // 成功后回到 .../start/#/ ;门户要求注册 MFA 设备时,自动注册验证器应用
    const deadline = Date.now() + 120000;
    while (Date.now() < deadline) {
      if (/\/start\/#\/?$/.test(page.url())) return;
      const body = await page.locator('body').innerText().catch(() => '');
      if (/invalid password|doesn't meet|does not meet/i.test(body)) throw new Error('新密码被拒绝(不符合密码策略)');
      if (!(await handleMfa(page, body, mfa))) await page.waitForTimeout(1000);
    }
    throw new Error(`设置新密码后未回到门户首页,停在: ${page.url().split(/[?#]/)[0]}`);
  } catch (e) {
    fs.mkdirSync(OUT, { recursive: true, mode: 0o700 });
    // 注册 MFA 的页面上有密钥和二维码,不截图
    if (!mfa.shown && !cloudMode()) await page.screenshot({ path: path.join(OUT, `error-portal-${username}-${Date.now()}.png`), fullPage: true }).catch(() => {});
    throw e;
  } finally {
    await ctx.close().catch(() => {});
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const file = opts._[0];
  if (!file) usage(__filename);
  const { rows, set } = loadCsv(file, ['username']);
  const todo = rows.filter((r) => r.username && !r.password);

  const { storeId, instanceShortId, portalUrl } = identityCenter();
  const consoleHome = `https://${REGION}.console.aws.amazon.com/singlesignon/home?region=${REGION}`;
  console.log(`Identity Center: ${storeId}(${REGION}),门户 ${portalUrl},待处理 ${todo.length} 个用户`);
  // 把门户地址和区域写进每一行,第 3 步 gen.js 直接读这两列,不用再设环境变量
  for (const r of rows) {
    if (!r.username) continue;
    if (!r.startUrl) set(r, 'startUrl', portalUrl);
    if (!r.region) set(r, 'region', REGION);
  }
  const next = () => console.log(`\n下一步: node add-to-group.js ${file} --group <组名>`);
  if (!todo.length) return next();

  const browser = await chromium.launch({ headless: !opts.headed, channel: process.env.KIRO_BROWSER_CHANNEL || 'chrome',
    chromiumSandbox: true, args: browserArgs([]) });
  const adminContext = await browser.newContext({ locale: 'en-US', viewport: { width: 1400, height: 900 }, serviceWorkers: 'block' });
  await restrictCloudBrowser(adminContext);
  const admin = await adminContext.newPage();
  await admin.goto(await consoleSigninUrl(consoleHome));
  await admin.waitForLoadState('networkidle').catch(() => {});

  const gapMs = Number(opts.gap ?? 3) * 1000;
  const summary = { ok: [], failed: [] };
  for (const row of todo) {
    try {
      const userId = ensureUser(storeId, row);
      const otp = await generateOtp(admin, consoleHome, instanceShortId, userId);
      const password = randomPassword();
      const mfa = { knownSecret: row.totpSecret };
      mfa.onSecret = (s) => { set(row, 'totpSecret', s); mfa.knownSecret = s; };
      await firstLogin(browser, portalUrl, row.username, otp, password, mfa);
      set(row, 'password', password);
      console.log(`[${row.username}] 成功`);
      summary.ok.push(row.username);
    } catch (e) {
      fs.mkdirSync(OUT, { recursive: true, mode: 0o700 });
      if (!cloudMode()) await admin.screenshot({ path: path.join(OUT, `error-console-${row.username}-${Date.now()}.png`) }).catch(() => {});
      console.error(`[${row.username}] 失败: ${e.message}`);
      summary.failed.push({ username: row.username, error: e.message });
    }
    await sleep(gapMs);
  }
  await browser.close();
  console.log('\n汇总:', JSON.stringify(summary, null, 2));
  process.exitCode = summary.failed.length ? 1 : 0;
  if (summary.ok.length) next();
}

module.exports = { firstLogin, consoleSigninUrl, generateOtp, randomPassword }; // 云上 A 方案和 test/ 用

if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });
