# 拾彩第 3、4 批数据库迁移与本机验收

2026-12-14 · U01–U03、U07、I01–I02 · [开发进度](../../docs/DEVELOPMENT_PLAN.md) · [数据库设计](../../docs/DATABASE.md) · [切换与回退演练](../HANDOVER.md) · [账号试用](../ACCOUNT.md)

**本机范围**　使用 PostgreSQL 16 验证账号、同步及 AI 相关表、最小权限与恢复。游客版与回放仍使用文件快照，默认 API 启动不需要连接数据库。[本机模拟助手](../ASSISTANT.md)可选用独立试用库计次，不读写账号，不调用真实模型。生产容量和部署位置等待 S01。

## 一次完整复验

从仓库根目录运行。沿用 [API 的 Python 3.12 虚拟环境](../README.md#在本机试用)，另装锁定的数据库依赖。将 `$pgBin` 指向同一套 PostgreSQL 16 的 `bin` 目录，须包含 `postgres`、`initdb`、`pg_ctl`、`pg_dump` 和 `pg_restore`。安装目录还需有完整的时区数据。Linux 下使用普通用户运行。

```powershell
Set-Location api
.venv/Scripts/python.exe -m pip install -r requirements-db.lock
.venv/Scripts/python.exe -m pip check
.venv/Scripts/python.exe -m alembic heads
$pgBin = (Resolve-Path ../test-results/u01-tools/pgserver/pginstall/bin).Path
.venv/Scripts/python.exe -m tests.rehearse_db --pg-bin $pgBin
.venv/Scripts/python.exe -m tests.rehearse_import_migration --pg-bin $pgBin
.venv/Scripts/python.exe -m tests.rehearse_batch4 --pg-bin $pgBin
.venv/Scripts/python.exe -m tests.rehearse_assistant_quota --pg-bin $pgBin
.venv/Scripts/python.exe -m pytest -q
```

[演练程序](../tests/rehearse_db.py)只接受可执行文件目录。它在 `api/var/` 下新建临时数据目录，用随机凭据和随机端口，只监听 `127.0.0.1`。测试分别使用原设计库、迁移库和恢复库，不连接现有数据库。成功输出汇总 JSON。退出时关闭进程并清理数据和备份，不提交归档、口令或本机配置。不要以禁用断言的 Python 参数运行。

本机使用 Windows x64 的临时 PostgreSQL 16.2 工具。若新机器已有完整 PostgreSQL 16 工具，直接设置 `$pgBin` 即可。要复现这次便携工具环境，在已装数据库依赖的 `api/` 目录运行下列命令。仅用于隔离测试。工具包不含时区库，从已锁定的 `tzdata` 补齐。重复准备时请换空目录。

```powershell
$tools = '../test-results/u01-tools'
.venv/Scripts/python.exe -m pip download --only-binary=:all: --no-deps --dest $tools pgserver==0.1.4
$wheel = Join-Path $tools 'pgserver-0.1.4-cp312-cp312-win_amd64.whl'
if ((Get-FileHash -LiteralPath $wheel).Hash -ne '406E9355334E40754160A33D93F18A848720A38CD0B68DA50BE2EA272C89ED2D') { throw '工具包摘要不符' }
.venv/Scripts/python.exe -m zipfile -e $wheel $tools
.venv/Scripts/python.exe -c "import pathlib,shutil,sys,tzdata; shutil.copytree(pathlib.Path(tzdata.__file__).parent/'zoneinfo', pathlib.Path(sys.argv[1])/'pgserver/pginstall/share/postgresql/timezone', ignore=shutil.ignore_patterns('__*','*.py','*.tab','*.zi','*.list'))" $tools
```

## 迁移边界与职责

[0001_batch3](versions/0001_batch3.py) 在同一事务内执行 [建表脚本](versions/0001_core.sql)与[授权脚本](versions/0001_access.sql)。本批有 15 张业务表，版本保存在 `public.shicai_alembic_version`。旧快照可以缺少来源摘要、修订原因或截止安排，迁移不补造这些字段。禁止改写或删除历史开奖版本，已封存的期次不能重新开放。

[0002_handover](versions/0002_handover.py) 为 `publication` 增加 `stream_id` 和 `writer_id`，有发布记录时拒绝删除这两个标识。上面的 U01 回归固定为 `0001_batch3`。执行 [U02 演练](../HANDOVER.md)时升级到 `0002_handover`，单独验证完整修订链、顺序、缺期、公开接口和写入切换。

[0003_auth](versions/0003_auth.py) 为 `auth_challenge` 增加 `registration_hash` 和部分唯一索引。仅已消费的验证码记录可保存待建号凭据摘要。仅授予 `shicai_auth` 对此列的额外更新权限。存在待确认摘要时拒绝降级。使用 [U03 隔离测试](../tests/rehearse_auth.py) 验证并发、过期、限流和会话撤销。

[0004_imports](versions/0004_imports.py) 为 `write_receipt` 增加可空的 `import_statuses text[]`。第 3 批仍为 15 张表。新导入请求按选注、草稿、收藏、标记的顺序保存逐项状态，不保存号码、名称、标记端点或响应正文。同一请求重试时先核对带密钥的请求摘要，再依次匹配请求中的本机 ID。不同请求之间继续用 `import_receipt` 按来源与本机 ID 去重。

- 仅 `entity='import'` 能写入状态。数组从下标 1 起，只允许一维、1–2001 项，每项限 `imported`、`duplicate`、`conflict`、`closed`、`unknown_issue` 或 `invalid`。新账号首批无新增记录时可在同步版本 0 保留回执。无状态回执仍要求版本大于 0。
- 迁移保留所有旧回执，不推测 U06 的逐项结果。重放缺少状态的原导入请求时返回 `IMPORT_RECEIPT_UNAVAILABLE`。沿用 `shicai_app` 的查询、新增与账号行级隔离，不增加角色授权。
- 升级会锁表校验约束，实际使用前需测量现有回执数量和迁移耗时。降级时先独占锁定回执表，存在任何逐项状态即拒绝降级。此时应保留数据库和回执，停用导入或切回兼容应用。

<a id="batch4"></a>

### 第 4 批 · 会话、记忆与计次

[0005_batch4](versions/0005_batch4.py) 在 `0004_imports` 基础上执行[建表及授权脚本](versions/0005_batch4.sql)，共有 19 张业务表。第 3 批账号试用仍固定在 `0004_imports`。第 4 批复验使用独立的临时数据库，不需要增加服务进程或数据库角色。

- `conversation` 按账号查最近普通会话。`message` 按同账号会话及序号追加消息，非空卡片必须带关联期号。删除会话只级联清理该会话消息，不删除偏好或正式注。临时对话正文不入库。
- 新旧账号的 `memory_enabled` 默认关闭，`memory_version` 初始为 0。`preference` 按账号、球色、号码唯一。关闭记忆后，行级策略阻止应用读取或写入偏好，普通会话仍可访问。偏好保留期限待 Q04。[I05](../ACCOUNT.md#preferences) 在现有表上实现记忆开关与版本核对，未增加迁移。[I06 临时只读授权](../ACCOUNT.md#temporary-memory)仅保存在本机试用服务内存中，复用账号开关和版本，不增加数据表。
- `ai_request` 仅保留主体摘要、请求编号、窗口、状态、预占与实际计费单位、创建和清理时间。主体用 32 字节 HMAC-SHA256，服务端在事务中设置十六进制的 `shicai.subject_mac`。没有摘要或摘要不匹配时，应用读不到对应记录。相同主体的请求编号不能重复。预占或结果未明时实际计费为空，成功或失败时须填非负整数。
- I01 沿用第 3 批选号同步协议，不向 `change_log` 写入聊天或偏好。恢复第 3 批应用时保留已有第 4 批数据。降级到 `0004_imports` 前独占锁定用户表和新增四表，任何新增表有数据、任一账号已启用记忆或记忆版本非零都会阻止降级。

<a id="quota"></a>

### 第 4 批 · 游客试用额度与预算

[0006_quota](versions/0006_quota.py) 增加两个仅向 `shicai_app` 授权的函数。函数以所有者身份执行，固定查询路径，显式指定表所在模式。应用仍按主体隔离计次记录，无直接删除权限。升级与降级均保留原表及全部计次记录。降级到 `0005_batch4` 前先停用助手。缺少函数或试用库不可用时，数据库模式暂停新请求，不切回空白内存额度。

- [计次事务](../app/assistant_pg.py)使用读已提交隔离级别，先申请事务级预算锁 `(1936222563, 3)`，再设置本次主体。等待后重新核实北京时间日期。服务先按主体和请求编号跨日期查重，再检查当日个人余量和总预算，同一事务写入预占。提交后归还连接，再调用模拟器。结算另开短事务，按原始请求核销，已结算的费用不可重复扣取。若结算期间跨截止或停用，服务端在发送前拦截结果，将成功改记为失败并恢复个人次数，保留已知费用。
- `ai_budget_used` 仅返回指定窗口的总占用单位。预占和结果未明按预占上限保留，成功或失败按已知成本计入预算。个人次数只扣成功返回的请求，预占及结果未明暂时占位。需要核实时由可信服务调用 [QuotaService.finish](../app/assistant_quota.py) 处理，不能凭超时直接释放。
- `cleanup_ai_requests` 按到期时间每次最多清理 32 条已结算记录，跳过锁定行。时间上限取传入时刻与数据库当前时刻中的较早者。试用按创建时间加 7 天设置到期时间，每次预占前顺带清理。没有新请求时可由可信服务调用 `QuotaService.cleanup()`，无常驻清理进程。未结算行即使过期也保留。

<a id="reports"></a>

### I07-A · 每日计次与成本汇总

[0007_reports](versions/0007_reports.py) 新增 `shicai.ai_daily_totals(text)`，只允许所有者与 `shicai_app` 执行。函数固定查询路径，按预占窗口用一条查询统计成功、失败、处理中和待核实笔数，以及已结算与预占单位。涵盖该账本的全部主体，不返回明细。只有操作者主动请求[日报](../ASSISTANT.md#operations)时才汇总。查询复用现有连接池，不获取预算写锁，不增表或常驻服务。

[隔离库演练](../tests/rehearse_assistant_reports.py)在 `api/` 下执行 `.venv/Scripts/python.exe -m tests.rehearse_assistant_reports --pg-bin $pgBin`。核实四个运行角色、重复升级、降级再升级、两连接池并发结算、跨日对账和 1 万条样本。降级到 `0006_quota` 仅移除汇总函数，保留计次能力与所有回执。此时报告提示账本不可核实，仍可查看进程统计。

### 角色与连接

| 角色 | 允许的操作 | 已验证的限制 |
| --- | --- | --- |
| `shicai_owner` | 专用库所有者，执行迁移与逻辑备份恢复 | 不授予运行时账号，不使用超级用户执行迁移 |
| `shicai_reader` | 只读发布版本、期次与开奖修订 | 无权访问账号、建表、修改期次或调用锁定函数 |
| `shicai_sync` | 发布期次和指针，追加开奖版本 | 不可更改已有修订、删除期次或读取个人选号 |
| `shicai_auth` | 处理验证码与会话，插入及查找账号 | 读不到号码单，不能写同步版本 |
| `shicai_app` | 在账号事务内读写本人记录，查看期次并申请共享行锁。第 4 批按主体查看和更新计次状态 | 无权看邮箱、登录会话或他人记录，不可修改开奖、覆盖消息正文或删除导入回执和计次记录 |

[连接池](../app/db_pool.py)按角色和进程分开。`account_transaction` 只接收后端已验证会话解析出的 UUID，在事务内设置 `shicai.user_id`。缺少身份时个人查询看不到记录，连接归还时身份随事务结束。这个设置由可信后端管理，不能允许客户端选择身份或执行任意 SQL。账号使用[行级安全策略](https://www.postgresql.org/docs/16/ddl-rowsecurity.html)隔离。表所有者可访问所有行，因此不能把所有者连接交给请求处理程序。

另建持久隔离库时，由管理员按 [roles.sql](roles.sql) 创建独立角色。脚本默认禁止登录且不会接管同名角色。按环境配置独立认证，创建专属数据库并指定 `shicai_owner` 为所有者，撤销 PUBLIC 在该库的默认权限，仅向四个运行时角色授予 CONNECT。控制公共模式的 CREATE 权限，禁止运行时角色继承其他业务或管理角色。用安全配置向迁移进程单独注入 `SHICAI_MIGRATION_DSN`。从 `api/` 运行第 3 批迁移时执行 `python -m alembic upgrade 0004_imports`，第 4 批计次和报告试用执行 `python -m alembic upgrade 0007_reports`。生产使用前在拟部署的补丁版本与实际角色配置上复验。

## 本机记录与停止条件

| 项目 | 复验结果 |
| --- | --- |
| 原设计对照 | 原生 PostgreSQL 运行 19 表设计样本的 34 项检查。独立的第 3 批迁移通过 [63 项检查](../tests/sql/u01_checks.sql)，含适用的原始检查，两个数字有重叠 |
| 升级和回退 | 空库升级、降级、重建、重复升级通过。非空库退回初始版本被拒绝，拒绝后所有行摘要及迁移版本不变 |
| [U07 导入回执迁移](../tests/rehearse_import_migration.py) | 原生 PostgreSQL 16.2 保留旧回执升级、降级与再次升级通过。拒绝 10 组非法输入，验证账号隔离、角色分权、零版本回执及 2001 项上限。有逐项结果时拒绝降级，逐行内容及版本不变 |
| [I01 第 4 批迁移](../tests/rehearse_batch4.py) | 原生 PostgreSQL 16.2 验证第 3 批 15 表和导入回执升级、回退前后内容相同。拒绝 28 组非法输入，核对同名会话、主体隔离、关闭记忆、非空降级保护及双向删除隔离。恢复到独立空库后，19 表共 235 行的内容摘要、版本和权限复验通过 |
| [I02 计次与预算](../tests/rehearse_assistant_quota.py) | PostgreSQL 16.2 验证保留原数据升级和降级，双连接池并发查重、个人额度、跨主体总预算、重复结算、跨日核实与回滚。分批清理 35 条已结算记录，保留未明及预占。独立空库恢复 19 表共 233 行，摘要、版本、权限及去重回执一致。重建应用和连接池后，沿用同一游客密钥与 Cookie 仍能核实已用完的额度和已完成的请求 |
| 两个账号 | 用模拟邮箱和两组账号数据测试读取、越权新增、改归属、更新与删除。跨账号写入被拒绝或影响零行 |
| 截止时刻 | 账号共享行锁阻止另一连接改期次。反向测试中，账号请求等待同步连接释放锁，取得锁时已过截止，按数据库实际时钟复核为不可确认。完整写入事务留给 U04 |
| [连接池](../tests/db_pool_probe.py) | 两条连接处理四个任务，两人排队时第五个请求被拒绝。另一次占满连接后设置 50 毫秒等待上限并观察到超时。提交及异常回滚后复用同一连接，均未带入旧身份 |
| U01 备份与恢复 | 100 期合成历史、1 期待开奖、2 个模拟账号，15 张表共 226 行。用 [pg_dump](https://www.postgresql.org/docs/16/app-pgdump.html) 导出自定义归档，经 [pg_restore](https://www.postgresql.org/docs/16/app-pgrestore.html) 单事务恢复至同一实例的另一空库。逐表比对行数和有序内容的 SHA-256，复核版本和权限，全部相符 |
| 空间 | 一次实测业务表含索引共 761,856 字节，测试数据库 8,974,819 字节，压缩归档约 58 KB。未包含独立保留的日志、其他库或真实长期增长 |
| 连接余量 | 本次测试实例配置 16 个连接位，保留 3 个。并行保持读取、同步、认证、两条账号及一条迁移连接时，共用 6 个，余 7 个普通连接位。共享缓冲区为 32 MB，仅为本机测试配置 |

迁移降级先锁住本批全部表，只允许空表回退，不级联清理未知对象。已有账号数据时保留数据库，关闭受影响的写入并切回兼容应用。逻辑归档不包含整个实例的角色配置。异机恢复应先准备角色和专属库，核验版本、每表行数与摘要、权限、发布指针及删除事件，核对完成前不切换流量。

**S01 仍待确认。** 实例连接位和样本大小不能推算线上并发用户数。阿里云的 2 核 2 GB 主机还运行其他网站。按现有网站全部运行的状态，记录高峰可用内存、换页、CPU、磁盘余量、原站响应耗时与错误率。叠加 API、连接池、开奖同步和备份的实测峰值，另留独立恢复所需的空间。连接预算按进程数乘各角色连接池上限，再加同步和维护连接，与扣除保留位和现有高峰占用后的额度对比。确认余量且原站指标可接受再考虑共机，否则评估独立托管。若关闭其他网站，按实际状态重测。
