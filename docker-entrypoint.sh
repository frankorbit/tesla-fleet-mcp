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
exec su-exec node node dist/index.js
