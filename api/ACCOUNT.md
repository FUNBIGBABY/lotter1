# 拾彩账号试用 · 邮箱登录、号码单、跨设备同步与游客导入

**[AI18 统一语义核对与任务判断](./ASSISTANT.md#ai18)**　个人版可请求本题的核对依据。沿用原有访问、按题授权、预算与停止检查。无需查询账号历史、号码单或偏好，不在账号中保存原话解析结果。

**[AI17 复杂选号任务规划](./ASSISTANT.md#ai17)**　限个人版同源会话。申请执行计划只允许读取当前问题，沿用登录、CSRF、幂等、预算和停止检查。执行步骤与澄清类别不写入账号，未增加数据库表或外发权限。

**[AI16 语义核对与纠错](./ASSISTANT.md#ai16)**　沿用按题授权与本机同源校验。纠错只补充从当前原话核实的要求和核对方向，不读取账号偏好、日常会话或号码单，不增加模型调用上限。

**[AI15 条件纠错与澄清](./ASSISTANT.md#ai15)**　个人版的条件理解可以按本题授权一次纠错。两次共用原请求和停止编号，第二次外发前重新检查会话和停止状态，费用分别核算。授权不赋予偏好、号码单或历史的读取权限。临时对话的偏好授权仍按原到期时刻失效，剩余秒数最多返回 1,800。

**[AI14 多注条件核对](./ASSISTANT.md#ai14)**　多注条件的分句、展开与冲突核验都在原有一次理解授权内完成，不增加权限或模型调用。确认后本机求解，存档仍只包含已确认的条件和结果。

**[AI13 自然语言条件理解](./ASSISTANT.md#ai13)**　个人版的条件理解与会话使用相同身份校验和停止机制。请求无需会话编号，不读取已有对话、偏好和号码单。授权仅覆盖理解当前原话，不能用来写入会话或修改试选。普通对话只在确认本机生成且求解成功后追加求解记录。原有游客、账号和导入权限未扩大。

**[AI12 任务与交付](./ASSISTANT.md#ai12)**　账号权限、游客导入和号码单同步保持不变。普通对话按原规则保存通过检查的回答，单次交付要求不写入会话。仅在同一会话中恢复当前方案的条件。未找到父版本时先回看原方案，临时对话结束后不再引用。

**[AI11 综合复测](./ASSISTANT.md#ai11)**　不变更账号、会话权限或同步协议。临时测试身份与日常数据隔离。本机统计、图表和精简显示不新增账号问答，改号仍需确认，查看版本不改号码单。

**[AI10 回复核验](./ASSISTANT.md#ai10)**　普通会话沿用原有问答卡和身份检查。合格候选以核验后的顺序和最终说明写入，签名引用与页面一致。精简显示已有结果、图表查看和存号码图不追加对话版本，临时对话仍不存档。

**[AI09 多注版本](./ASSISTANT.md#ai09)**　个人版普通对话新增 `POST /api/v1/me/conversations/revise`，沿用登录身份和 CSRF 校验。来源和恢复目标按当前用户、会话、轮次及票序核对。基线过期时重新读取历史。整个操作不修改个人号码单。临时会话只在页面内改号和撤销。

**[AI08 个人版条件选号](./ASSISTANT.md#ai08)**　普通和临时会话共用现有建议接口。两种计算方式都检查本机会话、当前期号、停止信号和普通会话版本。普通历史只留已核验条件及结果，问题原文不归档。临时对话不写入消息表。免费计算不需要模型授权。

**[AI07 个人版历史查询](./ASSISTANT.md#ai07)**　沿用现有会话提问接口和当前会话版本控制。每一步都重新核对有效身份及普通会话版本。历史分析不接受偏好、选号条件或签名引用。普通历史仅从最近一条有效统计恢复查询范围和指标，临时对话不写入普通历史。

**[AI06 个人版会话记忆](./ASSISTANT.md#ai06)**　5199 个人版可在当前对话内回看方案和版本。普通历史仍按登录身份、会话编号和版本分页读取。删除会话同时删除其中的方案，号码单独立保留。临时对话不进入普通历史，使用偏好的答复不能作为追问引用。原账号试用接口的授权范围不变。

**个人版区别**　本文的账号试用入口沿用原有次数限制。真实开奖个人版的日、月金额预算、三档模式和停止请求见[助手接口说明](./ASSISTANT.md#ai04)。此处的试用账号不能切换到该预算。

2026-12-15 · U03–U09、I04–I12 · [开发进度](../docs/DEVELOPMENT_PLAN.md) · [PRD](../docs/PRD.md#acceptance) · [数据库迁移](./migrations/README.md)

**试用范围**　仅限这台电脑。使用模拟收件箱、受控期次和一次性 PostgreSQL 16 实例。不会向邮箱投递邮件。限用 `alice@example.invalid`、`anna@example.invalid`、`bob@example.invalid`、`cancel@example.invalid`、`discard@example.invalid` 五个模拟邮箱。关闭试用服务后清空账号、账号内的全部记录和模拟收件箱。游客号码单、草稿、收藏与标记单独保存在浏览器。同一浏览器访问相同地址和端口时，退出或切换账号后仍能看到这些本机记录。

**I03 号码来源**　账号号码单、增量同步和游客导入均识别 `ai`（AI 辅助）与 `mixed`（混合）。[模拟助手](./ASSISTANT.md#chat)为独立游客试用版。默认账号试用页不提供聊天，另有[账号会话入口](#conversations)。导入范围不包括聊天和临时候选行。

## 启动

按照 [API 安装说明](./README.md) 和 [U01 环境准备](./migrations/README.md) 安装依赖和 PostgreSQL 16 工具。以下命令从仓库根目录开始。`$pgBin` 可替换为实际的 PostgreSQL 16 工具目录。

```powershell
npm --prefix web run build:account
Set-Location api
$pgBin = (Resolve-Path ../test-results/u01-tools/pgserver/pginstall/bin).Path
.venv/Scripts/python.exe -m tests.serve_account --pg-bin $pgBin
```

1. 打开 [本机试用页](http://127.0.0.1:5188/)，先选几颗球。若端口已占用，可启动时指定 `--port`，以终端给出的链接为准。
2. 默认暂停账号服务。想逐步试用时按[开放与恢复演练](#rollout)操作。直接体验全部功能可在启动终端输入 `write` 并回车，或在启动命令中加 `--stage write`。回到网页，选择右上角「登录」，输入测试邮箱，点击「获取验证码」。用文本编辑器打开终端所示的 `inbox.txt`。每次发送会替换其中的上一封模拟邮件，需要重新打开文件查看新码。文件在网站目录外，网页没有读信接口。
3. 粘贴六位验证码。首次验证后需要明确确认建号。也可取消，继续使用本机选号。已有账号验证后直接登录。点击「账号」可核对脱敏地址、退出或切换账号。切换会先退出当前设备的会话。
4. 有本机记录时，先按[导入预览](#import)选择，或点「暂不导入」。刚登录时如果有未完成的本机草稿，仍停留在本机模式。切到「账号号码单」后选球、收藏或画线，无需确认成注即可同步这些记录。用另一浏览器登录同一账号，刷新后继续选号。切换到「本机号码单」可找回原来的游客记录。切换位置不会搬移记录。
5. 点「加入账号号码单」确认一注，再选几颗球作为草稿。在运行服务的终端输入 `cutoff` 并回车，网页点「核实期次」进入 2026143 期。「账号历史」可查看 2026142 期正式注并保存图片。「账号往期草稿」可查看未确认号码、复制号码或放弃原稿。本机记录可通过「本机上期号码单」查看。试用日期与真实开奖无关。
6. 在「账号历史」中打开已截止的号码单，按[删除步骤](#deletion)分别验证取消、保留分析和同时删除。可在另一台模拟设备上先打开详情，联网同步后核对列表与标记。
7. 按 Ctrl+C 关闭服务。请勿将此工具用于正式登录。模拟收件箱仅供单人使用，临时目录中包括测试数据库和凭据。不要分享、提交或公开整个目录。

<a id="conversations"></a>

## I04 普通会话和临时对话

在仓库根目录执行下列命令，单独启动会话试用版。默认账号版和游客助手版保持独立。该命令只监听本机，使用固定样本和模拟器。测试账号数据可跨浏览器和页面刷新保留，停止服务时一次性数据库随之清除。

```powershell
npm --prefix web run build:conversation
Set-Location api
$pgBin = (Resolve-Path ../test-results/u01-tools/pgserver/pginstall/bin).Path
.venv/Scripts/python.exe -m tests.serve_account --pg-bin $pgBin --conversations --stage write --port 5189
```

打开[本机会话版](http://127.0.0.1:5189/)，按照上方步骤在模拟收件箱取码登录。选择「账号号码单」后打开「选号助手」。仍使用[有限中文句式和快捷指令](./ASSISTANT.md#chat)。两种对话按同一账号计次，演练暂定每个北京时间自然日 20 次、总预算 100 模拟单位。仅供测试，正式额度待 Q01 确认。

**[I07-A 本机控制台](./ASSISTANT.md#operations)**　账号会话版自动迁移至 `0007_reports`，在上述启动命令后可加 `--account-limit 5 --budget-units 10`，也支持与游客版相同的场景、并发、超时和输入输出限制。终端输入 `ai-off` 单独停用助手，`report` 看模拟费用与故障，`report-html` 导出本机日报，`ai-on` 恢复。账号访问阶段和已有数据不随助手开关变动。默认账号版没有这些管理命令。

**[I07-B DeepSeek 试用](./ASSISTANT.md#deepseek)**　仅在 `--conversations --stage write` 启动命令上额外加 `--deepseek` 才启用真实接口。与游客试用共用本机累计 50 次上限。普通与临时对话均需在发送前单独确认模型和字段，确认只对本次有效。只读偏好授权与向模型发送是两项独立操作。已确认合并的号码约束可能传给模型，偏好表和会话历史不传。普通会话只保留来源标识与结果快照，临时对话不写历史。关闭服务清除临时库，保留独立试用账本。

**[I08 自然语言提问](./ASSISTANT.md#questions)**　自由输入双色球问题时，发送前可见本次原文、所选已核实样本数量与号码约束。未选择引用时只发送这一个问题，不传会话历史，不使用长期偏好或临时授权。普通会话只在当前页面显示提问原文，重新打开时显示「自然语言提问」、答复和可能的候选卡。回复可能提到问题中的号码，请勿输入个人信息。临时问答不入库。

**[I09 追问和改号](./ASSISTANT.md#followups)**　点普通会话中符合条件的答复旁的「追问」。只有同一会话、当前期次和开奖版本的真实答复可以引用，使用过偏好授权的答复不提供引用。跨设备重开当前会话后由服务重新签发引用，历史里不保存签名、原问题、旧答复副本、修改指令或同意标记。候选和说明保留在各自的卡片上。临时对话另使用当前登录会话和页面随机编号，结束时页面丢弃该编号。新建普通会话、结束临时对话或退出账号后不会沿用上文。

**[I10 本机统计](./ASSISTANT.md#trends)**　普通会话和临时对话均可查走势或核对候选与历史的重合。已存第 N 注按当前期号码单顺序查找，号码单和统计结果都留在本页，不写入普通会话，也不作为模型引用。切换对话后清除本机卡片，撤销临时偏好授权时同时清除涉及票据的本机查询。

**[I11 个性化策略](./ASSISTANT.md#strategies)**　沿用账号偏好时普通对话重新核对版本，临时对话只复查当前授权。偏好版本已变时停止生成，核对后可再次提交。锁定冲突要明确确认，本次覆盖不改记忆。普通对话可把本次明确指定的条件送到「偏好记忆」核对，点「确认保存」后才更新，选择「不保存」直接返回。生成的整注、策略名称和比较结果均不写入记忆。

**[I12 存档回归](../docs/ASSISTANT_ACCEPTANCE.md)**　删除一期记录及其分析后，普通会话的消息和候选保持完整。停用助手仍可查看存档，此时不发追问签名。恢复后重新签发，旧签名失效。新回复加严次数和换球说明校验，读取历史快照仍沿用原有规则。

**L01 个人图片**　账号号码单、账号历史与本机号码单共用纯号码导出。网页核对期号，图片和下载名称均不写入期号、站点或身份。导出在浏览器内完成，不产生模型调用，不改变登录、同步或原记录。

**[L07 停机恢复](../docs/PERSONAL.md#desktop)**　仅在 5199 本机管理工具中执行，不增加账号接口。恢复前核对个人资料，保留原库，在校验副本中清空 `shicai.auth_session`。重启后重新建立本机登录，旧浏览器凭证失效。普通会话、偏好和已同步的号码单保留到所选时间点，费用账本独立于备份。

**[L06 个人多注](./ASSISTANT.md#batch)**　普通会话与临时对话均可一次请求 2–5 注，使用一轮版本和一次幂等键。多注不签发追问引用，临时对话不入库。普通对话的「从号码单学习」只在浏览器中按本期已存记录计算，复用偏好版本与确认接口。后续变更偏好不修改过去的候选和快照。

**[L05 个人助手](./ASSISTANT.md#live-analysis)**　真实版提问经用户确认后可以传 `analysis_consent: true`。普通会话沿用原有签名引用，只允许引用同一期次和版本的答复。归档不保存问题原文、统计授权、引用签名和新增的形态汇总。提问时使用的期号范围、频次及经核实的模型答复仍可回看。本机双段对比不进入会话历史。

**[L04 真实开奖入口](../docs/PERSONAL.md)**　沿用以下个人会话保护，5199 只接受 `X-Shicai-Storage: live`，并核实开奖来源为 `snapshot`。真实入口独立建库和保存个人资料，不展示迁移页，关闭 `POST /api/v1/me/imports`。5198 保留原本的演示资料及迁移功能。

**[L03 个人入口](../docs/PERSONAL.md)**　仅独立构建和启动器启用。访问 `GET /api/v1/session` 时请求和响应都要有 `X-Shicai-Personal: 1`。持久库首次初始化时创建唯一资料，会话响应还须有 `X-Shicai-Storage: persistent`。重启后校验并沿用同一资料。本机无需验证码，入口不提供邮箱登录、注册或退出账号接口。个人 Cookie 使用含端口号的独立名称、HttpOnly 和 SameSite=Strict，私有接口仍校验会话和 CSRF，写请求要求同源。不同端口不自动导入彼此的数据。此模式不适合共享电脑或转发访问。

**旧入口迁移**　`web/scripts/build-record-export.mjs` 分别按 `assistant`、`conversation`、`personal` 生成同源只读导出页。旧个人服务没有持久化响应头，仅导出工具兼容该入口。浏览器在本机校验格式 `shicai-records` 第 1 版并预览，确认后使用已有 `POST /api/v1/me/imports` 接口。详见[迁移说明](../docs/PERSONAL.md#迁移原有记录)。

[浏览器回归](../web/scripts/check-conversations.mjs)在普通会话、已确认选注和真实草稿共存时进入历史回放，验证 A13 揭晓前后的页面、图片和请求不引入聊天，退出后草稿与号码单保持原样。用下文的 `--check-conversations` 复验。

1. **普通对话**　第一条提问、选号或分析请求成功后才建会话。保存规范化指令、当时的约束、统计和结果，仅自由提问时向模型发送确认过的原文。比较已存方案只在本机计算，不计次、不存档。刷新或换设备登录后从「会话历史」打开并继续。用终端的 `cutoff` 演练跨期，旧期或旧发布版本的卡片仅供查看，继续选号使用当前期和当前行。
2. **临时对话**　点「临时对话」后不存会话历史，默认不读偏好。可单独授权[本次使用已有偏好](#temporary-memory)，始终只读。点「放到图上」始终使用独立行，不自动同步为主行草稿。收起面板仍可编辑候选。点「结束临时对话」清除临时输入、消息和独立候选，恢复先前的普通候选。刷新、换期、退出账号或切回本机号码单也会结束临时对话。主行手选与明确加入账号号码单的选注保留。
3. **删除**　在「会话历史」点垃圾桶并确认。删除仅影响指定会话和消息，已确认号码、草稿、计次与偏好不随之删除。另一设备已更新会话时，请先刷新历史，核对后再操作。请求超时或连接中断时先查看会话历史与余量。

### 账号会话接口

以下路径相对 `/api/v1/me/conversations`。所有操作仅在 `write` 阶段启用，均需登录 Cookie 和当前会话的 `X-CSRF-Token`。编号和版本取自服务端。完整字段见 [OpenAPI](./openapi.json)。

| 请求 | 行为 |
| --- | --- |
| `GET ?offset=0` | 最近更新的普通会话优先，每页 20 项。按 `next_offset` 继续 |
| `GET /{id}` | 返回最近 20 轮，页内按时间正序。按 `?before={next_before}` 向前查询 |
| `DELETE /{id}?version=N` | 按当前版本删除普通会话，版本冲突返回 409 |
| `GET /quota` | 获取本账号剩余次数、待核实次数、重置时间与预算可用状态 |
| `POST /suggest` | 带唯一的 `Idempotency-Key`。请求包含 `mode`、`conversation_id`、`base_version` 和结构化 `suggestion`。返回 `result` 和普通会话摘要，临时对话的 `conversation` 固定为 `null` |

新普通对话用 `ordinary`，首次请求的会话编号为 `null`，版本为 0。续聊传回原编号和当前版本。临时对话用 `temporary`，每次编号均为 `null`，版本为 0。指令中的 `message` 留空，分析时不传草稿号码，另选时只传锁定和排除条件。浏览器不携带用户标识或回放数据。

### 本机复验

从 `api/` 执行，沿用上面的 `$pgBin` 和构建产物。每次使用新的临时库。浏览器路径按本机 Playwright 安装情况设置。

```powershell
.venv/Scripts/python.exe -m pytest -q tests/test_conversations.py
.venv/Scripts/python.exe -m tests.rehearse_conversations --pg-bin $pgBin
.venv/Scripts/python.exe -m tests.serve_account --pg-bin $pgBin --check-conversations chrome
.venv/Scripts/python.exe -m tests.serve_account --pg-bin $pgBin --check-conversations webkit
```

<a id="preferences"></a>

## I05 长期偏好记忆

沿用[账号会话试用版](#conversations)的启动命令，在「账号号码单」打开「选号助手」。普通对话可用「偏好记忆」。开关默认关闭，登录、导入、继续聊天均不会自动开启。以下演练均使用本机模拟器和一次性数据库。

1. **开启与确认**　输入「帮我记住 08」。关闭时可以仅用于本次选号。返回后再手动开启，之前的 08 不会自动保存。输入「帮我记住 16」并点「确认保存」。换一个浏览器登录同一账号，输入「你记住了什么」或点「查看我的偏好」，核对只有红球 16。
2. **管理号码**　可按球色添加或修改多个号码，也可输入「以后保留红球 08 和 16」。同色同号只能选保留、喜欢、排除中的一种。输入「最近挺喜欢 23」，选择「仅本次」或「以后记住」。点号码或输入「以后别再记住 16」再确认移除。清空也需确认。在当前面板可撤销上一次号码变更。关闭记忆会暂停读写，重新开启可恢复。希望删除全部号码时，请在开启状态下清空。
3. **按偏好选号**　点「按我的偏好」或发起普通选号。已保留 08 和 16 时，输入「这次不要 08」，本次只沿用 16，卡片显示跳过的偏好，下次仍可使用 08。先满足本次手选和排除，再应用保留、排除，最后尽量选入喜欢的号码。遇到手动锁定冲突时，可取消或确认本次保留锁定号码。偏好查询与管理不计次。
4. **失败与隔离**　写入失败时不提示成功，点「刷新偏好」核对实际值后再操作。另一设备修改时不会自动覆盖。删除会话保留偏好，清空偏好不改写历史卡片。临时对话默认不读偏好，即使授权也不能修改。要求记住号码时可核对后再发送，仅用于本次。游客试用版仅使用当次指令，提示登录与开启条件。

### 接口与错误处理

仅会话试用版 `write` 阶段提供，要求登录 Cookie 与 `X-CSRF-Token`。响应含 `request_id`、`enabled`、`version` 和 `items`。字段定义见 [OpenAPI](./openapi.json) 与[偏好模型](./app/preference_models.py)。

| 请求 | 行为 |
| --- | --- |
| `GET /api/v1/me/preferences` | 查询开关和版本。关闭时不查偏好表，返回空数组 |
| `PUT /api/v1/me/preferences` | 提交 `base_version` 和 `enabled` 切换开关。开启后可另行提交 `base_version` 和 `items` 替换整组，空数组表示清空。两种变更不能合并，每次成功版本加一 |
| `POST /api/v1/me/conversations/suggest` | 普通选号使用偏好时只加 `memory_version`，临时选号另需本次授权，走势分析不得带此版本。服务端核实后返回 `memory`，包含版本、采用的 `applied` 和跳过的 `skipped`。历史卡片以当时的记录为准 |

每项仅有 `color`（`red` 或 `blue`）、`num`（红球 1–33、蓝球 1–16）、`choice`（`keep`、`like` 或 `exclude`）。最多保留六红一蓝，排除后至少可选六红一蓝。偏好表不接收聊天原文、生日或号码单。

- 409 `MEMORY_LOCK_CONFLICT` 在计次前返回。用户确认后带 `confirm_locked: true` 和新的请求编号重新提交同一组条件。
- 409 `MEMORY_DISABLED`、`MEMORY_VERSION_CONFLICT` 要求重新查询。生成期间关闭或变更会使旧请求无法写入会话，归还个人次数。
- 422 `INVALID_QUERY` 表示参数不合法。503 `PREFERENCE_UNAVAILABLE` 表示无法核实偏好，须先刷新再尝试修改。

### 偏好复验

在 `api/` 执行，沿用上方的 `$pgBin` 和浏览器路径。先构建会话版，游客检查还需在仓库根目录运行 `npm --prefix web run build:assistant`。

```powershell
.venv/Scripts/python.exe -m pytest -q tests/test_preferences.py
.venv/Scripts/python.exe -m tests.rehearse_preferences --pg-bin $pgBin
.venv/Scripts/python.exe -m tests.serve_account --pg-bin $pgBin --check-preferences chrome
.venv/Scripts/python.exe -m tests.serve_account --pg-bin $pgBin --check-preferences webkit
.venv/Scripts/python.exe -m tests.check_assistant --chat --pg-bin $pgBin --browser chrome
.venv/Scripts/python.exe -m tests.check_assistant --chat --pg-bin $pgBin --browser webkit
```

[双设备检查](../web/scripts/check-preferences.mjs)覆盖 A09、A17 和 A24，核对 10 次记忆变更、5 次成功生成及最终关闭且为空的偏好。[数据库演练](./tests/rehearse_preferences.py)另查同掩码账号隔离、撤销读写权限、事务回滚、并发变更和退出期间的迟到操作。

<a id="temporary-memory"></a>

## I06 临时对话的单次只读授权

使用[账号会话试用版](#conversations)的启动命令。授权范围是当前新建的临时对话，可连续选号。收起助手后再打开仍是这次对话。结束后重开、刷新、换期或切换账号均不沿用旧授权。

1. 在普通对话开启[长期偏好记忆](#preferences)，保存「保留红球 16」。新建临时对话，确认「本次使用已有偏好」默认关闭。直接选号不会读偏好，即使随机组合恰好包含 16，也没有沿用偏好的说明。
2. 打开「本次使用已有偏好」，点「查看我的偏好」或发送「你记住了什么」。核实只读的 16，点「按我的偏好」生成卡片。普通选号同样使用本次授权。当次要求仍优先，走势分析不使用偏好。
3. 发送「以后都保留 08」。提示只用于本次，核对后再次发送。卡片同时含手动要求的 08 和偏好中的 16。输入「清空我的偏好」也不能修改账号数据。可把卡片放到图上比较，只有明确加入号码单才会保存选注。
4. 关闭开关会中止本次偏好请求，移除相关卡片、只读详情及未确认的偏好候选。其他临时卡片、手选草稿与已确认的选注不变。继续选号不再读取偏好。结束后在普通对话确认仍只保留 16。
5. 另一台模拟设备关闭长期记忆后，当前授权在下次核实时失效。重新开启账号记忆后也需要重新授权。授权失效或查询失败时，可继续手选和无偏好的临时选号。

### 授权接口

以下路径相对 `/api/v1/me/conversations`，均需 `write` 阶段、当前登录 Cookie 和 `X-CSRF-Token`。开启、读取和撤销本身不耗用选号次数。授权只放在请求体，不放进网址、浏览器持久存储或对话历史。

| 请求 | 行为 |
| --- | --- |
| `POST /temporary-memory` 发送 `{}` | 主动开启。仅账号长期记忆已开启时，返回 `temporary_grant`、`expires_in`（剩余秒数）及当前偏好状态 |
| `POST /temporary-memory` 发送 `{"temporary_grant":"…"}` | 按本次授权重新核实登录、开关和版本，只读，不续期 |
| `DELETE /temporary-memory` 发送 `{"temporary_grant":"…"}` | 撤销这一份授权，返回 `revoked: true`。可以重复撤销，不修改其他临时对话和长期偏好 |
| `POST /suggest` | 临时选号使用偏好时同时带 `memory_version` 和 `temporary_grant`。默认两项均省略。临时请求的会话编号始终为 `null`、会话版本为 0，不写入历史 |

[本机服务](./app/temporary_memory.py)使用单进程内存，试用上限为同时 256 份授权，每份最长 30 分钟。结束时页面立即丢弃授权并请求服务端撤销。若网络中断或页面意外关闭，服务端未收到撤销时，残留凭据最迟到期失效。停止服务也会清空。未新增数据库迁移或常驻清理进程。

授权无效、过期或登录不匹配时返回 409 `MEMORY_GRANT_INVALID`，登录已失效返回 403 `SESSION_CHANGED`。总开关关闭时返回 `MEMORY_DISABLED`，偏好版本变化时返回 `MEMORY_VERSION_CONFLICT`。服务端在生成前与交付前复核，未交付的旧结果退还个人次数。服务端已完成交付、仅浏览器迟收的回复仍按成功计次，撤销后页面丢弃该回复。

### 本机复验

沿用会话版构建和上述 `$pgBin`，从 `api/` 执行。每次独立使用一次性数据库。

```powershell
.venv/Scripts/python.exe -m pytest -q tests/test_temporary_memory.py
.venv/Scripts/python.exe -m tests.rehearse_temporary_memory --pg-bin $pgBin
.venv/Scripts/python.exe -m tests.serve_account --pg-bin $pgBin --check-temporary-memory chrome
.venv/Scripts/python.exe -m tests.serve_account --pg-bin $pgBin --check-temporary-memory webkit
```

[双设备验收](../web/scripts/check-temporary-memory.mjs)覆盖 A30、A31、结束后迟到的授权和生成途中撤回。[数据库演练](./tests/rehearse_temporary_memory.py)另核对同账号不同登录、同一登录多份授权、计次等待、生成中改版、关闭与退出的隔离。

<a id="rollout"></a>
## U09 开放与恢复演练

用同一次启动的临时数据库完成演练。只在启动终端输入下列命令，每条命令回车后等待终端确认，再将页面切回前台。网站没有切换阶段的接口，网址和浏览器设置也不能改变权限。页面在重新获得焦点、恢复联网、回到前台和打开账号面板时核实会话，前台每 30 秒复查一次。

| 终端命令 | 允许的操作 | 页面核对 |
| --- | --- | --- |
| `off`（默认） | 仅核实状态、退出登录 | 只显示本机记录。先保存一注、留一份草稿、收藏一组号码并圈出一个球。点击「暂停」看不到邮箱 |
| `login` | 另开放名单内邮箱的验证码、建号和登录 | 以 `alice@example.invalid` 登录，核对脱敏地址。没有导入、账号历史或同步入口。原本机记录不变 |
| `import` | 另开放经会话校验的个人读取和确认导入 | 从「我的账号」打开「导入本机记录」。核对四项，勾选并确认后查看回执。此时新选号码仍保存在本机 |
| `write` | 开放账号号码单、草稿、收藏、分析和按期删除 | 进入账号模式。用另一浏览器登录相同账号，核对导入结果和新增记录 |

**暂停与恢复**　在账号模式下模拟断网并改动草稿。保持标签页打开，在终端输入 `login`，恢复联网后确认账号选注与收藏已隐藏。输入 `off` 再刷新，本机原件仍可用。随后输入 `write`，原会话有效时重新拉取账号版本并继续同步。已发送但未收到确认的草稿沿用原请求编号，冲突仍需手选。导入需要手动重试。可以在暂停面板点「退出登录」，此时会清除本页待同步内容并撤销会话，恢复服务不会自动登录。若浏览器不允许保存加密记录，请勿刷新或关闭有待同步修改的标签页。

**截止与回放**　试用初始以北京当日为第 2026142 期样本日期，启动两小时后自动到达模拟截止。可提前在终端输入 `cutoff`。原期只读，等待开奖时仍能从「账号历史」导出图片并在第 2026143 期选号。输入 `reveal` 发布第 2026142 期样本结果，再核实期次并进入「历史回放」。回放只取目标之前的历史，揭晓前不显示答案或账号记录。退出后重新核实期次和登录状态。

暂无当期且在账号模式时，临时试选可能包含私有收藏。进入回放前需确认清空临时试选和标记，取消则继续留在原页。游客临时试选仍按原规则保留在当前页面。

**回退边界**　切换开始即拒绝新的账号请求，等待在途请求结束才确认切换。已进入事务的写入可能在确认前提交，恢复后先核对回执与账号记录。临时停用不撤销登录，不删除数据库。Ctrl+C 停止试用会销毁临时库，不能用于演练恢复。该开关只控制本机单进程，未提供多进程或生产切换能力。

## 本轮暂定规则

| 项目 | 行为 |
| --- | --- |
| 邮箱 | 去除首尾空白，仅将域名按 IDNA 转换并小写。保留邮箱本地部分的大小写、点号和加号别名，支持常用 ASCII 邮箱名 |
| 验证码 | 六位数字，5 分钟有效，每个码最多输错 5 次。同一邮箱两次发送间隔 60 秒，滚动一小时内最多 5 次 |
| 重发与失败 | 重发使上个码与未完成的建号凭据失效。投递失败作废本次码并保留冷却。失败不改变游客号码单或草稿 |
| 首次使用 | 验证成功只签发 5 分钟内可用的一次性建号凭据。用户确认后才建号并登录。取消不会创建账号。导入需另行确认，长期记忆默认关闭 |
| 会话 | 7 天固定有效期，当前设备退出只撤销本次会话。另一个标签页收到变更后重新核实身份。登录、退出、取消和返回前台会重新判期 |
| 旧期草稿 | 跨期时原号码单只读，旧草稿可保留、复制或放弃。新期不会自动加入旧号码。登录本身不写入任何账号选号数据 |

## 接口和数据

仅在 `create_app(auth=...)` 显式注入 [AuthService](./app/auth.py) 后开放下列路由。默认 API 和游客版不挂载账号服务，游客、回放与离线构建不包含登录流程。试用程序按 `0004_imports` 迁移专属数据库，使用 `shicai_auth` 角色及随机生成的服务端密钥。普通验证码核验、建号和会话验证均由[数据库事务](./app/auth_store.py)处理。

| 同源接口 | 输入和结果 |
| --- | --- |
| `GET /api/v1/session` | 返回 `stage`、脱敏邮箱或 null，以及当前身份的 `csrf`。暂停时邮箱固定为 null，有会话时只返回退出专用的凭据。匿名状态使用独立的随机浏览器标识 |
| `POST /api/v1/auth/code` | 只传 `email`。返回 `challenge_id`、有效期和重发间隔，发码时不显示是否建过号 |
| `POST /api/v1/auth/verify` | `challenge_id` 和六位字符串 `code`。已有账号得到登录会话，新邮箱得到 `registration_token` |
| `POST /api/v1/auth/register` | 仅传一次性 `registration_token`。成功后会话写入 Cookie |
| `DELETE /api/v1/session` | 撤销当前设备的会话，清除会话 Cookie 并更新匿名操作凭据 |

所有写操作核对 Host、Origin 和当前身份的 `X-CSRF-Token`。账号状态变更后使用最新返回的 `csrf`。会话令牌只通过 HttpOnly Cookie 传递。HTTPS 模式使用 Secure、SameSite=Lax、主机专属 Cookie。试用仅允许明确指定端口的 `http://127.0.0.1` 使用非 Secure Cookie。不要与不受信任的本机服务共用浏览器环境。实现参考 OWASP 的 [CSRF 防护](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html) 和 [会话管理](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html)。

[阶段检查](./app/account_rollout.py)依据服务端匹配的操作执行。阶段未开放返回 `503 ACCOUNT_PAUSED`，有效但不在试用名单内的邮箱返回 `403 TRIAL_ONLY`。前端收到暂停信号即收起个人内容并重新核实，普通断网仍沿用离线处理。会话和登录成功响应都带阶段，匿名建号确认凭据不表示登录成功。

本机试用将会话 Cookie 限定到 `/api/v1/session`、`/api/v1/auth` 和 `/api/v1/me`，匿名凭据仅覆盖前两项。首次核实会话时清理同端口旧版的宽路径 Cookie，退出清除所有会话路径。回放仍请求省略凭据。Windows WebKit 本机验证发现仅靠请求选项仍可能附带 Cookie，因此回放验收同时检查服务器实际收到的请求头。正式 HTTPS 的主机专属 Cookie 配置没有变更，需独立验收。

数据库仅保存验证码、建号凭据和会话令牌的分用途 HMAC 校验值。邮箱键用于查找账号和限制重发。网络投递不持有数据库连接。发码时分批清理过期会话和过期一小时以上的验证码记录。响应禁止缓存，错误不回显原始请求。日志和浏览器存储不写入验证码或建号凭据。更换服务端密钥会使此前签发的凭据失效。

## 账号号码单

同时向 `create_app` 注入 `auth` 和 [`sheets`](./app/sheet_store.py) 才会注册[账号号码单接口](./app/sheets.py)。登录走 `shicai_auth`，号码单事务走 `shicai_app`。账号由会话解析，读写均需匹配该会话的 `X-CSRF-Token`，另一标签页换号后旧请求会被拒绝。

| 同源接口 | 行为 |
| --- | --- |
| `GET /api/v1/me/issues/{issue}` | 返回期号、日期、号码单版本、是否只读和按顺序排列的选注。从未建立号码单的有效期版本为 0，已删历史仍保留版本且返回只读空单 |
| `POST /api/v1/me/issues/{issue}/picks` | 新增一注，服务器分配 ID。传 `request_id`、`base_version`、严格升序的六个 `reds`、`blue` 和 `origin` |
| `PUT /api/v1/me/issues/{issue}/picks/{pick_id}` | 与新增同样的请求体，按选注 ID 修改，保留位置 |
| `DELETE /api/v1/me/issues/{issue}/picks/{pick_id}` | 请求体只传请求 ID 和基础版本。撤销时重新确认同一组号码，排在末尾 |
| `GET /api/v1/me/history` | 只列已截止且仍有正式选注的期次，按开奖顺序倒序。默认每页 20 期，`limit` 为 1–100。下一页传 `before=上一页的 next_before` |
| `DELETE /api/v1/me/history/{issue}` | 删除本账号已截止期的全部选注。请求体传操作编号、号码单版本、是否同时删除分析和分析版本 |

写入先锁账号、查回执，再锁期次、号码单与选注。最后用数据库时间核准原期，排队期间跨过截止会拒绝写入。选注、号码单版本、账号同步版本、变化记录与回执一起提交。请求体的 `request_id` 是该操作的 UUID，响应中的同名字段对应本次 HTTP 请求的 `X-Request-ID`。

从账号草稿确认新注时另传 `draft_version`。服务核对同一期的草稿版本、号码和来源，将新增选注和清空对应草稿放进同一个事务。回执重试不会清空后来写入的草稿。

收到 `VERSION_CONFLICT` 时保留试选，重新载入后旧编辑框失效。响应丢失时点「重试原操作」复用请求 ID。服务返回原受理时间、当时的同步版本及当前号码单，已移除的号码不会重新出现。正式注待重试操作只保留在当前页面内存。同一会话停用后恢复写入时，如原期仍开放，先加载最新号码单，再提供「重试原操作」，不会自动重新提交。跨期、刷新或关闭页面后请核对最新号码单或历史。

<a id="deletion"></a>

## 删除个人选号历史

1. 登录账号，打开「账号历史」中的一期，点「删除本期选注」。确认框先核对账号记录，显示期号、全部选注数和该期分析的标记数。点「取消」、关闭或按 Esc 均不会发送删除请求。重新打开时复选框仍默认不勾选。
2. 点「确认删除」后，其他设备同步时会移除这一期的账号选注，已打开的详情或图片预览会返回列表。保留的分析仍可在账号模式下从「分析记录」查看。已另存的图片、本机游客原件、未确认草稿、常用号码和其他期记录不受影响。
3. 只有勾选「同时删除本期分析标记」才清除本期分析。其他分析期即使圈了同一个历史球或连向本期也不受影响。试用按整期操作，确认后不能撤销、修改或补录。
4. 提交后收不到完整回执，保持对话框打开，点「重试原删除」可按原范围核实。返回列表或刷新页面后请重新查看账号记录，不会自动重发删除操作。

**请求与回执**　删除请求使用同源会话和 CSRF 令牌，路径中仅带期号。JSON 请求体的四个字段均必填。

| 字段 | 含义 |
| --- | --- |
| `request_id` | 本次操作的 UUID，重试时保持不变 |
| `base_version` | 当前详情显示的号码单版本 |
| `delete_analysis` | 严格布尔值，仅主动勾选时为 `true` |
| `analysis_version` | 同步得到的该期分析版本，含已清空的版本，从未保存过则为 0。仅勾选时校验 |

响应中的 `request_id` 为 HTTP 跟踪号，`operation_id` 对应请求体中的编号。另返回 `code`、`delete_analysis`、账号版本 `revision` 和 `replayed`。相同编号和内容重试取回原回执，不再次删除。换内容重试返回 `REQUEST_REUSED`。期次未截止、安排未核实、本人无该期选注、确认范围内的版本已变化，分别返回 `ISSUE_OPEN`、`SCHEDULE_UNKNOWN`、`HISTORY_NOT_FOUND`、`VERSION_CONFLICT`。

**同步与重试**　号码单的同步内容始终为空，客户端按 `removed` 判断是否已删除。随选注一起删除的分析收到同一账号版本的删除事件，附带 `history_deleted=true`。旧设备中尚未上传的这期标记可查看冲突内容，不能覆盖删除结果。独立擦空的分析仍可按最新版本编辑。重试原导入只返回当时的结果，重新预览跳过已随历史删除的分析，其他来源也不能重建它。

## 草稿、收藏与分析同步

[同步接口](./app/sync_http.py)与号码单使用相同的身份、请求校验和写入回执。三个 PUT 都传 `request_id`、`base_version` 和 `value`。首次创建版本为 0，删除传 `value: null`。客户端以实际返回的版本为准，不能用 0 覆盖已删除的记录。

| 同源接口 | 同步范围 |
| --- | --- |
| `GET /api/v1/me/changes?after=…&limit=50` | 按完整账号版本分页，范围 1–100。首次、游标过旧或超前时 `reset=true`，返回当前记录和删除版本。号码单只给出变动通知，详情另取 |
| `PUT /api/v1/me/drafts/{issue}` | 每期的主草稿，含已选、锁定、排除和来源。截止后拒绝新增或修改，仍可放弃 |
| `PUT /api/v1/me/favorites/{favorite_id}` | 一组常用号码和名称。复制到试选后独立编辑，不改动原收藏和正式注 |
| `PUT /api/v1/me/analyses/{issue}` | 按分析目标期保存范围、走势模式、圈号和连线。同一历史球可用于不同期的分析 |

[浏览器同步逻辑](../web/src/data/syncReplica.ts)在登录、回到前台、联网或手动刷新时拉取变化，前台每 30 秒检查一次。全部分页读取成功后才更新内存中的游标。多端同时修改同一项时展示两份内容，由用户选择「采用账号版本」或「保留本页版本」。已截止的草稿不能强行覆盖。

在已打开的网页上断网后，待同步的草稿、收藏和标记会用当前会话派生的密钥加密，暂存在本标签页的 `sessionStorage`。同一会话刷新后可重试。存储不可用时仅留在页面内存。请等同步成功后再关页、退出或换号。此功能不支持断网启动网站。

<a id="import"></a>

## 游客记录导入

1. 在一个浏览器先用游客模式保存一注，收藏并命名，再留一份未确认的草稿，给走势图加一个圈。用另一个浏览器登录，在同一期账号草稿选择不同的号码。
2. 回到第一个浏览器，用同一个邮箱登录。同一邮箱再次发码需间隔 60 秒。每次主动登录成功且当前数据来源有本机记录时，弹窗列出脱敏邮箱、选注和草稿数、收藏组数、分析期数与标记数。三类默认都不勾选。刷新页面或其他标签页恢复会话时不会反复弹出。
3. 试点「暂不导入」、关闭按钮或按 Esc，账号仍登录，本机记录不变。之后点「我的账号」→「导入本机记录」可重新预览。勾选的类别只在点「确认导入」后上传。清理浏览器数据可能丢失本机记录。
4. 勾选「选号记录」，比较两端的号码、来源、锁定与排除规则。选择「两份都保留」会把本机版另存为账号草稿副本，账号主稿不变。「保留账号草稿」跳过本机草稿。「使用本机草稿」明确替换账号主稿。无论选哪种，本机原件都保留，草稿不计入正式注。
5. 在任一设备打开「我的账号」→「导入的草稿」查看并存的副本。复制到同一期会带入规则，跨期只复制号码与来源。若本期已有账号草稿，先确认替换。主稿仍在账号选号行，已截止的主稿可从账号往期草稿查看。

| 类别 | 本机试用时的合并规则 |
| --- | --- |
| 选号记录 | 只接收当前可编辑期，已截止或期次待核实的选注和草稿留在本机。同一组合只保留一注，新增选注按原次序追加。相同草稿含来源和规则只保留一份 |
| 常用号码 | 同名同号跳过，同号不同名可分别保留 |
| 走势图标记 | 按目标期导入圈号、连线、范围和视图，账号已有该期分析时保留账号原图。本机历史快照不上传，账号回看时重新读取公开历史 |

**确认接口**　`POST /api/v1/me/imports` 只在账号试用版提供。请求带当前会话的 CSRF 令牌、`request_id`、`source_id`、预览时的账号游标 `base_version` 与四个数组 `picks`、`drafts`、`favorites`、`analyses`。未选类别传空数组。每次上限暂按 500 注、1 份草稿、500 组收藏、100 期分析且共 1000 个标记。超过上限的类别留在本机。回放、显示偏好和账号长期记忆不参与。

<a id="retry"></a>

### 逐项回执和中断重试

1. 提交后逐项核对结果。圈号和连线各算一项。部分未新增时可勾选「只看未新增的记录」。关闭后从「我的账号」→「上次导入结果」回看，当前页面只保留最近一次结果，刷新、退出、换号或发起新导入时清除。
2. 网络中断或未收到完整回执时，点「重试原导入」或「稍后处理」。同一标签页刷新后，在「我的账号」→「导入本机记录」核对之前确认过的号码、草稿处理方式、收藏和标记。只在点重试后原样重发，不加入后来编辑的内容。
3. 如果已写入，重试只取回原结果。即使后来改过或删除过账号记录，也不会重建。如果首次送达已跨截止，原期的选注和草稿留在本机，不顺延到新期。有效收藏及已开放期次的标记仍可导入。
4. 想改选范围，可点「放弃重试，重新预览」并确认。此操作不撤销已写入的内容。待重试请求与普通同步队列分开加密，暂存于同一登录会话的当前标签页。存储不可用时仅在页面内存保留。收到有效回执、明确拒绝、放弃或退出后清除，关页前请先核实结果。

**响应约定**　响应的 `request_id` 对应本次 HTTP 跟踪号，`operation_id` 对应请求体中的 `request_id`。按请求顺序返回 `items`，每项包含 `kind`（`pick`、`draft`、`favorite`、`mark`）、`local_id` 和 `status`。`imported` 与 `skipped` 相加等于项数。只有新增或替换时账号版本 `revision` 才推进一次。相同账号、相同操作编号和相同内容的重试返回 `replayed=true`、首次处理的版本和逐项结果，不代表账号当前状态。

| 状态 | 含义 |
| --- | --- |
| `imported` | 已按确认的方式写入 |
| `duplicate` | 同来源已处理或已有相同记录，跳过 |
| `conflict` | 来源内容有变、草稿目标不符或分析冲突，不覆盖 |
| `closed` | 该期已不能接收选号，或目标分析期尚未开放 |
| `unknown_issue` | 期次不存在或安排待核实 |
| `invalid` | 分析范围或端点期次不符合规则 |

同一期分析保持完整，冲突时不拼接新旧图形。不同期分析及其他类别独立判定。新请求若预览版本过期，整批返回 `VERSION_CONFLICT`。相同编号换内容返回 `REQUEST_REUSED`。重试 U06 旧请求缺少逐项状态时返回 `IMPORT_RECEIPT_UNAVAILABLE`。这三种情况都需要核对账号后重新预览。请求结构错误时整批拒绝，数据库异常时整批回滚。

## 复验

先构建账号试用版。在 `api/` 下执行以下命令，每次自动化试用使用独立随机端口和空库。浏览器脚本使用仓库的 Playwright，WebKit 需要对应版本的运行文件。跨期和过期由测试进程通过私有管道控制，网站没有切换时钟的接口。

```powershell
.venv/Scripts/python.exe -m pytest -q
.venv/Scripts/python.exe -m tests.rehearse_auth --pg-bin $pgBin
.venv/Scripts/python.exe -m tests.rehearse_sheets --pg-bin $pgBin
.venv/Scripts/python.exe -m tests.rehearse_sync --pg-bin $pgBin
.venv/Scripts/python.exe -m tests.rehearse_import_migration --pg-bin $pgBin
.venv/Scripts/python.exe -m tests.rehearse_imports --pg-bin $pgBin
.venv/Scripts/python.exe -m tests.rehearse_history_deletion --pg-bin $pgBin
.venv/Scripts/python.exe -m tests.serve_account --pg-bin $pgBin --check chrome
.venv/Scripts/python.exe -m tests.serve_account --pg-bin $pgBin --check-sheets chrome
.venv/Scripts/python.exe -m tests.serve_account --pg-bin $pgBin --check-imports chrome
.venv/Scripts/python.exe -m tests.serve_account --pg-bin $pgBin --check-retry chrome
.venv/Scripts/python.exe -m tests.serve_account --pg-bin $pgBin --check-deletion chrome
.venv/Scripts/python.exe -m tests.serve_account --pg-bin $pgBin --check-rollout chrome
.venv/Scripts/python.exe -m tests.serve_account --pg-bin $pgBin --check-boundaries chrome
$env:PLAYWRIGHT_BROWSERS_PATH = (Resolve-Path ../web/node_modules/.cache/p09-browsers).Path
.venv/Scripts/python.exe -m tests.serve_account --pg-bin $pgBin --check webkit
.venv/Scripts/python.exe -m tests.serve_account --pg-bin $pgBin --check-sheets webkit
.venv/Scripts/python.exe -m tests.serve_account --pg-bin $pgBin --check-imports webkit
.venv/Scripts/python.exe -m tests.serve_account --pg-bin $pgBin --check-retry webkit
.venv/Scripts/python.exe -m tests.serve_account --pg-bin $pgBin --check-deletion webkit
.venv/Scripts/python.exe -m tests.serve_account --pg-bin $pgBin --check-rollout webkit
.venv/Scripts/python.exe -m tests.serve_account --pg-bin $pgBin --check-boundaries webkit
```

- [隔离库验收](./tests/rehearse_auth.py)覆盖并发发码、重复验证与建号、等待行锁期间过期、旧码失效、错误上限、限量清理、单设备退出及权限隔离。
- [浏览器验收](../web/scripts/check-account.mjs)在第 2026142 期保存一注、试选红球 03，依次模拟取消、错码、过期、重发和跨期。第 2026143 期返回验证和建号流程，能找回旧期一注及未确认的 03。另验证刷新、换号、跨标签退出、已有账号再次登录和同一期草稿恢复。每次运行结束核对两个模拟账号、零个有效会话、零条上传的个人记录。
- [号码单隔离库](./tests/rehearse_sheets.py)覆盖失败回滚、并发重试、重复号码、等待选注行锁跨截止、历史分页及删除后不恢复。
- [同步隔离库](./tests/rehearse_sync.py)验证游标分页、清理旧变更后全量读取、删除后拒绝旧写入、排队跨截止和确认草稿的事务回滚。
- [A21 浏览器验收](../web/scripts/check-sheets.mjs)在两个独立浏览器环境中验证五注、修改、删除和撤销、丢响应重试、版本冲突和排队跨截止。跨期后逐球对比全部五注，验证原期本机草稿和未确认候选均未进入历史，查看历史和预览图片保留新期草稿。另以脱敏后显示相同的另一邮箱验证账号隔离。
- [A14、A23 浏览器验收](../web/scripts/check-sync.mjs)在同一流程中覆盖双端改稿、断线重连、收藏复制和跨期连线。最后核对两个账号、零个有效会话、一张账号号码单、五注、两条账号草稿、一组收藏和两期分析。
- [回执迁移](./tests/rehearse_import_migration.py)验证升级、保护性降级、状态数组约束和账号隔离。
- [导入隔离库](./tests/rehearse_imports.py)覆盖同账号并发、整批回滚、排队跨截止、过期预览、主稿与副本独立、删后不恢复、过期游标和账号隔离。另验混合结果、零版本回执、旧回执与原请求重放。
- [A10、A26 浏览器验收](../web/scripts/check-imports.mjs)核对跳过和关闭零上传、按类别导入、冲突选择、双端反复同步、原始 IndexedDB 记录和换号隔离。最终检查两个账号、零个有效会话、一注、两份草稿、一组收藏和一期分析。
- [A27 浏览器验收](../web/scripts/check-retry.mjs)用同一手机视口切换两个脱敏显示相同的账号。丢失响应后重试取回 5 项成功回执。另一账号首次送达已跨期，3 项成功、2 项截止。手机端验证回执回看和筛选，双端核对同步结果和记忆状态。结束时共两个账号、零个有效会话、一注、一份草稿、两组收藏、两份账号分析和四个标记。
- [删除隔离库](./tests/rehearse_history_deletion.py)覆盖截止与封存、事务回滚、并发修改、旧游标、重放导入和离线写入。U08 使用独立聊天样本。另用 [I07-A 会话演练](./tests/rehearse_assistant_operations.py)在隔离库实际生成候选并确认保存，停用助手后删除第 142 期选注与分析，验证第 143 期圈号、收藏和普通会话全部保留。
- [A22、A28、A29 浏览器验收](../web/scripts/check-deletion.mjs)在手机和电脑视口验证取消、两种删除范围、重试原删除、旧设备恢复联网、旧页补录失败以及重试原导入。两个账号的第 2026142 期均无选注，账号分析合计保留 3 份、4 个标记。
- [阶段与恢复](../web/scripts/check-rollout.mjs)验证测试账号分步开放、正式注丢响应后恢复手动重试、离线修改、退回登录、暂停后刷新、按原请求恢复、服务端主动拒绝旧页、暂停退出及相同脱敏地址换号隔离。另在无当期时用账号收藏试选，进入回放后暂停账号，返回游客页看不到该试选和临时标记。检查本机原件、两组收藏、两注、两处标记、四条导入回执和零个有效会话。
- [A13、A18 账号回归](../web/scripts/check-boundaries.mjs)验证五注跨截止后的增改删拒绝、导出逐球一致、下一期先保存、历史回放范围与次数、回放图片仅有可见号码和退出后草稿恢复。回放请求在浏览器与服务端双向检查，结果不应携带账号身份。
- **仍待验证**　真实邮箱服务和送达率、中国大陆手机切换邮箱、实际 HTTPS 代理和 Cookie 配置、公开发信前的来源限流与发送预算、密钥保管、隐私说明及线上容量。接入前需在真实环境另行验收。
