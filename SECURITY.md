# Security Policy

## Supported versions

安全修复优先应用到 `main` 和当前 `0.2.x` public beta。更早的本地构建不保证获得回补。

## Reporting a vulnerability

请优先通过本仓库 **Security** 页的 **Report a vulnerability** 私下提交报告。不要在公开
issue、discussion、pull request 或截图里披露可利用细节、凭证、私有路径或目标项目
内容。

报告请包含：

- 受影响版本或 commit；
- 最小复现步骤与前置条件；
- 实际影响和你认为的攻击边界；
- 已脱敏日志、PoC 或修复建议；
- 是否已经在其他地方披露。

如果 GitHub 的私密报告入口不可用，请只开一个不含漏洞细节的 issue，请求 maintainer
提供私密联系方式。

## Relevant trust boundaries

- Workbench server 应只绑定 loopback，并校验 session token、Origin 和请求体。
- Direction source、operation 和 publication path 不能逃逸项目控制目录或注入远程脚本。
- Workbench 不能直接写目标项目；handoff request 也不是代码应用授权。
- Plugin 不自动下载 Chromium；浏览器安装必须是显式动作。

这些边界是报告严重性判断的重要背景，但不是完整的安全保证。
