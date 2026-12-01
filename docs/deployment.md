# 部署与运维（开源单用户版）

开源版定位为**单用户本地/内网工具**：没有登录、用户隔离、配额熔断与多实例调度。需要这些能力请使用私有落地项目。反向代理示例见 [`deploy/Caddyfile.example`](../deploy/Caddyfile.example)。

## 数据保留

会话、步骤转录与用量台账会持续增长，必须设置保留期：

| 数据 | 位置 | 默认保留 | 配置 |
|---|---|---|---|
| 会话快照 | `sessions/`（mock 为 `sessions/.mock/`） | 30 天 | `DATA_RETENTION_DAYS` |
| 子 agent 转录 | `output/steps/<sessionId>/` | 30 天 | `DATA_RETENTION_DAYS` |
| 用量台账 | `output/usage/usage-<day>.jsonl` | 90 天 | `USAGE_RETENTION_DAYS` |

- Web 服务启动 10 秒后清理一次，之后每 6 小时清理（`CLEANUP_INTERVAL_MS`）；当前会话不会被删除。
- 手动执行：

```bash
npm run cleanup -- --dry-run
npm run cleanup
npm run cleanup -- --days 14 --usage-days 60
```

> 删除不可恢复。开启清理前请确认备份任务已正常运行。

## 备份与恢复

Docker Compose 把 `sessions/`、`output/` 挂载到宿主机；备份脚本直接打包这两个目录：

```bash
./deploy/backup.sh
# 可选: BACKUP_DIR=/var/backups/travel-planner BACKUP_KEEP_DAYS=30 ./deploy/backup.sh
```

建议每天执行一次，并把备份放到另一块磁盘或对象存储。恢复时先停止服务，再把备份解压到项目根目录，然后启动并检查 `/api/health`。

备份包包含会话内容与步骤转录，可能含用户输入与地点信息，请限制访问权限。

## 重启与中断恢复

- 会话在每个编排者 turn 结束后落盘，进行中的规划保留已完成步骤与 `plan.phase`。
- 收到 `SIGTERM`/`SIGINT` 时先把运行中的规划标记为 `interrupted` 再退出（Compose 设置 `stop_grace_period: 60s`）。
- 进程崩溃时，最后一次落盘快照仍为 `running`；下次加载会自动转换为 `interrupted`。
- 前端提示「上次规划因服务重启中断」，可点「继续规划」或新建会话。

## 日志与监控

- 单行 JSON 日志：`requestId`、`sessionId`、`status`、`durationMs`、脱敏后的错误等；自动过滤 authorization/cookie/password/token/api_key，日志 IP 打码。
- `LOG_LEVEL=debug|info|warn|error`（默认 `info`）；`WEB_ACCESS_LOG=0` 关闭逐请求日志。
- 可选错误上报：`SENTRY_DSN`（需 `npm install @sentry/node`）或 `ERROR_WEBHOOK_URL`（POST JSON 摘要，不含请求体/Cookie）。
- 探活：`GET /api/health` 可用于 UptimeRobot / Better Stack 等外部监控。
- Docker Compose 已限制日志文件 10MB × 3。

## 外部 API 容量与降级

外部工具结果按「工具名 + 参数」在进程内共享缓存，同一查询不会重复消耗额度：

| Provider | 默认 TTL | 说明 |
|---|---:|---|
| `amap` / `amap_local` | 10 分钟 | POI、路线、地理编码、天气 |
| `rail12306` | 1 分钟 | 余票变化快 |
| `fliggy` | 5 分钟 | 机票/火车票/酒店/景点 |

- 在 `mcp.config.json` 中用 `cacheTtlMs` 调整（0 关闭）；并发相同 key 只请求一次。
- `rateLimit` 在进程内按 provider 共享（高德默认并发 1、间隔 400ms）。
- 连续 5 次上游类错误（5xx/429/超时/网络）后熔断 60 秒；熔断期间缓存仍可命中，前端「外部服务」显示「暂不可用」。参数错误与主动中止不计入。
- 高德免费 Key 配额有限；开源版为单用户场景，若查询量增大需升级配额或降低使用频率。高德不可用时路线/天气会降级为估算。

## 镜像与容器安全

- CI 构建镜像后用 Trivy 扫描 `HIGH`/`CRITICAL`（`ignore-unfixed`）。
- 本地扫描：

  ```bash
  docker run --rm -v /var/run/docker.sock:/var/run/docker.sock \
    aquasec/trivy image --severity HIGH,CRITICAL --ignore-unfixed travel-planner-agent:latest
  ```

- 容器：`USER node`、只读根文件系统、`/tmp` tmpfs、`cap_drop: ALL`、`no-new-privileges`、pids/memory/cpu 限制；仅 `sessions/`、`output/` 可写。
- 基础镜像 `node:22-bookworm-slim`，建议定期重建获取安全更新；依赖漏洞见 [dependency-audit.md](dependency-audit.md)。

## Staging 与发布 / 回滚

```bash
./deploy/release.sh                 # 构建不可变镜像 → staging 健康检查 → 确认后生产
AUTO_APPROVE=1 ./deploy/release.sh  # 非交互
./deploy/rollback.sh                # 回到 travel-planner-agent:previous
```

- staging 使用 `deploy/docker-compose.staging.yml`，端口默认 5182，数据在 `staging/`。
- `docker-compose.yml` 支持 `IMAGE_TAG`；生产使用不可变 tag，保留 `production` / `previous`。
- 发布前建议 `npm run typecheck && npm test`，有条件再跑 `npm run e2e`。
- 数据卷不随镜像回滚，回滚前先备份并确认数据结构兼容。
