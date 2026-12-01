#!/usr/bin/env bash
# 备份 sessions/ 与 output/ (Docker Compose 下两者是宿主机 bind mount)。
# 用法:
#   ./deploy/backup.sh
#   BACKUP_DIR=/var/backups/travel-planner BACKUP_KEEP_DAYS=30 ./deploy/backup.sh
# cron 示例 (每天 03:00):
#   0 3 * * * cd /opt/travel-planner && ./deploy/backup.sh >> /var/log/travel-planner-backup.log 2>&1
set -euo pipefail
cd "$(dirname "$0")/.."

DEST="${BACKUP_DIR:-./backups}"
KEEP_DAYS="${BACKUP_KEEP_DAYS:-14}"
mkdir -p "$DEST"

STAMP="$(date +%Y%m%d-%H%M%S)"
ARCHIVE="$DEST/travel-planner-$STAMP.tar.gz"
tar -czf "$ARCHIVE" sessions output

# 清理超过保留期的旧备份
find "$DEST" -maxdepth 1 -type f -name 'travel-planner-*.tar.gz' -mtime +"$KEEP_DAYS" -delete

echo "backup written: $ARCHIVE"
