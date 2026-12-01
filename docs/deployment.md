# 部署与运维

面向邀请制内测 / 小规模公网部署。安全阻断项见 [公开发布计划](public-launch-plan.md) 阶段 B，反向代理见 [`deploy/Caddyfile.example`](../deploy/Caddyfile.example)。

## 数据保留

会话、步骤转录和用量台账会持续增长，必须设置保留期：

| 数据 | 位置 | 默认保留 | 配置 |
|---|---|---|---|
| 会话快照 | `sessions/`（mock 为 `sessions/.mock/`） | 30 天 | `DATA_RETENTION_DAYS` |
| 子 agent 转录 | `output/steps/<sessionId>/` | 30 天 | `DATA_RETENTION_DAYS` |
| 用量台账 | `output/usage/usage-<day>.jsonl` | 90 天 | `USAGE_RETENTION_DAYS` |

- Web 服务启动 10 秒后清理一次，之后每 6 小时清理（`CLEANUP_INTERVAL_MS`）；正在使用（运行/排队/已加载）的会话不会被删除。
- 手动执行：

```bash
npm run cleanup -- --dry-run   # 只列出将删除的内容
npm run cleanup                # 按 .env 的保留天数删除
npm run cleanup -- --days 14 --usage-days 60
```

> 删除不可恢复。开启清理前请确认备份任务已正常运行。

## 备份与恢复

Docker Compose 把 `sessions/`、`output/` 挂载到宿主机；备份脚本直接打包这两个目录：

```bash
./deploy/backup.sh
# 可选: BACKUP_DIR=/var/backups/travel-planner BACKUP_KEEP_DAYS=30 ./deploy/backup.sh
```

- 建议每天执行一次（cron / Windows 任务计划 / CI 定时任务），并把 `BACKUP_DIR` 放到另一块磁盘或对象存储。
- 脚本默认保留 14 天（`BACKUP_KEEP_DAYS`）。

恢复步骤：

1. 停止服务：`npm run docker:down`（或停止 systemd / 进程管理器中的服务）。
2. 解压备份到项目根目录（会覆盖同名文件）：

   ```bash
   tar -xzf /var/backups/travel-planner/travel-planner-YYYYMMDD-HHMMSS.tar.gz
   ```

3. 启动服务，确认 `/api/health` 正常、历史会话可加载。

备份包包含会话内容与步骤转录，可能含用户输入与地点信息，请按隐私要求限制访问权限。

## 重启与中断恢复

- 会话在每个编排者 turn 结束后落盘，进行中的规划也会保留已完成的步骤与 `plan.phase`。
- 收到 `SIGTERM`/`SIGINT` 时，服务先把运行中的规划标记为 `interrupted` 再保存，然后退出（Docker 设置了 `stop_grace_period: 60s`）。
- 若进程崩溃，最后一次落盘的快照仍为 `running`；会话下次加载时自动转换为 `interrupted`。
- 前端会在会话顶部提示「上次规划因服务重启中断」，可点击「继续规划」（发送“继续”）从中断处继续，或新建会话。
- 任务队列中的规划不落盘；进程重启后排队项不会自动恢复，需要用户重新提交。

## Staging 与发布 / 回滚（C6）

前置：Docker + Compose v2、`curl`，生产 `.env` 已配置。

### Staging

[`deploy/docker-compose.staging.yml`](../deploy/docker-compose.staging.yml) 是独立环境：

- 复用 `.env` 的模型/高德 Key；
- 数据独立：`staging/sessions/`、`staging/output/`（已在 `.gitignore`）；
- 端口默认 `127.0.0.1:5182`（`STAGING_PORT` 可改），不影响 `5180` 上的生产。

### 发布

```bash
./deploy/release.sh
# CI / 非交互:
AUTO_APPROVE=1 RELEASE_TAG=v0.1.0-2 ./deploy/release.sh
```

脚本流程：

1. `docker build` 生成不可变镜像 `travel-planner-agent:<RELEASE_TAG>`（默认时间戳）；
2. 把当前 `production` 镜像标记为 `previous`；
3. 用该镜像启动 staging，轮询 `/api/health`（最多 60 秒）；
4. 健康检查通过后询问是否发布生产；`IMAGE_TAG=<tag> docker compose up -d --no-build`；
5. 生产健康检查通过后把该镜像标记为 `production`。任一步失败都不会替换生产版本。

发布前建议先跑 `npm run typecheck && npm test`，有条件再跑 `npm run e2e`（真实模型，耗时长）。`docker-compose.yml` 支持 `IMAGE_TAG`，手工运维时也应使用不可变 tag，不要依赖 `latest`。

### 回滚

```bash
./deploy/rollback.sh                                  # 回到 travel-planner-agent:previous
./deploy/rollback.sh travel-planner-agent:20261202-120000
```

回滚同样用 `--no-build` 启动旧镜像并轮询 `/api/health`；成功后把 `production` 标签重新指向该镜像，方便下一次发布继续保留 `previous`。

> 数据卷（`sessions/`、`output/`）不随镜像回滚；若新版本改过数据结构，回滚前先备份并确认兼容性。

## 内测反馈与复盘（C4 / C5）

- 页面右上角「反馈」由 `FEEDBACK_URL` 配置（默认上游 GitHub Issues，设为空可隐藏）；公网内测建议换成表单或用户群链接。
- 反馈信息建议至少包含：`requestId`（500 响应/日志中）、`sessionId`、发生时间、目的地与日期、现象截图；不要公开提交完整会话、密钥或个人信息。
- 邀请 5–10 位用户试用 1–2 周，记录失败案例并按 `docs/evaluation.md` 的维度归类；每周把高频失败补成单元测试或兜底话术（对应阶段 D8）。
- 参考验收：10 位用户连续 3 天使用、无跨用户数据泄露、规划成功率 ≥ 90%、单次 P95 ≤ 150s、重启后已完成会话不丢失。

## 镜像与容器安全（D6）

- CI 的 `docker` job 会构建镜像并用 Trivy 扫描，`HIGH`/`CRITICAL` 且**有修复版本**的漏洞会让流水线失败（`ignore-unfixed: true`，避免被上游无修复依赖阻塞）。
- 本地扫描：

  ```bash
  docker run --rm -v /var/run/docker.sock:/var/run/docker.sock \
    aquasec/trivy image --severity HIGH,CRITICAL --ignore-unfixed travel-planner-agent:latest
  ```

- 容器加固（`docker-compose.yml` / `deploy/docker-compose.staging.yml`）：
  - `Dockerfile` 中 `USER node`，非 root 运行；
  - `read_only: true` + `/tmp` tmpfs，仅 `sessions/`、`output/` 可写；
  - `cap_drop: ALL`、`no-new-privileges`；
  - `pids_limit`、`mem_limit: 2g`、`cpus: 2`（mock 更低）。规划并发高或外部 MCP 较多时可适当调大内存。
- 基础镜像为 `node:22-bookworm-slim`，建议定期重建以获取 OS 安全更新；依赖漏洞处理见 [dependency-audit.md](dependency-audit.md)。

## 外部 API 容量与降级（D1）

外部工具结果按「工具名 + 参数」做进程内共享缓存，所有访客共用，相同查询不会重复消耗额度：

| Provider | 默认 TTL | 说明 |
|---|---:|---|
| `amap` / `amap_local` | 10 分钟 | POI、路线、地理编码、天气 |
| `rail12306` | 1 分钟 | 余票变化快，TTL 较短 |
| `fliggy` | 5 分钟 | 机票/火车票/酒店/景点 |

- 在 `mcp.config.json` 中用 `cacheTtlMs` 调整（0 关闭）；全局默认也可写在顶层。
- 并发相同 key 只发一次上游请求（in-flight 去重）；返回深拷贝，避免不同 agent 互相修改。
- 缓存只保存成功结果；失败不缓存。

**全局限流**：`rateLimit` 在 `ToolRegistry` 中按 provider 创建，进程内所有访客共享同一队列（例如高德 `maxConcurrency: 1, minIntervalMs: 400`）。多实例部署后每个实例各有一份，需在 E1 阶段改为共享队列/缓存。

**熔断**：连续 5 次「上游类错误」（5xx、429、超时、网络错误等）后，该 provider 熔断 60 秒：

- 熔断期间上游请求直接返回“数据源 X 暂不可用”，但**未过期的缓存仍可命中**；
- 参数错误、主动中止不计入失败；
- 冷却后放行一个探测请求，成功恢复、失败继续熔断；
- 前端「总览 → 外部服务」显示 `degraded` /「暂不可用」及原因，模型会基于已有信息继续或提示降级。

配置：`mcp.config.json` 顶层 `circuitBreaker.failureThreshold/cooldownMs`，provider 可覆盖或设 `false` 关闭。

**高德配额**：免费 Key 并发 1、间隔 400ms。公开前需升级付费配额，或维持 `MAX_CONCURRENT_PLANS` 较低并接受排队；高德不可用时路线/天气会降级为估算，UI 会显示数据源状态。

## 日志与监控

### 结构化日志

服务输出单行 JSON 日志，关键字段：

| 字段 | 说明 |
|---|---|
| `ts` / `level` / `event` | 时间、级别、事件名 |
| `requestId` | 单次请求 id，500 响应也会返回，便于对照 |
| `visitorId` / `sessionId` | 访客与会话（伪匿名 id） |
| `ip` | 日志中默认打码为 `1.2.3.x`，完整 IP 只出现在用量台账 |
| `status` / `durationMs` | HTTP 状态与耗时 |
| `error` | 错误对象（服务端日志，不返回给客户端） |

常见事件：`http_request`、`request_failed`、`plan_timeout`、`plan_failed`、`budget_exhausted`、`retention_cleanup`、`usage_ledger_write_failed`、`amap_proxy_failed`。

- 自动脱敏 `authorization`、`cookie`、`password`、`secret`、`token`、`api_key` 等字段，长文本截断到 500 字符。
- `LOG_LEVEL=debug|info|warn|error`（默认 `info`）；`WEB_ACCESS_LOG=0` 可关闭逐请求访问日志。
- Docker Compose 已限制日志文件为 10MB × 3，避免撑满磁盘；非容器部署请自行配置 logrotate。

采集建议：`docker compose logs -f travel-planner` 查看，或把 stdout 交给 Loki / ELK / 云日志。**不要**把完整日志公开。

### 错误追踪

二选一：

- **Sentry（可选依赖）**：`npm install @sentry/node` 并设置 `SENTRY_DSN`；服务启动时动态加载，未安装时只打一条 warning，不影响运行。
- **通用 webhook**：设置 `ERROR_WEBHOOK_URL`，服务会 POST 错误摘要（含 `requestId`、错误消息与堆栈，不含请求体/Cookie/Authorization）。

### 探活与告警

- 外部探活：UptimeRobot / Better Stack / 云监控每 1 分钟请求 `https://你的域名/api/health`，失败时通知邮件/群。
- `/api/health` 已豁免 Basic Auth，返回 `ok`、模型、会话数、运行/排队规划数与今日配额汇总。
- 建议同时监控：磁盘使用率（`sessions/`、`output/` 增长）、容器重启次数、`budget_exhausted` 与 `request_failed` 日志频率。
