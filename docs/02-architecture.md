# 系统架构

## 总体架构

```text
User request
  -> surface classifier
  -> design system importer
  -> direction generator
  -> lightweight design state
  -> HTML renderer
  -> browser screenshot verifier
  -> local operation patch loop
  -> export / handoff
```

## 模块

### 1. Surface Classifier

职责：

- 判断任务是 `web/app`、`animation-demo`、`deck/document` 还是混合形态。
- 选择对应 contract。
- 阻止动画任务被静态网页规则接管。

输出：

```json
{
  "surface": "animation-demo",
  "reason": "HTML artifact whose value depends on timed sequence",
  "required_contracts": ["stage", "beats", "motion_spine", "qa_hooks"]
}
```

### 2. Design System Importer

职责：

- 优先读取项目已有风格，而不是凭空生成 taste。
- 抽取 tokens、组件、已有页面、logo/assets、字体、颜色、spacing、radius、motion。

输入候选：

- `tailwind.config.*`
- CSS variables
- `theme.ts`
- `tokens.json`
- component library
- Storybook
- screenshots
- brand assets
- existing routes/pages

输出：

```text
.codex-design/<project>/
  tokens.json
  components.json
  references/
```

### 3. Direction Generator

职责：

- 在没有强参考时生成 2-3 个方向。
- 每个方向都必须能落地到 HTML/CSS，而不是只适合图片。
- 对方向做可实现性和视觉风险评分。

规则：

- 有强 structural reference 时，不生成多个方向，优先复刻 macro frame。
- 没有参考时，方向数量最多 3 个，避免发散。
- 用户选择后，选择结果成为后续 contract。

### 4. Lightweight Design State

职责：

- 保存稳定 node id、frame、tokens、surface contract、reference role、verification results。
- 支持局部 operation patch。

不要保存浏览器布局的全部细节。CSS/HTML 仍然是渲染层，`.cxd` 只保存设计意图和可编辑节点。

### 5. HTML Renderer

职责：

- 将 `.cxd` 状态渲染为 `canvas.html`。
- 主要元素带 `data-cxd-node`。
- 支持局部更新。
- 保持 self-contained：CSS、JS、必要 assets 都可本地运行。

第一版不做完整拖拽编辑器，但要支持：

- play/pause/replay for animation
- `window.setDemoStep(index)`
- `window.CodexDesign.applyOperation(op)`
- screenshot-friendly stable states

### 6. Browser Verifier

职责：

- 用浏览器真实渲染。
- 截 desktop/mobile。
- 检 console、assets、overflow、clipping、text fit。
- 动画截 poster/middle/final/material/text crops。

验证结果写入：

```text
.codex-design/<project>/verification/
  report.json
  screenshots/
```

### 7. Operation Patch Loop

职责：

- 小改只改局部。
- 把用户反馈转成 operation。
- 每次 operation 后跑 changed-region + page-level regression。

示例：

```json
{
  "op": "setText",
  "target": "hero.title",
  "value": "Make every class visible"
}
```

### 8. Export / Handoff

V1：

- HTML artifact。
- screenshots。
- verification report。

后续：

- React component。
- PDF/PPTX。
- Figma/Canva/Miro/Vercel/Replit adapter。

## 项目目录建议

```text
.codex-design/<project-slug>/
  design.cxd.json
  canvas.html
  tokens.json
  components.json
  references/
  assets/
  snapshots/
  verification/
    report.json
    screenshots/
  exports/
```

## 关键原则

- `.cxd` 是设计状态，不是完整浏览器 DOM。
- HTML 是可见投影，不是唯一 source of truth。
- operation 是修改协议，不是让模型重新写整页。
- screenshot 是验收证据，不是可选步骤。
