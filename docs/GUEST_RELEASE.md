# 拾彩游客版 · 本机验收与回退

2026-12-14 · 第十五轮 G09、第十八轮 [H03](#replay) · [开发计划](./DEVELOPMENT_PLAN.md) · [分批发布清单](./RELEASE_PLAN.md)

**当前范围仅限本机。** 已验证正式构建、同源只读回退、单期暂停和恢复。没有修改阿里云、原站、域名、对外端口或定时器。公共数据使用条件、销售截止依据、原站负载和真机取图仍待确认。本轮结果不能作为已经可以公开上线的依据。

## 1. 构建和使用范围

| 目的 | 仓库根目录运行 | 产物与数据 |
| --- | --- | --- |
| 正式游客构建 | `npm --prefix web run build` | `web/dist-guest/`，首页仅接受同源 `snapshot`。另有 `readonly.html`，只读本机记录 |
| 可选回放构建 | `npm --prefix web run build:replay` | 先构建游客包，再生成 `web/dist-replay/`。两者一起准备发布目录，初始仍为普通游客入口 |
| 离线试用 | `npm --prefix web run build:mobile` | `web/dist/shicai-mobile.html`，固定样本、试用反馈，独立保存 |
| 开发演练 | `npm --prefix web run dev -- --host 127.0.0.1` | 开发服务器提供演示首页、接口联调及 `?source=rollover` |

构建后自动检查文件清单、入口引用、接口路径和禁用功能字样。游客包没有固定示例号码、模拟核对、AI 或账号入口。`?source=rollover` 不能打开演练。状态来源不符、HTTP 请求重定向或服务不可用时，不切换到演示数据。在开放期仍可能跨过截止，正式确认前再次核实期号和时间。

## 2. 在本机查看

先按 [API 安装步骤](../api/README.md#在本机试用) 准备依赖。在已有核实快照的机器上，仓库根目录分别启动下列两个终端。这里沿用本机 100 期快照路径，该目录未提交。新环境应先按[同步说明](../api/SYNC.md)准备独立发布目录。不要为了开放选号而编造未来期次。

```powershell
$env:SHICAI_STORE = (Resolve-Path api/var/round09).Path
api/.venv/Scripts/python.exe -m uvicorn app.guest:create_guest_app --factory --app-dir api --host 127.0.0.1 --port 8010
```

```powershell
npm --prefix web run build
npm --prefix web run preview
```

[游客页](http://127.0.0.1:5174/) 通过本机代理读取快照。没有已核实的下一期时，仍能看走势、临时试选和主动收藏，不能确认新注。刷新会丢弃临时试选。[本机号码单](http://127.0.0.1:5174/readonly.html) 不请求开奖接口，支持查看此前保存的选注、草稿及导出。旧记录缺日期时只展示号码。不同协议、主机、端口或浏览器的记录彼此独立。请勿清除站点数据。

## 3. G09 本机验收记录

本轮通过后端 105 项测试、前端 95 项单元测试、Chrome 90 项端到端测试及 WebKit 17 项专项测试。已复核正式构建及接口类型，开发演练和离线试用仍可分别运行。

- `npm --prefix web run test:guest` 构建独立产物、启动临时回环站点，并用受控响应推进时间。Chrome 和 WebKit 均验证了拒绝样本、错误重试、缺失安排、跨期、开奖延迟、撤回核验、更正与版本回退保护。
- 先存五注、一个收藏和半注草稿，切期后再保存一注和新草稿。在同一浏览器与端口切到只读入口，查到两个期次及两份草稿。导出的五注 PNG 宽 1080 像素，只读页没有请求开奖接口。恢复后原注、收藏、草稿和更正结果均保留。
- 故意损坏测试副本的首页脚本，只读入口仍可打开。恢复前发现摘要不符，命令失败，首页保持只读。两页共享的资源如发生损坏，必须切换到另一份经验证的完整发行包。
- 用本机 100 期数据的隔离副本暂停第 2026143 期，另 99 期不变。普通同步未恢复该期。用本地演练材料模拟复核，原号按原结果版本恢复。发布批次依次为 1、2、3，原始目录未改动。
- 本机真实快照覆盖第 2026044 至 2026143 期，未提供已核实的下一期安排。浏览器验收包含 320、390、1440 像素宽度。上述截止与更正均为受控演练，未跟踪一次真实销售截止和开奖。

```powershell
Set-Location api
.venv/Scripts/python.exe -m pytest -q
```

## 4. 同源切换操作

**单期结果有疑问时**，优先使用[按期暂停与复核](../api/SYNC.md#按期暂停与恢复)。按期号、当前发布批次及原因预检后执行。该期转为核验中，API 隐藏号码，页面在下次成功读取时撤下命中结果。复核须使用新的同一期材料。不要手动降低发布批次、覆盖原号码单或把其他期次一起撤回。

**整站需要暂停时**，用独立的静态发行目录切换。以下是本地命令，先选不存在的目标目录，重复演练时更换目录名。`prepare` 拒绝复用已有目录。操作机需有 Node.js，正式站无需常驻 Node 服务。

```powershell
node web/scripts/guest-release.mjs check web/dist-guest
node web/scripts/guest-release.mjs prepare web/dist-guest test-results/guest-next
```

1. 仅将 `test-results/guest-next/public/` 作为该次演练的站点根，保留外层的两个入口原件和 `release.json`。生产环境应在同一文件系统的独立目录中完成准备。对 `/`、`/index.html`、`/readonly.html` 和 `/api/` 禁用缓存。仅代理所需的期次接口，快照和部署文件放在站点根以外。
2. 在启动游客 API 前，将 `SHICAI_RELEASE` 指向外层的 `test-results/guest-next` 绝对路径，并照常设置 `SHICAI_STORE`。该服务会在每次读取前对照启动时的主入口摘要。`npm run preview` 默认展示构建目录，独立于切换目录。`npm --prefix web run test:guest` 会自动对独立目录做浏览器演练。
3. 记录当前发布批次、静态包摘要和上一个可用版本。执行 `node web/scripts/guest-release.mjs readonly test-results/guest-next`，确认同一地址刷新后显示只读页，号码可查、草稿未丢、图片可导出。切换使用同目录树内的临时文件与原子重命名。
4. 已打开的页面不会被强制刷新。配置 `SHICAI_RELEASE` 后，旧标签页的后续期次校验会收到 503，不能通过下一次写入前检查。本机原画面和草稿可能仍可见。切换不会撤销已完成校验的在途操作，也不会停止后台同步。若异常涉及整体供数，还须单独暂停同步任务。排查期间保留快照与日志。
5. 确认故障已处理、期次与数据一致后，执行 `node web/scripts/guest-release.mjs restore test-results/guest-next`。恢复命令核对主入口及其引用资源的 SHA-256，失败会保留当前入口。浏览器点「重新连接」复查走势、号码单、草稿、收藏和核对。演练中同一 API 进程依次返回 200、503、200。
6. 如需回到上一发行版本，保留稳定的站点地址，使用上一套经过兼容性验证的静态包与 API，并重启指向对应发布目录的只读服务。不要用旧快照覆盖新写入的数据。摘要只用于检查准备完成后的变动，须从可信的构建产物准备发行目录。

<a id="replay"></a>

## 5. H03 在同一地址开关回放

使用与第 2 节相同的已核实快照。以下命令从仓库根目录运行。选择尚不存在的发布目录，保留原来的版本用于回退。第 1 版清单继续支持游客与只读切换，不能直接开启回放。

```powershell
npm --prefix web run build:replay
node web/scripts/guest-release.mjs prepare web/dist-guest test-results/replay-next web/dist-replay
$env:SHICAI_STORE = (Resolve-Path api/var/round09).Path
$env:SHICAI_RELEASE = (Resolve-Path test-results/replay-next).Path
api/.venv/Scripts/python.exe -m uvicorn app.guest:create_preview_app --factory --app-dir api --host 127.0.0.1 --port 5175
```

打开[同源预览](http://127.0.0.1:5175/)。这个命令只供本机演练，在同一个进程提供静态文件和接口。第 2 版清单保留三个入口原件。只有 `public/` 用于站点访问，`replay.html` 和 `release.json` 不在其中。不要直接将 `dist-replay/` 设为站点根目录。

在另一个终端按需逐条运行。每步在同一浏览器、同一地址检查结果。切换只替换 `public/index.html`，无需清除站点数据或重启服务。

| 动作 | 命令 | 预期 |
| --- | --- | --- |
| 开启回放 | `node web/scripts/guest-release.mjs replay-on test-results/replay-next` | 校验游客回退资源与回放资源，刷新首页可选目标期。可[直接回放第 2026142 期](http://127.0.0.1:5175/?replay=2026142) |
| 仅关闭回放 | `node web/scripts/guest-release.mjs replay-off test-results/replay-next` | 正式选号、现有草稿和标记继续可用。下一次回放历史与揭晓请求返回 403 |
| 整站只读 | `node web/scripts/guest-release.mjs readonly test-results/replay-next` | 刷新后只能查看和导出已存号码单，期次请求返回 503。两个回放开关都不能恢复写入 |
| 恢复普通游客 | `node web/scripts/guest-release.mjs restore test-results/replay-next` | 点「重新连接」核实当期，回放仍关闭。需要重新开放时再执行 `replay-on` |

**已打开的页面。** 回放版首页在下次核实期次时跟随开关，已加载普通游客包的页面需要刷新才能增加回放功能。关闭时不会抹掉屏幕上已揭晓的结果或撤销已通过校验的在途请求。旧回放页遇到 403 会停止揭晓，用户可退出查看当期。关闭后访问旧回放链接不请求开奖数据，点「返回当期」后才展示最新开奖。回放进度保存在本机，重新开放后可继续，回放中不开放 AI。

**本机验收。** `npm --prefix web run test:release` 使用隔离副本测试普通包、回放包与只读切换。回放脚本损坏时可以切回正常游客版，修复前重新开启失败，原入口不变。[浏览器用例](../web/tests/replay-release.spec.ts)用受控期次保存一注、草稿与标记，再保存独立回放。验证同批次下切换入口、旧标签页拒绝揭晓、关闭后修改正式草稿、重新开启取回回放、整站只读和恢复。只读页只显示正式记录。

另用 100 期本机快照和同一 API 进程复验。第 2026142 期回放的 98 条历史截至第 2026141 期。关闭后旧页揭晓被拒绝，退出后保留当期临时试选的红球 08，重新开启后可取回回放里选的红球 02。主动揭晓后可继续到第 2026143 期。该快照没有已核实的下一期安排，正式写入仍由受控用例验证。

## 6. 公开试用前仍需记录

| 未验收项目 | 应保留的证据 |
| --- | --- |
| S01 与 S03 共用主机 | 原站基线、高峰负载、磁盘和内存余量、响应与错误率容忍范围，独立 HTTPS 地址、回退负责人、备份与隔离恢复记录 |
| S02 数据和时钟 | 供数条件、截止与跨期依据、休市处理、公告比对、任务唯一性和失败告警 |
| P09 与 G08 | [iOS Safari 和 Android Chrome 真机报告](./MOBILE_TRIAL.md#g08)，实际打开下载文件或相册里的图片 |
| G09 小范围试用 | 真实截止前后五注及草稿，延迟至核对时间、开奖号码复核、同步任务峰值资源和原站同窗口指标 |

错期、错号、原始记录丢失、内存耗尽或原站指标超出约定范围时停止扩大试用并执行对应回退。实际公开范围在这些记录补齐后决定。
