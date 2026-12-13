# 拾彩 · 双色球走势图

第一轮开发覆盖 [P01–P04](./docs/DEVELOPMENT_PLAN.md)。站点使用本地[演示样本](./fixtures/README.md)，不连接线上开奖、登录或 AI 服务。100 期中前 93 期号码为合成数据。试选和临时号码单在刷新页面后清空。

## 本地运行

本轮在 Windows、Node.js 24 和 npm 11 验证。仓库根目录下执行以下命令，首次运行先装锁定的依赖。

```sh
npm --prefix web ci
npm --prefix web run dev -- --host 127.0.0.1 --port 5173 --strictPort
```

打开[本机预览](http://127.0.0.1:5173/)。也可以执行 `npm --prefix web run build:offline` 生成 `web/dist/shicai.html`，用浏览器单独打开该文件。离线文件与开发页面均为演示版。

## 建议试用路径

1. 从「七线走势」切换至「号码分布」，再切回连线。试试近 100 期，上下滚动后回到选号。
2. 在最下方「下一期」点红球 08，再选蓝球 08。两种颜色各自联动。补齐六个红球后可看到六条红色虚线和一条蓝色虚线。
3. 进入放大模式，横滑或使用分段按钮。在手机窄屏检查固定期号、号码列和连线是否对齐。
4. 将完整组合加入临时号码单，再试选其他组合。点顶部「号码单」查看、移除或放回走势图。
5. 自选截止到较早期的历史范围，验证未显示紧邻上期时不会跨期连接到下一期。

## 验证

```sh
npm --prefix web test
npm --prefix web run test:e2e
npm --prefix web run build
```

单元测试使用 Vitest。端到端测试使用 Playwright，在独立的 `127.0.0.1:5184` 端口启动并关闭测试页面。在 Windows 优先使用已安装的标准路径 Chrome，也可配置 `SHICAI_BROWSER_CHANNEL` 或从 `web/` 运行 `npx playwright install chromium` 安装测试浏览器。移动视口和触摸模拟不替代 iOS Safari 与 Android Chrome 真机验证。

## 项目资料

- [产品需求](./docs/PRD.md)
- [技术架构](./docs/ARCHITECTURE.md)
- [数据模型和约束测试](./docs/DATABASE.md)
- [开发任务](./docs/DEVELOPMENT_PLAN.md)
- [分批发布计划](./docs/RELEASE_PLAN.md)
