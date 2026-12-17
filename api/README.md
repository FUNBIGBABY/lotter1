# 拾彩期次与开奖接口

[开发任务 G01](../docs/DEVELOPMENT_PLAN.md) · [来源核对 S02](../docs/DRAW_SOURCES.md) · [OpenAPI](./openapi.json)

默认服务只读，提供期次状态和历史号码。浏览器保管草稿、选号单、收藏和标记，接口不接收个人选注。服务启动和请求期间都不会访问外部开奖站。

**[L07 本机启停与加密备份](../docs/PERSONAL.md#desktop)**　在 `api/` 下用 `.venv/Scripts/python.exe -X utf8 -m tests.desktop` 加 `start`、`status`、`stop`、`backup` 或 `restore`。双击入口启动时额外传 `--open`。使用 Python 3.12、Windows、PostgreSQL 16 工具及 `web/dist-live`。离线验收先构建 `build:live`，指定 `$env:SHICAI_PG_BIN = $pgBin`，依次运行 `.venv/Scripts/python.exe -m tests.check_desktop` 和 `.venv/Scripts/python.exe -m tests.check_personal_recovery --pg-bin $pgBin`，使用临时库、合成数据和模拟助手。

**[L06 多注与偏好](./ASSISTANT.md#batch)**　使用真实版构建，在 `api/` 下运行 `.venv/Scripts/python.exe -m tests.check_live_batch --pg-bin $pgBin --browser chrome`，再换为 `webkit`。测试在临时目录完成，只使用模拟数据和离线模型传输，不占真实额度。

**[L05 自由提问与核算](./ASSISTANT.md#live-analysis)**　5199 使用相同的构建和启动入口。问答支持已授权的红球形态统计和换范围追问，兼容未传新字段的旧入口。离线联调在 `api/` 中执行 `.venv/Scripts/python.exe -m tests.check_live_questions --pg-bin $pgBin --browser chrome` 或将引擎换成 `webkit`。使用临时数据库、合成开奖和本机模拟传输，不读取真实密钥。

**[L04 真实开奖个人版](../docs/PERSONAL.md)**　先执行 `npm --prefix web run build:live`，从 `api/` 执行 `.venv/Scripts/python.exe -m tests.serve_live --pg-bin $pgBin`，只监听 `127.0.0.1:5199`。独立库 `api/var/live/`，启动和定时检查[两处公开页面](../docs/DRAW_SOURCES.md)。带 `--check chrome` 或 `--check webkit` 时使用临时库、合成数据与模拟助手。无参数的 `GET /api/v1/draw-update` 仅在此入口提供，返回状态、来源、本机发布版本、已核实期数、检查时间和待处理提示。接口只读。尚无结果时状态版本为 0，期次接口返回 503。已发布版本始终为 `snapshot`。

**[L03 持久化个人版](../docs/PERSONAL.md)**　独立运行 `npm --prefix web run build:personal`，从 `api/` 执行 `.venv/Scripts/python.exe -m tests.serve_personal --pg-bin $pgBin`。只监听 `127.0.0.1:5198`。使用独立的 `api/var/personal/`，正常退出后可继续使用。浏览器检查始终另建临时库。默认模拟助手。旧入口的登录、每日限额及数据不变。

**[I01–I03 本机模拟助手](./ASSISTANT.md)**　在仓库根目录运行 `npm --prefix web run build:assistant`，进入 `api/` 执行 `.venv/Scripts/python.exe -m app.assistant_trial --enable --web`，访问 [127.0.0.1:8011](http://127.0.0.1:8011/)。先用 `GET /api/v1/assistant/quota` 核对余量，再带游客 Cookie 和唯一的 `Idempotency-Key` 调用 `POST /api/v1/assistant/suggest`。默认用内存，也可连接[独立计次库](./migrations/README.md#quota)。可在[聊天面板](./ASSISTANT.md#chat)补齐、比较或放置候选。固定样本模拟，不访问真实模型或账号。常规 API、游客、回放及账号试用服务均不挂载这两个接口。

**[I04–I06 账号会话试用版](./ACCOUNT.md#conversations)**　独立构建 `npm --prefix web run build:conversation`。使用模拟收件箱和一次性 PostgreSQL，启动时加 `--conversations --stage write`。登录后切到账号号码单，可继续或删除普通会话，或开启不存档的临时对话。此构建的助手使用 `/api/v1/me/conversations` 系列接口。普通对话可主动开启[长期偏好](./ACCOUNT.md#preferences)，开关和选号偏好通过 `/api/v1/me/preferences` 分开确认。临时对话支持[本次只读授权](./ACCOUNT.md#temporary-memory)，不会修改长期偏好。

**[I07-A 本机成本与故障日报](./ASSISTANT.md#operations)**　在 `api/` 执行 `.venv/Scripts/python.exe -m tests.rehearse_assistant_faults --html` 生成离线样例。游客助手加 `--console` 或启动账号会话版，可独立停用、恢复、查看和导出报告。持久试用库的汇总需要 [0007_reports](./migrations/README.md#reports)。

**[I07-B DeepSeek 试用](./ASSISTANT.md#deepseek)**　默认关闭，只有服务端显式启用并逐次确认才调用。游客与账号共用独立的本机 50 次总上限。`tests.check_deepseek` 默认使用替代响应，显式 `--live` 会产生外部请求。

**[I08 单轮问答](./ASSISTANT.md#questions)**　在同一试用入口发送中文问题，用户逐次确认原文和数据范围。支持纯文字答复与六红一蓝候选。新增浏览器检查 `tests.check_deepseek --case I08` 只使用替代响应。

**[I09 追问与换球](./ASSISTANT.md#followups)**　复用 `ask`。普通会话重新打开后可继续引用，游客和临时引用仅在本页有效。`tests.check_deepseek --case I09` 使用离线 HTTP 替身。`tests.check_questions --live follow` 使用固定演示数据，最多发起 3 次真实请求。

**[I10 走势统计与历史查询](./ASSISTANT.md#trends)**　只用浏览器已加载的样本。查询不调 API，无新增服务、数据表或计次。复用 `--chat` 和 `--case I09` 离线联调，覆盖模拟与真实接口替身。

**[I11 策略选号](./ASSISTANT.md#strategies)**　候选与比较均在页面内生成，不调用模型。账号按需复用偏好读取与临时授权核实。仅在明确确认长期修改时调用原有偏好写入接口。

**[I12 综合验收](./ASSISTANT.md#acceptance)**　运行 `python -m tests.check_assistant_acceptance` 检查固定问答、计量、故障与恢复，默认使用临时账本和离线响应。查看[验收报告](../docs/ASSISTANT_ACCEPTANCE.md)了解五次真实试用的范围、开销和未覆盖项。

**U03–U09 登录、选号、同步与导入**　[账号试用与验收](./ACCOUNT.md)使用单独的账号构建、模拟收件箱和隔离数据库。完整 OpenAPI 另外描述 `/auth/code`、`/auth/verify`、`/auth/register`、`/session` 及 `/me` 下的号码单、[历史查询与删除](./ACCOUNT.md#deletion)、变化游标、草稿、收藏、分析和[游客记录导入](./ACCOUNT.md#import)接口，包含[逐项结果与原请求重试](./ACCOUNT.md#retry)。账号路由仅在显式注入对应服务时开放。以下常规开发和游客服务不提供登录。

**[U09 分阶段试用](./ACCOUNT.md#rollout)**　试用程序默认 `off`，在本机启动终端输入 `login`、`import` 或 `write`。`GET /api/v1/session` 返回当前阶段。暂停时隐藏身份和个人记录，保留退出能力。只有指定模拟邮箱可登录。运行 `--check-rollout` 和 `--check-boundaries` 可在临时数据库中核对恢复、回放和截止行为。

**U01–U02 数据库演练**　[第 3 批迁移与复验](./migrations/README.md)和[快照导入、切换与回退](./HANDOVER.md)使用单独的 `requirements-db.lock` 和临时 PostgreSQL 16。默认游客服务与回放仍使用文件，启动时不加载数据库驱动或打开连接。

## 游客版服务入口

[G09 正式构建](../docs/GUEST_RELEASE.md) 使用 `app.guest:create_guest_app --factory`，只接受一个已存在的 `SHICAI_STORE` 目录。没有指定目录、目录不存在、混用 `SHICAI_SNAPSHOT` 或 `SHICAI_SAMPLE_PHASE` 时拒绝启动。目录中没有有效发布清单时接口返回 503。下文的 `app.main:app` 用于开发联调，未指定数据源时会加载样本。

需要让已打开的页面跟随入口切换时，在启动前另设 `SHICAI_RELEASE` 指向已准备的静态发布目录，目录内含 `release.json` 和 `public/`。服务启动时载入允许的入口摘要，每次读取前核对 `public/index.html`。切换同一套入口无需重启。换用新发行版本时须同步切换 API 配置并重新启动。

| 游客服务配置与当前入口 | `state` 和 `draws` | 回放历史与揭晓 |
| --- | --- | --- |
| 未指定 `SHICAI_RELEASE`、第 1 版游客入口或第 2 版普通游客入口 | 正常读取 | 403 |
| 第 2 版回放入口 | 正常读取 | 正常读取 |
| 指定发布目录后切到只读、入口缺失或摘要未知 | 503 | 403 |

上表假设请求参数与快照有效。关闭时的错误码为 `REPLAY_DISABLED`，不读取回放数据。`state.replay_enabled` 只表示当前入口是否允许回放。即使发布批次不变，页面下次核实时也会更新按钮，旧接口缺少该字段时不显示按钮。客户端不能凭此字段解锁接口。`app.guest:create_preview_app --factory` 为[本机同源演练](../docs/GUEST_RELEASE.md#replay)额外挂载 `public/`，要求指定独立发布目录。

若某期发布后需要暂时撤下，见[按期暂停与恢复](./SYNC.md#按期暂停与恢复)。临时暂停不会改动已截止的安排，重新发布需要人工复核。

## 在本机试用

仓库根目录，Python 3.12、Node.js 24。以下命令适用于 Windows PowerShell。首次安装依赖后，启动两个只监听回环地址的进程。

```powershell
python -m venv api/.venv
api/.venv/Scripts/python.exe -m pip install -r api/requirements.lock
npm --prefix web ci
```

在第一个终端以前台方式启动 API，默认使用固定样本。按 Ctrl+C 停止。

```powershell
Set-Location api
.venv/Scripts/python.exe -m uvicorn app.main:app --host 127.0.0.1 --port 8010
```

在第二个终端从仓库根目录启动前端。

```powershell
npm --prefix web run dev -- --host 127.0.0.1 --port 5173 --strictPort
```

打开[本机联调页](http://127.0.0.1:5173/?source=api)。开发服务器把状态、历史及[回放](#replay)请求代理到 8010。接口失败会提示重试。只有开发模式用 `?source=api` 选择接口，开发页与启用回放的发布包均支持 `?replay=期号`。地址参数不控制快照路径或服务端时钟。[普通演示页](http://127.0.0.1:5173/) 和两个离线 HTML 不需要后端。普通演示、手机试用、接口样本和文件快照使用不同的 IndexedDB 名称。

## 切换数据源

停止 API，在 `api/` 下选择一种配置，再运行上面的 Uvicorn 命令。切换配置后刷新联调页。

**读取同步目录**　按 [G02 同步与复核](./SYNC.md) 生成本地版本后，设置 `SHICAI_STORE` 指向发布目录。API 每次请求只跟随一次当前清单。文件模式校验整包摘要，接管模式由 `SHICAI_READER_DSN` 连接对应数据库并核对版本。两者的接口来源均为 `snapshot`，回放开关仍由入口控制。清单、文件或数据库不可用时返回 503。发布目录、单文件和样本阶段三种配置互斥。

**查看核对过的历史**　[三个例子](./examples/history.json) 取自 [S02 交叉核对记录](../docs/DRAW_SOURCES.md)。第 2026114 期和第 2026142 期不连续，只有后者与 2026143 相邻并连线。文件中的时间记录本次本机构建和核对，官方发布时间未知。

文件没有已核实的下一期安排。页面可查看历史、切换统计范围、临时试选和标记，不启用预测虚线或号码单。临时编辑不会读写按期保存的草稿和标记，重新读取或离开会清除本页的临时内容。可主动打开[常用号码](../README.md#book)保存和调用组合，或打开[分析记录](../README.md#archive)只读查看同一来源的本机记录。若没有历史行，仍可打开列表和重试。完整测量步骤见 [G03](../docs/MOBILE_TRIAL.md#g03)。

```powershell
Remove-Item Env:SHICAI_SAMPLE_PHASE,Env:SHICAI_STORE -ErrorAction SilentlyContinue
$env:SHICAI_SNAPSHOT = 'examples/history.json'
```

**测试切期和更正**　使用[固定样本和模拟事件](../fixtures/README.md)，按下表选择一个阶段。每次读取同一模拟时刻。阶段切换通过重启测试服务完成，不改系统时间。默认阶段为 `published`。

```powershell
Remove-Item Env:SHICAI_SNAPSHOT,Env:SHICAI_STORE -ErrorAction SilentlyContinue
$env:SHICAI_SAMPLE_PHASE = 'waiting'
```

| 阶段 | 当前试选 | 最近核实 | 可观察结果 |
| --- | --- | --- | --- |
| `before` | 2026142 | 2026141 | 距模拟截止 1 毫秒，查不到 142 期结果 |
| `waiting` | 2026143 | 2026141 | 恰好截止，142 期显示待开奖，不跨该期连线 |
| `published` | 2026143 | 2026142 | 142 期结果版本 1，蓝球 08 |
| `corrected` | 2026143 | 2026142 | 模拟更正为版本 2，蓝球 09 |

**注意**　样本中的 17:00 和更正只用于测试。`2026143` 是演示选号期，在三期历史文件中已开奖。两套数据不会合并。文件模式每个请求独立读取一份 JSON 和一次当前时间。两项环境变量不能同时设置。文件缺失、损坏或发布时间在未来时返回 503，不回退到演示数据。

## 接口约定

- `GET /api/v1/state` 不接受参数。`server_now` 含时区，`current_issue` 只在有已核实安排且处于 `[selection_from, cutoff_at)` 时存在。`pending_issues` 包含已截止待开奖及核验中的期次。`latest_draw` 指向最近仍可信的结果。各字段可指向不同期号。`history_from`、`history_to` 和 `history_count` 标明最近最多 100 期的范围，空历史的两个端点为 null。
- `GET /api/v1/draws?from=2026114&to=2026143&generation=1` 是三期文件的例子。期号保留数字字符串格式，两端都包含，按档案中的顺序查找，可指定更早区间。超出 100 行、端点倒置返回 400，未知或未公开期号返回 404，参数错误返回 422。缺口用 `gap_before=true` 和空前驱标明，不填造期号。待开奖和核验中不返回任何号码或旧版本。
- 前端先读状态，再用相同 `generation` 请求范围。遇到 409 `STALE_GENERATION`、数据源变化或两次请求之间 `current_code` 变化，丢弃整组并重取一次。仍不一致时提示重试。同一版本也可能跨截止。请求组最长等待 10 秒。
- 响应禁用缓存。`X-Request-ID` 与正文 `request_id` 相同。错误包含 `error.code`、`error.message`、`error.retryable`，不会把本地路径或上游记录放入错误正文。
- [文件模型](./app/models.py) 校验期次顺序、前驱、时区、时间窗口和版本记录。红球须为六个严格递增的整数，蓝球为一个范围内整数。`generation` 在发布内容变化时递增，`version` 是单期结果版本。正式快照应位于 Web 静态目录之外。同步命令读取本地文件，正式来源仍待接入。

联调页面在当期已核实且开放时启用本机号码单。每次增改删及撤销删除前重新请求 `GET /api/v1/state`，校验来源、期号、开奖日、版本和服务端时间窗。快照模式在本机写入前还会计入从发起请求起的等待时间，样本模式使用冻结时钟。失败不补交。接口只提供公开数据，草稿、号码单和常用号码保留在浏览器内。

联调页每 60 秒复核公开状态，失败后 15 秒重试，回到前台、恢复页面缓存或网络重连时立即复核。快照模式还按服务端返回的剩余时间单独设置截止计时器，等待请求期间也会锁定。样本模式的时钟保持冻结。版本、当期与区间均未变化时复用已有历史。拒绝过期响应，网络中断时保留原页查看和导图，不补交旧注。

已核实的期次返回当前结果版本的 `result_checked_at`，取自该版本记录的核验时间。待开奖、核验中均返回 null。旧接口缺少该字段时，页面仅显示版本。状态和历史中的最新结果必须一致。当前页面按期记录已核实版本，发现版本回退、同版本内容冲突或核验时间倒退时保留上次通过校验的数据并重试。进入核验中会撤下命中标记，仍保留版本记录供后续比较。

本机可直接用[跨期演练](../README.md#rollover)验证草稿处理、[自动核对和更正](../README.md#results)。演练仅在前端开发模式加载独立样本，不会改变服务端时钟或发布快照。正式数据使用条件和截止依据仍待确认。

<a id="replay"></a>

## H01–H03 回放接口

两条路由都在同一 API 服务内，每次请求只读一份快照。只有已封存且结果已核实的历史期次可作目标。未知、未截止、等待开奖和核验中的目标统一返回 404。期号按原字符串匹配，顺序取自快照校验过的 `sort_key`，不对期号做加减。所有响应包括错误都带 `Cache-Control: no-store`。

| 请求 | 返回与限制 |
| --- | --- |
| `GET /api/v1/replay/2026142/history` | 不接受查询参数。返回发布批次、来源、服务时间、请求标识、目标的期号/日期/前驱/缺口以及目标之前的最多 100 条记录。保留历史里的缺口、待开奖和核验状态，首期允许空历史。没有当期、最新开奖摘要或目标结果。 |
| `POST /api/v1/replay/2026142/reveal?generation=1` | 版本取自上一次回放历史响应。请求无正文，不上传试选或标记。返回目标期结果和可选的下一期标识 `next_target`，不含下一期号码。发布批次变化返回 409，客户端需要重新读取历史并等待用户再次揭晓。GET 不能揭晓。 |

只有下一条历史记录的前驱恰好是本期，且结果已核实，才返回下一期的期号、日期、前驱和缺口标记。没有相邻已核实记录时返回 null。前端兼容旧服务缺少 `next_target` 的响应，此时不提供连续回放。点击「下一期」后才请求新的历史，重新核对来源、版本、日期及前驱，若实际记录已经不连续则停止加载。

页面进入回放时停止当期计时和未完成的请求，移除原工作区。回放直链不会先读取 `/state`、`/draws` 或离线样本。回放禁用缓存，核验目标、前驱、日期、版本与来源，拒收带额外结果字段的响应。退出后重新读取当前期。隔离只约束站内回放流程，公开数据可另外查询。回放接口在开发代理中可用，G09 游客构建和预览代理均未启用回放。

## 复验与更新契约

从仓库根目录执行。后端测试在进程内访问 API，不需额外启动服务。前端端到端测试使用独立端口和受控响应。

```powershell
Set-Location api
.venv/Scripts/python.exe -m pytest -q
Set-Location ..
npm --prefix web run api:check
npm --prefix web run test:e2e -- api.spec.ts replay.spec.ts --workers=1
```

修改接口后，在 `api/` 运行 `.venv/Scripts/python.exe -m app.contract`，再在仓库根目录运行 `npm --prefix web run api:types`。将更新后的 `api/openapi.json` 与 `web/src/data/api.generated.ts` 一起提交，再执行上述复验。
