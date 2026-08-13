# Contributing to Codex Design

感谢你帮助改进 Codex Design。这个项目优先接受能让真实设计闭环更清楚、更可靠的
改动：更准确的局部编辑、更诚实的状态、更完整的失败恢复，以及能复现的浏览器证据。

## 开始之前

- 使用 Node.js `>=20.19.0`。
- 阅读 [README.md](README.md) 和与你改动相关的 `docs/`、schema 与测试。
- 不要在 issue、测试 fixture 或提交记录中加入 token、私有项目内容或绝对机器路径。
- Workbench 仍是本地视觉控制面；不要加入第二个聊天入口或让它直接写目标项目。

## 本地设置

```bash
npm install
npx playwright install chromium
npm run typecheck
npm test
npm run build
```

Playwright 必须使用其管理的 Chromium。不要把 Google Chrome、系统浏览器或本机用户
profile 写进仓库脚本。

## 修改原则

1. 行为修改先写一个会失败的聚焦测试，再做最小实现。
2. 保持 `.codex-design/<project>/design.cxd.json` 为唯一持久化设计意图来源。
3. 保持 direction `source/`、派生 `canvas.html`、verification 与 handoff 的边界。
4. 任何 mutation 都要考虑 revision conflict、原子发布、失败回滚和旧证据失效。
5. UI 变化要覆盖真实 desktop/mobile、console、overflow、clipping 与恢复路径。
6. 更新受影响的 README、协议、schema 或实现状态，避免文档与代码分叉。

## Pull request 检查

至少运行：

```bash
npm run typecheck
npm test
npm run build
git diff --check
```

Pull request 请说明：改了什么、为什么、用户或开发者会看到什么、验证命令与结果，以及
仍未验证的风险。视觉或 Workbench 变化还应附上相同 viewport/状态的前后证据。

## 报告问题

Bug issue 请尽量包含版本、操作系统、Node 版本、复现步骤、期望结果、实际结果和已脱敏
日志。设计质量问题最好同时提供目标 surface、原始要求、viewport 和截图。

安全漏洞不要走普通 issue；请使用 [SECURITY.md](SECURITY.md) 中的私密流程。
