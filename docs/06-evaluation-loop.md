# 评测闭环

Codex Design 的质量来自闭环，不来自一次性提示词。

## 基本流程

```text
contract
  -> render
  -> screenshot
  -> deterministic checks
  -> visual judgment
  -> patch/polish/regenerate
  -> rerender
  -> final evidence
```

## Deterministic Checks

适合脚本检查：

- HTML 是否能打开。
- console 是否有相关 error。
- asset 是否加载。
- 是否有 horizontal scroll。
- 文本是否超出按钮/容器。
- 是否使用 `transition: all`。
- 是否缺少 `prefers-reduced-motion`。
- 是否有明显 placeholder/generic copy。
- 是否缺少 `data-cxd-node`。
- animation 是否缺少 `window.setDemoStep`。

## Screenshot Checks

每个 surface 的最低截图证据不同。

### web/app

- desktop default。
- mobile default。
- 主要 selected/expanded/loading/error state。
- dense/problem region crop。
- reference side-by-side if structural reference exists。

### animation-demo

- poster frame。
- at least two middle beats。
- final frame。
- mobile stage。
- material crop if promised。
- densest text crop。
- pause/replay behavior。
- reduced-motion state if persistent motion exists。

### deck/document

- first page/slide。
- densest page/slide。
- final page/slide。
- export size check。
- text clipping check。

## Visual Judgment Rubric

评分只是辅助，不替代人工判断。

| Dimension | Question |
| --- | --- |
| Surface fit | 是否按正确媒介设计，而不是错用网页/动画/deck 规则？ |
| Focal clarity | 20% 缩略图下是否知道先看什么？ |
| Reference fidelity | structural reference 的 macro frame 是否保留？ |
| Typography | 字号、行距、层级、measure、control text 是否舒服？ |
| Composition | 区域是否有主次，而不是等权卡片堆？ |
| Material/detail | 纸张、玻璃、设备、图表、按钮等细节是否可信？ |
| Motion | 动效是否表达状态/连续性/故事，而不是装饰？ |
| Mobile | 移动端是否保留设计想法？ |
| Delivery | 导出物是否就是用户会看到的结果？ |

## Verdict

```json
{
  "status": "pass | fixable | reject",
  "blocking": [],
  "warnings": [],
  "evidence": {
    "screenshots": [],
    "console": "clean",
    "lint": "clean",
    "reference_role": "structural"
  },
  "next_action": "export | patch | regenerate"
}
```

## 回归策略

每次局部 operation 后至少检查：

- changed region。
- affected neighboring region。
- desktop 或 user-reported viewport。
- one regression viewport/state。

每次 broad redesign 后检查：

- before/after thumbnail。
- desktop/mobile。
- reference macro frame。
- lower sections or later beats。

## 评测集

V3 前要沉淀一组固定案例：

- landing page。
- dashboard。
- editor/tool。
- product animation demo。
- report/deck。
- reference-based rebuild。
- local text/spacing/color patch。

每个案例保存：

- prompt。
- references。
- expected failure risks。
- accepted screenshots。
- rejected screenshots。
- verification report。
