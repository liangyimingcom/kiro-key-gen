'use strict';

// 云上模式(环境变量 KKG_CLOUD=1,例如在 AWS Fargate 里跑 gen.js):
// - 以非 root pwuser 运行 Chromium,保留 Chromium sandbox; /dev/shm 只有 64 MB,所以只加 --disable-dev-shm-usage。
//   浏览器请求另由显式域名 allowlist 拦截。
// - 失败截图和 out/keys.csv 历史记录不落盘: 任务临时盘上留的值越少越好,截图里可能有页面上的 key。
const CLOUD_ARGS = [
  '--disable-dev-shm-usage',
  '--disable-background-networking',
  '--disable-component-update',
  '--no-first-run',
];

const cloudMode = () => process.env.KKG_CLOUD === '1';

function browserArgs(base) {
  return cloudMode() ? [...base, ...CLOUD_ARGS] : [...base];
}

function allowedUrl(raw, allowed, websocket = false) {
  const u = new URL(raw);
  const loopback = ['127.0.0.1', 'localhost', '::1'].includes(u.hostname);
  if (!websocket && u.protocol === 'about:') return true;
  if (loopback && (u.protocol === 'http:' || u.protocol === 'https:' || u.protocol === 'ws:' || u.protocol === 'wss:')) return true;
  return (websocket ? u.protocol === 'wss:' : u.protocol === 'https:') && allowed.includes(u.hostname.toLowerCase());
}

async function restrictCloudBrowser(context) {
  if (!cloudMode()) return;
  const allowed = String(process.env.BROWSER_ALLOWED_HOSTS || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
  if (!allowed.length || allowed.some((h) => h.includes('*') || !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(h))) {
    throw new Error('BROWSER_ALLOWED_HOSTS must contain exact hostnames in cloud mode');
  }
  await context.route('**/*', async (route) => allowedUrl(route.request().url(), allowed)
    ? route.continue() : route.abort('blockedbyclient'));
  await context.routeWebSocket((url) => !allowedUrl(url.toString(), allowed, true), (ws) => ws.close({ code: 1008, reason: 'blockedbyclient' }));
}

module.exports = { CLOUD_ARGS, cloudMode, browserArgs, restrictCloudBrowser };
