# syntax=docker/dockerfile:1

# ---- 构建阶段 ----
FROM node:22-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json* ./
RUN --mount=type=cache,target=/root/.npm npm ci --no-audit --no-fund

COPY . .
ENV DOCKER_BUILD=1
ENV NEXT_TELEMETRY_DISABLED=1
RUN --mount=type=cache,target=/app/.next/cache npm run build
# 本项目 images.unoptimized 且不使用 next/image，剔除可选原生模块 sharp/@img 减小镜像体积
RUN rm -rf .next/standalone/node_modules/sharp .next/standalone/node_modules/@img

# ---- 运行阶段 ----
FROM node:22-alpine AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV UV_THREADPOOL_SIZE=16
ENV PORT=8080
ENV HOSTNAME=0.0.0.0
ENV DEFAULT_SUBSCRIPTIONS="[{\"url\":\"https://raw.githubusercontent.com/Johntsai0320/LibreTV/main/public/sources.json\",\"name\":\"LibreTV精選片源\",\"refreshDays\":7}]"

# 非 root 用户
RUN addgroup -S nodejs && adduser -S nextjs -G nodejs

COPY --from=builder /app/.next/standalone ./
COPY --from=builder /app/.next/static ./.next/static
COPY --from=builder /app/public ./public

USER nextjs

EXPOSE 8080
CMD ["node", "server.js"]
