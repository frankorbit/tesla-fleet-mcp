import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import type { AmapGeocoder } from './geo/amap.js'
import { COMMAND_TOOLS, commandToolInputSchema, isVirtualKeyError, runVehicleCommand, wakeVehicle } from './commands.js'
import {
  enableTripRecording,
  getChargingSessions,
  getRecentTrips,
  getTripDetail,
  getTripRecordingStatus,
  type TripContext,
} from './telemetry/tools.js'
import { TeslaApiError, type FleetClient } from './tesla/fleet-client.js'
import { TeslaAuthError } from './tesla/oauth.js'
import { NotAuthorizedError } from './tesla/session.js'
import {
  findNearbyChargers,
  getAccountInfo,
  getRecentAlerts,
  getReleaseNotes,
  getVehicleStatus,
  listVehicles,
} from './tools.js'

const VIN_PATTERN = /^[A-HJ-NPR-Z0-9]{17}$/u

function jsonResult(data: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(data) }] }
}

/** 日志只记错误类型、状态码和网络错误码，不记 token、VIN 等内容。 */
function describeError(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown'
  const status = error instanceof TeslaApiError ? ` status=${error.status}` : ''
  const authCode = error instanceof TeslaAuthError ? ` code=${error.code}` : ''
  const cause = (error.cause as { code?: unknown } | undefined)?.code
  return `${error.name}${status}${authCode}${typeof cause === 'string' ? ` cause=${cause}` : ''}`
}

interface ServerOptions {
  loginUrl: string
  /** 虚拟钥匙配对链接；控车被车辆拒绝时提示车主配对。 */
  virtualKeyUrl?: string | undefined
  /** 高德逆地理编码；配置后位置、行程起终点和充电地点都带地名。 */
  geocoder?: AmapGeocoder | undefined
  /** 行程记录（Fleet Telemetry）已启用时提供，按当前车主隔离。 */
  trips?: TripContext | undefined
}

/**
 * 把可预期的失败转成结构化错误，供模型据此回复用户。
 * 只有本机签名代理给出的 reason（如虚拟钥匙未配对）会带出，Fleet API 的原文不带。
 */
function errorResult(error: unknown, options: ServerOptions) {
  let code = 'remote_error'
  let hint: string | undefined
  let reason: string | undefined
  if (error instanceof NotAuthorizedError || (error instanceof TeslaAuthError && error.code === 'login_required')) {
    code = 'auth_required'
    hint = `The Tesla authorization expired. Ask the owner to sign in again at ${options.loginUrl} and update the connector with the new personal key.`
  } else if (isVirtualKeyError(error)) {
    code = 'virtual_key_required'
    reason = (error as TeslaApiError).reason
    hint = `The vehicle has not accepted this app's virtual key. The owner must open ${
      options.virtualKeyUrl ?? 'the virtual key pairing link'
    } on their phone with the Tesla app, standing next to the vehicle, and approve it on the car screen with a key card.`
  } else if (error instanceof TeslaApiError) {
    reason = error.reason
    if (error.status === 401) code = 'auth_required'
    else if (error.status === 403) {
      code = 'insufficient_scope'
      hint = `This authorization may lack the permission for this action. The owner can sign in again at ${options.loginUrl} and update the connector with the new personal key.`
    } else if (error.status === 404) code = 'not_found'
    else if (error.status === 408) {
      code = 'vehicle_unavailable'
      hint = 'The vehicle is offline or asleep.'
    } else if (error.status === 429) {
      code = 'rate_limited'
      hint = 'Tesla rate limit or daily quota reached for this vehicle. Try again later.'
    }
  }
  return {
    ...jsonResult({ error: { code, ...(reason ? { reason } : {}), ...(hint ? { hint } : {}) } }),
    isError: true,
  }
}

async function run(tool: string, options: ServerOptions, task: () => Promise<unknown>) {
  try {
    return jsonResult(await task())
  } catch (error) {
    console.error(`[tool] ${tool} failed: ${describeError(error)}`)
    return errorResult(error, options)
  }
}

/**
 * 每个请求新建一个无状态 MCP server。只读工具总是注册；
 * 配置了签名代理时再注册唤醒与控车工具（标记为有副作用，高风险动作还要 confirm=true）。
 */
export function createMcpServer(client: FleetClient, options: ServerOptions): McpServer {
  const { loginUrl } = options
  const server = new McpServer({ name: 'tesla-fleet-mcp', version: '0.1.0' })

  server.registerTool(
    'list_vehicles',
    {
      description:
        "List the owner's Tesla vehicles with VIN, display name, connectivity state (online, asleep or offline) and whether each is in service. Does not wake any vehicle.",
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    () => run('list_vehicles', options, () => listVehicles(client)),
  )

  const vinInput = z.string().trim().regex(VIN_PATTERN).describe(
    'Vehicle VIN from list_vehicles. Omit when the owner has exactly one vehicle.',
  ).optional()
  const readOnly = { readOnlyHint: true, openWorldHint: true }

  server.registerTool(
    'get_vehicle_status',
    {
      description:
        "Read everything Tesla reports about a vehicle: battery, range (km), charging details, cabin climate and seat heaters, location (location.place is the place name when available; prefer it over coordinates), speed and gear, odometer (km), software version and pending update, tire pressures (bar), locks, doors, windows, trunks, sentry mode and vehicle configuration. The top level is a summary; `details` holds every field per section (snake_case, ranges in km, times in ISO). Never wakes the vehicle: if it is online the data is live, otherwise it is the last report, which may be hours old, so mention updatedAt. The last report may omit location, odometer and configuration. When source is 'unavailable', say the vehicle is asleep or offline with no recent data. Follow any `notes`. If the result has error 'vehicle_required', ask which vehicle and pass its VIN.",
      inputSchema: {
        vin: vinInput,
        freshness: z.enum(['auto', 'cached']).describe(
          "'auto' (default) reads live data when the vehicle is online, otherwise the last report. 'cached' always returns the last report.",
        ).optional(),
      },
      annotations: readOnly,
    },
    (args) => run('get_vehicle_status', options, () => getVehicleStatus(client, args, { loginUrl, geocoder: options.geocoder })),
  )

  server.registerTool(
    'get_release_notes',
    {
      description:
        "Read the vehicle's installed software version, any downloaded update waiting to install, and the release notes describing new features.",
      inputSchema: { vin: vinInput },
      annotations: readOnly,
    },
    (args) => run('get_release_notes', options, () => getReleaseNotes(client, args)),
  )

  server.registerTool(
    'get_recent_alerts',
    {
      description:
        'Read recent vehicle alerts and warnings (for example faults or service reminders) with their time and message.',
      inputSchema: { vin: vinInput },
      annotations: readOnly,
    },
    (args) => run('get_recent_alerts', options, () => getRecentAlerts(client, args)),
  )

  server.registerTool(
    'find_nearby_chargers',
    {
      description:
        'List Superchargers and destination chargers near the vehicle with distance (km) and available stalls. Only works while the vehicle is online; does not wake it.',
      inputSchema: { vin: vinInput },
      annotations: readOnly,
    },
    (args) => run('find_nearby_chargers', options, () => findNearbyChargers(client, args)),
  )

  server.registerTool(
    'get_account_info',
    {
      description:
        "Read the owner's Tesla account profile, vehicle orders with delivery status, and the additional drivers each vehicle is shared with.",
      annotations: readOnly,
    },
    () => run('get_account_info', options, () => getAccountInfo(client, { loginUrl })),
  )

  if (client.canSendCommands) registerCommandTools(server, client, options)
  if (options.trips) registerTripTools(server, client, options, options.trips)

  return server
}

function registerCommandTools(server: McpServer, client: FleetClient, options: ServerOptions) {
  // 控车会改变车辆状态，不能标成只读；指令重复执行结果可能不同（如开关后备箱）。
  const mutating = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }

  server.registerTool(
    'wake_vehicle',
    {
      description:
        'Wake the vehicle from sleep so live data and commands work. Uses one of about 15 daily wakes per vehicle and some battery, so only call it when the user asks for live data or an action. Control tools already wake the vehicle automatically.',
      inputSchema: {
        vin: z.string().trim().regex(VIN_PATTERN).describe(
          'Vehicle VIN from list_vehicles. Omit when the owner has exactly one vehicle.',
        ).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    (args) => run('wake_vehicle', options, () => wakeVehicle(client, args)),
  )

  for (const tool of COMMAND_TOOLS) {
    server.registerTool(
      tool.name,
      {
        description: `${tool.description} Wakes the vehicle first if it is asleep unless wake_if_asleep=false. Commands count toward a daily per-vehicle quota (about 50 in China). Report ok=false with its reason to the user.`,
        inputSchema: commandToolInputSchema(tool),
        annotations: mutating,
      },
      (args) =>
        run(tool.name, options, () =>
          runVehicleCommand(client, tool, args as Parameters<typeof runVehicleCommand>[2])
        ),
    )
  }
}

function registerTripTools(server: McpServer, client: FleetClient, options: ServerOptions, trips: TripContext) {
  const vin = z.string().trim().regex(VIN_PATTERN).describe(
    'Vehicle VIN from list_vehicles. Omit when the owner has exactly one vehicle.',
  ).optional()
  const limit = z.number().int().min(1).max(50).describe('How many records to return (default 10).').optional()

  server.registerTool(
    'enable_trip_recording',
    {
      description:
        'Turn on trip and charging recording for a vehicle: Tesla Fleet Telemetry makes the car stream speed, location, power and battery data to this server, which assembles drives and charging sessions. Needs the virtual key paired. Safe to call again to renew before it expires.',
      inputSchema: { vin },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    (args) => run('enable_trip_recording', options, () => enableTripRecording(client, trips, args)),
  )

  server.registerTool(
    'get_trip_recording_status',
    {
      description:
        'Check whether trip recording is on for a vehicle: virtual key pairing, whether the car accepted the streaming configuration, its expiry, and recent connection errors reported by Tesla.',
      inputSchema: { vin },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (args) => run('get_trip_recording_status', options, () => getTripRecordingStatus(client, trips, args)),
  )

  server.registerTool(
    'get_recent_trips',
    {
      description:
        "List the owner's recent drives, newest first: start and end time and coordinates, navigation destination, distance (km), duration, average and max speed, battery and range change, energy used, regenerated energy, consumption (Wh/km) and average temperatures. Use get_trip_detail for the route. start.name and end.name are place names (district + landmark + road) when available; always prefer them over raw coordinates when talking to the user.",
      inputSchema: { limit },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) => run('get_recent_trips', options, () => getRecentTrips(trips, args)),
  )

  server.registerTool(
    'get_trip_detail',
    {
      description: 'Read one drive with its route: up to 300 points with time, coordinates, speed (km/h) and power (kW).',
      inputSchema: { trip_id: z.string().min(1).describe('Trip id from get_recent_trips.') },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) => run('get_trip_detail', options, () => getTripDetail(trips, args)),
  )

  server.registerTool(
    'get_charging_sessions',
    {
      description:
        "List the owner's recent charging sessions, newest first: time, duration, location, AC or DC fast charging, battery change, energy added (kWh) and peak power.",
      inputSchema: { limit },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) => run('get_charging_sessions', options, () => getChargingSessions(trips, args)),
  )
}
