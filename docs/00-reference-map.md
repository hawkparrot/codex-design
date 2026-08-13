# 参考资料地图

本文只记录设计依据和可信度边界。不要把社区泄露提示词当成官方事实。

## 官方资料

### Claude Design

来源：[Claude Design 官方页](https://claude.com/product/design)

可确认能力：

- 生成 prototypes、wireframes、mockups、design explorations、decks、marketing collateral、documents。
- 从 GitHub、design files、本地 codebase 导入 design system。
- 支持 `/design-sync`、`/design`、Claude Code 流转。
- 支持评论、直接编辑文本、slider 调 spacing/color、拖拽 resize/align。
- 支持导出 PDF、PPTX、HTML，或流转到 Adobe、Canva、Gamma、Lovable、Miro、Replit、Vercel、Wix 等工具。
- 会使用用户组件，并在展示前按 design system 自检修正。

对 Codex Design 的启发：

- 不能只做 prompt 或 skill。
- 必须有设计系统导入、可视化 artifact、局部编辑、验证、导出/交接。

### Claude Artifacts

来源：[Claude Artifacts 帮助文档](https://support.claude.com/en/articles/9487310-what-are-artifacts-and-how-do-i-use-them)

可确认能力：

- Artifact 是独立窗口中的可见产物。
- 适合 HTML、SVG、React component、diagram、document 等。
- 用户可以查看、编辑、分享和复用。

对 Codex Design 的启发：

- HTML artifact 是合适的第一交付形态。
- 设计工作不应该只停留在 chat 文本。

### Claude Code Artifacts

来源：[Claude Code Artifacts 文档](https://code.claude.com/docs/en/artifacts)

可确认边界：

- Artifact 是 self-contained page，不是完整 app。
- 通常是单页，无 backend，不能依赖外部请求。
- Claude Code 会优先查找项目里的 design system。
- 会应用内置 design skill。

对 Codex Design 的启发：

- V1 应先做 self-contained HTML，而不是完整 web app。
- design system importer 是第一优先级。
- 验证必须在展示前发生。

### MCP

来源：[MCP Introduction](https://modelcontextprotocol.io/introduction)，[MCP GitHub](https://github.com/modelcontextprotocol/modelcontextprotocol)

可确认能力：

- MCP 是连接 AI 应用与外部工具、数据源、workflow 的开放标准。
- 可用于连接文件、数据库、设计工具、浏览器、部署平台等。

对 Codex Design 的启发：

- Figma、Canva、Miro、Vercel、Replit 这类能力不应塞进核心。
- 它们应该作为 adapter/connector，围绕同一个 `.cxd` 状态工作。

### Codex / OpenAI

来源：[Introducing Codex](https://openai.com/index/introducing-codex/)，[OpenAI Codex 帮助文档](https://help.openai.com/en/articles/11096431-openai-codex)

可确认能力：

- Codex 能读写代码、运行命令、执行测试、提供证据。
- Codex CLI 支持本地仓库、AGENTS.md、权限控制、skills/plugins、MCP、shell、computer use、image generation、apply patch 等。

对 Codex Design 的启发：

- Codex 的优势不是内置画布，而是文件系统、代码修改、验证和任务执行。
- Codex Design 应该把设计产物落在文件和测试闭环里。

## 社区资料

### system_prompts_leaks / Anthropic

来源：[asgeirtj/system_prompts_leaks Anthropic 目录](https://github.com/asgeirtj/system_prompts_leaks/tree/main/Anthropic)，[claude-design.md raw](https://raw.githubusercontent.com/asgeirtj/system_prompts_leaks/main/Anthropic/claude-design.md)

可信度：

- 社区资料，不等同于官方文档。
- 可作为实现线索，不能作为事实依据。

可提取的思路：

- HTML 是交付格式，不等于设计媒介。
- 不同 surface 需要不同工作方式：animation、UX prototype、slide/deck、document、web/app。
- `.dc` 类格式的价值在于结构化状态、流式渲染、局部改动、版本保留和 verification。
- 小改不能重写整页，timed content 需要保留播放位置和状态。

## 设计原则

1. 对标 Claude Design 的用户效果，不复制它的私有内部实现。
2. 官方资料优先，社区资料只提炼模式。
3. 先做 Codex 擅长的部分：文件、代码、浏览器、截图、验证、版本。
4. 不做过重设计软件；先让 HTML artifact 质量稳定。
