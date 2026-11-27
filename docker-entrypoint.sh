#!/bin/sh
set -eu

# Fly.io 内置解析器（fdaa::3）解析特斯拉国区 Fleet API 的 CNAME 链（*.amazonaws.com.cn）会返回 SERVFAIL，
# 设置 DNS_SERVERS 时改用公共 DNS。本服务不依赖 .internal 私网域名，可以整体替换。
if [ -n "${DNS_SERVERS:-}" ]; then
  : > /etc/resolv.conf
  for server in $DNS_SERVERS; do
    echo "nameserver $server" >> /etc/resolv.conf
  done
fi

# 持久化磁盘挂载到 /data 时属主是 root：先改属主，再降权为 node 运行。
chown node:node "${DATA_DIR:-/data}"
chmod 700 "${DATA_DIR:-/data}"

# 控车：配置了签名私钥时，在本机 127.0.0.1 启动特斯拉官方签名代理。
# 私钥写到容器临时文件系统（权限 0700/0600），不落持久化磁盘；TLS 证书每次启动自签，只供本机 Node 信任。
if [ -n "${TESLA_COMMAND_PRIVATE_KEY_B64:-}" ]; then
  key_dir=/run/tesla
  mkdir -p "$key_dir"
  chmod 700 "$key_dir"
  # 私钥解不开时只关掉控车，不让整个服务起不来（只读功能照常）。
  if ! echo "$TESLA_COMMAND_PRIVATE_KEY_B64" | base64 -d > "$key_dir/private-key.pem" 2>/dev/null \
    || ! openssl pkey -in "$key_dir/private-key.pem" -noout 2>/dev/null; then
    echo "TESLA_COMMAND_PRIVATE_KEY_B64 is not a valid base64 PEM private key; vehicle commands disabled." >&2
    rm -f "$key_dir/private-key.pem"
    unset TESLA_COMMAND_PRIVATE_KEY_B64
  fi
fi
if [ -n "${TESLA_COMMAND_PRIVATE_KEY_B64:-}" ]; then
  key_dir=/run/tesla
  openssl req -x509 -nodes -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 \
    -keyout "$key_dir/tls-key.pem" -out "$key_dir/tls-cert.pem" -days 3650 \
    -subj /CN=localhost -addext "subjectAltName=IP:127.0.0.1,DNS:localhost" 2>/dev/null
  # 公钥由服务自己在 /.well-known 下发布：合作方域名必须和行程接收服务的主机名一致。
  openssl pkey -in "$key_dir/private-key.pem" -pubout -out "$key_dir/public-key.pem" 2>/dev/null
  chmod 600 "$key_dir"/*.pem
  chmod 644 "$key_dir/public-key.pem"
  chown -R node:node "$key_dir"
  export TESLA_PUBLIC_KEY_FILE="$key_dir/public-key.pem"

  proxy_port="${TESLA_COMMAND_PROXY_PORT:-4443}"
  # 代理退出就重启，避免一次崩溃让控车永久不可用。
  (
    unset TESLA_COMMAND_PRIVATE_KEY_B64
    while true; do
      gosu node tesla-http-proxy -key-file "$key_dir/private-key.pem" \
        -cert "$key_dir/tls-cert.pem" -tls-key "$key_dir/tls-key.pem" \
        -host 127.0.0.1 -port "$proxy_port" || true
      echo "tesla-http-proxy exited; restarting in 2s" >&2
      sleep 2
    done
  ) &

  export NODE_EXTRA_CA_CERTS="$key_dir/tls-cert.pem"
  export TESLA_COMMAND_PROXY_URL="https://127.0.0.1:$proxy_port"
fi
# Node 进程不需要私钥原文。
unset TESLA_COMMAND_PRIVATE_KEY_B64

# 行程记录：配置了 TELEMETRY_HOSTNAME 时准备 Fleet Telemetry 的 TLS 材料，由 Node 拉起接收服务。
# 自建 CA 必须持久化：它被写进下发给车辆的推送配置，换了 CA 车辆就连不上，需要重新下发。
if [ -n "${TELEMETRY_HOSTNAME:-}" ] && [ -x /usr/local/bin/fleet-telemetry ]; then
  tls_dir="${DATA_DIR:-/data}/telemetry-tls"
  mkdir -p "$tls_dir"
  if [ ! -s "$tls_dir/ca.pem" ]; then
    openssl req -x509 -nodes -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 \
      -keyout "$tls_dir/ca-key.pem" -out "$tls_dir/ca.pem" -days 3650 \
      -subj "/CN=tesla-fleet-mcp telemetry CA" 2>/dev/null
  fi
  # 服务端证书随主机名生成；主机名变了就重签（CA 不变，车辆无需重新下发）。
  if [ ! -s "$tls_dir/server.pem" ] || ! openssl x509 -in "$tls_dir/server.pem" -noout -checkhost "$TELEMETRY_HOSTNAME" 2>/dev/null | grep -q "does match"; then
    openssl req -nodes -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 \
      -keyout "$tls_dir/server-key.pem" -out "$tls_dir/server.csr" -subj "/CN=$TELEMETRY_HOSTNAME" 2>/dev/null
    printf 'subjectAltName=DNS:%s\nextendedKeyUsage=serverAuth\n' "$TELEMETRY_HOSTNAME" > "$tls_dir/server.ext"
    openssl x509 -req -in "$tls_dir/server.csr" -CA "$tls_dir/ca.pem" -CAkey "$tls_dir/ca-key.pem" \
      -CAcreateserial -out "$tls_dir/server.pem" -days 3650 -extfile "$tls_dir/server.ext" 2>/dev/null
    rm -f "$tls_dir/server.csr" "$tls_dir/server.ext"
  fi
  chmod 700 "$tls_dir"
  chmod 600 "$tls_dir"/*-key.pem
  chown -R node:node "$tls_dir"
  export TELEMETRY_TLS_DIR="$tls_dir"
fi

exec gosu node node dist/index.js
