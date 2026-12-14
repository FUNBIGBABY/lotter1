# 拾彩本地预览样本

[preview.json](./preview.json) 固定提供第 2026043 至 2026142 期的 100 行演示数据及第 2026143 期空白选号行。前 93 行号码由程序合成，最后 7 行沿用早期交互原型样本。其中第 2026142 期号码对应 [PRD A12](../docs/PRD.md#acceptance)。本目录中的日期、休市安排及事件时刻都只用于模拟。上线前须以核实后的期次和开奖来源替换预览数据。

[scenarios.json](./scenarios.json) 保存异常输入与模拟时间。[preview-clock.ts](./preview-clock.ts) 提供用于测试和开发演练的独立时钟。调用 `createPreviewClock()` 默认停在截止前 1 毫秒，随后依次设置 `events.cutoff`、`events.delayedPublication` 和 `events.correction`，即可重现切期、延迟公布和结果更正。每次调用 `snapshot()` 读取当时可见的历史和下一期，不改变系统时钟。

前端开发模式的[跨期演练](../README.md#rollover)按上述时钟读取截止前、已截止、延迟开奖和更正四个阶段。空白选号时可填入 `a12Pick`，确认后按[核对步骤](../README.md#results)检查更正前后的命中。演练单独保存本机记录。普通预览和离线文件不加载该时钟。

在 `web/` 执行 `npm test -- src/data/preview.test.ts` 复验上述数据。
