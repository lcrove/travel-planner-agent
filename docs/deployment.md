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
