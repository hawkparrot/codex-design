# `.cxd` 协议草案

`.cxd` 是 Codex Design 的轻量设计状态。它不是 Figma 文件，也不是浏览器 DOM。它只保存 Codex 需要稳定修改、验证、导出和交接的设计信息。

## 文件结构

```text
.codex-design/<project>/
  design.cxd.json
  canvas.html
  tokens.json
  components.json
  assets/
  references/
  snapshots/
  verification/
    report.json
    screenshots/
  exports/
```

## `design.cxd.json`

核心字段：

- `meta`：项目名、创建时间、版本。
- `surface`：`web/app`、`animation-demo`、`deck/document`、`hybrid`。
- `contract`：当前设计契约。
- `tokens`：引用 `tokens.json` 的 token id。
- `frames`：页面/画布/幻灯片/动画 stage。
- `nodes`：可编辑节点。
- `animation`：beats、timing、hooks。
- `references`：参考图、截图、role。
- `verification`：最后一次记录的验证结果。

## Node

最小 node：

```json
{
  "id": "hero.title",
  "type": "text",
  "frame": "main",
  "text": "Your classroom, understood",
  "role": "display",
  "bindings": {
    "fontSize": "type.display",
    "color": "color.text"
  },
  "dom": {
    "selector": "[data-cxd-node='hero.title']"
  }
}
```

Node 类型：

- `text`
- `image`
- `shape`
- `component`
- `chart`
- `stage`
- `beat-subject`
- `control`
- `group`

## HTML Renderer 规则

每个主要元素必须带：

```html
data-cxd-node="hero.title"
```

动画必须暴露：

```js
window.setDemoStep(index)
window.playDemo()
window.pauseDemo()
window.replayDemo()
window.CodexDesign.applyOperation(op)
```

V1 可以让 `canvas.html` 直接包含状态和 renderer。V2 再拆成独立 runtime。

## Operation

Operation 是局部改动协议。它必须小、可验证、可回滚。

通用字段：

```json
{
  "id": "op_001",
  "op": "setText",
  "target": "hero.title",
  "value": "New title",
  "reason": "User asked to make the headline more concrete"
}
```

V1 必备 operation：

- `setText`
- `setStyleToken`
- `setClass`
- `setTiming`
- `toggleVariant`
- `replaceAsset`

V2 扩展 operation：

- `moveNode`
- `resizeNode`
- `adjustSpacing`
- `changePalette`
- `changeTypeScale`
- `changeMotionCurve`
- `setBeatTiming`
- `insertNode`
- `deleteNode`

## Snapshot

每次较大变更或用户确认后保存：

```text
snapshots/
  001-selected-direction/
    design.cxd.json
    canvas.html
    screenshot-desktop.png
    screenshot-mobile.png
  002-after-copy-edit/
```

## Verification

每次交付前写入：

```json
{
  "status": "pass",
  "artifact": "canvas.html",
  "viewports": ["1440x900", "390x844"],
  "states": ["default"],
  "beats": ["poster", "beat_2", "beat_4", "final"],
  "screenshots": [],
  "console": "clean",
  "blocking": [],
  "warnings": []
}
```

## 设计边界

- `.cxd` 不保存全部 CSS。
- `.cxd` 不尝试成为完整设计软件格式。
- `.cxd` 只保存对局部修改、验证、导出和 handoff 有用的信息。
- 如果 HTML 和 `.cxd` 冲突，V1 以 HTML 可见结果为准，V2 以后逐步让 `.cxd` 成为 source of truth。
