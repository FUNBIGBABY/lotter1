# 拾彩账号试用 · 邮箱登录、号码单与跨设备同步

2026-12-14 · U03–U05 · [开发进度](../docs/DEVELOPMENT_PLAN.md) · [PRD](../docs/PRD.md#acceptance) · [数据库迁移](./migrations/README.md)

**试用范围**　仅限这台电脑。使用模拟收件箱、受控期次和一次性 PostgreSQL 16 实例。不会向邮箱投递邮件。建议使用 `alice@example.invalid` 等测试地址。关闭试用服务后清空账号、账号内的全部记录和模拟收件箱。游客号码单、草稿、收藏与标记单独保存在浏览器。同一浏览器访问相同地址和端口时，退出或切换账号后仍能看到这些本机记录。

## 启动

按照 [API 安装说明](./README.md) 和 [U01 环境准备](./migrations/README.md) 安装依赖和 PostgreSQL 16 工具。以下命令从仓库根目录开始。`$pgBin` 可替换为实际的 PostgreSQL 16 工具目录。

```powershell
npm --prefix web run build:account
Set-Location api
$pgBin = (Resolve-Path ../test-results/u01-tools/pgserver/pginstall/bin).Path
.venv/Scripts/python.exe -m tests.serve_account --pg-bin $pgBin
```

1. 打开 [本机试用页](http://127.0.0.1:5188/)，先选几颗球。若端口已占用，可启动时指定 `--port`，以终端给出的链接为准。
2. 选择右上角「登录」，输入测试邮箱，点击「获取验证码」。用文本编辑器打开终端所示的 `inbox.txt`。每次发送会替换其中的上一封模拟邮件，需要重新打开文件查看新码。文件在网站目录外，网页没有读信接口。
3. 粘贴六位验证码。首次验证后需要明确确认建号。也可取消，继续使用本机选号。已有账号验证后直接登录。点击「账号」可核对脱敏地址、退出或切换账号。切换会先退出当前设备的会话。
4. 刚登录时如果有未完成的本机草稿，先保留在本机。切到「账号号码单」后重新选球、收藏或画线，无需确认成注即可同步这些记录。用另一浏览器登录同一账号，刷新后继续选号。切换到「本机号码单」可找回原来的游客记录。切换位置不会搬移记录。
5. 点「加入账号号码单」确认一注，再选几颗球作为草稿。在运行服务的终端输入 `cutoff` 并回车，网页点「核实期次」进入 2026143 期。「账号历史」可查看 2026142 期正式注并保存图片。「账号往期草稿」可查看未确认号码、复制号码或放弃原稿。本机记录可通过「本机上期号码单」查看。试用日期与真实开奖无关。
6. 按 Ctrl+C 关闭服务。请勿将此工具用于正式登录。模拟收件箱仅供单人使用，临时目录中包括测试数据库和凭据。不要分享、提交或公开整个目录。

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

## 账号号码单

同时向 `create_app` 注入 `auth` 和 [`sheets`](./app/sheet_store.py) 才会注册[账号号码单接口](./app/sheets.py)。登录走 `shicai_auth`，号码单事务走 `shicai_app`。账号由会话解析，读写均需匹配该会话的 `X-CSRF-Token`，另一标签页换号后旧请求会被拒绝。

| 同源接口 | 行为 |
| --- | --- |
| `GET /api/v1/me/issues/{issue}` | 返回期号、日期、号码单版本、是否只读和按顺序排列的选注。有效空期版本为 0 |
| `POST /api/v1/me/issues/{issue}/picks` | 新增一注，服务器分配 ID。传 `request_id`、`base_version`、严格升序的六个 `reds`、`blue` 和 `origin` |
| `PUT /api/v1/me/issues/{issue}/picks/{pick_id}` | 与新增同样的请求体，按选注 ID 修改，保留位置 |
| `DELETE /api/v1/me/issues/{issue}/picks/{pick_id}` | 请求体只传请求 ID 和基础版本。撤销时重新确认同一组号码，排在末尾 |
| `GET /api/v1/me/history` | 只列已截止且仍有正式选注的期次，按开奖顺序倒序。默认每页 20 期，`limit` 为 1–100。下一页传 `before=上一页的 next_before` |

写入先锁账号、查回执，再锁期次、号码单与选注。最后用数据库时间核准原期，排队期间跨过截止会拒绝写入。选注、号码单版本、账号同步版本、变化记录与回执一起提交。请求体的 `request_id` 是该操作的 UUID，响应中的同名字段对应本次 HTTP 请求的 `X-Request-ID`。

从账号草稿确认新注时另传 `draft_version`。服务核对同一期的草稿版本、号码和来源，将新增选注和清空对应草稿放进同一个事务。回执重试不会清空后来写入的草稿。

收到 `VERSION_CONFLICT` 时保留试选，重新载入后旧编辑框失效。响应丢失时点「重试原操作」复用请求 ID。服务返回原受理时间、当时的同步版本及当前号码单，已移除的号码不会重新出现。正式注待重试操作仅在当前页面保留，关闭页面后可重新登录查看最新号码单或历史。

## 草稿、收藏与分析同步

[同步接口](./app/sync_http.py)与号码单使用相同的身份、请求校验和写入回执。三个 PUT 都传 `request_id`、`base_version` 和 `value`。首次创建版本为 0，删除传 `value: null`。客户端以实际返回的版本为准，不能用 0 覆盖已删除的记录。

| 同源接口 | 同步范围 |
| --- | --- |
| `GET /api/v1/me/changes?after=…&limit=50` | 按完整账号版本分页，范围 1–100。首次、游标过旧或超前时 `reset=true`，返回当前记录和删除版本。号码单只给出变动通知，详情另取 |
| `PUT /api/v1/me/drafts/{issue}` | 每期的主草稿，含已选、锁定、排除和来源。截止后拒绝新增或修改，仍可放弃 |
| `PUT /api/v1/me/favorites/{favorite_id}` | 一组常用号码和名称。复制到试选后独立编辑，不改动原收藏和正式注 |
| `PUT /api/v1/me/analyses/{issue}` | 按分析目标期保存范围、走势模式、圈号和连线。同一历史球可用于不同期的分析 |

[浏览器同步逻辑](../web/src/data/syncReplica.ts)在登录、回到前台、联网或手动刷新时拉取变化，前台每 30 秒检查一次。全部分页读取成功后才更新内存中的游标。多端同时修改同一项时展示两份内容，由用户选择「采用账号版本」或「保留本页版本」。已截止的草稿不能强行覆盖。

在已打开的网页上断网后，待同步的草稿、收藏和标记会用当前会话派生的密钥加密，暂存在本标签页的 `sessionStorage`。同一会话刷新后可重试。存储不可用时仅留在页面内存。请等同步成功后再关页、退出或换号。此功能不支持断网启动网站。游客导入预览另列在 U06。

## 复验

先构建账号试用版。在 `api/` 下执行以下命令，每次自动化试用使用独立随机端口和空库。浏览器脚本使用仓库的 Playwright，WebKit 需要对应版本的运行文件。跨期和过期由测试进程通过私有管道控制，网站没有切换时钟的接口。

```powershell
.venv/Scripts/python.exe -m pytest -q
.venv/Scripts/python.exe -m tests.rehearse_auth --pg-bin $pgBin
.venv/Scripts/python.exe -m tests.rehearse_sheets --pg-bin $pgBin
.venv/Scripts/python.exe -m tests.rehearse_sync --pg-bin $pgBin
.venv/Scripts/python.exe -m tests.serve_account --pg-bin $pgBin --check chrome
.venv/Scripts/python.exe -m tests.serve_account --pg-bin $pgBin --check-sheets chrome
$env:PLAYWRIGHT_BROWSERS_PATH = (Resolve-Path ../web/node_modules/.cache/p09-browsers).Path
.venv/Scripts/python.exe -m tests.serve_account --pg-bin $pgBin --check webkit
.venv/Scripts/python.exe -m tests.serve_account --pg-bin $pgBin --check-sheets webkit
```

- [隔离库验收](./tests/rehearse_auth.py)覆盖并发发码、重复验证与建号、等待行锁期间过期、旧码失效、错误上限、限量清理、单设备退出及权限隔离。
- [浏览器验收](../web/scripts/check-account.mjs)在第 2026142 期保存一注、试选红球 03，依次模拟取消、错码、过期、重发和跨期。第 2026143 期返回验证和建号流程，能找回旧期一注及未确认的 03。另验证刷新、换号、跨标签退出、已有账号再次登录和同一期草稿恢复。每次运行结束核对两个模拟账号、零个有效会话、零条上传的个人记录。
- [号码单隔离库](./tests/rehearse_sheets.py)覆盖失败回滚、并发重试、重复号码、等待选注行锁跨截止、历史分页及删除后不恢复。
- [同步隔离库](./tests/rehearse_sync.py)验证游标分页、清理旧变更后全量读取、删除后拒绝旧写入、排队跨截止和确认草稿的事务回滚。
- [A21 浏览器验收](../web/scripts/check-sheets.mjs)在两个独立浏览器环境中验证五注、修改、删除和撤销、丢响应重试、版本冲突和排队跨截止。跨期后逐球对比全部五注，验证原期本机草稿和未确认候选均未进入历史，查看历史和预览图片保留新期草稿。另以脱敏后显示相同的另一邮箱验证账号隔离。
- [A14、A23 浏览器验收](../web/scripts/check-sync.mjs)在同一流程中覆盖双端改稿、断线重连、收藏复制和跨期连线。最后核对两个账号、零个有效会话、一张账号号码单、五注、两条账号草稿、一组收藏和两期分析。
- **仍待验证**　真实邮箱服务和送达率、中国大陆手机切换邮箱、实际 HTTPS 代理和 Cookie 配置、公开发信前的来源限流与发送预算、密钥保管、隐私说明及线上容量。接入前需在真实环境另行验收。
