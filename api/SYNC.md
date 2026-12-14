# 开奖同步与复核

2026-12-14 · [G02 同步与 G09 按期暂停](../docs/DEVELOPMENT_PLAN.md) · [来源核查](../docs/DRAW_SOURCES.md) · [只读 API](./README.md)

使用受控 JSON 批次，在本机完成校验、合并和发布。下面的文件示例只切换指定磁盘目录中的当前版本。同步命令不访问外部开奖站，没有在阿里云安装任务。正式自动供数、展示条件和逐期截止依据仍待确认。

**[U02 接管演练](./HANDOVER.md)**　`current.json` 为版本 2 时，普通同步、预检、暂停和复核全部通过 `SHICAI_SYNC_DSN` 访问同一数据库。写入持有目录锁和数据库事务锁，更新期次、修订及当前发布版本。预检使用只读事务。此时文件中的 `baseline` 仅用于核验回退资格，当前批次以 `/api/v1/state` 的 `generation` 为准。

## 从三期历史样例开始

按 [API 说明](./README.md) 安装依赖，在仓库根目录用 PowerShell 执行。以下命令使用独立的本机目录。

```powershell
Set-Location api
.venv/Scripts/python.exe -m app.sync --input examples/incoming.json --store var/round08 --check
.venv/Scripts/python.exe -m app.sync --input examples/incoming.json --store var/round08
.venv/Scripts/python.exe -m app.sync --input examples/incoming.json --store var/round08
```

空目录首次预检应看到 `would_publish`，不写文件。第一次导入为 `published`，再次导入为 `unchanged`，发布版本均为 1。已导入时预检也会返回 `unchanged`。输入取自 [S02 的三期交叉核对样例](../docs/DRAW_SOURCES.md)，其中 2026114 与 2026142 不相邻。

停止旧 API，在同一终端使用以下命令。用另一个终端按 [API 说明](./README.md) 启动前端，打开[联调页](http://127.0.0.1:5173/?source=api)。以后同步到同一目录时，刷新联调页即可读取最新版本，服务无需重启。样例只有历史，没有可确认的当前期。

```powershell
Remove-Item Env:SHICAI_SNAPSHOT,Env:SHICAI_SAMPLE_PHASE -ErrorAction SilentlyContinue
$env:SHICAI_STORE = 'var/round08'
.venv/Scripts/python.exe -m uvicorn app.main:app --host 127.0.0.1 --port 8010
```

## 输入和校验

[输入实例](./examples/incoming.json) 是 UTF-8 JSON 普通文件，最大 16 MiB。交付方应先写临时文件，再在同一文件系统替换输入文件。保留原始批次以便按摘要查证。

| 字段 | 约定 |
| --- | --- |
| `schema_version`、`observed_at` | 格式版本 1。采集时间为含时区的 ISO 日期时间，不能晚于服务端时钟。它与官方开奖时间、销售截止、拾彩核验时间分开记录。 |
| `issues` | 期次安排列表。`code` 保留数字字符串，`sort_key` 为整数，`draw_date` 为北京时间日期。只有能证明相邻才填 `previous_code`，否则填 null。相同安排合并，错误前驱、跨正常开奖日强行连接、环、日期倒序或重叠窗口会阻止整批发布。 |
| 可选安排 | `schedule_state` 可为 `verified`、`pending` 或 `suspended`。已核实时同时填写 `selection_from`、`cutoff_at` 和 `schedule_source`，两个时刻都要带时区。确认窗口左闭右开，旧期截止后不允许改写窗口。没有可靠截止的历史记录只接受开奖日过后采集的结果。 |
| `results` | 一条记录包含 `code`、`draw_date`、`source_ref`、`reds`、`blue`。来源标识应可追溯且不含密钥。六个红球须为 1–33 的不同整数，读入后排序。蓝球为 1–16 的整数。 |
| 增量更新 | 允许仅提交安排或仅提交已知期号的结果。未出现在批次里的旧期不会被删除。来源没有提供结果时保留等待状态，结果行存在但号码有误时单独隔离。 |

同一组号码改变红球顺序或从另一个来源再次送达，不增加结果版本。没有可信记录时，首次无效结果不会产生号码版本，下一次干净结果可正常发布。多个不同的有效结果相互冲突，或已有结果受到质疑时，该期转入 `review`。API 隐藏争议号码并暂停连线，原修订仍在私有快照中。其他期次可继续更新。

## 按期暂停与恢复

若已发布的某一期号码受到质疑，先暂停该期展示和核对。无需提供替代号码。以刚导入的三期本机样例为例，确认 `var/round08/current.json` 的 `generation` 仍为 1，期号为 2026143。使用同一组参数预检和执行。

```powershell
.venv/Scripts/python.exe -m app.sync --store var/round08 --pause 2026143 --expected-generation 1 --reason "本机演练，暂停核对" --check
.venv/Scripts/python.exe -m app.sync --store var/round08 --pause 2026143 --expected-generation 1 --reason "本机演练，暂停核对"
```

1. 预检应返回 `would_publish`，执行后返回 `published`、新批次 2 和 `paused` 事件。请保留包含时间、期号、版本和依据的命令输出。仅可暂停已有核实结果的期次。批次变化时重新核对，禁止用新版本号盲重试。暂停不可同时指定输入、定时、人工确认或日历参数。
2. 核对 `/api/v1/state` 中的 `pending_issues`。2026143 应为 `review`，红球列表为空，蓝球、版本和核验时间均为 null。最近核实结果回到 2026142。已打开的页面在下次成功刷新后撤下这期的命中。私有快照保留原修订、封存时间和日历安排，不会重开已截止期次。
3. 暂停沿用需要人工复核的 `conflict` 状态，旧批次不会恢复该期。定时任务可继续发布其他期次。若怀疑多期或整体输入异常，另行暂停供数与任务并排查，停止定时器本身不会撤下已展示的号码。
4. 使用下方流程恢复。复核材料的实际采集时刻须不早于暂停命令返回的 `checked_at`，再次核对当前发布批次。不要直接把 `current.json` 指向较早的文件。应用版本回退时也保留当前数据目录和核验状态。

## 手动复核

确认来源与更正依据后，准备一个新的单期批次。只填 `schema_version`、`observed_at` 和含一条记录的 `results`。读取 `/api/v1/state` 的 `generation` 并与正在复核的版本核对。下面仅示范命令格式，期号、版本、文件和依据须替换为实测值。

```powershell
.venv/Scripts/python.exe -m app.sync --input review.json --store var/round08 --approve 2026143 --expected-generation 2 --reason "复核公告编号及来源" --check
```

确认预检结果后，使用同一组参数去掉 `--check` 执行。仅处于核验中的期次可被确认。发布版本已变化、资料过期、批次混入其他期或没有复核依据时拒绝。恢复原号码只改变核验状态。号码确有变化时新增一版，原版保留。定时模式不能执行人工复核。

## 任务与异常处理

- 同步命令每次输出一条 JSON，包含检查时间和状态。完成批次检查时另给出输入 SHA-256、采集时间、尝试次数、版本和逐期事件。`generation` 指整份快照，`version` 指单期开奖结果。启动服务时保留日志，按期号及批次摘要复查。
- 退出码 0 表示处理完成或不在检查窗口。实际同步遇到单期问题可成功发布隔离状态，仍需关注 `events` 中的 `review`、`invalid`、`awaiting_approval`、`unknown_issue`、`not_due` 和 `stale`。只读预检发现这些事件时退出码为 2。文件、时钟或整批校验失败时返回 1。另一同步进程持锁时返回 3。
- 输入读取失败最多尝试三次，间隔 1、2 秒。解析和业务校验错误直接报告。文件模式下写入者持有操作系统文件锁，先落盘并回读新文件，核对完整摘要，再原子替换 `current.json`。切换前中断仍可读上一版。清单或当前文件损坏时返回 503，须从可信备份恢复，不自动选取遗留文件或样本覆盖。快照目录应在网站静态目录之外。
- [服务样本](../deploy/shicai-draw-sync.service) 和[定时器样本](../deploy/shicai-draw-sync.timer) 供 Ubuntu 验证。模板假定已有 `shicai` 用户、`/opt/shicai/api/.venv` 和可读的 `/var/lib/shicai/incoming.json`。预建可写目录 `/var/lib/shicai/draws`，读取进程使用有权读取快照的身份。服务隔离网络，单次启动限时 45 秒。没有新的输入文件时重复执行不会产生新结果。
- 按北京时间每天 12:00 检查安排及漏期，开奖日 21:15、21:25、21:45、22:15、23:15 检查结果，次日 07:30 补查。定时器每日唤起，`--scheduled` 按时段与日历过滤。上述时间是检查时间，不能用于判断销售截止。
- 日历按[两年休市公告](../docs/DRAW_SOURCES.md)覆盖 2026、2027 年。遇公告调整，可按需重复传入 `--extra-day YYYY-MM-DD` 或 `--cancel-day YYYY-MM-DD`，同日不可同时增开和停开。参数仅作用于当次检查，调整期间应保持配置一致。日历不能改写已发布的期次安排。未覆盖的年份需补齐核实依据。

## 回归

在 `api/` 运行 `.venv/Scripts/python.exe -m pytest -q`。覆盖重复输入、单期隔离、跨年、休市、错序、写入中断、锁竞争、过期复核及 API 读取。已在 Windows 验证本地文件流程。Linux 文件锁与定时器仍需在 Ubuntu 隔离环境复测，正式开放还需验证真实来源和前端自动核对。
