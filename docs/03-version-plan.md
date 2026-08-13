# 版本计划

最多拆 3 版。每一版都必须能交付实际价值。

## V1: Open-Box Codex Design

目标：开箱可用。让 Codex 生成的 HTML/page/demo 有明显质量提升，并且交付前有验证证据。

### 功能

- `codex-design` workflow/skill。
- `.codex-design/<project>/` 项目目录。
- 最小 `design.cxd.json`。
- HTML artifact renderer。
- surface classifier：`web/app`、`animation-demo`、`deck/document`。
- design system importer 最小版。
- 主要元素带 `data-cxd-node`。
- 局部 patch 的基础 operation：`setText`、`setClass`、`setStyleToken`、`setTiming`。
- screenshot verifier：desktop/mobile/console/overflow/text clipping。
- animation verifier：poster/middle/final/mobile/material crop/text crop。

### 不做

- 不做完整拖拽编辑器。
- 不做 Figma/Canva/PPTX/PDF adapter。
- 不做完整 IR。
- 不做多人协作。

### 验收

- 能从一句需求生成一个可打开的 `canvas.html`。
- 能从现有 repo 抽到基本 tokens/assets。
- 小改不整页重写。
- 动画 demo 有 deterministic beat capture。
- 失败会进入 patch/polish/regenerate。

## V2: Editable Codex Design

目标：真正体验 `.dc` 类局部编辑的好处，但不做完整 Figma。

### 功能

- 更完整的 `design.cxd.json`：frames、nodes、tokens、components、comments、animation beats。
- comment anchor：node id + bbox + screenshot crop + comment。
- operation 协议扩展：
  - `moveNode`
  - `resizeNode`
  - `replaceImage`
  - `adjustSpacing`
  - `changePalette`
  - `changeVariant`
  - `setBeatTiming`
  - `setMotionCurve`
- tweak panel：spacing、density、palette、radius、motion speed、type scale。
- version snapshots：selected direction、before/after、rollback。
- reference comparison：概念图/截图和实现截图并排验证。

### 不做

- 不做复杂布局约束求解器。
- 不做多人实时协作。
- 不把所有 CSS 属性都搬进 IR。

### 验收

- 用户点名某个区域反馈时，能定位并局部修改。
- 连续 3 次小改不破坏全局。
- 改坏能回滚到上一个 snapshot。
- operation 后有 changed-region + page-level regression。

## V3: Handoff Codex Design

目标：把设计稳定流转到工程和外部工具。

### 功能

- export adapters：
  - HTML
  - React component
  - PDF
  - PPTX
- connector adapters：
  - Figma
  - Canva
  - Miro
  - Vercel
  - Replit
- design system lock：团队 tokens/components 约束。
- batch exploration：生成 3-6 个方向并评分。
- evaluation set：保存好例子/坏例子，做模型升级回归。

### 不做

- 不把 connector 逻辑塞进核心 runtime。
- 不把导出成功当成视觉成功。

### 验收

- `.cxd` 能稳定导出多格式。
- Handoff 到代码后，Codex 能继续实现真实项目页面。
- 视觉回归和品牌一致性有评测集覆盖。

## 为什么 V1 就放局部 patch

用户最早能感知 `.dc` 好处的地方，不是完整 editor，而是“小改不重写整页”。所以 V1 就要有 stable node id 和基础 operation。

完整 comment anchor、tweak panel、rollback 放 V2。这样既能提前体验局部改动，又避免第一版被完整设计工具复杂度拖垮。
