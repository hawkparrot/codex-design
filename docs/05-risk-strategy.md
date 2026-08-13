# 风险策略

这里记录已识别风险和提前规避方案。目标是避免做成一个功能很多但效果下降的过度设计系统。

## R1: 只做 skill，达不到 Claude Design 效果

风险：

- 规则再多也无法替代画布、局部编辑、设计系统导入和截图验证。

策略：

- V1 必须包含 artifact renderer、node id、operation patch、screenshot verifier。
- skill 只做路由和流程，不承载全部审美。

## R2: 过度复刻 `.dc`，工程复杂度失控

风险：

- 一开始做完整 IR、拖拽编辑器、布局约束，会拖慢 V1。
- 视觉效果可能因为协议限制变得死板。

策略：

- V1 只做轻量 `.cxd`。
- V2 才补 comment anchor、tweak panel、rollback。
- 不把所有 CSS/DOM 都搬进 IR。

## R3: HTML 好看但不可改

风险：

- Codex 每次小改重写整页，稳定性差。

策略：

- V1 主要元素必须带 `data-cxd-node`。
- 小改必须转成 operation。
- patch 后跑 changed-region + page-level regression。

## R4: 动画 demo 继续像 PPT

风险：

- 把 HTML animation 当网页做，导致每页播自己的，没有 motion spine。

策略：

- Surface classifier 必须先识别 `animation-demo`。
- 动画必须有 stage、beats、motion spine、poster/final、qa hooks。
- 验证必须截 poster/middle/final/mobile/material/text crop。

## R5: 没有设计系统时乱发挥

风险：

- 输出变成通用 AI SaaS 模板。

策略：

- 先查 repo/assets/screenshots。
- 无强参考时生成最多 3 个方向，让用户选。
- 选中方向后成为 structural reference。

## R6: 参考图被当背景，而不是结构约束

风险：

- 看似用了参考，实际只是拿颜色/图片做装饰。

策略：

- 每个 reference 必须标记 `structural`、`asset-only`、`mood-only`。
- 未明确时默认 structural。
- verification 必须比较 macro frame。

## R7: 验证流于形式

风险：

- 只跑 lint 或只看默认截图，错过移动端、选中态、动画关键帧。

策略：

- 按 surface 定义 evidence minimum。
- dense area 必须 crop 或 DOM box 检查。
- user-reported viewport 必须精确复现。

## R8: 多格式导出过早导致质量下降

风险：

- PPTX/PDF/Figma/Canva adapter 很快变成维护黑洞。

策略：

- V1 只做 HTML。
- V2 稳定编辑体验。
- V3 再做 adapter，核心状态仍然是 `.cxd`。

## R9: 规则太多导致设计变模板

风险：

- 模型照清单机械执行，输出像“设计规范作文”。

策略：

- 规则只约束底线：surface、contract、verification、failure modes。
- 审美方向交给模型、参考图、项目设计系统。
- 文档和 skill 保持短。

## R10: 新模型能力变化导致旧规则过时

风险：

- 新模型可能本身审美更好，旧规则反而限制它。

策略：

- 把规则写成 gates，不写成固定风格。
- 保存 evaluation set，对模型升级做回归。
- 允许模型提出更好的方向，但必须通过截图验证。
