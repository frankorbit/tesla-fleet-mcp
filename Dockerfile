# syntax=docker/dockerfile:1
FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

# 特斯拉官方签名代理：控车指令必须用 Vehicle Command Protocol 签名。
# 固定版本，从源码构建（go install @版本 会被上游 go.mod 的 replace 拦住）。静态编译，不依赖 libc。
FROM golang:1.27-bookworm AS proxy
ARG VEHICLE_COMMAND_VERSION=v0.4.1
RUN git clone --depth 1 --branch "$VEHICLE_COMMAND_VERSION" https://github.com/teslamotors/vehicle-command.git /src
WORKDIR /src
RUN CGO_ENABLED=0 go build -trimpath -o /out/tesla-http-proxy ./cmd/tesla-http-proxy

# 特斯拉官方 Fleet Telemetry 接收服务：车辆主动推送实时数据，用来记录行程和充电。
# 官方镜像的二进制依赖 glibc/libstdc++，所以运行镜像用 Debian slim 而不是 Alpine。
FROM tesla/fleet-telemetry:v0.10.0 AS telemetry

FROM node:24-bookworm-slim
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    DATA_DIR=/data
WORKDIR /app
RUN apt-get update \
  && apt-get install -y --no-install-recommends gosu openssl ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir -p /data
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=proxy /out/tesla-http-proxy /usr/local/bin/tesla-http-proxy
COPY --from=telemetry /fleet-telemetry /usr/local/bin/fleet-telemetry
COPY package.json ./
COPY docker-entrypoint.sh ./
CMD ["./docker-entrypoint.sh"]
EXPOSE 3000 8443
