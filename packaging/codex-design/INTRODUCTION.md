# Codex Design {{VERSION}}：介绍、安装与使用

## 它是什么

Codex Design 是给 Codex 用的本地设计工作流。你在 Codex 对话里说清项目、目标和
参考，它会生成可交互的 HTML 设计稿，并在本地 Workbench 里让你看真实页面、切换
桌面和手机尺寸、比较视觉方向、标注页面或组件、做可撤销微调，再用截图和运行证据
完成验收。

它把设计判断接到真实项目上：Codex 负责理解和修改，Workbench 负责看、标、调和
留证。Workbench 只写项目里的
`.codex-design` 工作区，不会自己覆盖目标代码；通过验证后的设计仍要明确交回 Codex，
由 Codex 生成可审查的改动。

目前支持：

- `web/app`：网页、应用页面、交互界面和视觉改版。
- `animation-demo`：带阶段、节奏和状态的 HTML 动画稿。
- 页面、组件和任意区域反馈，稳定节点标注与可回看的评论 pin。
- Simple / Pro / Code 调整、快照、回滚、桌面与手机验证。
- 本地 Workbench、截图证据、console、overflow、clipping 和视觉 gate。
- 当前边界：暂不支持 `deck/document`，也不会自动把设计写回目标项目。

## 怎么安装

推荐使用带 marketplace 的压缩包：

1. 解压 `codex-design-marketplace-{{VERSION}}.zip`。
2. 在终端运行：

   ```bash
   codex plugin marketplace add /absolute/path/to/codex-design-marketplace-{{VERSION}}
   codex plugin add codex-design@codex-design-local --json
   ```

3. 关闭旧任务，新建一个 Codex 任务，让新任务加载已安装的 plugin。
4. 第一次使用时，明确说“使用 `$codex-design`”。

运行要求：

- Node.js `>=20.19.0`。
- `preview-check` 和 `verify` 使用 Playwright-managed Chromium。
- 浏览器不会随跨平台 ZIP 一起打包，也不会在安装 plugin 时自动下载。

安装后，Codex 会从 plugin 的 skill 自动找到包内 runtime。需要手工检查时，在已安装的
plugin 根目录运行下面两条命令；如果 `doctor` 只提示 Chromium 缺失，再执行紧随其后的
`install-browser`：

```bash
node scripts/codex-design.mjs doctor
node scripts/codex-design.mjs --help
```

```bash
node scripts/codex-design.mjs install-browser
```

## 怎么使用

新建 Codex 任务后，可以直接这样说：

> 使用 `$codex-design`，帮我重新设计这个网页。保留现有内容和功能，先给一个可用的
> 方向，打开 Workbench 给我看，等我反馈后再继续。

推荐工作顺序：

1. Codex 读取目标项目和当前状态，只做一个第一版方向。
2. `preview-check` 先检查主体、布局和手机端是否成立。
3. Codex 在应用内 Browser 打开 Workbench，你直接看真实页面。
4. 在 Styles 里对整体方向反馈，或用 Annotate 评论组件和区域；需要时再做
   Simple / Pro / Code 调整。
5. 方向稳定后执行 **Run verification**，检查桌面、手机、交互、console、溢出与截图。
6. 验证和视觉 gate 都通过后，再点 **Hand off to Codex**。
7. 回到 Codex 对话检查目标代码改动；Workbench 本身不会替你直接改项目。

## 可直接转发的推荐文案

Codex Design 是本地设计工作台，可从真实项目生成交互稿，比较方向、标注组件、微调并
验证双端效果。解压 marketplace 包并安装，新任务调用 `$codex-design`。推荐用真实网页
试试，欢迎反馈截图、卡点和建议。

## 怎么反馈

试用后，希望你重点反馈三件事：

- 第一版方向有没有明显比普通 AI 页面更像一个完整设计，而不是换配色的模板。
- Workbench 的整体反馈、组件标注、调整和回滚是否顺手，哪里让你犹豫。
- 从设计稿到 Codex 修改真实项目，中间还有哪一步不清楚或需要手工补救。

最好带上项目类型、原始需求、截图、你做过的操作和实际结果。这样更容易判断问题在
设计质量、交互流程、运行环境，还是目标项目适配。
