# tesla-fleet-mcp

一个自托管的 [MCP](https://modelcontextprotocol.io) 服务。它通过特斯拉官方 Fleet API，让 AI 助手（如 Today、Claude、MCP Inspector）读取你自己车辆的状态。

- **数据全、能控车**：读取特斯拉提供的全部车辆数据；部署了签名代理后，还能唤醒车辆，并执行特斯拉官方支持的全部控车指令，包括锁车、空调、充电、后备箱、哨兵、限速等。
- **不唤醒车辆**：默认读取车辆最近一次上报的缓存数据。只有车辆本来就在线时才读实时数据。服务从不调用 `wake_up`，不会耗电，也不占每天 15 次的唤醒配额。
- **默认国区**：默认连接 `tesla.cn` 的接口，海外区域可以通过环境变量切换。
- **多车主**：部署一份服务，家人朋友都能用自己的特斯拉账号接入。每位车主授权后拿到一个个人 Key，只能读到自己的车。
- **自托管**：所有车主的特斯拉 token 都加密保存在你自己的服务器上，不经过其他第三方。

## 车主怎么接入

服务部署好之后，把登录页地址 `https://你的域名/auth/login` 发给车主。如果设置了邀请码，也一并发过去。车主按下面三步操作：

1. 打开登录页，输入邀请码（如果有），点「去特斯拉授权」，登录特斯拉账号并同意授权。
2. 成功页会显示 MCP 地址和**个人 Key**。个人 Key 只显示这一次，要当场复制保存。
3. 在 Today 里添加自定义连接器：地址填 MCP 地址，认证方式选 Bearer token，值填个人 Key。

Today 提示需要重新授权时，再走一遍登录页就行，原来的个人 Key 继续有效，客户端里不用改。个人 Key 丢了或者泄露了，在登录页勾选「生成新的个人 Key」再授权一次，会签发新 Key，旧 Key 立即失效。不想用了，可以在 `https://你的域名/auth/disconnect` 输入个人 Key 断开连接，服务会删除这位车主的授权。也可以在特斯拉 App 里撤销第三方应用授权。

> 本项目与特斯拉公司无关，不是官方产品。

## 提供的工具

| 工具 | 说明 |
| --- | --- |
| `list_vehicles` | 列出账号下的车辆：VIN、名称、在线状态（online / asleep / offline）、是否在维修。 |
| `get_vehicle_status` | 读取车辆的全部数据：电量、续航（公里）、充电细节、空调和座椅加热、位置、车速和挡位、里程（公里）、软件版本和待安装更新、胎压（bar）、车锁、车门车窗、前后备箱、哨兵模式、车辆配置。顶层是摘要，`details` 里是每个分组的完整字段。可选参数 `vin` 和 `freshness`（`auto` 默认，或 `cached`）。 |
| `get_release_notes` | 当前软件版本、已下载待安装的版本，以及各版本的更新说明。 |
| `get_recent_alerts` | 车辆最近的告警和提示。 |
| `find_nearby_chargers` | 车辆附近的超充站和目的地充电桩，包括距离和空闲桩数。车辆必须在线。 |
| `get_account_info` | 特斯拉账号资料、订单和交付状态、每辆车被分享给了哪些驾驶者。 |

`get_vehicle_status` 返回的 `source` 字段表示数据来源：

| `source` | 含义 |
| --- | --- |
| `live` | 实时数据。车辆在线时默认读取。读实时数据不会唤醒车辆，占用的配额和读缓存一样。 |
| `cached` | 车辆最近一次上报的数据，可能是几个小时前的，具体时间看各部分的 `updatedAt`。国区缓存里没有位置、里程和车辆配置。 |
| `unavailable` | 车辆在休眠或离线，而且没有缓存。 |

### 控车工具（需要签名代理和虚拟钥匙）

| 工具 | 动作 |
| --- | --- |
| `wake_vehicle` | 唤醒车辆。 |
| `vehicle_access` | 锁车/解锁、开前备箱、开关后备箱、车窗通风/关窗、无钥匙驾驶、Cybertruck 货箱盖、HomeLink 车库门。 |
| `vehicle_alert` | 鸣笛、闪灯。 |
| `vehicle_climate` | 开关空调、设温度、最大除霜、座椅加热/通风、自动座椅空调、方向盘加热、空调保持（保持/狗狗/露营）、座舱过热保护、生化防御模式。 |
| `vehicle_charging` | 开始/停止充电、充电上限、标准/最大续航、充电电流、开关充电口、预约充电、预约出发、充电和预热计划。 |
| `vehicle_security` | 哨兵模式、代客模式、访客模式、PIN 码驾驶、限速模式、家长控制、重置 PIN、清除车内用户数据。 |
| `vehicle_media` | 播放/暂停、切歌、切收藏、调音量。 |
| `vehicle_software` | 预约安装、取消软件更新。 |
| `vehicle_settings` | 改车名、低功耗模式、离车保持配件供电。 |
| `vehicle_navigate` | 把目的地发到车机导航。 |

- 车辆休眠时，控车工具会先自动唤醒。唤醒每辆车每天大约 15 次，指令大约 50 次，其中充电指令只有 5 次。
- 高风险动作必须带 `confirm=true`，否则只返回 `confirmation_required`，让模型先找用户确认。高风险动作包括：解锁、开前后备箱、车窗通风、无钥匙驾驶、HomeLink、PIN 与限速管理、家长控制、清除用户数据。
- 在 Today 里，建议把这些工具都设成「每次需确认」。

### 行程与充电记录（需要签名代理、虚拟钥匙和 Fleet Telemetry）

特斯拉没有行程历史接口，所以行程是本服务自己记录的：开通后，车辆通过官方 [Fleet Telemetry](https://github.com/teslamotors/fleet-telemetry) 把车速、位置、挡位、电池功率、电量等数据实时推送到服务器，服务按挡位从 D/R 切回 P 切分出一段段行程，并按充电状态记录充电过程。

| 工具 | 说明 |
| --- | --- |
| `enable_trip_recording` | 给车辆下发推送配置，开通行程记录。需要虚拟钥匙已配对。有效期 360 天，到期前再调用一次即可续期。 |
| `get_trip_recording_status` | 查看虚拟钥匙、推送配置是否生效、到期时间，以及特斯拉报告的连接错误。 |
| `get_recent_trips` | 最近的行程：起止时间和坐标、导航目的地、里程、用时、平均/最高车速、电量和续航变化、耗电、动能回收、能耗、车内外平均温度。 |
| `get_trip_detail` | 单段行程的轨迹，最多 300 个点，包含时间、坐标、车速和功率。 |
| `get_charging_sessions` | 最近的充电记录：时间、时长、位置、快充/慢充、电量变化、充入电量、峰值功率。 |

- 只有开通之后的行程会被记录，开通之前的行程拿不到。
- 配置了高德 Key 时，起终点和充电地点会带地名（见「[地名（可选）](#地名可选)」）；没配置时只有坐标。
- 轨迹属于敏感数据，和 token 一样按车主分开加密存储。车主断开连接时会让车辆停止推送，并删除这位车主的全部行程记录。

国区实测拿不到的数据：
- 质保信息、充电历史、选装配置：国区接口返回 404。
- 行程记录和能耗历史：Fleet API 本身不提供。

## 准备工作

1. **特斯拉开发者应用**。在 [developer.tesla.cn](https://developer.tesla.cn)（海外用 developer.tesla.com）创建应用：
   - 授权类型选「授权代码和机器对机器」。
   - 允许的来源填你托管公钥的域名，例如 `https://你的用户名.github.io`。如果要在本地调试，再加一条 `http://localhost:3000`。
   - 重定向 URI 填 `http://localhost:3000/auth/callback`。部署到公网后，再加 `https://你的域名/auth/callback`。
   - 权限范围勾选「个人资料」「车辆信息」「车辆位置」。不要勾选控车相关的权限。
2. **Node.js 20.12 或更高版本**。
3. 车主至少登录过一次特斯拉 App，车辆已绑定在这个账号下。

## 本地运行

```bash
git clone https://github.com/frankorbit/tesla-fleet-mcp.git
cd tesla-fleet-mcp
npm install
```

**1. 保存 client secret。** macOS 上推荐存进钥匙串，服务启动时会自动读取。执行下面的命令后，在提示处粘贴开发者应用的 client secret：

```bash
security add-generic-password -a "$USER" -s tesla-fleet-client-secret -w
```

其他系统可以在 `.env.local` 里设置 `TESLA_CLIENT_SECRET`。

**2. 生成本地配置。** 这一步会生成 `.env.local`（权限 0600），里面包括随机的 token 加密密钥：

```bash
TESLA_CLIENT_ID=你的client_id npm run setup
```

**3. 注册合作方（每个应用、每个区域只做一次）。** Fleet API 要求先把应用域名注册到对应区域，否则所有车辆接口都会被拒绝。

先生成密钥对：

```bash
npm run partner -- keygen
```

- `keys/private-key.pem` 是私钥，留在本地并备份，后续做车辆控制时需要用到。
- `keys/com.tesla.3p.public-key.pem` 是公钥，要发布到 `https://你的域名/.well-known/appspecific/com.tesla.3p.public-key.pem`。

公钥能访问后，再执行注册：

```bash
npm run partner -- register 你的用户名.github.io
```

用 GitHub Pages 托管公钥时，仓库根目录要有 `.nojekyll` 文件，否则 `.well-known` 目录不会被发布。

**4. 启动服务。**

```bash
npm run dev
```

**5. 授权特斯拉账号。** 打开 <http://localhost:3000/auth/login>，跳转到特斯拉登录并同意授权。成功页会显示你的个人 Key，复制保存好。

每位车主的 token 加密保存在 `data/users/` 下，个人 Key 只保存哈希，存在 `data/keys.json`。之后服务会自动刷新 token，不需要重复登录。特斯拉的 refresh token 有效期 3 个月，只要期间服务用过一次就会自动续期。

**6. 测试工具。** 用 MCP Inspector 连接：

```bash
npx @modelcontextprotocol/inspector
```

在 Inspector 里这样填写：

- Transport 选 Streamable HTTP。
- URL 填 `http://localhost:3000/mcp`。
- 添加请求头 `Authorization: Bearer <个人 Key>`。

## 接入 Today 等远程客户端

Today 的自定义 MCP 只支持公网 HTTPS 地址，所以服务需要部署出去，或者用隧道暴露出去：

- **Fly.io（仓库自带 `Dockerfile` 和 `fly.toml`）**：先把 `fly.toml` 里的 app 名和 `PUBLIC_BASE_URL` 换成你自己的，然后执行：

  ```bash
  fly apps create <app名>
  fly volumes create tesla_data --region nrt --size 1
  fly secrets set TESLA_CLIENT_SECRET=... TOKEN_ENCRYPTION_KEY=... INVITE_CODE=...
  fly deploy --ha=false
  ```

  磁盘只能挂到一台机器上，所以要用 `--ha=false`。部署后在特斯拉开发者后台补上 `https://<app名>.fly.dev` 作为允许的来源，补上 `https://<app名>.fly.dev/auth/callback` 作为重定向 URI。
- **其他平台**：任何能运行 Node 或 Docker 的平台都可以，例如 VPS 或 Render。需要设置这些环境变量：
  - `PUBLIC_BASE_URL=https://你的域名`
  - `TESLA_CLIENT_ID`
  - `TESLA_CLIENT_SECRET`
  - `TOKEN_ENCRYPTION_KEY`
  - `INVITE_CODE`（可选，建议设置）

  `DATA_DIR` 必须指向持久化磁盘。否则每次重启都会丢失授权，需要重新登录。
- **临时隧道**：例如 `cloudflared tunnel --url http://localhost:3000`。授权仍然可以在本地 `localhost` 完成，隧道只用来对外暴露 `/mcp`。这种用法要设置：
  - `TESLA_REDIRECT_URI=http://localhost:3000/auth/callback`，让授权回调仍然走本地。
  - `HOST=0.0.0.0`，前提是隧道进程不在本机运行。

部署后按[车主怎么接入](#车主怎么接入)授权，拿到个人 Key 后在 Today 里添加连接器。

## 配置项

完整说明见 [.env.example](.env.example)。

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `TESLA_CLIENT_ID` | 无，必填 | 开发者应用的 client id。 |
| `TESLA_CLIENT_SECRET` | 读取钥匙串 `tesla-fleet-client-secret` | 开发者应用的 client secret。 |
| `INVITE_CODE` | 不设置 | 设置后，车主必须先输入邀请码才能发起授权，至少 8 位。不设置时，任何特斯拉车主都能接入。 |
| `TOKEN_ENCRYPTION_KEY` | 无，必填 | 32 字节密钥的 base64 编码，用于加密所有车主的 token。更换这个密钥后，旧授权全部失效，车主重新走一遍登录页即可。 |
| `PUBLIC_BASE_URL` | `http://localhost:$PORT` | 服务的对外地址。 |
| `TESLA_REDIRECT_URI` | `$PUBLIC_BASE_URL/auth/callback` | 必须和开发者应用里填写的重定向 URI 一致。 |
| `HOST` / `PORT` | 本地 `127.0.0.1` / `3000` | 监听地址和端口。公网部署时 `HOST` 默认是 `0.0.0.0`。 |
| `DATA_DIR` | `data` | 车主记录和 Key 索引的存放目录。 |
| `TESLA_AUTHORIZE_URL` / `TESLA_TOKEN_URL` / `TESLA_FLEET_API_BASE_URL` | 国区地址 | 海外区域需要同时覆盖这三个，取值见 `.env.example`。 |
| `AMAP_KEY` | 不设置 | 高德 Web 服务 Key，用来把坐标换成地名。不设置时只返回坐标。 |
| `TESLA_COORDINATE_SYSTEM` | `wgs84` | 车辆上报坐标的坐标系。国区车辆实测是 WGS-84，查高德前会先转成 GCJ-02；车辆本身就上报 GCJ-02 时才改成 `gcj02`。 |

## 安全说明

- `/mcp`、`/auth/status` 和 `/auth/logout` 都要带个人 Key。每个 Key 只能访问对应车主自己的车。
- 个人 Key 是 32 字节随机数，服务端只保存它的 sha256。Key 只在授权成功页出现一次，页面禁止缓存。
- 同一车主重新授权默认沿用原 Key；只有在登录页勾选「生成新的个人 Key」才会换新 Key，旧 Key 立即失效。
- 服务部署在公网时，建议设置 `INVITE_CODE`，避免陌生人用你的开发者应用接入，消耗你的服务器资源。
- 授权用的 `state` 绑定发起授权的浏览器（签名的 HttpOnly Cookie），一次有效，10 分钟后过期。别人刷登录接口不会挤掉你的授权，也没法把他自己的授权回调塞给你。
- 每位车主的 token 单独用 AES-256-GCM 加密保存。文件权限 0600，目录权限 0700。
- 你保管着所有车主的特斯拉授权，要像对待别人的车钥匙一样保护好 `TOKEN_ENCRYPTION_KEY` 和服务器。
- 部署控车后，服务器上同时存着所有车主的控车授权和签名私钥。服务器一旦被攻破，就可能被用来控制车辆，所以务必保护好 Fly 账号和 secret。建议设置 `INVITE_CODE`，只让家人接入。陌生人接入后只能控制他自己的车，而且也要先配对虚拟钥匙。
- 工具会返回特斯拉提供的全部数据字段，包括车辆位置。返回前会去掉内部 ID、令牌和图片链接，并统一换算单位。每位车主只能读到自己的车。
- 不要提交 `.env.local`、`data/` 和 `keys/`，这三个已经写进 `.gitignore`。

## 配额

国区「发现级」套餐的配额按车计算，每辆车每天 200 次数据请求和 15 次唤醒，车主之间互不影响。本服务从不唤醒车辆，正常对话用不完数据配额。超出配额时，工具会返回 `rate_limited`。

## 路线图

- [ ] 标准 MCP OAuth：车主在客户端里直接跳转授权，不用手动复制 Key。
- [ ] 提供 Docker 镜像。

## 开启控车

1. 在开发者后台勾选「车辆命令」和「车辆充电管理」。
2. 把私钥交给服务（Fly 示例）：

   ```bash
   fly secrets set TESLA_COMMAND_PRIVATE_KEY_B64="$(base64 < keys/private-key.pem | tr -d '\n')"
   ```

   容器启动时会把私钥写到临时目录，在 `127.0.0.1` 启动特斯拉官方签名代理（[vehicle-command](https://github.com/teslamotors/vehicle-command) v0.4.1）。服务只把控车指令转给这个代理签名。
3. `fly.toml` 里的 `TESLA_PARTNER_DOMAIN` 填合作方注册时用的域名。
4. 每位车主做两件事：
   - 重新授权一次，补上控车权限，然后用新的个人 Key 更新连接器。
   - **用装了特斯拉 App 的手机打开 `https://tesla.com/_ak/<域名>`**，在 App 里确认，把应用加为虚拟钥匙。手机本身是车钥匙时，不用刷卡，也不用在车旁；没有手机钥匙时，要在车旁按车机提示刷钥匙卡确认。没配对时，控车工具会返回 `virtual_key_required` 并附上这个链接。

## 地名（可选）

车辆只上报经纬度。配置高德 Key 之后，车辆当前位置、行程起终点和充电地点都会带上地名，格式和常见的特斯拉第三方 App 一致：「区 + 小区或地标（最近道路 + 方位 + 距离）」，例如「徐汇区国际传媒港(龙文路南)」。

1. 在[高德开放平台](https://console.amap.com/dev/key/app)创建应用，添加 Key 时**服务平台选「Web服务」**。个人开发者的免费额度足够日常使用。
2. 把 Key 设为 `AMAP_KEY`。在 Fly 上可以这样设置（zsh 写法），Key 不会显示在屏幕上，也不会进 shell 历史：

   ```bash
   read -rs "AMAP_KEY?高德 Key: " && printf 'AMAP_KEY=%s\n' "$AMAP_KEY" | fly secrets import && unset AMAP_KEY
   ```

- 查询结果按约 10 米的精度缓存，同一个停车点不会重复请求。高德不可用时退回只返回坐标，不影响其他功能。
- 发给高德的只有坐标，不带 VIN 或车主信息。
- 高德的地标名称来自它自己的数据，可能和其他地图不同。例如同一个小区，高德叫「瑞祥嘉苑3期」，别的地图叫楼盘名「上港星江湾」。

## 开启行程记录

1. 先完成上面的「开启控车」：下发推送配置要用签名代理，车辆也要已经配对虚拟钥匙。
2. 设置 `TELEMETRY_HOSTNAME` 为车辆能访问到的主机名（Fly 上就是 `<app名>.fly.dev`），然后对外开放 8443 端口的原样 TCP 转发。仓库自带的 `fly.toml` 已经配置好。
   - 在 Fly 上需要**独立 IPv4**（约 2 美元/月）：`fly ips allocate-v4`。共享 IPv4 不支持原样 TCP 转发。
3. 容器首次启动时会在 `DATA_DIR/telemetry-tls` 下生成自签 CA 和服务端证书。CA 会随推送配置一起下发给车辆，所以这个目录必须放在持久化磁盘上。
4. 车主在 AI 助手里说「开通行程记录」，或者直接调用 `enable_trip_recording`。

## 开发

```bash
npm run typecheck
npm test
npm run build
```

## 许可证

[MIT](LICENSE)
