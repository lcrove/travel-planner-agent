# 依赖审计记录

> 执行日期：2026-12-02
> 命令：`npm run audit`（即 `npm audit --registry=https://registry.npmjs.org`；默认 npmmirror 不提供 audit 数据）

## 已修复

| 包 | 原版本 | 现版本 | 级别 | 说明 |
|---|---|---|---|---|
| `cross-spawn` | 7.0.6 | 7.1.2 | **critical** | Windows 下 spawn 批处理文件可被命令注入（GHSA-ghv9-86vm-4v8m）。通过 `overrides` 固定到 `^7.1.2`。 |
| `basic-ftp` | 5.3.1 | 6.2.6 | high | 经 `proxy-agent → pac-proxy-agent → get-uri` 引入；FTP 目录解析的 DoS / 崩溃问题。通过 `overrides` 固定到 `^6.2.6`。本项目的 HTTP(S) 代理路径不使用 FTP。 |

对应的 `overrides` 写在 `package.json`，请勿在未重新审计的情况下移除。

## 剩余风险（5 high，暂无可兼容修复）

全部来自两个本地 MCP 服务（`@amap/amap-maps-mcp-server@0.0.8`、`12306-mcp@0.3.10 → mcp-http-server@1.2.4`）嵌套的旧版 `@modelcontextprotocol/sdk`（1.0.1 / 1.15.1）与 `zod@3.25.76`：

- `@modelcontextprotocol/sdk` 的 advisories 主要涉及 **HTTP server transport / OAuth / DNS rebinding / 跨客户端共享 transport**。本项目以 **stdio 子进程**方式启动上述 MCP 服务，每个进程只服务一个客户端，不使用其 HTTP transport、OAuth 或 bearer 鉴权，因此相关攻击面不可达。
- `zod < 4.6.6` 的 advisory 是校验超大约束集合时的内存耗尽。本项目传给这些服务的 schema 与参数由自身代码和模型生成，规模受控；同进程的其他依赖已使用 `zod@4.6.7`。
- 上游最新版本仍固定旧依赖，强制 override 到新版 SDK / zod 4 需要跨大版本，存在破坏 MCP 工具协议的风险，故暂不强制升级。

**复核时机**：上述两个 MCP 包发布新版本、或 MCP SDK 提供向后兼容修复时，重新执行 `npm run audit` 并评估升级。若未来把它们改为 HTTP 方式对外提供服务，必须先消除这些 advisory。

## 当前结果

```text
5 high severity vulnerabilities
（critical 已清零）
```
