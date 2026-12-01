#!/usr/bin/env bash
# 构建不可变镜像 → 先部署 staging → 健康检查 → 确认后发布生产, 保留上一版本用于回滚。
# 用法:
#   ./deploy/release.sh
#   AUTO_APPROVE=1 ./deploy/release.sh          # CI / 非交互
#   RELEASE_TAG=v0.1.0-2 STAGING_PORT=5182 ./deploy/release.sh
set -euo pipefail
cd "$(dirname "$0")/.."

TAG="${RELEASE_TAG:-$(date +%Y%m%d-%H%M%S)}"
IMAGE="travel-planner-agent:${TAG}"
STAGING_PORT="${STAGING_PORT:-5182}"
PROD_URL="http://127.0.0.1:${WEB_PORT:-5180}/api/health"
STAGING_URL="http://127.0.0.1:${STAGING_PORT}/api/health"

echo "==> 构建 ${IMAGE}"
docker build -t "${IMAGE}" .

# 保留当前生产镜像, 供 rollback 使用
if docker image inspect travel-planner-agent:production >/dev/null 2>&1; then
	docker tag travel-planner-agent:production travel-planner-agent:previous
	echo "==> 已保留上一版本: travel-planner-agent:previous"
fi

echo "==> 部署 staging (${STAGING_URL})"
IMAGE_TAG="${IMAGE}" docker compose -p travel-planner-staging -f deploy/docker-compose.staging.yml up -d

echo "==> 等待 staging 健康检查"
ok=0
for _ in $(seq 1 30); do
	if curl -fsS "${STAGING_URL}" >/dev/null 2>&1; then
		ok=1
		break
	fi
	sleep 2
done
if [ "${ok}" != "1" ]; then
	echo "!! staging 健康检查失败, 未发布生产。查看日志:"
	echo "   docker compose -p travel-planner-staging -f deploy/docker-compose.staging.yml logs --tail=100"
	exit 1
fi
echo "==> staging 正常: ${STAGING_URL}"

if [ "${AUTO_APPROVE:-0}" != "1" ]; then
	read -r -p "确认发布到生产? [y/N] " answer || answer=""
	case "${answer}" in
		y | Y) ;;
		*)
			echo "已取消; staging 保持运行, 生产未变更。"
			exit 0
			;;
	esac
fi

echo "==> 发布生产"
IMAGE_TAG="${IMAGE}" docker compose up -d --no-build
for _ in $(seq 1 30); do
	if curl -fsS "${PROD_URL}" >/dev/null 2>&1; then
		docker tag "${IMAGE}" travel-planner-agent:production
		echo "==> 生产已部署: ${IMAGE}"
		echo "   回滚: ./deploy/rollback.sh        (上一版本 travel-planner-agent:previous)"
		exit 0
	fi
	sleep 2
done

echo "!! 生产健康检查失败, 请立即回滚: ./deploy/rollback.sh"
exit 1
