# syntax=docker/dockerfile:1

# 运行期直接用 tsx 执行 TypeScript, 避免额外构建步骤 (与本地 npm run web 一致)。
FROM node:22-bookworm-slim

WORKDIR /app

# 依赖层单独缓存: 只要 package-lock.json 不变就不会重新安装
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

# 应用代码 (node_modules / .env / output / sessions 已由 .dockerignore 排除)
COPY --chown=node:node . .

# 运行期需要写入会话与步骤日志, 挂载卷后仍以非 root 用户运行
USER node

# 容器内必须监听 0.0.0.0; 宿主机只把端口映射到 127.0.0.1 (见 docker-compose.yml)
ENV WEB_HOST=0.0.0.0 \
    WEB_PORT=5180 \
    TZ=Asia/Shanghai

EXPOSE 5180

# 直接用 node + tsx CLI 启动, 让 SIGTERM 直达应用进程, 正常落盘会话
ENTRYPOINT ["node", "node_modules/tsx/dist/cli.mjs"]
CMD ["src/web/server.ts"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.WEB_PORT||5180)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
