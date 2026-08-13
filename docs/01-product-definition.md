# 产品定义

## 一句话

Codex Design 是一个在 Codex 中运行的设计 artifact 工作流：它把用户需求、项目设计系统、参考图和验证截图组织成一个可迭代的本地设计项目。

## 要解决的问题

现在 AI 做前端/HTML 设计常见问题：

- 默认三栏、卡片堆、SaaS 模板味。
- 文本排版粗糙，字号/行距/层级没有系统。
- 动画 demo 被做成 PPT 翻页或静态网页。
- 小改会导致整页重写，原本好的地方被破坏。
- 没有截图验证，只有源码或自我评价。
- 设计系统和项目组件没有被优先使用。
- 导出前没有检查 console、overflow、移动端、关键帧。

Codex Design 的目标不是替代 Figma，而是在 Codex 里把“生成、修改、验证、交接”这条链路做稳定。

## 目标用户

- 用 Codex 做 HTML prototype、产品宣传页、动画 demo、dashboard、deck/document 的用户。
- 有代码库或设计系统，希望 AI 输出贴近项目风格的团队。
- 需要快速生成可交互 artifact，并继续交给 Codex 实现的产品/设计/工程混合工作流。

## 非目标

- 不做完整 Figma。
- 不做实时多人协作。
- 不做复杂约束布局求解器。
- 不在第一版做 PPTX/PDF/Figma/Canva 全套导出。
- 不把“审美规则大全”当核心能力。

## Surface 类型

### web/app

包括 landing page、dashboard、editor、tool、app screen、long-scroll site。

主要评估：

- 信息架构。
- 主体对象。
- 响应式布局。
- UI states。
- 组件细节。

### animation-demo

包括宣传动画、产品 explainer、onboarding story、motion deck、step-by-step demo。

主要评估：

- stage。
- beats。
- motion spine。
- poster/final frame。
- material fidelity。
- type choreography。
- deterministic beat capture。

### deck/document

包括 slides、report、PDF-like document、marketing collateral。

主要评估：

- 页面节奏。
- 信息密度。
- 标题/正文/图表层级。
- 导出尺寸。
- 多页一致性。

## 成功标准

第一版成功不是“功能很多”，而是：

- 真实任务里能明显减少 AI 味。
- 用户要求小改时，不破坏整页。
- 动画 demo 的连贯性和质感明显好于静态页思路。
- 每次交付有截图和验证证据。
- 失败时能自动进入 patch/polish/regenerate，而不是硬说完成。
