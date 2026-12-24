'use strict';

// 云上模式(环境变量 KKG_CLOUD=1,例如在 AWS Fargate 里跑 gen.js):
// - Fargate 不给 Chrome 沙箱要的内核能力,/dev/shm 只有 64 MB,所以加 --no-sandbox 和 --disable-dev-shm-usage。
//   没有沙箱,浏览器只能访问可信站点(IdC 门户、app.kiro.dev)。
// - 失败截图和 out/keys.csv 历史记录不落盘: 任务临时盘上留的值越少越好,截图里可能有页面上的 key。
const CLOUD_ARGS = [
  '--no-sandbox',
  '--disable-dev-shm-usage',
  '--disable-background-networking',
  '--disable-component-update',
  '--no-first-run',
];

const cloudMode = () => process.env.KKG_CLOUD === '1';

function browserArgs(base) {
  return cloudMode() ? [...base, ...CLOUD_ARGS] : [...base];
}

module.exports = { CLOUD_ARGS, cloudMode, browserArgs };
