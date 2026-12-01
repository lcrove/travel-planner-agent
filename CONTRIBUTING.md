# 参与贡献

感谢你愿意改进旅游规划 Multi-Agent。请先阅读以下约定，再提交 Issue 或 Pull Request。

## 行为准则

- 讨论聚焦技术与问题本身，保持友善、尊重。
- 不提交他人的密钥、个人信息、真实订单或完整会话内容。
- 安全漏洞请按 [SECURITY.md](SECURITY.md) 私下报告，不要公开提交 Issue。

## 开发环境

- Node.js >= 20（CI 使用 Node 22）
- npm（仓库提交了 `package-lock.json`，请勿改用其他锁文件）
- 可选：Docker Desktop / Engine + Compose v2

```bash
git clone git@github.com:lcrove/travel-planner-agent.git
cd travel-planner-agent
npm ci
cp .env.example .env   # Windows: copy .env.example .env
```

不需要任何 API Key 也可以开发与验证：

```bash
npm run mock     # 离线 CLI 全流程
npm run web:mock # 离线 Web 演示：http://127.0.0.1:5180
```

## 提交前检查

请在本地至少跑通：

```bash
npm run typecheck
npm test
```

涉及真实外部服务的改动，建议再跑：

```bash
npm run tools -- --call          # 外部服务连通性冒烟
npm run e2e                      # 真实模型端到端（需要 Key，耗时较长）
npm run eval -- output/e2e-*.log # 行程质量评分
```

新增逻辑请补充单元测试（`tests/*.test.ts`），并确保不依赖真实网络或 API Key。

## 分支与提交

- 从 `main` 切出功能分支，例如 `feat/queue-position`、`fix/sse-reconnect`、`docs/deploy-guide`。
- 一个 PR 尽量只做一件事；避免混入无关格式化或重构。
- 提交信息使用 Conventional Commits 前缀：`feat:`、`fix:`、`docs:`、`test:`、`perf:`、`refactor:`、`chore:`、`ci:`。
- 提交前确认 `.env`、`sessions/`、`output/` 等本地文件未被加入版本库。
- 不要提交真实密钥；示例配置写入 `.env.example`。

## Pull Request

PR 描述请说明：

1. 改动目的与用户可见行为；
2. 关键实现思路或取舍；
3. 验证方式（执行的命令、测试结果、截图等）；
4. 是否影响外部服务配额、公网安全或数据持久化。

CI 会执行 `npm ci`、`npm run typecheck`、`npm test` 并构建 Docker 镜像，全部通过后才进入合并评审。

## 代码风格

- TypeScript，保持现有模块划分与命名习惯。
- 提示词放在 `src/prompts/`，不要在业务代码里拼接大段提示词。
- 确定性逻辑（排程、预算、时间计算）尽量放在代码里并配单测，模型只做需要语义判断的部分。
- 外部文本（搜索摘要、POI 名称等）视为不可信输入，进入前端前必须转义。

## 文档

- 用户可见行为变化：更新 `README.md` 与 `CHANGELOG.md`。
- 架构或数据流变化：更新 `docs/architecture.md`。
- 性能优化：把实测数据与结论补到 `docs/optimization-log.md`。

## 许可证

提交贡献即表示你同意以本项目的 [MIT 许可证](LICENSE) 授权你的贡献。
