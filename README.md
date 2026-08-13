# Codex Design

Codex Design 是一个给 Codex 使用的本地设计工作流：从真实项目生成可交互的 HTML
设计稿，在 canvas-first Workbench 里比较、标注和微调，再用可复现的浏览器证据完成
验收并交回 Codex 实现。

> **当前版本：0.2.0 public beta。** 项目在本地运行，不连接托管服务；现阶段重点支持
> `web/app` 与 `animation-demo`，尚不支持 `deck/document`。

## 为什么做它

普通的“生成一个页面”很容易在第二次修改时失控：局部意见变成整页重写，设计稿与
目标代码互相覆盖，最终又缺少桌面、手机和交互状态的验收证据。Codex Design 把这件事
拆成一条更小、更可靠的链路：

```text
Codex conversation
  -> one local design direction
  -> preview check
  -> Workbench feedback and bounded adjustments
  -> revisioned snapshots and rollback
  -> browser verification and design gate
  -> explicit handoff back to Codex
```

Codex 对话始终是推理和任务入口。Workbench 只负责看、标、调和留证，不提供第二个
聊天入口，也不会直接覆盖目标项目。

## 已有能力

- Draft-first：默认先做一个方向，用户要求比较时才增加方向。
- Positive composition：每个新方向用 `direction-contract.json` 声明真实主体、宏观区域、
  密度、材质与手机端保留规则。
- 真实 HTML canvas：不是截图伪画布，桌面与手机尺寸都可检查。
- 页面、组件和任意区域反馈；稳定 node id 与可回看的 comment pin。
- Simple / Pro / Code 微调、operation、revision、snapshot 和 rollback。
- `preview-check` 的构图前置门禁，以及 revision-bound 的完整浏览器验证。
- console、远程请求、overflow、clipping、reduced motion 和关键状态证据。
- 显式 handoff：验证与“交回 Codex”是两个动作，Workbench 不写目标代码。
- 可安装的 Codex plugin 与本地 marketplace 压缩包。

## 安装

### 方式一：安装发布包（推荐）

从 [GitHub Releases](https://github.com/hawkparrot/codex-design/releases/latest)
下载 `codex-design-marketplace-0.2.0.zip`，解压后运行：

```bash
codex plugin marketplace add /absolute/path/to/codex-design-marketplace-0.2.0
codex plugin add codex-design@codex-design-local --json
```

然后新建一个 Codex 任务，显式调用 `$codex-design`。第一次使用前可在已安装的 plugin
根目录检查运行环境：

```bash
node scripts/codex-design.mjs doctor
```

如果只有 Playwright-managed Chromium 缺失，再明确安装：

```bash
node scripts/codex-design.mjs install-browser
```

浏览器是平台相关依赖，不会塞进跨平台 ZIP，也不会在 plugin 安装时自动下载。

### 方式二：从源码运行

需要 Node.js `>=20.19.0`：

```bash
git clone https://github.com/hawkparrot/codex-design.git
cd codex-design
npm install
npx playwright install chromium
npm run typecheck
npm test
npm run build
```

构建可安装包：

```bash
npm run package:plugin
```

输出会写入本地 `release/`，其中包含独立 plugin ZIP、marketplace ZIP 和 SHA-256
校验文件。

## 第一次使用

在新的 Codex 任务里可以直接说：

> 使用 `$codex-design`，帮我重新设计这个网页。保留现有内容和功能，先给一个可用的
> 方向，打开 Workbench 给我看，等我反馈后再继续。

推荐流程：

1. Codex 读取目标项目、已有设计系统和参考，只创作一个第一版方向。
2. `preview-check` 检查主体、宏观布局、区域预算和手机端保真。
3. Codex 在应用内 Browser 打开 Workbench，并暂停扩展方向。
4. 在 Styles 对整体方向反馈，或用 Annotate 评论组件和区域；必要时再做结构化调整。
5. 方向稳定后执行 **Run verification**，检查完整的桌面、手机、交互和运行证据。
6. 当前 report 与 design gate 通过后，再执行 **Hand off to Codex**。
7. 回到 Codex 对话审查目标项目改动；Workbench 本身不会替你应用代码。

## 从源码调用 runtime

通常由 `$codex-design` skill 编排这些命令。手工调试一个 `web/app` 工作区时，核心
链路是：

```bash
npm run codex-design -- init-web <target-dir> \
  --project <slug> \
  --request "<design request>" \
  --direction <id>:<name>:<direction-source-dir>

npm run codex-design -- render <target-dir>/.codex-design/<slug>
npm run codex-design -- preview-check <target-dir>/.codex-design/<slug>
npm run codex-design -- workbench <target-dir>/.codex-design/<slug> --present --port 0
npm run codex-design -- verify <target-dir>/.codex-design/<slug>
python3 .agents/skills/codex-design/scripts/design_lint.py --surface web/app workbench
```

`design.cxd.json` 是持久化设计意图的唯一来源；direction `source/` 是模型创作的视觉
源；`canvas.html`、截图、report 与 handoff request 都是派生或绑定到精确 revision 的
证据。任何后续 workspace 修改都会让旧的 verification / handoff 失效。

## 项目结构

```text
.agents/skills/codex-design/   Codex 工作流、合同和设计 lint
src/                           TypeScript runtime 与 CLI
workbench/                     本地 canvas-first Workbench
schemas/                       `.cxd`、operation、verification JSON Schema
packaging/                     plugin 与 marketplace 模板
examples/                      可提交的最小示例
dogfood/                       真实设计回归样例的 canonical source
docs/                          产品、架构、协议与风险说明
```

## 设计边界

- Local-first：Workbench server 只绑定 loopback；方向 source 不允许远程脚本。
- Source-honest：`.cxd`、authored source 和派生证据职责分离，不静默互相覆盖。
- Small edits stay small：局部修改必须有明确 target、revision 和可回退 evidence。
- Verification is evidence, not taste：自动检查不能替代最终视觉判断。
- No automatic target write：handoff request 只把设计上下文交回 Codex。

## 文档

- [产品定义](docs/01-product-definition.md)
- [系统架构](docs/02-architecture.md)
- [`.cxd` 协议](docs/04-cxd-protocol.md)
- [风险策略](docs/05-risk-strategy.md)
- [评测闭环](docs/06-evaluation-loop.md)
- [Operation 协议](specs/operation-protocol.md)
- [当前实现与验证证据](IMPLEMENTATION_STATUS.md)
- [Plugin 内的中文介绍](packaging/codex-design/INTRODUCTION.md)

## 参与贡献与安全问题

提交代码前请阅读 [CONTRIBUTING.md](CONTRIBUTING.md)。安全问题请按
[SECURITY.md](SECURITY.md) 私下报告，不要在公开 issue 中粘贴凭证、私有项目内容或
可利用细节。

## License

本仓库目前没有授予开源许可证。公开可见不等于允许复制、修改或再分发；在正式许可证
加入前，相关权利仍由版权方保留。
