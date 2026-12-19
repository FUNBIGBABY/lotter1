# 拾彩本机助手试用

2026-12-19 · I01–I03、I07-A/B、I08–I12、L05–L06、AI01–AI15 · [开发计划](../docs/DEVELOPMENT_PLAN.md) · [产品规则](../docs/PRD.md#assistant) · [第 4 批迁移](./migrations/README.md#batch4) · [OpenAPI](./openapi.json)

**[AI15 条件纠错与澄清](#ai15)**　按题选择是否允许第二次理解，模型只接收原话和服务端生成的核对提示。纠错通过后仍须确认才能在本机执行。

**[AI14 多注条件核对](#ai14)**　模型按原文分句编号提交每条条件的依据和适用注序。服务端核对后展开，页面接口和存档格式保持兼容。

**[AI13 条件理解](#ai13)**　个人版先把独立的新选号原话转成只读条件，逐条确认后复用本机求解。

**[AI12 任务与交付](#ai12)**　个人版独立提问可明确要求一注或纯分析。改号和工具调用继续走各自的校验。

**[AI11 综合复测](#ai11)**　临时库演练整组改号到恢复，离线评分按整项计算。

**[AI10 回复核验](#ai10)**　个人版单独检查号码和说明，明确选号时可保留经核验的号码并重算说明。浏览器查看高亮和导出号码不新增请求。

**[AI09 多注版本](#ai09)**　同组同序改一颗球、恢复历史和比较版本均在本机完成，无需模型发送授权。

**[AI08 条件求解](#ai08)**　个人版支持本机按条件生成整组候选，模型只能申请已核验的这组号码并解释限制。默认不外发。

**[AI07 历史查询](#ai07)**　个人版支持只读历史工具。除用户确认逐期解读以外，本轮仅回传获准的统计字段。免费查询不走会话提问接口。

**[AI06 方案版本](#ai06)**　个人版会话的含号码答复新增可选 `plan`，支持查找旧版并明确选择引用。纯回看不调用模型。

**[AI05 单注工具](#ai05)**　限真实开奖个人版的金额预算模式。每次确认仅授权当前任务。上期排除、单注生成和只读解释均沿用现有会话接口。

**[AI04 模式和预算](#ai04)**　真实开奖个人版使用日、月金额预算。下文 I07-B 的固定累计次数及原输入输出限制继续适用于旧试用入口。

默认使用[本机模拟器](#operations)，不会读取模型密钥或产生真实费用。单独启用的 [DeepSeek 试用](#deepseek)有外部请求和费用，旧版须逐次确认。旧版使用固定开奖样本，真实入口使用已发布的核验结果。两者都不能预测开奖。普通游客、回放和默认账号版不挂载助手。

**[AI03 候选核算](../docs/AI_UPGRADE.md#ai03)**　个人版完整的按频次取号指令由浏览器处理，不调用接口。对携带分析授权的单注 `ask`，`checked_candidate` 在核对返回结构和文字的同时，根据原问题、实际候选与当次 `frequencies()` 复核已识别的明确条件。无候选的分析仍走原回答校验，引用上一注时增加形态陈述核对。

个人版带候选的分析提问和多注提问，由 `explain_picks` 在校验后按实际结果生成 `explanation`，签名与历史使用同一份文字。结构化选号继续使用原说明。浏览器用回复自身的 `statistics` 展示各球次数和同色并列名次。失败沿用既有错误和计费逻辑，已发出的模型请求可能计入尝试次数，不自动重试。无需改动 OpenAPI 或迁移数据库。

**[AI02 会话条件和单球纠错](../docs/AI_UPGRADE.md#ai02)**　浏览器从所引单条答复的 `suggestion.draft` 或本轮内存恢复条件。`complete` 沿用 `pick`，其他选号沿用 `locked`，再与本次锁排合并。冲突先在本机提示。纠正继承的必选时可替换原球，不解除图上的当前锁定。合并后的必选同步写入新 `ask` 的 `pick` 和 `locked`。单球编辑用原有 `reference` 和 `edit`，只传一个已确认的引用，服务端按原注约束其余六球。普通历史恢复不依赖原问题或旧编辑指令，偏好相关回复不可引用。

**[AI01 自然语言分流](../docs/AI_UPGRADE.md)**　个人版预览和提交共用 [routeAssistant](../web/src/domain/assistantIntent.ts)。单段统计在本机完成，新选号请求保留明确注数、球色、保留及排除列表。需要解读的额外条件随原文走已有提问接口。找不到引用或条件冲突时先提示。无新增接口、模型分类请求或账本字段。

**[L06 多注选号和偏好学习](#batch)**　5199 每次最多生成 5 注。保留单注接口和免费策略比较。

**[L05 多轮问答与高级分析](#live-analysis)**　5199 支持跨图表范围提问、简短追问、确认前后本机复算、免费双段对比。下文原试用入口保留原有频次与引用规则。

**[L04 个人真实开奖](../docs/PERSONAL.md)**　5199 的走势、选号和历史对话使用已发布的真实开奖快照。只将已核实结果计入历史统计。普通对话和已确认偏好单独保存，5198 的演示会话与偏好不进入真实版。工作区累计尝试上限和费用账本仍由各入口共享。启动、自动核验开奖及查看额度均不调用模型。

**[L03 个人模式](../docs/PERSONAL.md)**　普通会话及已保存的偏好在个人库内跨重启保留，临时对话不写入历史。迁移文件不含会话、偏好和费用账本。免登录，没有每日限额。DeepSeek 保留累计上限和费用预算。默认逐次确认，仅用户主动勾选后才允许在当前对话中连续发送同类请求。下文游客和账号试用规则仍适用于原入口。

## 本机运行

沿用 [API 环境](./README.md#在本机试用)和前端依赖。以下命令从仓库根目录开始。加 `--guest-limit 1` 可用一次操作验证 A15。

```powershell
npm --prefix web run build:assistant
Set-Location api
.venv/Scripts/python.exe -m app.assistant_trial --enable --web
```

打开[本机助手试用版](http://127.0.0.1:8011/)。在走势下方手选一颗球，查看「助手试用」的今日余量。点「模拟补齐」后核对原草稿和上次模拟组合。次数用尽或试用预算不足时不能再次发送，仍可手选、随机补齐、加入号码单和保存图片。对话与独立候选行仅留在本页，刷新会清除。刷新后已确认的本机号码单仍在。

只测 API 可省略构建和 `--web`。在仓库根目录另开 PowerShell 终端发送[样例](./examples/assistant.json)。此终端与浏览器各有自己的游客身份，共用总预算。

```powershell
$api = 'http://127.0.0.1:8011/api/v1'
Invoke-RestMethod -Uri "$api/state"
$quota = Invoke-RestMethod -Uri "$api/assistant/quota" -SessionVariable guest
$quota
$key = [guid]::NewGuid().ToString()
$headers = @{ 'Idempotency-Key' = $key }
$result = Invoke-RestMethod -Uri "$api/assistant/suggest" -Method Post -ContentType 'application/json' -InFile 'api/examples/assistant.json' -WebSession $guest -Headers $headers
$result | ConvertTo-Json -Depth 5
Invoke-RestMethod -Uri "$api/assistant/quota" -WebSession $guest
```

默认样本在第 2026142 期模拟截止前。样例保留红球 08、16，排除红球 03、13 和蓝球 08，返回六个红球 08、16、18、23、28、33 与蓝球 01。所选第 2026132 至 2026141 期有 10 期已核实开奖，红球总次数为 60，蓝球总次数为 10。候选只出现在响应中。

按 Ctrl+C 停止。去掉 `--enable` 重启即可演练停用。端口可用 `--port` 调整，地址固定为 `127.0.0.1`。命令行不接受自定义模型地址、密钥或外部链接。 需要运行中停用和导出日报时加 `--console`，参见[本机试用控制](#operations)。

| 启动参数 | 用途 |
| --- | --- |
| `--phase before` | 初始阶段，版本 1，可选第 2026142 期 |
| `--phase waiting` | 同为版本 1，第 2026142 期已截止待开奖，改用第 2026143 期 |
| `--phase published`、`--phase corrected` | 第 2026142 期已公布或已更正，对应版本 2、3，可选第 2026143 期 |
| `--max-concurrency` | 每进程同时执行 1–4 次模拟调用，默认 1。占满直接返回繁忙，客户端不自动排队 |
| `--timeout-seconds` | 每次模拟调用等待 0.05–10 秒，默认 3 秒。超时后取消，清理结束才释放占位 |
| `--scenario` | 仅启动时指定，默认 `ok`。可选 `invalid`、`miscount`、`timeout`、`unavailable`、`key-invalid`、`balance-low` |
| `--max-input-bytes` | 结构化输入最多 1–4096 字节，默认 1024 |
| `--max-output-tokens` | 单次输出限制 1–2048 个模拟 token，默认 512 |
| `--console` | 接受本机终端的报告和停用命令，启动时是否启用助手仍由 `--enable` 控制 |
| `--web` | 同源提供 `web/dist-assistant` 的试用页，默认只提供 API |
| `--guest-limit` | 每个游客每日可成功请求的次数，默认 3，设为 0 可停发 |
| `--budget-units` | 所有游客共享的每日模拟预算，默认 100 单位，设为 0 即关闭新请求 |
| `--reserve-units`、`--charge-units` | 单次预占上限默认 2，收到完整模拟响应后按默认 1 单位结算。预占须为正，实际费用须在 0 到预占上限之间 |
| `--postgres` | 选用已迁移的本机独立试用库，需指定连接和稳定的独立密钥 |

<a id="chat"></a>

## 聊天与候选行

按默认额度启动，或加 `--guest-limit 20` 多次试选。点击「选号助手」，电脑端从右侧打开，手机端从底部打开。关闭后仍可继续本页对话。

1. 在主行选三个红球，切至近 20 期，点「分析当前走势」。展开查看 33 个红球和 16 个蓝球的次数，待开奖和待复核行不计入统计。
2. 点「保留已选并补齐」，也可点「另选一组」只保留锁定球。两者均避开排除球。点「再生成」按原条件再次请求，每次成功计 1 次。条件已变化时请从当前行重新发起。
3. 卡片不会自动落到走势图。点「放到图上」，主行有号码时新增独立候选，主行为空时填入带 AI 标识的本机草稿。点行首切换，虚线只跟随当前行。每行可单独修改、撤销。点「加入号码单」只确认当前一注，重复保存会提示。独立候选可移除。
4. 「比较已存方案」统计本期号码覆盖情况，卡片上的「对比已存」查找最相近的一注。两者均在本机进行，不上传号码单，不占额度。

模拟模式只识别[有限中文指令](../web/src/domain/assistantCommands.ts)，例如「分析最近这一段」「保留红球 08、16，排除蓝球 05」。输入「生日 8月16日」时仅在浏览器提取月、日，改写成号码指令，须核对后再次发送。页面只提交结构化动作及必要的号码和范围，不上传原文。未识别或有冲突时先提示，不消耗次数。 DeepSeek 模式另支持[自由提问](#questions)和[引用追问](#followups)。

改稿、切换焦点或范围时丢弃在途旧结果。切期或开奖版本变更后清空本页对话和独立候选。已主动填入主行的草稿与确认过的选注仍按原期管理，不会自动带到下一期。

<a id="quota"></a>

## 游客次数与总预算

试用规则按 Q01 暂定，使用北京时间自然日。额度使用服务器实时时钟，独立于样本开奖时钟。个人次数和预算均按预占时的日期记账，次日零点自动沿用新窗口，旧请求的结算只影响旧窗口。

1. 发送前先读取 `GET /api/v1/assistant/quota`。首次读取会设置签名随机 Cookie，仅限 `/api/v1/assistant` 路径，`HttpOnly`、`SameSite=Strict`，浏览器保存 7 天。服务端按独立用途的 HMAC-SHA256 摘要区分游客。换浏览器或清除 Cookie 可能得到新身份，不能按自然人数限次。账号会话在另一套试用服务内单独计次。
2. 响应中的 `limit` 是每日上限，`remaining` 已扣除成功与待核实请求，`pending` 包括预占和结果未明。另返回下次重置时刻 `resets_at`、能否预占一整次预算 `budget_available`、开关 `enabled` 和追踪编号 `request_id`。只查询不会预占。多页显示可能有短暂差异，以发送时的服务端校验为准。
3. 发送建议时带上同一 Cookie 和一个小写 UUIDv4 请求头 `Idempotency-Key`。同一操作重发沿用原编号，即便正文变化、窗口已变或已完成，只要回执仍在，就不会重复调用或重建旧回答。响应中的追踪编号由服务器每次单独生成。参数、期次校验未通过或预占被拒绝时不会占用编号。已明确失败后，用户可主动重新发起新请求。
4. 核实额度后同时预占个人 1 次和共享预算上限。成功按请求计 1 次，返回多注也只计 1 次。繁忙或明确未受理时两者都释放。已收到模型结果但号码错误、跨期或无法交付时恢复个人次数，预算仍计入已知费用。若服务端已成功返回而页面稍后改稿、关闭或断网，成功记录仍保留。
5. 超时、调用中停用或外部费用未明时保留两项预占，不自动重发。核实后只由可信服务调用 `QuotaService.finish`，按成功或失败及实际单位结算。进程中断、结算未确认时，原预占可能仍在，先核实记录，不能直接再调。网页不提供改账入口。刷新额度失败时暂停新请求，不影响原号码单。

### 存储与重启

默认单进程内存演示，最多保留 10,000 条回执。进程退出清空额度、预算和去重记录。建议用[临时 PostgreSQL 演练](./migrations/README.md#quota)验证持久化及多实例并发。另有独立本机试用库时，先按迁移说明升级到 `0007_reports`，通过进程环境提供 `SHICAI_ASSISTANT_DSN` 和 `SHICAI_ASSISTANT_SECRET`，启动命令加 `--postgres`。连接须指定 `host=127.0.0.1`、数据库名和 `user=shicai_app`。密钥使用随机 32 字节的十六进制字符串，勿提交或放入网页。重启及各实例须保持同库、同密钥、同策略。数据库异常时停止新调用，不自动切回内存。默认最多 2 个连接，等待模型时不持有数据库连接。

只保留计次元数据。创建满 7 天后，已结算回执在新请求预占时分批清理，每次最多 32 条。未结算及未明记录保留待核实。试用中的保留期与成本单位不代表正式服务规则。

<a id="operations"></a>

## I07-A 本机试用控制与成本日报

仅使用本机模拟器。无需提供模型密钥，不请求 DeepSeek，不产生真实费用。默认服务不挂载助手。游客与账号试用分别运行，各自的额度、预算和开关独立。若多个进程共用计次库，共享预算覆盖该库中所有主体，各进程需使用相同的预算参数。

### 试用与停用

在 `api/` 下执行。试用网页需事先按上文构建，只做故障演练可直接运行第一条命令。

```powershell
.venv/Scripts/python.exe -m tests.rehearse_assistant_faults --html
.venv/Scripts/python.exe -m app.assistant_trial --enable --web --console
```

第一条命令只用进程内 HTTP 和独立内存账本，模拟每日 4 次、预算 6 单位。共发送 10 个请求，成功 2 次，8 种未成功原因各 1 次。实际进入适配器 7 次，2 个成功回复和 1 个无效回复合计结算 3 单位，超时保留 2 单位，剩余 1 单位不足下次预占。终端打印本机 HTML 路径。

第二条命令按默认额度启动游客助手。也可启动[账号会话试用版](./ACCOUNT.md#conversations)，在其终端直接输入同一组命令。

| 终端命令 | 作用 |
| --- | --- |
| `ai-off` | 立即停用本进程的生成服务，拒绝新请求，取消在途调用。已发出但费用未明的保留预占。手选、标记、随机补齐、加入号码单和存图不依赖模型 |
| `ai-on` | 显式恢复模拟助手，沿用原额度和预算。不会重发请求或恢复已取消的回答。网页按需刷新余量 |
| `report` | 查看当日请求、平均耗时、故障分布与预算 |
| `report-json` | 输出同一时点的结构化汇总，`simulated` 固定为 `true` |
| `report-html` | 每次在 `api/var/reports/` 新建独立暖色日报，浏览器离线打开，适配桌面和窄屏。导出后文件保留，由操作者按需清理 |

报告命令均可附加日期，如 `report 2026-12-14`，只支持北京时间今天及前 6 天。游客控制台输入 `exit` 或按 Ctrl+C 退出。账号试用按 Ctrl+C 退出并清除临时库。管理操作仅走本机启动终端，网站无开关、导出或报告读取接口。账号服务的 `off` 会暂停整套账号功能，单独停助手使用 `ai-off`。

### 怎样核对日报

- **当前进程**只统计建议接口的 POST，按响应时的北京时间归日，包含校验失败、重复请求、额度不足及停用拒绝。查询额度、打开聊天、普通业务和浏览器本地拦截不计入。平均耗时为全部已响应请求的服务端耗时，无请求时显示暂无。统计只保留固定分类和计数，重启后清空。
- **共享账本**按预占日跨主体汇总。已结算包含成功及确有模拟成本的失败，预占包含处理中与待核实。预算占用率为两者合计除以当前配置的每日预算。零预算时停发。剩余金额还须足够覆盖一次完整预占。未到预占步骤的请求不进账本，跨日、跨进程、重启或在途结算时，两组计数可能不同。
- **账本不可用**时仍显示当前进程的故障统计，JSON 中 `ledger` 为 `null`，不会把未知费用报成零。先核实计次库与 [0007_reports](./migrations/README.md#reports)。旧版 `0006_quota` 仍能计次。内存账本或临时数据库清除后不能还原成本。
- 故障只记固定类别。报告不包含用户标识、原始输入、球号、邮箱、凭据、追踪编号、幂等键或上游异常正文。旧报告是导出时的快照，晚到结算后可重新生成。不要把报告目录挂到静态网站。

### 接入前的本机检查

[离线适配器](./app/assistant_provider.py)把请求编码为紧凑 UTF-8 JSON。走势分析只有动作和服务端核实的汇总统计。选号额外允许组合序号、必须保留和排除的号码，可能包括用户授权后合并的偏好约束。不传原始聊天、偏好表、身份、会话历史、整份草稿、号码单和回放信息。模拟器只从编码后的数据还原所需输入。

游客和账号会话试用均可调整并发、超时、预占、模拟费用、输入和输出上限。默认并发 1，不排队，无额外常驻服务。输入超限在传输前拒绝。离线模拟按每个 UTF-8 字节 1 个模拟 token 截断输出，返回体另限 4096 字节，拒绝重复字段和不完整回复，再校验号码与统计。模拟 token 不用于推算真实价格。

`--scenario key-invalid`、`balance-low`、`unavailable` 均模拟明确未受理，释放个人次数和预占。页面统一显示服务不可用，日报区分模型凭据、服务余额和一般不可用。可用 `--max-input-bytes 1` 验证输入拦截，用 `--max-output-tokens 1` 验证无效回复有模拟成本但不扣个人次数。超时、繁忙及停用见下方故障表。

<a id="deepseek"></a>

## I07-B · DeepSeek 有限试用

普通启动仍使用模拟器。只有专用试用服务显式选择 `--deepseek`，本机有效密钥、可用账本、每日额度及本次确认同时满足时才允许发送。仅供本机使用，固定样本与模拟账号。已用固定样本核对真实响应与 token 回执，实际费用以平台账单为准。

### 运行与停用

完成前述构建后在 `api/` 执行。仅在本机用环境变量 `DEEPSEEK_API_KEY` 或单行文件 `api/var/deepseek.key` 配置密钥。优先使用进程环境，在 Windows 也支持用户环境变量。文件位于 Git 忽略的目录中，设置为仅本人可读。不要在命令行参数、聊天、代码、网页或日志粘贴密钥。没有密钥或账本异常时拒绝启动真实模式，不降级、重置或自动重试。

```powershell
# 游客助手，监听 127.0.0.1:8011
.venv/Scripts/python.exe -m app.assistant_trial --enable --web --deepseek

# 账号会话，在单独的终端中按需启动，使用一次性 PostgreSQL
$pgBin = (Resolve-Path ../test-results/u01-tools/pgserver/pginstall/bin).Path
.venv/Scripts/python.exe -m tests.serve_account --pg-bin $pgBin --conversations --stage write --port 5189 --deepseek
```

只启动服务或读取额度不会调用模型。两种模式均支持 `ai-off`、`ai-on` 和[日报命令](#operations)。每个进程单独停用，若同时运行两个入口须分别停用。关停后保留试用账本，去掉 `--deepseek` 可切回模拟。普通网页和浏览器回归命令不能通过查询参数切换模型。

### 确认和数据范围

- 页面按额度响应的 `provider` 确认模式。首次发送、补齐、分析、再生成和锁定冲突重新提交前均需确认，取消不产生外部请求。比较已存方案在浏览器完成。普通会话的旧卡显示当时的来源，不可沿用旧授权。历史回放不加载助手。
- 发送体仅在本次确认后包含 `provider_consent: "deepseek"`，账号版放在 `suggestion` 内。服务端核对本机同源、当前模式、额度和期次，快捷指令拒绝自由文本。授权字段不写入会话，也不发往模型。只有自由提问可展示经检查的模型文字。服务端逐项核对统计和组合，页面复核后才显示。候选仅在用户确认加入号码单后成为正式注。
- [传输层](./app/deepseek_transport.py)只向固定的 [DeepSeek Chat Completions](https://api-docs.deepseek.com/zh-cn/api/create-chat-completion/) 发送固定提示、动作及汇总统计。选号还包含生成序号和所需的保留、排除号码，可能包含经授权合并的偏好号码。请求头使用服务端密钥。仅自由提问额外包含本次确认的问题。追问可选一条已预览答复的摘录和号码。页面不附带其他会话历史、邮箱、账号、Cookie、逐期开奖、回放答案或整份号码单。关闭思考模式，要求 JSON，不启用工具、代理、重定向或重试。
- 普通会话使用临时账号库，只保留原规则与校验后的快照，结束试用清除。临时对话不入历史。以上仅适用于拾彩本机数据，外部处理依 [DeepSeek 开放平台服务协议](https://cdn.deepseek.com/policies/zh-CN/deepseek-open-platform-terms-of-service.html)及实际账号设置，不承诺供应商零留存。试用只使用测试号码，正式开放前另行核实公示、留存和清理政策。

### 次数和费用

本机两个入口共用[独立的 SQLite 账本](./app/deepseek_budget.py)。每次准备发往模型的请求先原子占用一个名额，**全程最多 50 次**。失败、超时、取消和进程退出不会归还已占用的总名额。到达上限即停发，重启、换账号或次日零点均不重置。未进入外部请求预占的取消、格式错误、重复编号和并发拒绝不占名额。

1. 日额度仍按北京时间统计，游客默认 3 次、账号默认 20 次。每日共享账本在真实模式使用 50 个日额度单位，每次预占 1 单位，完整响应使用 1 单位。已知失败恢复个人次数。内存与临时库仍会随试用服务退出清空。总上限独立于每日账本。
2. 固定使用 `deepseek-flash`，每进程并发 1、总超时 20 秒。快捷指令结构体最多 1024 字节，完整 JSON 最多 1800 字节。自由提问结构体默认最多 1536 字节，系统提示与用户消息合计最多 1984 字节，完整 JSON 最多 3072 字节。指定 `--max-input-bytes` 后所有动作均受该值限制（1–1024 字节）。最大输出 512 token，响应体最多 16 KiB。估算输入预留 2048 token。上游报告用量超出预定总规格时记录并暂停。真实模式不可扩大上限或替换模型地址。
3. 按 [2026-12-14 核对的官方价格](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/)以高峰未缓存输入每百万 token 2 元、输出 8 元估算，每次预留 0.008192 元，50 次共预留 0.409600 元。计量按整数微元保存，缓存命中另记。预算估算没有扣除缓存或空闲时段折扣，不保证最终价格，实际费用以平台账单为准。
4. 日报额外显示 **DeepSeek 试用累计**，即导出时全工作区的状态，查询历史日期也不回溯累计值。确认收到用量时按返回的输入、输出估算，包括结果校验失败。401、402 记拒绝，消耗尝试名额。超时、断网、用量不明的请求保留全额预占，先核对平台账单。账本不可核实时不显示虚假零费用，不重试。
5. 保留同一工作区的 `api/var/deepseek-i07b.sqlite3` 及 `.initialized` 标记。账本无账号、球号、提示、请求正文、凭据或会话编号。试用结束前保留，核对完成后按需归档。标记存在而账本缺失时停发。若同时丢失两者、还原旧备份或另建工作区，程序无法知道原累计值，须先停止使用并核对。此限制仅约束本机服务，无法限制其他客户端。

### 验收

先构建 `assistant` 和 `conversation`，准备 [PostgreSQL 16 工具](./migrations/README.md)和 Playwright 浏览器。以下命令从 `api/` 执行。默认拦截所有模型 HTTP，使用独立的临时 SQLite 账本和虚构密钥。

```powershell
$pgBin = (Resolve-Path ../test-results/u01-tools/pgserver/pginstall/bin).Path
$env:PLAYWRIGHT_BROWSERS_PATH = (Resolve-Path ../web/node_modules/.cache/p09-browsers).Path
.venv/Scripts/python.exe -m tests.check_deepseek --pg-bin $pgBin --browser chrome
.venv/Scripts/python.exe -m tests.check_deepseek --pg-bin $pgBin --browser webkit
```

[专用演练](./tests/check_deepseek.py)只有显式加 `--live` 才使用真实接口及同一份累计账本。可用 `--case A29` 单独验证账号会话和按期删除（1 次）。A07 验证两种视口下的五注图片与停用恢复（2 次）。A13 验证账号会话与回放隔离（1 次）。完整跑一款浏览器预期 4 次。任一用例异常先核对回执，避免重复消耗试用次数。

<a id="batch"></a>
## L06 · 真实个人版的多注选号和偏好学习

[个人版操作说明](../docs/PERSONAL.md#batch)。仅真实个人服务接受多注请求，沿用 `POST /api/v1/me/conversations/suggest` 的版本、幂等和授权校验。只有 `suggest`、`complete` 和不带引用的 `ask` 可在 `suggestion` 上增加整数 `count`（2–5）。省略或为 `null` 时仍按原单注协议。旧入口、单球编辑、引用和分析指令不支持该选项。

- 多注始终单独确认。快捷多注按偏好版本合并可用条件，临时对话需另行取得只读授权。自然语言多注可使用原问题和已授权的统计，不能附带偏好版本或引用。多注答复不签发单条引用。
- 服务端先扣除固定红球和排除球，计算剩余红球选足 6 个的组合数，乘以可用蓝球数。组合不足返回 409 `INSUFFICIENT_COMBINATIONS`，不占用额度。可生成时仅请求一次，按原有 token、超时、预算与累计次数约束处理，不自动重试。
- DeepSeek 多注输出只含空的 `candidate` 和有序 `candidates`，提问时另含 `answer`。统计由本机填入。校验层要求数组长度恰为请求注数，逐注检查升序六红一蓝、保留、锁定、排除和整注互异。任一不符拒绝整组，已发出的尝试仍计次。成功响应有 `result.candidate: null`、`result.candidates` 和空引用。
- 普通会话在原有一轮内保留注数、整组号码、当时的使用条件与可选偏好快照。恢复时按原条件逐注核对。浏览器本地对照已存号码，整组上图不覆盖主行，也不重复添加已有候选。用户逐注确认后才进入本期号码单。
- 学习仅在普通对话中主动发起，候选由本期个人号码单去重计数得到。出现至少两次、无同色同号偏好的球按频次降序、号码升序给出最多三红一蓝。仅写入逐个勾选并确认的「喜欢」。不传输整份号码单或学习依据。

离线联调用 `tests.check_live_batch`，在独立数据库中验证取消、单次请求、按偏好生成、上图、历史和临时隔离。固定样本真实调用需另有授权，与日常联调分离。

<a id="live-analysis"></a>

## L05 · 真实个人版的多轮问答与高级分析

[个人版使用说明](../docs/PERSONAL.md)列出问法与示例。默认图表范围只作为起点。明确指定近 N 期的单段本机统计和 AI 提问会在本机已加载的最近 100 行内寻找 N 期已核实开奖。保留首尾已核实结果之间的未核实行，避免把前后不连续的红球当作重号。起止期也可显式指定。追问默认保持被引用的范围，用户明确要求新的期数时重新计算。样本不足、范围倒置、数据未核实或引用无效时，页面提示后再调整。双范围对比在浏览器计算，区分相邻段与长短嵌套段，使用各段实际已核实量作分母，报告变化的百分点和并列项。

**发送内容。** 用户同意后，真实入口在 `ask` 的 `provider_consent`、`question_consent` 之外发送 `analysis_consent: true`。引用时另外要求 `reference_consent` 和有效签名。未带新字段的旧调用保持原有语义。只允许服务端据已发布期次计算，接口不接受浏览器指定的统计结果。原有单请求、字节、token、超时和累计预算限制不变。除原问题、操作、条件、各球次数和可选的单条引用，模型只增加下列 `analysis` 汇总。无期号、日期、逐期记录、签名、身份或完整历史。

| 字段 | 核算口径 |
| --- | --- |
| `sum`、`span` | 红球和值、最大号减最小号，各为最小、最大、均值，均值四舍五入到一位小数 |
| `odd_even`、`small_large`、`zones` | 各类红球的累计个数。01–16 为小号，三区在 11 和 22 后分界 |
| `consecutive` | 至少有一对相邻红球的期数 |
| `repeat` | 至少有一个相同红球的期对数、可比较的相邻期对数。无可比期对时不推断 |
| `skipped`、`gaps` | 跳过的未核实记录数、范围内缺失前驱的断档数 |

**回答与历史。** 服务端核对常见的频次、并列、未出、样本量、均值、范围、分布比例、连号及重号陈述。区分原候选、新候选及样本总数。发现不符时拒绝整个结果，已发出的请求仍计次，不自动重试。自由文本校验有覆盖边界。浏览器独立复算，在确认窗和回答下提供「本机核算」。历史仅在同一期次和同一开奖版本中按原范围重新计算。授权字段、问题原文和本机对比结果不入库。费用确认与单条引用的限制继续生效。

**复验。** `tests.check_live_questions` 使用独立临时库、固定号码和 HTTP 替身，见[离线命令](../docs/PERSONAL.md)。只有在已获付费授权时才单独执行 `python -m tests.check_questions --live analysis`。它最多进行两次真实尝试，固定演示样本首问取 20 期并请求一注参考，次问换到 30 期，期望红球平均和值 95.5、平均跨度 24.7。该值仅供复验固定样本。测试不接触个人记录。

<a id="questions"></a>

## I08 · 自然语言提问与选号（原试用入口）

在前述 DeepSeek 游客或账号试用版打开「选号助手」。以下演练使用固定开奖样本。

1. 输入「你可以根据过去10期中奖走势为我生成一期吗」。[页面](../web/src/domain/assistantQuestion.ts)从当前可见范围末端取 10 期已核实记录。支持「近十期」「最近 5 期」等表达。未指定期数时使用所选范围。已核实记录不足或识别出多个不同窗口时先提示，不缩短后发送。
2. 核对发送预览。只发送本次问题、操作、生成序号、49 个号码的出现次数、样本数和锁定及排除条件。未锁定的试选、会话历史和长期偏好不附带。取消保留输入，不扣次数。问题上限 256 字符，还受上述字节上限约束。请勿输入联系方式、密钥或其他个人资料。[文本检查](./app/assistant_text.py)只能拦截部分明显敏感内容。
3. 同意后发起一次请求。选号答复可以附带一注可编辑候选。问「最近10期红球02开出几次」可只返回文字。模型看不到逐期开奖顺序，不能据此计算遗漏。单轮问答不会自动附加上文。历史次数由程序计算，模型说明可能有误。展开「查看各球次数」可以核对。
4. 普通会话保留「自然语言提问」标签、范围、号码条件、统计、回答和可选候选，不存提问原文或确认字段。模型回答仍可能包含提到的号码。游客与临时问答不写入账号历史。服务器不把提问、答复写入计次账本和日报。

[浏览器联调](./tests/check_deepseek.py)使用隔离的 PostgreSQL 和模拟 HTTP，不消耗真实额度。在 `api/` 内沿用上节构建与环境，执行以下命令。

```powershell
.venv/Scripts/python.exe -m tests.check_deepseek --pg-bin $pgBin --browser chrome --case I08
.venv/Scripts/python.exe -m tests.check_deepseek --pg-bin $pgBin --browser webkit --case I08
```

[真实验收](./tests/check_questions.py)与浏览器演练分开，仅在已授权时选择运行。以下两条命令各使用一条固定问题和演示统计，最多消耗 1 次累计额度。运行 `python -m tests.check_questions --live pick` 检查保留红球 08 和排除蓝球 05，运行 `python -m tests.check_questions --live count` 核对样本中红球 02 开出 5 次。不会携带账号或历史对话。

<a id="followups"></a>

## I09 · 引用追问与连续换球

仍使用上方 DeepSeek 试用入口。实际发送一次就走一次原有的额度、费用预占和结算流程。不会为了识别指令额外调用模型。

1. 先生成一注。直接问「为什么选这一注」，或点上一张答复的「追问」后输入问题。普通问题默认独立。询问上一注时会找当前对话中最近一张可引用的候选，纯文字答复不会取代最近一注。可手动选中其他答复，也可取消引用。
2. 发送前核对当前问题、一条引用摘录（最多前 96 个字符）、参考候选、统计范围和号码条件。取消确认不会发出请求。默认沿用原范围，显式指定「最近 5 期」时只使用新范围的已核实统计。原范围超出当前图表时可先扩大范围。
3. 假设红球包含 03，且未选 09，可以说「把上一注的红球 03 换成 09，其他不变」或「换掉红球 03」。也可接着说「保留红球，蓝球换成 07」。每次精确改一球，保留另六球。原号码恰好红蓝同号时请说明颜色。遇到锁定、排除、越界或重复冲突会提示。校验通过后展示新卡，原卡和手选草稿保持不变。
4. 引用候选只问理由时，卡片列出引用号码在本次样本的实算次数。文字是模型说明，不能代替实算表。模型不会看到完整历史、旧问题、其他会话、签名、身份或逐期开奖结果。除明确引用的一条回复外，其他上下文不传。有关联偏好快照的回复不提供引用，回放仍不开放助手。

[本机校验](./app/assistant_references.py)使用进程内随机密钥对主体、会话、运行版本、期号、开奖版本、范围、答复摘录和号码签名。普通会话恢复时重新签发有效引用。游客和临时对话在页面内使用随机编号，后者另绑定本次登录。切换会话或重载后，页面不复用临时编号。无需服务端缓存临时消息。停用、重启后旧签名失效，不可当作授权重放。普通历史不保存问题原文、引用、编辑动作及授权信息。

在 `api/` 下沿用上面的构建和环境变量，离线联调每个浏览器使用 14 次替代响应，含连续换球、恢复普通会话、手动选卡、取消与临时隔离。命令禁止配合 `--live`。

```powershell
.venv/Scripts/python.exe -m tests.check_deepseek --pg-bin $pgBin --browser chrome --case I09
.venv/Scripts/python.exe -m tests.check_deepseek --pg-bin $pgBin --browser webkit --case I09
```

获授权后可单独运行 `python -m tests.check_questions --live follow`。固定演示数据，最多 3 次付费尝试，依次生成一注、追问 08 的频次、只改蓝球，失败即停。

<a id="trends"></a>

## I10 · 走势统计与历史查询

游客助手、账号普通会话和临时对话都支持本机查询，模拟和 DeepSeek 两种模式均可用。输入被识别为查询后，输入框上方会显示「本机统计 · 不计次数」。指定范围、号码或票据无效时保留输入并提示修正。页面仅使用已加载的演示数据，查询不发送网络请求，不占个人次数、模型预算或真实调用上限。生成、修改、解释等仍走原来的指令或提问流程，使用 DeepSeek 前逐次确认。

| 操作或问法 | 结果 |
| --- | --- |
| 点「走势统计」或问「近 10 期红球 02 出现几次」 | 查看冷热、开出次数和当前遗漏。点「查看明细」切换球色、指标和号码 |
| 「蓝球 07 遗漏多少期」「最近三十期和值、奇偶和三区分布」 | 查看单球的范围内最近开出期、红球和值图和比例条 |
| 「第 2026141 期开了什么号码」「2026132 至 2026141 期逐期开奖」 | 展示期号、日期和分色号码。逐期列明和值、奇偶、大小、三区、连号和重号 |
| 「上一注在过去 50 期出现过吗」「当前试选查重」「已存第一注和历史重合吗」 | 使用明确指定的票据，指代候选时优先使用已选择的候选，再取当前会话同一期次与开奖版本的最近一注 |
| 「10 15 20 28 32 33 + 01 在近 30 期出现过吗」或点候选旁的「查历史」 | 六个红球和一个蓝球分别按同色核对。七球一致才算完全相同。明细依重合总球数降序排列，并列先列最近一期 |

默认使用图上所选范围。指定「近 N 期」时，个人版单段查询取最近 N 期已核实开奖并保留中间缺口，演示版取末尾 N 行。指定起止期时含两端。候选旁的「查历史」直接核对全部加载记录。单次上限 100 期，若只加载 99 期，询问 100 期会提示上限，不自动缩短。明细中的近期期数和起止选择只影响明细，不改原答复、图表、候选或号码单。逐期记录每次追加 10 条。

只统计已核实且号码合法的开奖，标出跳过的记录和期次断档。冷热按同色次数比较，并列等同。遗漏从末期倒数连续未开的期数，末期开出记 0，末期未核实显示未知，遇到缺口或统计起点仍未见开出只给下限。红球 01–16 为小、17–33 为大，三区依次是 01–11、12–22、23–33。连号为同期开奖相邻的红球，重号只比较前序关系连续的两期已核实红球。历史重合只说明样本中的记录，不代表未来概率。

本机卡片不进入账号历史或后续模型引用。刷新、切换会话、切期或开奖版本变化即清除。验证时按下方的 `tests.check_assistant --chat` 和上文的 `tests.check_deepseek --case I09` 离线脚本检查两种浏览器。脚本在本机查询期间监听所有请求，核对额度不变、完全相同与部分重合、范围切换和小屏布局。

<a id="strategies"></a>

## I11 · 个性化选号与多注比较

在游客助手或账号会话中点「策略选号」，勾选一至三种策略。可选择保留已选号码、沿用已授权的账号偏好，或在「本次条件」填入「保留红球 08、16，排除蓝球 05」。点「生成并比较」后，点「对比明细」同时查看各注号码与两两重合。也可直接在聊天框输入以下指令。

| 示例 | 本次操作 |
| --- | --- |
| 比较三种选号策略 | 均衡、热号、分散各一注 |
| 这次不要红球 08，按均衡和热号策略各选一注 | 本次排除红球 08，保留长期偏好原值 |
| 按我的偏好给我三注，比较一下 | 要求有可核实的已存偏好。游客或未授权时提示所需操作 |
| 忽略偏好，按均衡策略选一注 | 本次不读取或更新账号偏好 |
| 只保留锁定，按分散策略选两注 | 可替换未锁定的试选号码，继续避开手动排除 |

均衡尽量达到红球奇偶 3∶3、三区 2∶2∶2。热号按图上当前范围内已核实样本的同色开出次数从高到低选，缺少有效样本时提示。分散优先使用本期号码单和本批其余候选中出现较少的同色号码。多注未指定策略时按均衡、热号、分散依次取用。历史频次只作说明，任何策略都不能提高中奖概率。

- 未选齐时默认保留已选，已选齐时默认只保留锁定。手动锁定与排除始终生效，单次明确条件优先于长期偏好。无法同时满足的硬条件先提示。「喜欢」只在有空位时尽量采用。卡片说明采用和跳过的偏好。长期规则与锁定冲突时先确认，取消不出号，选择「本次保留锁定」会再次核实授权。
- 单批最多三注，跳过本期已存与同批完全相同的组合。条件不足时说明缺少方案的原因。「再来一组」使用当前图上条件和原单次要求，优先避开上一批，无法避开时明确说明。号码单及历史统计均按生成时的快照比较，红蓝分开计算。
- 点「查历史」在本机核对指定一注。点「放到图上」前重新检查手动限制，临时只读结果还须复核授权。手选草稿已有号码时保留原稿，使用独立候选行。加入号码单仍须用户主动确认。
- [普通会话](./ACCOUNT.md#preferences)可以点「记住本次条件」，再次核实后确认保存，只写入明确指定的选号条件。开启记忆、生成号码、点「不保存」都不会自动写入这组条件。[临时对话](./ACCOUNT.md#temporary-memory)默认不用偏好，需主动开启只读授权。撤销或失效后清除相关卡片及未确认候选。
- 浏览器识别到策略意图会显示「本机策略 · 不计次数」。无效注数、条件或混合记忆写入会在本机提示。额度用尽仍能比较。策略不调用模型，不作为后续模型引用，也不归档。核实偏好使用既有接口，既不上传号码单也不发送策略问题。需要模型解释或单注生成时仍按原有流程逐次确认。

离线验收复用 `tests.check_assistant --chat`、`tests.serve_account --check-preferences` 和 `--check-temporary-memory`。覆盖桌面及手机、核实次数、冲突取消与重试、单次条件转长期的单独确认、跨设备版本变化、撤权清理和草稿保护。

<a id="acceptance"></a>

## I12 · 综合验收

[第 40 轮报告](../docs/ASSISTANT_ACCEPTANCE.md)记录固定用例、计费口径、回归范围和性能样本。使用 API 开发环境在 `api/` 运行以下命令。

```powershell
.venv/Scripts/python.exe -m tests.check_assistant_acceptance
.venv/Scripts/python.exe -m pytest -q tests/test_assistant_answer_quality.py tests/test_assistant_acceptance.py
```

- [验收脚本](./tests/check_assistant_acceptance.py)在进程内调用试用 API，默认只连接 HTTP 替身。先做五步固定问答，再用独立临时账本演练鉴权失败、余额不足、回答错误、超时、重复提交、停用及恢复。输出 JSON 只包含步骤名、耗时、原因分类和计量汇总。
- 新回答交付前，除结构和保留、排除规则外，还检查常见中文开奖次数、统计期数、中奖承诺和换球说明。换球需与前一注恰好相差一颗球。校验失败返回 `INVALID_SUGGESTION`，不交付候选或写入新回合。已返回的外部用量仍计入试用成本。未决请求保留预占。
- 只有获得真实试用授权并确认预算后，才可显式追加 `--live`。命令先通过离线验收，再检查已有累计账本、标记和至少五次余量，使用演示数据最多尝试五次。执行期间暂停其他试用请求，发现并发、未决、答案或计量异常即停。没有自动重试。勿加入自动测试或发布脚本。
- 在 `web/` 构建 `build:assistant` 和 `build:conversation` 后运行 `npm run measure:assistant`。可用 `-- <游客目录> <账号目录>` 指定独立构建。脚本按文件计算 gzip 体积，并对当前检出的前端算法运行固定样本。

<a id="ai15"></a>

## AI15 条件理解的单次纠错

[原接口](#ai13)增加可选严格布尔值 `repair_consent`。省略或传 `false` 时保留单次请求和原响应字段。只有 `smart`、`deep` 接受 `true`，仍要求 `plan_consent: true` 和 DeepSeek 授权。拒绝客户端指定下一步、费用票据、反馈或返回次数。

在授权纠错并正常返回时，服务端额外提供两个字段。模型不能指定这两个值。

| 字段 | 含义 |
| --- | --- |
| `requests` | 已发送的请求数，1 或 2。首次通过、明确澄清或不支持时只发送一次 |
| `repair_reason` | 首次方案被拦截的原因。无拦截为 `null`，否则为 `schema` 结构、`scope` 任务范围、`target` 注序、`evidence` 原文依据、`ball` 球号、`measure` 指标或 `conflict` 冲突 |

- 第一次只发送 [编号分句](#ai14)。只有结构可识别、意图为 `ready`、未夹带额外字段且可纠正的方案才考虑第二次。已知冲突、待定归属、不能表达的跨注数值比较直接停止。拒答、工具指令、无法解析的消息、超时和不确定账单不触发纠错。
- 第二次携带原来的 `clauses` 和 `feedback`。后者仅有 `reason`、固定的 `instruction`、从原话可直接确定的 `explicit_targets`。不转发首次回答、推理或异常。重新校验整份提案，先前可核实的单一分句引用不能直接消失。即使原文引用齐全也要独立检查语义。
- 若已知首次方案错误且无法继续，或第二份条件仍未通过核验，返回空的 `clarify`，不提供残缺的规则。模型明确返回的 `clarify` 或 `unsupported` 也必须为空。响应封装不合法仍可能返回 502。若纠错时服务商拒绝凭据或余额不足，返回 503，首笔用量保留。
- 两次共用请求编号及 30 秒或 90 秒总时限。每次均重新检查停止信号、当日、当月及任务预算。第二步只绑定本任务首笔已结算的失败票据，不能跨模式复用，不能接在未决记录之后。确认后执行的本机求解独立于上述两次请求。详见[实测记录](../docs/AI_UPGRADE.md#ai15)。

在 `api` 下执行 `python -m pytest tests/test_plan_repair.py tests/test_plan_sources.py tests/test_personal_budget.py`。浏览器联调沿用 `--interpret`，请求由本机模拟。

<a id="ai14"></a>

## AI14 多注条件与原话引用

页面沿用 [AI13 接口](#ai13)。以下变化限于 `/plan` 的内部处理。服务端按顺序将本次输入拆成从 1 编号的 `clauses`，保留原有标点、空格和数字。将分句按序拼接可还原原话，输入仍须通过现有隐私、字节和计费检查。

模型返回 `ready` 时提供总注数、统计期数和条件。每条条件内的 `targets` 表示适用注序，`sources` 指向支持该条件的原文分句。二者相互独立。例如第 4 段说第一、三注都要保留红球 09，对应的内部条件为

```json
{"targets":[1,3],"kind":"keep_red","values":[9],"soft":false,"sources":[4]}
```

- 共同条件及整组关系用 `[0]`，不能混入其他注序。多个指定对象按注序展开，共用同一原文摘录。展开后合计最多 40 条。不允许重复或越界的序号、缺失引用、部分交付或夹带其他字段。澄清和不支持都要清空注数、期数与规则。
- 摘录从当前输入取回。跨分句引用保留中间原话，单条最多 160 字。省略主语时仅在同一句内按相邻的明确对象补足依据。注序、注数和样本期数不能充当指定球号。明确相互矛盾的归属应拒收。仍需在预览中检查复杂省略、例外和未识别的语义。
- 硬条件预检复用求解器的可选号码、范围、共用与单注交集、跨注重号和蓝球分配检查。只检查无需开奖与试选就能确定的冲突，不搜索号码，不承担最终可行性判断。确认后才合并图上锁定、排除和历史数据，执行完整求解和逐注验算。
- 本机报告新增 `PLAN_TARGET`（目标注序或引用错位）、`PLAN_CONFLICT`（可提前确定的条件冲突）与 `PLAN_MEASURE`（有序蓝球数值、和值或跨度区间与要求不符）。只累计失败阶段，未开启纠错时外部错误仍为 `INVALID_SUGGESTION`，报告中不含输入或回复。

离线测试可在 `api` 目录运行 `python -m pytest tests/test_plan_sources.py tests/test_intent_plan.py tests/test_plan_http.py tests/test_ticket_solver.py`。浏览器沿用 `--interpret` 模拟接口，覆盖逐注对照、颠倒注序时拒收和历史恢复。

<a id="ai13"></a>

## AI13 条件理解与确认

`POST /api/v1/me/conversations/plan` 只允许已启用个人预算的真实开奖服务从本机同源调用。使用现有会话、`X-CSRF-Token` 和新的 `Idempotency-Key`。基础请求正文包含 `message`、`agent_mode`、`provider_consent: "deepseek"`、`plan_consent: true`。最多 2,000 字，仍需满足对应模式的发送长度、时间和费用上限。不得添加会话、偏好或候选。默认只允许一次理解请求，[AI15](#ai15) 可单独允许一次纠错，停止使用同一编号调用 `/stop`。

- 响应返回 `request_id`、`status`、`spec`、`periods`、`evidence`。只有 `ready` 可携带 1 至 5 注的 `SolveSpec`，每个条件必须有一段原文连续摘录，顺序与条件一致，逐条最多 160 字。`periods` 为近 1 至 100 期或空，空表示沿用当前范围。
- `clarify` 和 `unsupported` 都必须清空条件、期数和摘录。未知字段、错误注序、伪造原文或混入候选等会被拦截。已发送的失败请求也可能计费。服务端不执行此响应。
- 用户逐条核对后，浏览器以原 `/suggest` 协议提交 `solve_spec` 和本机选定的统计范围。此步 `message` 为空，无模型授权、摘录或外部调用。成功后只在普通对话中记录求解结果。
- 原文摘录优先逐字匹配。只在空白与全半角差异下能唯一定位时恢复原始连续片段，不拼合空格隔开的数字。指定保留或排除的球号必须出现在该条摘录中，多条条件可以引用同一段原文。
- 校验失败对外仍为 `INVALID_SUGGESTION`。本机报告只按失败阶段汇总为 `PLAN_ENVELOPE`（响应格式）、`PLAN_SCHEMA`（结构）、`PLAN_SCOPE`（任务、期数或注数）、`PLAN_EVIDENCE`（原话）、`PLAN_BALL`（指定球号的依据），不记录原文或模型回复。

在 `api` 目录运行 `python -m pytest tests/test_intent_plan.py tests/test_plan_http.py` 验证协议和鉴权。个人版构建后，使用 `python -m tests.check_live_questions --interpret --browser chrome --pg-bin <PostgreSQL-bin>` 进行隔离联调，浏览器也可指定 `webkit`。此入口模拟模型，不使用真实密钥。

<a id="ai12"></a>

## AI12 独立提问的交付要求

`suggestion.expected_output` 可省略。仅限带 `agent_mode` 的个人版独立 `ask`。不得与引用、编辑、批量、工具、历史分析或条件求解混用。旧请求保持原行为。

- `ticket` 要求恰好一个合法的 `candidate`。仍须通过锁号、排除和说明核验。
- `analysis` 要求没有候选。页面发起独立分析时使用空试选，原注解释另走 `explain_ticket`。
- 两者均不接受 `candidates` 数组。适配器按枚举增加固定指令，服务端在展示和保存前检查结果。交付类型冲突返回 `INVALID_TICKET`，不自动重试。已外发的请求仍按账本计费。
- 字段不进历史，不放进后续引用。浏览器再次检查候选与本次确认是否相符。只在本机求解时不带模型授权或问题原文。

运行 `python -m pytest tests/test_expected_output.py` 可离线复核协议。浏览器联调覆盖确认窗、模拟供应商返回多余号码时的拒绝、历史恢复与禁止外发。

<a id="ai11"></a>
## AI11 离线复核

个人版普通单注工具沿用 `generate_ticket` 权限。保留完整原文、确认范围和号码条件。只读解释核对原候选，新注内最高频及是否保证中奖由服务端回答。遇到未通过核验的可选历史解读，仍可交付已核实的数据。未放宽号码、身份、范围或扣费检查。

在 api 目录运行 `python -m tests.check_live_questions --journey --pg-bin <临时测试用的 PostgreSQL bin 目录> --browser chrome`，再换成 `webkit`。通过临时个人库和模拟供应商运行桌面与手机尺寸，覆盖五注求解、指定改号、高亮、匿名 PNG、撤销、对比、找回、临时会话隔离与刷新。此命令不发送真实模型请求。

[评分器](./tests/agent_evaluation.py)仅接收逐步脱敏的 JSONL，每行一个对象，字段如下。任何多余字段、重复键、步骤缺失或重复均报错。运行 `python -m tests.agent_evaluation results.jsonl --expect-tasks 87 --expect-turns 122` 检查本轮首测分母。

| 字段 | 含义 |
| --- | --- |
| group, task, step, steps | baseline、novel、modes 三选一，组内任务编号、步骤序号、预计总步数均为正整数。每个配置一项独立任务。 |
| mode, route, grade | quick / smart / deep / local，local / direct / tool，full / partial / miss / blocked。由复核者独立评分。 |
| ms, rss_kib | 等待毫秒、进程峰值工作集 KiB。 |
| calls, failed, micro_cny, held_micro_cny | 本步外发、失败、估算费用和未决金额，费用单位为百万分之一元。纯本机步骤四项均为零。 |

按组内任务汇总，含一次实际外发就算使用过模型，所有步骤都完整才算完成。跨路径任务会在途经的各分类中出现，不能相加作总数。分组结果及局限见[实测记录](../docs/AI_UPGRADE.md#ai11)。

<a id="ai10"></a>
## AI10 号码与说明核验

真实开奖个人版沿用现有请求、授权和回复结构。仅模型返回时对完整的 6 个不同整数红球（1–33）排序。不补号、不去重、不转换类型。蓝球、注数、重复组合、保留和排除、明确的形态条件、改号与样本统计继续核验。浏览器请求、签名引用和历史快照仍要求规范顺序。

明确选号且独立检查通过时，原说明中可核实的次数、和值、奇偶等数值错误可由本机替换，显示「原说明未通过核验，已按实际号码重新核算。」随后给出实际结果。只问理由、中奖承诺、隐私、危险格式或换球说明与操作矛盾时不按此规则保留号码。工具生成、历史分析和条件求解仍使用各自的工具结果与回退标识。

| 个人版普通模型回复 | 浏览器处理 |
| --- | --- |
| 502 `INVALID_TICKET` | 提示核对号码格式、注数或条件，不显示不合格号码 |
| 502 `INVALID_EXPLANATION` | 说明未通过核验，无法单独交付候选，建议查阅本机统计 |
| 502 `INVALID_SUGGESTION` | 其余无法确认的结构、隐私或统计问题，不展示上游原文 |

尝试已外发时仍可计费，不会自动重发。查看已有卡片、展开明细、查图和导出无需模型授权。临时高亮和显示方式不属于 API 字段。[服务端回归](./tests/test_agent_replies.py)覆盖不同模式、签名、错误码和结算。

<a id="ai09"></a>
## AI09 多注改号与恢复

`POST /api/v1/me/conversations/revise` 只供真实开奖个人版的普通对话追加版本。校验本机同源、当前会话、CSRF、来源及当前期号。沿用 `conversation_id`、`base_version`、`issue`、`generation`。另附以下字段。

| 字段 | 含义 |
| --- | --- |
| `source_version` | 来源答复在普通对话中的轮次，包含没有号码的轮次 |
| `source_plan` | 来源组的 `set_id`、按原顺序排列的 `ticket_ids`、`revision` 和 `parent_revision` |
| `current` | 本次图上的锁定与排除，`pick` 和 `locked` 相同 |
| `position`、`edit` | 改号使用，从 1 开始的注序，以及 `color`、`remove`、`replace_with`。自动选出的替换值也须明确提交 |
| `restore_version` | 恢复使用，目标答复的会话轮次，不能同时传改号字段 |

服务端从同一用户和对话的不可变卡片读取原注，不接收替换后的整组、原提问或授权信息。确认时的会话版本必须一致。旧卡没有持久化标识时按 AI06 规则派生。新版本号为同组已分配最大版本加一，父版为被修改或被撤销的那一版。改号只替换指定颜色的一颗球。恢复直接采用同组目标版的整组号码，不覆盖任何旧版。

服务端与网页分别复核原选注、锁定、排除、注序、同组去重和原有条件。保留原始样本，重算偏好达成状态。冲突返回 `BATCH_CONFLICT`，来源失效返回 `REFERENCE_UNAVAILABLE`，并发改动返回 `VERSION_CONFLICT`。成功返回 `request_id`、`conversation` 和 `turn`。旧基线重复提交不能再追加。网页还会比对实际回执与预览。

临时会话在浏览器内生成新版本，不调用该接口。版本比较只读。引用长期偏好的原卡不作为版本来源。预览、改号、撤销和比较均不经过模型或计费账本。结果仍需用户另行上图、保存。

<a id="ai08"></a>
## AI08 条件求解与可选解读

`POST /api/v1/me/conversations/suggest` 沿用普通或临时会话、幂等编号及版本控制。仅真实开奖个人版。单注沿用 `candidate`，多注沿用 `candidates`，共同使用 `action=ask`。草稿只带图上锁定及排除，`pick` 等于 `locked`。本次条件独立于偏好、签名引用、编辑、历史工具和旧单注工具。

[solve_spec](../api/app/solve_models.py) 的 `count` 为 1 至 5，多注时与外层 `count` 一致。按输入顺序给出 1 至 40 条 `rules`。每条含 `target`（0 为每注或整组，其余为从 1 开始的注序）、`soft`、`kind` 和整数数组 `values`。整组条件和上期排除只允许 0。

| kind | values |
| --- | --- |
| odd、small、zones | 红球奇数个数、小号个数或三区各自个数 |
| sum、span、run | 和值与跨度的闭区间，或最长连续红球数上限 |
| blue_odd | 1 为奇，0 为偶 |
| keep_red、avoid_red、keep_blue、avoid_blue | 必选或排除的同色号码 |
| frequency | 最少红球数、每球在选定已核实样本中的最低出现次数 |
| avoid_previous、distinct_blue | 空数组，分别要求避开紧邻上期同色球或蓝球互异 |
| overlap | 任意两注红球交集个数上限 |

**本机生成**　`message` 为空，省略模型模式、上下文编号与发送授权。服务端核对当前身份、回环来源、期号和历史版本，先求出完整方案，再从实际号码复算。计费为零。`SOLVE_CONFLICT` 表示已确认无法同时满足，`SOLVE_LIMIT` 表示搜索达到上限。两者均不调用模型、不写入半组候选。未核实的紧邻上期不能用更早开奖替代。

**可选解读**　网页只在智能或深度模式下提供单次勾选。沿用模型、问题、统计授权。首次发送本次问题、注数及规则，工具 `generate_tickets` 仅接收与本次一致的整数 `count`。第二步只追加工具对话所需内容、`tickets` 和 `met`，关闭其他工具。两步分别核算，不重试。首步越权或参数无效停止。第二步文字不合规可保留本机核算。停止等待不能撤回已发请求。

**交付**　`solve_result` 包含 `spec`、同序 `met`、按需提供的 `previous_issue` 及 `previous`、实际请求数 `requests` 和解读降级标记 `fallback`。API 和浏览器分别重算，不允许硬条件为假。普通历史只从结果恢复条件。可用 `python -m tests.check_live_questions --solve --pg-bin <目录> --browser chrome` 在 api 目录做离线联调，换成 `webkit` 可复测另一引擎。

<a id="ai07"></a>
## 已核实历史和两段解读

个人版金额预算启用时，沿用 `POST /api/v1/me/conversations/suggest`。本次 `suggestion` 使用 `action=ask`、空试选、问题原文、当前开奖版本、`agent_mode` 和三项确认，主段为 `from_issue` 至 `to_issue`。可选 `history_query` 形如以下对象。

```json
{
  "metric": "frequency",
  "color": "red",
  "number": null,
  "baseline": { "from_issue": "2026106", "to_issue": "2026125" }
}
```

- `color` 取 `red`、`blue` 或 `both`。仅频次和遗漏可指定一个同色号码。`baseline` 为空时只看主段，否则须为紧邻主段之前的区间或同末期且包含主段的长区间。所有期号按当前快照最近 100 期定位。不可合并选号工具、候选、引用、改号、偏好或多注请求。
- 首次只发送本次问题、主段和对照段边界、指标、球色及可选单号，提供一个匹配的函数声明。模型必须按确认值调用一次。禁止扩大范围、附加参数、重复调用或跨任务选择工具。
- 单段 `get_statistics` 和双段 `compare_periods` 接受 `metric`、`color` 及已指定的 `number`。只返回对应的 `frequency` 次数、`omission` 遗漏、`repeat` 有重号的相邻期对数或 `overview` 三项汇总，附核实和缺口情况。单号只返回该号的数据。重号要求每段至少有一对可比期次。`draws` 对应无参数的 `get_draws`，仅支持单段、完整红蓝球和至多 5 期已核实号码。
- 快速模式一次请求。智能和深度分析可回传工具结果，再请求一次纯文字解读。每次出站前复核任务与费用。首步越权拒绝交付。仅解读失败、未获后续预算或快速模式时，保留本机结果并标注 `fallback=true`。停止、会话失效或开奖变化会阻止交付。
- `result.history_result` 保存 `query`、`recent`、可空 `baseline`、`boundary_gap`、`tools`、实际 `requests` 和 `fallback`。各段含核实数、跳过数、断档数、末尾连续核实数、按号码顺序的频次及遗漏、重号和相邻期对数。仅逐期查询返回非空 `draws`。普通历史保留这份本机快照，去除请求端授权及原问题。没有选号方案或签名引用。追问重新确认查询，服务端按最新版本重新核算。
- [离线接口测试](./tests/test_history_engine.py)拦截外发并使用临时账本。个人版前端构建后，运行 `python -m tests.check_live_questions --history --pg-bin <目录> --browser chrome` 或将浏览器换成 `webkit`。两者均使用临时数据库与模拟模型。

<a id="ai06"></a>
## 会话组、注和版本

`POST /api/v1/me/conversations/suggest` 和 `GET /api/v1/me/conversations/{id}` 沿用原有授权。真实开奖个人版含号码的 `result` 带 `plan`，仅解释、分析或无号码的答复不分配新版本。旧卡读取时派生稳定标识。组号和注号是界面展示位置，不能直接用位置发起改号。

| PlanIdentity 字段 | 约束 |
| --- | --- |
| `set_id` | 服务端分配的组 UUID，独立生成另起一组 |
| `ticket_ids` | 与返回顺序一致的 1 至 5 个独立 UUID，数量与注数相同 |
| `revision` | 从 1 开始的正整数，新分支也要取得新的版本号 |
| `parent_revision` | 初版为 null，其余指向早于本版的直接父版本 |

用户点「以这版继续」后，当次单注追问带回完整的 `reference`，其中 `plan` 受服务端签名保护。只接受当前会话、有效期次和开奖版本下的引用。修改须指定真实原注，旧签名失效、字段被改或临时版本已淘汰时拒绝改号。多注整组和使用偏好的答复不发可追问签名。模型消息中的 `previous` 仍只含获准的 `answer` 和 `candidate`。

普通回看使用详情接口的 `before` 游标，发现会话更新、删除或分页不完整时停止。临时回看只使用当前页面的卡片。没有增加跨会话检索入口。用 `tests.check_live_questions --plans` 进行浏览器离线验证，Windows 另在 `api/` 运行 `.\.venv\Scripts\python.exe -m tests.check_plan_recovery --pg-bin $pgBin` 检查临时库的备份恢复。

<a id="ai05"></a>
## 单注任务与工具回执

`POST /api/v1/me/conversations/suggest` 的 `suggestion.tool_task` 可选。仅限 `action=ask` 且已确认 `agent_mode`、`provider_consent=deepseek`、`question_consent=true` 和 `analysis_consent=true`。不能合并多注、改球或偏好。网页每次重新确认，禁用同类快捷发送。客户端不能指定工具参数、执行次序或调用编号。

| tool_task | 允许的本机函数 | 交付约束 |
| --- | --- | --- |
| generate_ticket | `generate_ticket(style)` | 无引用，返回一注。风格限 balanced、random、frequent、rare |
| avoid_previous | `get_previous_draw()` 和 `generate_ticket(style)` | 无引用，要求明确避开上期。生成时自动查验上期并同色排除，回执含 `previous_issue` |
| explain_ticket | `get_ticket_facts(ticket_ref="A")` | 要求 `reference_consent=true` 及当前作用域内带单注的签名引用。只读核算，`candidate=null`，无 `candidates` |

上期必须与当前期的 `previous_code` 一致，紧邻且已核实。缺少上期返回 409 `PREVIOUS_UNAVAILABLE`，可用球不足或锁定冲突返回 409 `TOOL_CONFLICT`。不匹配的任务或授权在发送前拒绝。无有效结果时，非法工具、无效参数、重复调用或验算失败返回 502 `TOOL_UNAVAILABLE`。已发送的步骤可能计费。

使用 [DeepSeek 工具调用协议](https://api-docs.deepseek.com/zh-cn/guides/tool_calls/)。每步将工具声明和本次消息链计入输入，按 UTF-8 字节保守核对并留 128 token。快速最多一步，智能和深度共用各自的任务超时，最多两步。第一步仅查询上期时，第二步只允许生成，快速档由本机完成生成。已取得核验结果时，额外一步仅用于解释，不再声明工具。每步单独计费，不自动重试。模型无权自行读库、下载数据、调用写入或修改网页选号。

成功结果的 `tool_result` 包含 `task`、`ticket_ref`（仅任务内有效的 A）、可空的 `previous_issue`、`requests`（实际外发 1 或 2 次）、`tools`（执行顺序）和 `fallback`（本机补完生成或说明）。本机核算总是随结果交付。仅补充解释失败时保留核验结果，设 `fallback=true`。普通历史保留结果回执，清除请求授权和 `tool_task`。旧结果不要求回执。

<a id="ai04"></a>
## 个人版额度和发送确认

个人版只使用 `GET /api/v1/me/conversations/quota`。返回的 `limit` 和 `remaining` 均为 `null`，表示没有每日次数上限。旧个人演示版 DeepSeek 返回 `lifetime_remaining`（0 至 50）。真实开奖个人版的 DeepSeek 改为返回 `spending`，两者互斥。本机模拟不返回上述两项。原游客及账号接口保留数字日限额，0 仍表示禁止使用。

- `day_*`、`month_*` 分别为北京时间当天和当月的 `limit` 上限、`estimated` 估算用量、`held` 冻结、`remaining` 可用余额和 `attempts` 已外发次数。金额均为整数微元。已冻结金额包含所有期间未决项。按当次费率估算，实际支付以供应商账单为准。
- `legacy_attempts`、`legacy_estimated`、`legacy_held` 单列无日期的原试用回执。`spending.pending` 为费用未决数。顶层 `pending` 仍是当日应用请求待核实数，`resets_at` 是下个北京时间零点。`budget_available` 为真表示至少可预留快速模式一次，用户选择其他档时仍按该档核对两个余额。关闭开关、账本异常或预算不足时不外发。
- 有 `spending` 时，`POST /api/v1/me/conversations/suggest` 需在 `suggestion` 中同时提供 `agent_mode` 与原有授权。其他环境拒绝传入模式。客户端不能指定模型、费率、请求步骤和 token 数。问题和纯文本回答各至多 2000 字符。签名引用仍为前 96 字符及候选。服务端对提示和用户数据按 UTF-8 字节保守核对输入，额外留 64 token，超限在外发前返回 `INPUT_LIMIT`。标识、推理过程和授权不进入历史。
- `POST /api/v1/me/conversations/stop` 仅真实开奖个人金额模式可用。需要原请求的 `Idempotency-Key`、同一登录的 CSRF 头及同源检查。无请求体。返回 `request_id` 和 `accepted: true` 表示已登记停止信号。最多保留 128 条，180 秒过期。尚未外发的任务在检查点停止并释放预留，已经发出的请求继续接收费用回执，收到停止信号后在交付、写入前中止。不能撤回已发内容或撤销已完成的写入。请求超时或停止信号未送达时请核实额度及历史。

| `agent_mode` | 输入 token | 最大输出 token | 启用思考 | 模型超时 | 单次预留（微元） | 任务上限（元） |
| --- | ---: | ---: | --- | ---: | ---: | ---: |
| quick | 4096 | 1024 | 否 | 30 秒 | 16384 | 0.10 |
| smart | 8192 | 2048 | 否 | 30 秒 | 32768 | 0.10 |
| deep | 12288 | 4096 | 是 | 90 秒 | 57344 | 0.30 |

采用 [DeepSeek Flash 公布的高峰未缓存价](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/)，每百万输入和输出分别按 2 元、8 元估算。缓存命中不折价。[思考模式](https://api-docs.deepseek.com/zh-cn/guides/thinking_mode/)的推理 token 已含在输出内，不重复计费。参数见 [agent_modes.py](./app/agent_modes.py)。除上述单注工具任务外，每次确认仅提交一次请求，任何异常均不自动重发。旧账升级及失败保护见[本机存储设计](../docs/DATABASE.md)。

快捷发送只在当前助手窗口、对话、期次和走势范围内对已确认的动作有效。自然语言提问会发送原文。引用追问、偏好选取和带有已启用偏好的请求仍需确认。关闭助手、切换对话、打开偏好管理、撤销授权或无法核实额度后恢复逐次确认。授权状态只存在页面内存，不随对话保存。后端对每次请求继续校验提供方、问题和引用授权，执行去重、预占及累计费用检查。

## 建议契约

`POST /api/v1/assistant/suggest` 只接收 JSON 请求体。客户端从同一份页面状态取得以下字段。

| 字段 | 约定 |
| --- | --- |
| `issue`、`generation` | 当前可选期号字符串、服务端发布版本。历史期号和无可选期时的请求会被拒绝 |
| `from_issue`、`to_issue` | 可见历史范围，含两端，按服务端排序选择至多 100 期。待开奖和待复核结果不计入实际样本 |
| `draft_version` | 当前页面草稿版本，取非负安全整数。原样返回供前端比对，不代表服务器已保存 |
| `action` | `complete` 保留全部已选并补齐。`suggest` 可更换未锁定号码。两种动作均遵守排除条件。`analyze` 只返回统计摘要。`ask` 支持独立提问或引用一条答复，返回文字及可选候选，`draft.pick` 必须等于 `draft.locked` |
| `analysis_consent` | 可选，仅 `ask` 且已确认模型和问题时允许为 `true`。指示服务端补充 L05 形态统计，默认不提供。 |
| `count` | L06 可选整数 2–5，仅在真实个人版生成多注时提供。详见[多注约定](#batch)。 |
| `draft` | 无草稿传 `null`。有草稿仅传 `pick`、`locked`、`excluded`，锁定球必须已选，同色已选球不能排除。所有数组严格升序且无重复 |
| `variant` | 模拟序号，整数 0–99，默认 0。用于在约束内轮换组合，只有一种可行组合时可能重复 |
| `message` | `ask` 必填本次确认的问题，最多 256 字符。其他动作不转发原文，模拟游客接口保留兼容输入 |
| `question_consent` | 仅 `ask` 必须为 `true`，同时要求 `provider_consent`。授权不写历史 |
| `context_id` | 真实游客及临时页面的随机 UUID v4，用于限制引用范围，普通会话禁传 |
| `reference` | 原样带回用户选中的 `result.reference`。仅限 `ask`，签名失效或跨会话返回 409 `REFERENCE_UNAVAILABLE` |
| `reference_consent` | 仅引用时传 `true`，同时需要本次模型和问题确认 |
| `edit` | 仅引用带号码的答复时可用。指定 `color`（`red` 或 `blue`）、`remove`，可选 `replace_with`。按指定条件只调整一球 |
| `provider_consent` | 默认省略。只有本次明确确认向 DeepSeek 发送才填写 `deepseek`。模拟模式拒绝该值 |

[适配器](./app/assistant_provider.py)接收结构化动作、必要约束和聚合统计，仅 `ask` 增加 `question`。追问另传 `previous`（`answer` 摘录及可空的 `candidate`）和 `editing`。引用候选时服务端用本次统计逐球标明引用号码的出现次数。提问字节超限返回 422 `INPUT_LIMIT`，不发送外部请求。分析动作不向适配器传递草稿号码。输入不接受客户端统计、额外身份、偏好授权、回放标识或写入动作。读取快照后释放连接，再等待模型。返回前复核当前期和发布版本，跨截止时即使版本未变也会丢弃旧结果。

[校验层](./app/assistant_models.py)拒绝多余字段和非法组合。快捷指令的说明由程序生成。单注 `ask` 只接受 `answer` 和 `candidate`，以本地统计重建响应，`explanation` 取经检查的纯文本（最多 320 字符）。校验指定格式的单球次数，拦截常见链接、敏感信息和中奖承诺，无法验证所有自由表述。响应带 `simulated`（模拟为 `true`，DeepSeek 为 `false`）、来源、原期号、版本、动作、范围、草稿版本和请求标识。`statistics.sample_size` 为实际样本数，`red_counts` 和 `blue_counts` 按号码从 01 开始排列。`candidate` 仅包含严格升序的六个红球和一个蓝球，多注、分析和纯文字问答时为 `null`。前端展示前再次核对上下文与各球次数，并由用户确认后再写入正式区。

## 失败与恢复

| 模拟方法 | 预期 |
| --- | --- |
| 普通服务、未注入助手 | 404 `NOT_FOUND` |
| 缺失或重复请求头、编号格式不符 | 422 `INVALID_QUERY` |
| 游客 Cookie 无效或缺失 | 409 `GUEST_REQUIRED`，先刷新额度 |
| 重发已有编号 | 409 `REQUEST_PENDING`、`REQUEST_UNCERTAIN`、`REQUEST_COMPLETED` 或 `REQUEST_FAILED` |
| 游客无可用次数、共享预算不足 | 429 `QUOTA_EXHAUSTED` 或 `BUDGET_EXHAUSTED`，不发起调用 |
| 计次库不可用或结算未确认 | 503 `QUOTA_UNAVAILABLE`，不返回候选 |
| 模拟服务未启用，或请求期间停用 | 503 `ASSISTANT_DISABLED` |
| 请求字段或锁定、排除规则错误 | 422 `INVALID_QUERY`，不调用适配器 |
| 已截止、无当期或发布版本过期 | 409 `STALE_ISSUE` 或 `STALE_GENERATION`，重新读取当期 |
| 分析范围中没有核实结果 | 409 `NO_VERIFIED_DRAWS`，仍可按约束补齐当前期 |
| `--scenario invalid` 或 `--scenario miscount` | 502 `INVALID_SUGGESTION`，不返回部分号码或错误统计 |
| `--scenario unavailable`、`key-invalid` 或 `balance-low` | 503 `ASSISTANT_UNAVAILABLE`，不回显异常原文 |
| `--scenario timeout`，并发上限为 1 | 首次调用超时返回 504 `ASSISTANT_TIMEOUT`，占用期间第二次请求返回 503 `ASSISTANT_BUSY` |

运行时可在应用事件循环调用 `set_enabled(False)`。新请求立即被拒绝，旧请求被取消，重新启用后也不交付旧响应。没有网页管理入口。并发控制与停用开关按进程生效，DeepSeek 适配器使用异步取消与网络超时，不能在事件循环中进行阻塞调用。

试用服务关闭访问日志，应用只记录服务器生成的请求标识、HTTP 状态和耗时。错误响应不含原始提示、个人资料、密钥、草稿或供应商错误正文。响应均禁用缓存。故障不影响公开期次、历史和手选流程。

## 回归与后续

在 `api/` 执行以下命令。数据库演练使用独立临时实例，准备方式见[迁移文档](./migrations/README.md)。

```powershell
.venv/Scripts/python.exe -m pytest -q tests/test_assistant_models.py tests/test_assistant_runtime.py tests/test_assistant_http.py tests/test_assistant_quota.py tests/test_assistant_metering.py tests/test_assistant_provider.py tests/test_assistant_report.py
$pgBin = (Resolve-Path ../test-results/u01-tools/pgserver/pginstall/bin).Path
.venv/Scripts/python.exe -m tests.rehearse_batch4 --pg-bin $pgBin
.venv/Scripts/python.exe -m tests.rehearse_assistant_quota --pg-bin $pgBin
.venv/Scripts/python.exe -m tests.rehearse_assistant_reports --pg-bin $pgBin
.venv/Scripts/python.exe -m tests.rehearse_assistant_operations --pg-bin $pgBin
# 先构建助手试用版，并按本机 Playwright 安装位置设置浏览器路径
.venv/Scripts/python.exe -m tests.check_assistant --pg-bin $pgBin --browser chrome
.venv/Scripts/python.exe -m tests.check_assistant --pg-bin $pgBin --browser webkit
.venv/Scripts/python.exe -m tests.check_assistant --chat --pg-bin $pgBin --browser chrome
.venv/Scripts/python.exe -m tests.check_assistant --chat --pg-bin $pgBin --browser webkit
.venv/Scripts/python.exe -m tests.check_assistant --operations --pg-bin $pgBin --browser chrome
.venv/Scripts/python.exe -m tests.check_assistant --operations --pg-bin $pgBin --browser webkit
```

[A15 浏览器联调](../web/scripts/check-assistant.mjs)使用独立的临时数据库和回环端口。每款浏览器分别验证桌面与触控视口各用完 1 次，重复请求被拒绝、上次结果与手选草稿互相独立、仍可保存 1080 像素宽 PNG。第三位游客有个人次数，但共享预算不足以预占。核对仅 2 次成功、模拟成本 2 单位、无聊天入库。

[A08、A11 和 A17 游客联调](../web/scripts/check-chat.mjs)加 `--chat`，验证两种视口下的范围分析、生日确认、主行与多条候选、虚线对齐、重复号码、迟到回复和跨期核对。检查浏览器只向本机请求，数据库没有新增聊天消息。 游客说「以后都带上 08」只用于本次选号，会提示登录并开启记忆。浏览器不请求账号偏好接口。

[I04 账号会话试用版](./ACCOUNT.md#conversations)复用模拟器、计次和候选校验，使用单独的账号接口。[I05 长期记忆](./ACCOUNT.md#preferences)由用户在普通对话主动开启和管理。[I06 临时对话](./ACCOUNT.md#temporary-memory)需单独授权本次只读。未授权时不读取偏好表，始终禁止修改。

[I07-A 操作回归](../web/scripts/check-assistant-operations.mjs)同时保留五注、半注草稿与独立候选，停用后核实 A07 图片只有五注，取消分享后可继续下载。恢复后沿用原额度。账号会话的 A13 回放和 A29 历史删除复验见[账号试用说明](./ACCOUNT.md#conversations)。
