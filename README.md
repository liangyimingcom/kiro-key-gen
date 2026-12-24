# kiro-key-gen

批量创建 IAM Identity Center 用户、加入组,并为每个用户生成 Kiro API key。

分三步,由人工依次执行,三步共用同一个 csv,每步跑完会打印下一步的命令:

| 步骤 | 命令 | 读取的列 | 写入的列 |
|---|---|---|---|
| 1. 创建用户 | `node create-users.js users.csv` | `username`(重跑时还读 `totpSecret`) | `password`、`startUrl`、`region`,自动注册 TOTP 时还有 `totpSecret` |
| 2. 加入组 | `node add-to-group.js users.csv --group 组名` | `username` | `group` |
| 3. 生成 Kiro API key | `node gen.js users.csv` | `username`、`password`、`startUrl`、`region`、`totpSecret` | `apiKey` |

三步都可以重复执行:已完成的行会跳过,失败的行重跑即可。

## 准备工作

执行命令前,按下面顺序逐项完成,每项都有验证命令。全部通过后再开始第 1 步。

### 1. 安装软件

| 软件 | 要求 | 验证命令 |
|---|---|---|
| Node.js | 18 及以上 | `node --version` |
| Google Chrome | 任意新版本(脚本驱动本机 Chrome) | 能正常打开即可 |
| AWS CLI | v2 | `aws --version`(输出以 `aws-cli/2.` 开头) |

然后下载代码并安装依赖:

```bash
git clone https://github.com/kasimxiao/kiro-key-gen.git
cd kiro-key-gen
npm install
```

### 2. 确认 Identity Center 的账户和区域

脚本必须连到 **Identity Center 所在的 AWS 账户和区域**:

- 账户: 通常是 AWS Organizations 的管理账户;如果把 Identity Center 委派给了某个成员账户,就是那个委派管理员账户
- 区域: 打开 IAM Identity Center 控制台,右上角显示的区域(或 设置 -> 详细信息 里的主要区域)就是它所在区域,例如 `us-east-1`

### 3. 准备管理员凭证(AWS CLI profile)

需要一个 AWS CLI profile,它登录的身份在上述账户里有 Identity Center 管理权限。最简单的做法是给这个身份挂 AWS 托管策略 `AWSSSOMasterAccountAdministrator`(或 `AdministratorAccess`)。

先看本机已有哪些 profile:

```bash
aws configure list-profiles
```

没有合适的就新建一个,二选一:

- **方式 A: 通过 Identity Center 登录(推荐)**

  ```bash
  aws configure sso
  # 按提示填写: SSO start URL、SSO 区域、选择上面那个账户、选择有管理权限的权限集
  # 最后一步 "Profile name" 起一个名字,例如 idc-admin
  aws sso login --profile idc-admin     # 之后每次登录过期都要重新执行
  ```

- **方式 B: 使用 IAM 用户的访问密钥**

  ```bash
  aws configure --profile idc-admin
  # 依次填写 Access Key ID、Secret Access Key、默认区域(填 Identity Center 所在区域)
  ```

  这个 IAM 用户除了上面的管理权限,还需要 `sts:GetFederationToken`(脚本用它换取控制台登录)。不要使用 root 用户的密钥。

设置环境变量(把 `idc-admin` 和 `us-east-1` 换成你的 profile 名和区域),并验证:

```bash
export AWS_PROFILE=idc-admin
export AWS_REGION=us-east-1

aws sts get-caller-identity           # Account 应为 Identity Center 所在账户
aws sso-admin list-instances          # 应列出 1 个实例,能看到 IdentityStoreId(d- 开头)
```

如果 `list-instances` 返回空列表,说明账户或区域不对;返回 AccessDenied,说明权限不够。

### 4. 检查 Identity Center 设置

在 IAM Identity Center 控制台 -> 设置 中确认:

- **身份源**: 必须是 "Identity Center 目录"。如果是 Active Directory 或外部身份提供商,用户和密码需在对应系统里管理,本工具不适用
- **多重身份验证(MFA)**: 设置 -> 身份验证 -> 多重身份验证 -> 配置,"如果用户尚未注册 MFA 设备" 一项选 **允许他们登录**(Allow them to sign in)或 **登录时要求注册 MFA 设备**(Require them to register an MFA device at sign in)。选后者时,第 1 步会在首次登录时自动注册一个验证器应用(TOTP),要求 IdC 允许 "Authenticator apps" 这种 MFA 类型。选 "邮件验证码" 或 "阻止登录" 时脚本无法自动完成。详见 [AWS 文档](https://docs.aws.amazon.com/singlesignon/latest/userguide/how-to-configure-mfa-device-enforcement.html)

### 5. 准备组和 Kiro 订阅(第 2、3 步需要)

1. 在 IAM Identity Center 控制台 -> 组 -> 创建组,例如 `kiro-users`
2. 在 Kiro 控制台为这个组添加订阅,选择订阅档位。只需做一次,之后加入该组的用户都会获得订阅。注意每个订阅用户单独计费
3. 在 Kiro 控制台 -> 设置 -> Kiro settings,把 **Enable users to generate API keys** 打开(默认关闭)。详见 [Kiro 文档](https://kiro.dev/docs/enterprise/governance/api-keys/)

验证组存在:

```bash
aws identitystore list-groups --identity-store-id <上一步看到的 d- 开头 ID> --query 'Groups[].DisplayName'
```

### 6. 准备用户名单

```bash
cp users.example.csv users.csv
```

编辑 `users.csv`,每行一个用户,第一行是表头。最少只要 `username` 一列,示例:

```csv
username,email
user01,
user02,
user03,
```

可选列: `email`(不填时用 `<username>@example.invalid` 占位,不需要真实邮箱)、`givenName`、`familyName`、`displayName`。要建多少个用户就写多少行。

### 准备工作清单

- [ ] `node --version` ≥ 18,`aws --version` 为 v2,已安装 Chrome,已 `npm install`
- [ ] `export AWS_PROFILE=...` 和 `export AWS_REGION=...` 已设置
- [ ] `aws sso-admin list-instances` 能列出实例
- [ ] 身份源是 Identity Center 目录,MFA 设为"允许他们登录"或"登录时要求注册 MFA 设备"
- [ ] 组已创建并在 Kiro 控制台分配了订阅,API key 生成开关已打开
- [ ] `users.csv` 已填好用户名

注意: 新开终端窗口后环境变量会丢失,需要重新执行两条 `export`。

## 在 AWS CloudShell 中执行(可选)

不想在本机装软件时,可以在 AWS CloudShell 里执行。上面准备工作中的第 1 步由下面的操作代替,第 2、4、5、6 步仍需完成。凭证分两种情况:

- 用 **role** 登录控制台(SSO 权限集、切换角色、联合登录等): 直接用 CloudShell 自带凭证,不需要 profile 和访问密钥
- 用 **IAM 用户**登录控制台: CloudShell 自带凭证无法用于第 1 步的控制台免密登录,需按准备工作第 3 步方式 B 配置该 IAM 用户的访问密钥 profile 并 `export AWS_PROFILE`

1. 用有 Identity Center 管理权限的身份登录 **Identity Center 所在账户**的控制台,把右上角区域切到 **Identity Center 所在区域**,点击顶部工具栏的 CloudShell 图标打开终端

2. 安装 Chrome(CloudShell 自带 Node.js 和 AWS CLI v2):

   ```bash
   sudo dnf install -y https://dl.google.com/linux/direct/google-chrome-stable_current_x86_64.rpm
   google-chrome --version
   ```

3. 下载代码并设置区域(把 `us-east-1` 换成 Identity Center 所在区域):

   ```bash
   cd ~
   git clone https://github.com/kasimxiao/kiro-key-gen.git
   cd kiro-key-gen
   npm install
   export AWS_REGION=us-east-1
   ```

4. 准备 `users.csv`: 用 `cp users.example.csv users.csv` 后编辑,或通过右上角 Actions -> Upload file 上传

5. 按下面「执行前检查」确认凭证后,再按第 1~3 步执行,命令相同。失败截图 `out/error-*.png` 可通过 Actions -> Download file 下载查看

注意:

- CloudShell 只保留 `$HOME` 目录(1 GB)。Chrome 装在系统目录,会话回收后会丢失,重新打开 CloudShell 时需再执行一次第 2 步的 `dnf install`。`export` 的环境变量只对当前标签页有效,新开标签页或重新连接后需重新执行,并重做「执行前检查」
- 约 20~30 分钟无操作会断开会话,用户较多时注意保持窗口活动,断开后重跑即可(已完成的行会跳过)
- 用完删除 `~/kiro-key-gen` 下的 csv、`out/`、`profiles/`,它们含密码、TOTP 密钥、API key 和登录态

## 执行前检查

每次执行前(包括新开终端、新开 CloudShell 标签页、重新连接后)都先做一遍。环境变量只对当前终端有效,检查和执行必须在同一个终端里。

```bash
git pull && npm install                          # 在 kiro-key-gen 目录下执行,代码更新到最新
echo "AWS_PROFILE=${AWS_PROFILE:-未设置} AWS_REGION=${AWS_REGION:-未设置}"
aws configure list | grep access_key             # 看 TYPE 列: 凭证来源
aws sts get-caller-identity --query Arn --output text
aws sso-admin list-instances --query 'Instances[].IdentityStoreId' --output text
google-chrome --version
```

按 `Arn` 和 `TYPE` 判断凭证能否用于第 1 步(第 1 步要用凭证换取控制台登录):

| Arn | TYPE | 能否用于第 1 步 |
|---|---|---|
| `...:assumed-role/...` | 任意(`container-role`、`shared-credentials-file`、`sso`、`iam-role` 等) | 可以 |
| `...:user/...` | `shared-credentials-file` 或 `env` (IAM 用户访问密钥) | 可以,该用户需有 `sts:GetFederationToken` 权限 |
| `...:user/...` | `container-role` (IAM 用户登录控制台后 CloudShell 自带的凭证) | **不可以**,第 1 步会卡在等"重置密码"按钮超时。改为 `export AWS_PROFILE=<访问密钥 profile>` 后重新检查 |
| `...:root` | 任意 | 不要使用 root |

其它各项:

- `AWS_REGION`: 必须是 Identity Center 所在区域;`list-instances` 输出 `d-` 开头的 ID 才算通过,为空说明区域或账户不对
- `google-chrome --version`: 报 command not found 时先安装 Chrome(CloudShell 见上一节第 2 步)
- 第 2、3 步: 第 2 步只调用 Identity Center API,上表中除 root 外的凭证都可以;第 3 步只用 csv 中各用户的用户名和密码,与 AWS 凭证无关

## 第 1 步: 创建用户

```bash
node create-users.js users.csv [--headed] [--gap 秒]
```

Identity Center 没有设置密码的公开 API,脚本的做法是:

1. 调用 `identitystore create-user` 创建用户,已存在则复用
2. 用当前 CLI 凭证换取控制台联合登录链接,在独立的浏览器里打开 Identity Center 控制台,对该用户执行"重置密码 -> 生成一次性密码",从弹窗读出一次性密码
3. 用一次性密码首次登录 AWS access portal,设置一个 20 位随机强密码
4. 把密码写入该行 `password` 列,并写入 `startUrl`(门户地址)和 `region`

`password` 有值的行会跳过。上面的第 2 点依赖控制台页面结构,AWS 改版后可能需要调整 `create-users.js` 里的 `TXT` 和选择器。

## 第 2 步: 加入组

```bash
node add-to-group.js users.csv --group <已分配 Kiro 订阅的组名>
```

组不存在时报错退出;查不到的用户记为失败,其它用户照常处理;已在组内的用户跳过。

## 第 3 步: 生成 Kiro API key

```bash
node gen.js users.csv                      # 为 apiKey 为空的用户生成 key
node gen.js users.csv --headed             # 显示浏览器,方便观察
node gen.js users.csv --only u1,u2         # 只处理指定用户
node gen.js users.csv --only u1 --force    # 已有 key 也重新生成(覆盖 csv 中的值)
```

其它参数: `--gap 秒`(用户间隔,默认 15,实际 1~2 倍随机)、`--name 前缀`(key 名称前缀,默认 apikey)。
用户开了 TOTP MFA 时,把 base32 密钥填到 `totpSecret` 列(第 1 步自动注册的会自己写进去)。

Kiro 控制台按 Kiro profile 所在区域分站: `region` 列为 `eu-central-1` 时打开 `eu-central-1.app.kiro.dev`,其它区域打开 `app.kiro.dev`。Kiro profile 与 Identity Center 不在同一区域时,用环境变量 `KIRO_CONSOLE_URL` 指定(如 `export KIRO_CONSOLE_URL=https://eu-central-1.app.kiro.dev`)。

只想给已有用户生成 key 时,可以跳过前两步:手工准备含 `username,password` 两列的 csv,并设置环境变量 `IDC_START_URL`(访问门户 URL,如 `https://d-xxxxxxxxxx.awsapps.com/start`)和 `IDC_REGION`。

在容器里（如 AWS Fargate）跑 `gen.js` 时设 `KKG_CLOUD=1`（云上模式）：所有 Chromium 启动点显式设置 `chromiumSandbox: true`，Service Worker 被禁用，HTTP 与 WebSocket 只允许 `BROWSER_ALLOWED_HOSTS` 中的精确主机名。环境不支持 sandbox 时任务直接失败，不得回退 `--no-sandbox`。失败时不截图，也不写 `out/keys.csv`。

## 产出

- 输入的 csv: 第 1 步写入 `password`、`startUrl`、`region`(自动注册 TOTP 时还有 `totpSecret`),第 2 步写入 `group`,第 3 步写入 `apiKey`
- `out/keys.csv`: 生成 key 的历史记录(username,label,apiKey,createdAt),`--force` 覆盖后旧 key 仍可在这里找到
- `out/error-*.png`: 失败时的页面截图
- `profiles/<用户>/`: 第 3 步的浏览器登录态,重跑时免登录

## 常见错误

| 报错 | 原因 |
|---|---|
| 区域 xxx 没有 IAM Identity Center 实例 | `AWS_REGION` 不是 Identity Center 所在区域 |
| 注册 MFA: 页面上找不到验证器密钥 / 找不到验证码输入框 等 | 自动注册 TOTP 时页面结构和脚本预期不同(这部分按 AWS 文档的界面文字写,没在真实页面验证过),加 `--headed` 观察 |
| 注册 MFA: 没有"验证器应用"选项 | IdC 只允许安全密钥类 MFA,要在 IdC 设置里允许 Authenticator apps |
| 登录要求邮件验证码 | IdC 的 MFA 设为"邮件验证码",脚本不支持 |
| 登录要求 MFA 验证码,但该用户没有 totpSecret | 用户已注册过 MFA 设备,csv 里没有它的密钥:在 IdC 控制台删掉该用户的 MFA 设备后重跑 |
| 该用户没有 Kiro 订阅(No profiles available) | 用户不在已分配订阅的组里,或订阅还没生效(刚给组分配订阅时需等待一段时间,10~15 分钟后重跑) |
| 创建 key 被拒: API key limit exceeded | 该用户的 API key 数量已达上限,先在 Kiro 控制台删除旧 key |

## 文件

- `create-users.js` / `add-to-group.js` / `gen.js`: 三个步骤
- `lib/csv.js`: csv 读写,保留注释行,只改目标单元格,原子写入,权限 600
- `lib/aws-cli.js`: 调用 AWS CLI、查询 Identity Center 实例和用户/组 ID
- `lib/cli.js`: 参数解析和用法打印
- `lib/totp.js`: TOTP 计算(RFC 6238)和从页面文字里找密钥
- `test/`: `npm test`。TOTP 用 RFC 6238 的测试向量;首次登录流程用一个假门户页面跑,需要 Playwright 自带的 Chromium(没有就跳过)

## 安全

csv、`out/`、`profiles/` 都含密码、TOTP 密钥、API key 或登录态,已在 `.gitignore` 中排除。请妥善保管,用完删除。

## 许可证

本项目仅限私有和内部使用。完整条款见 [LICENSE](LICENSE)。
