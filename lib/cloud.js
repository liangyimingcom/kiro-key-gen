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

async function restrictCloudBrowser(context) {
  if (!cloudMode()) return;
  const allowed = String(process.env.BROWSER_ALLOWED_HOSTS || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
  if (!allowed.length) throw new Error('BROWSER_ALLOWED_HOSTS is required in cloud mode');
  await context.route('**/*', async (route) => {
    const u = new URL(route.request().url());
    const loopback = (u.protocol === 'http:' || u.protocol === 'https:') && ['127.0.0.1', 'localhost', '::1'].includes(u.hostname);
    const ok = u.protocol === 'about:' || loopback || (u.protocol === 'https:' && allowed.some((h) => u.hostname === h
      || (h.startsWith('*.') && u.hostname.endsWith(h.slice(1)))));
    return ok ? route.continue() : route.abort('blockedbyclient');
  });
}

module.exports = { CLOUD_ARGS, cloudMode, browserArgs, restrictCloudBrowser };
