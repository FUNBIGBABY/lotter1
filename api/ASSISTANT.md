# 拾彩本机模拟助手

2026-12-14 · I01 · [开发计划](../docs/DEVELOPMENT_PLAN.md) · [产品规则](../docs/PRD.md#assistant) · [第 4 批迁移](./migrations/README.md#batch4) · [OpenAPI](./openapi.json)

本轮用固定样本演练建议接口、号码约束、历史次数和故障处理。没有模型密钥、外部调用、账号读取、聊天存储或真实计费。模拟器按固定顺序填球，不解析自然语言，也不预测开奖。普通游客、回放及账号试用服务均未挂载此接口，网页暂不显示聊天面板。

## 本机运行

沿用 [API 环境](./README.md#在本机试用)，两个 PowerShell 终端均从仓库根目录开始。第一个终端运行以下命令。

```powershell
Set-Location api
.venv/Scripts/python.exe -m app.assistant_trial --enable
```

第二个终端发送[仓库样例](./examples/assistant.json)。

```powershell
$api = 'http://127.0.0.1:8011/api/v1'
Invoke-RestMethod -Uri "$api/state"
$result = Invoke-RestMethod -Uri "$api/assistant/suggest" -Method Post -ContentType 'application/json' -InFile 'api/examples/assistant.json'
$result | ConvertTo-Json -Depth 5
```

默认样本在第 2026142 期模拟截止前。样例保留红球 08、16，排除红球 03、13 和蓝球 08，返回六个红球 08、16、18、23、28、33 与蓝球 01。所选第 2026132 至 2026141 期有 10 期已核实开奖，红球总次数为 60，蓝球总次数为 10。候选只出现在响应中。

按 Ctrl+C 停止。去掉 `--enable` 重启即可演练停用。端口可用 `--port` 调整，地址固定为 `127.0.0.1`。命令行不接受远程地址、模型供应商或外部链接。

| 启动参数 | 用途 |
| --- | --- |
| `--phase before` | 初始阶段，版本 1，可选第 2026142 期 |
| `--phase waiting` | 同为版本 1，第 2026142 期已截止待开奖，改用第 2026143 期 |
| `--phase published`、`--phase corrected` | 第 2026142 期已公布或已更正，对应版本 2、3，可选第 2026143 期 |
| `--max-concurrency` | 每进程同时执行 1–4 次模拟调用，默认 1。占满直接返回繁忙，客户端不自动排队 |
| `--timeout-seconds` | 每次模拟调用等待 0.05–10 秒，默认 3 秒。超时后取消，清理结束才释放占位 |
| `--scenario` | 仅启动时指定，默认 `ok`。可选 `invalid`、`miscount`、`timeout`、`unavailable` |

## 建议契约

`POST /api/v1/assistant/suggest` 只接收 JSON 请求体。客户端从同一份页面状态取得以下字段。

| 字段 | 约定 |
| --- | --- |
| `issue`、`generation` | 当前可选期号字符串、服务端发布版本。历史期号和无可选期时的请求会被拒绝 |
| `from_issue`、`to_issue` | 可见历史范围，含两端，按服务端排序选择至多 100 期。待开奖和待复核结果不计入实际样本 |
| `draft_version` | 当前页面草稿版本，取非负安全整数。原样返回供前端比对，不代表服务器已保存 |
| `action` | `complete` 保留全部已选并补齐。`suggest` 可更换未锁定号码。两种动作均遵守排除条件。`analyze` 只返回统计摘要 |
| `draft` | 无草稿传 `null`。有草稿仅传 `pick`、`locked`、`excluded`，锁定球必须已选，同色已选球不能排除。所有数组严格升序且无重复 |
| `message` | 可省略，最多 256 个字符。仅在本次模拟调用中传递，建议使用虚构内容。模拟器以结构化动作及号码规则为准 |

[适配器](./app/assistant_runtime.py)只接收本次指令、必要约束和聚合统计。分析动作不向适配器传递草稿号码。输入不接受客户端统计、额外身份、偏好授权、回放标识或写入动作。读取快照后释放连接，再等待模型。返回前复核当前期和发布版本，跨截止时即使版本未变也会丢弃旧结果。

[校验层](./app/assistant_models.py)拒绝多余字段、自由文本和非法组合。所有历史次数逐个与服务端计算值核对。仅使用服务端生成的说明。响应带 `simulated: true`、来源、原期号、版本、动作、范围、草稿版本和请求标识。`statistics.sample_size` 为实际样本数，`red_counts` 和 `blue_counts` 按号码从 01 开始排列。`candidate` 仅包含严格升序的六个红球和一个蓝球，分析时为 `null`。后续前端采纳前还需比对原上下文，并由用户确认后再写入正式区。

## 失败与恢复

| 模拟方法 | 预期 |
| --- | --- |
| 普通服务、未注入助手 | 404 `NOT_FOUND` |
| 模拟服务未启用，或请求期间停用 | 503 `ASSISTANT_DISABLED` |
| 请求字段或锁定、排除规则错误 | 422 `INVALID_QUERY`，不调用适配器 |
| 已截止、无当期或发布版本过期 | 409 `STALE_ISSUE` 或 `STALE_GENERATION`，重新读取当期 |
| 分析范围中没有核实结果 | 409 `NO_VERIFIED_DRAWS`，仍可按约束补齐当前期 |
| `--scenario invalid` 或 `--scenario miscount` | 502 `INVALID_SUGGESTION`，不返回部分号码或错误统计 |
| `--scenario unavailable` | 503 `ASSISTANT_UNAVAILABLE`，不回显异常原文 |
| `--scenario timeout`，并发上限为 1 | 首次调用超时返回 504 `ASSISTANT_TIMEOUT`，占用期间第二次请求返回 503 `ASSISTANT_BUSY` |

运行时可在应用事件循环调用 `set_enabled(False)`。新请求立即被拒绝，旧请求被取消，重新启用后也不交付旧响应。没有网页管理入口。当前为单进程本机实现，后续外部适配器需要支持异步取消和自身网络超时，不能在事件循环中进行阻塞调用。

试用服务关闭访问日志，应用只记录服务器生成的请求标识、HTTP 状态和耗时。错误响应不含原始提示、个人资料、密钥、草稿或供应商错误正文。响应均禁用缓存。故障不影响公开期次、历史和手选流程。

## 回归与后续

在 `api/` 执行以下命令。数据库演练使用独立临时实例，准备方式见[迁移文档](./migrations/README.md)。

```powershell
.venv/Scripts/python.exe -m pytest -q tests/test_assistant_models.py tests/test_assistant_runtime.py tests/test_assistant_http.py
$pgBin = (Resolve-Path ../test-results/u01-tools/pgserver/pginstall/bin).Path
.venv/Scripts/python.exe -m tests.rehearse_batch4 --pg-bin $pgBin
```

I01 只验证第 4 批结构及无状态模拟调用。I02 接入额度与预算，I03 接入电脑和手机的候选交互，I04–I06 接入普通会话、长期记忆和临时授权。I07 再按授权、预算与数据边界决定真实调用范围。
