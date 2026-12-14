# 拾彩邮箱登录试用

2026-12-14 · U03 · [开发进度](../docs/DEVELOPMENT_PLAN.md) · [PRD](../docs/PRD.md#acceptance) · [数据库迁移](./migrations/README.md)

**试用范围**　仅限这台电脑。使用模拟收件箱、受控期次和一次性 PostgreSQL 16 实例。不会向邮箱投递邮件。建议使用 `alice@example.invalid` 等测试地址。账号在本次运行期间有效，关闭试用服务后清空临时数据库和模拟收件箱。号码单、未确认草稿、收藏与标记仍留在当前浏览器，每次使用同一地址和端口可能会看到上次的游客记录。

## 启动

按照 [API 安装说明](./README.md) 和 [U01 环境准备](./migrations/README.md) 安装依赖和 PostgreSQL 16 工具。以下命令从仓库根目录开始。`$pgBin` 可替换为实际的 PostgreSQL 16 工具目录。

```powershell
npm --prefix web run build:account
Set-Location api
$pgBin = (Resolve-Path ../test-results/u01-tools/pgserver/pginstall/bin).Path
.venv/Scripts/python.exe -m tests.serve_account --pg-bin $pgBin
```

1. 打开 [本机试用页](http://127.0.0.1:5186/)，先选几颗球。若端口已占用，可启动时指定 `--port`，以终端给出的链接为准。
2. 选择右上角「登录」，输入测试邮箱，点击「获取验证码」。用文本编辑器打开终端所示的 `inbox.txt`。每次发送会替换其中的上一封模拟邮件，需要重新打开文件查看新码。文件在网站目录外，网页没有读信接口。
3. 粘贴六位验证码。首次验证后需要明确确认建号。也可取消，继续使用本机选号。已有账号验证后直接登录。点击「账号」可核对脱敏地址、退出或切换账号。切换会先退出当前设备的会话。
4. 按 Ctrl+C 关闭服务。请勿将此工具用于正式登录。模拟收件箱仅供单人使用，临时目录中包括测试数据库和凭据。不要分享、提交或公开整个目录。

## 本轮暂定规则

| 项目 | 行为 |
| --- | --- |
| 邮箱 | 去除首尾空白，仅将域名按 IDNA 转换并小写。保留邮箱本地部分的大小写、点号和加号别名，支持常用 ASCII 邮箱名 |
| 验证码 | 六位数字，5 分钟有效，每个码最多输错 5 次。同一邮箱两次发送间隔 60 秒，滚动一小时内最多 5 次 |
| 重发与失败 | 重发使上个码与未完成的建号凭据失效。投递失败作废本次码并保留冷却。失败不改变游客号码单或草稿 |
| 首次使用 | 验证成功只签发 5 分钟内可用的一次性建号凭据。用户确认后才建号并登录。取消不会创建账号。导入留给 U06，长期记忆默认关闭 |
| 会话 | 7 天固定有效期，当前设备退出只撤销本次会话。另一个标签页收到变更后重新核实身份。登录、退出、取消和返回前台会重新判期 |
| 旧期草稿 | 跨期时原号码单只读，旧草稿可保留、复制或放弃。新期不会自动加入旧号码。登录本身不写入任何账号选号数据 |

## 接口和数据

仅在 `create_app(auth=...)` 显式注入 [AuthService](./app/auth.py) 后开放下列路由。默认 API 和游客版不挂载账号服务，游客、回放与离线构建不包含登录流程。试用程序按 `0003_auth` 迁移专属数据库，使用 `shicai_auth` 角色及随机生成的服务端密钥。普通验证码核验、建号和会话验证均由[数据库事务](./app/auth_store.py)处理。

| 同源接口 | 输入和结果 |
| --- | --- |
| `GET /api/v1/session` | 返回脱敏邮箱或 null，以及当前身份的 `csrf`。匿名状态使用独立的随机浏览器标识 |
| `POST /api/v1/auth/code` | 只传 `email`。返回 `challenge_id`、有效期和重发间隔，发码时不显示是否建过号 |
| `POST /api/v1/auth/verify` | `challenge_id` 和六位字符串 `code`。已有账号得到登录会话，新邮箱得到 `registration_token` |
| `POST /api/v1/auth/register` | 仅传一次性 `registration_token`。成功后会话写入 Cookie |
| `DELETE /api/v1/session` | 撤销当前设备的会话，清除会话 Cookie 并更新匿名操作凭据 |

所有写操作核对 Host、Origin 和当前身份的 `X-CSRF-Token`。账号状态变更后使用最新返回的 `csrf`。会话令牌只通过 HttpOnly Cookie 传递。HTTPS 模式使用 Secure、SameSite=Lax、主机专属 Cookie。试用仅允许明确指定端口的 `http://127.0.0.1` 使用非 Secure Cookie。不要与不受信任的本机服务共用浏览器环境。实现参考 OWASP 的 [CSRF 防护](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html) 和 [会话管理](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html)。

数据库仅保存验证码、建号凭据和会话令牌的分用途 HMAC 校验值。邮箱键用于查找账号和限制重发。网络投递不持有数据库连接。发码时分批清理过期会话和过期一小时以上的验证码记录。响应禁止缓存，错误不回显原始请求。日志和浏览器存储不写入验证码或建号凭据。更换服务端密钥会使此前签发的凭据失效。

## 复验

先构建账号试用版。在 `api/` 下执行以下命令，每次自动化试用使用独立随机端口和空库。浏览器脚本使用仓库的 Playwright，WebKit 需要对应版本的运行文件。跨期和过期由测试进程通过私有管道控制，网站没有切换时钟的接口。

```powershell
.venv/Scripts/python.exe -m pytest -q
.venv/Scripts/python.exe -m tests.rehearse_auth --pg-bin $pgBin
.venv/Scripts/python.exe -m tests.serve_account --pg-bin $pgBin --check chrome
$env:PLAYWRIGHT_BROWSERS_PATH = (Resolve-Path ../web/node_modules/.cache/p09-browsers).Path
.venv/Scripts/python.exe -m tests.serve_account --pg-bin $pgBin --check webkit
```

- [隔离库验收](./tests/rehearse_auth.py)覆盖并发发码、重复验证与建号、等待行锁期间过期、旧码失效、错误上限、限量清理、单设备退出及权限隔离。
- [浏览器验收](../web/scripts/check-account.mjs)在第 2026142 期保存一注、试选红球 03，依次模拟取消、错码、过期、重发和跨期。第 2026143 期返回验证和建号流程，能找回旧期一注及未确认的 03。另验证刷新、换号、跨标签退出、已有账号再次登录和同一期草稿恢复。每次运行结束核对两个模拟账号、零个有效会话、零条上传的个人记录。
- **仍待验证**　真实邮箱服务和送达率、中国大陆手机切换邮箱、实际 HTTPS 代理和 Cookie 配置、公开发信前的来源限流与发送预算、密钥保管、隐私说明及线上容量。接入前需在真实环境另行验收。
