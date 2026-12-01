#!/usr/bin/env bash
# 一键回滚到上一版本 (默认 travel-planner-agent:previous)。
# 用法:
#   ./deploy/rollback.sh
#   ./deploy/rollback.sh travel-planner-agent:20261202-120000
set -euo pipefail
cd "$(dirname "$0")/.."

REF="${1:-travel-planner-agent:previous}"
case "${REF}" in
	*:*) IMAGE="${REF}" ;;
	*) IMAGE="travel-planner-agent:${REF}" ;;
esac

if ! docker image inspect "${IMAGE}" >/dev/null 2>&1; then
	echo "镜像不存在: ${IMAGE}" >&2
	echo "可用镜像:" >&2
	docker images travel-planner-agent --format '  {{.Repository}}:{{.Tag}}' >&2 || true
	exit 1
fi

echo "==> 回滚到 ${IMAGE}"
IMAGE_TAG="${IMAGE}" docker compose up -d --no-build

for _ in $(seq 1 30); do
	if curl -fsS "http://127.0.0.1:${WEB_PORT:-5180}/api/health" >/dev/null 2>&1; then
		# 把当前生产标记指回该镜像, 后续发布仍以它为 previous 基准
		docker tag "${IMAGE}" travel-planner-agent:production
		echo "==> 回滚完成: ${IMAGE}"
		exit 0
	fi
	sleep 2
done

echo "!! 回滚后健康检查失败, 请检查日志: docker compose logs --tail=200" >&2
exit 1
