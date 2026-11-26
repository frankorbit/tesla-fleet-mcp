import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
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

/** 把可预期的失败转成结构化错误，供模型据此回复用户；不带上游原文。 */
function errorResult(error: unknown, loginUrl: string) {
  let code = 'remote_error'
  let hint: string | undefined
  if (error instanceof NotAuthorizedError || (error instanceof TeslaAuthError && error.code === 'login_required')) {
    code = 'auth_required'
    hint = `The Tesla authorization expired. Ask the owner to sign in again at ${loginUrl} and update the connector with the new personal key.`
  } else if (error instanceof TeslaApiError) {
    if (error.status === 401) code = 'auth_required'
    else if (error.status === 403) code = 'insufficient_scope'
    else if (error.status === 404) code = 'not_found'
    else if (error.status === 429) {
      code = 'rate_limited'
      hint = 'Tesla rate limit reached for this vehicle. Try again later.'
    }
  }
  return { ...jsonResult({ error: { code, ...(hint ? { hint } : {}) } }), isError: true }
}

async function run(tool: string, loginUrl: string, task: () => Promise<unknown>) {
  try {
    return jsonResult(await task())
  } catch (error) {
    console.error(`[tool] ${tool} failed: ${describeError(error)}`)
    return errorResult(error, loginUrl)
  }
}

/** 每个请求新建一个无状态 MCP server，只注册只读工具，任何工具都不唤醒或控制车辆。 */
export function createMcpServer(client: FleetClient, options: { loginUrl: string }): McpServer {
  const { loginUrl } = options
  const server = new McpServer({ name: 'tesla-fleet-mcp', version: '0.1.0' })

  server.registerTool(
    'list_vehicles',
    {
      description:
        "List the owner's Tesla vehicles with VIN, display name, connectivity state (online, asleep or offline) and whether each is in service. Does not wake any vehicle.",
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    () => run('list_vehicles', loginUrl, () => listVehicles(client)),
  )

  const vinInput = z.string().trim().regex(VIN_PATTERN).describe(
    'Vehicle VIN from list_vehicles. Omit when the owner has exactly one vehicle.',
  ).optional()
  const readOnly = { readOnlyHint: true, openWorldHint: true }

  server.registerTool(
    'get_vehicle_status',
    {
      description:
        "Read everything Tesla reports about a vehicle: battery, range (km), charging details, cabin climate and seat heaters, location, speed and gear, odometer (km), software version and pending update, tire pressures (bar), locks, doors, windows, trunks, sentry mode and vehicle configuration. The top level is a summary; `details` holds every field per section (snake_case, ranges in km, times in ISO). Never wakes the vehicle: if it is online the data is live, otherwise it is the last report, which may be hours old, so mention updatedAt. The last report may omit location, odometer and configuration. When source is 'unavailable', say the vehicle is asleep or offline with no recent data. Follow any `notes`. If the result has error 'vehicle_required', ask which vehicle and pass its VIN.",
      inputSchema: {
        vin: vinInput,
        freshness: z.enum(['auto', 'cached']).describe(
          "'auto' (default) reads live data when the vehicle is online, otherwise the last report. 'cached' always returns the last report.",
        ).optional(),
      },
      annotations: readOnly,
    },
    (args) => run('get_vehicle_status', loginUrl, () => getVehicleStatus(client, args, { loginUrl })),
  )

  server.registerTool(
    'get_release_notes',
    {
      description:
        "Read the vehicle's installed software version, any downloaded update waiting to install, and the release notes describing new features.",
      inputSchema: { vin: vinInput },
      annotations: readOnly,
    },
    (args) => run('get_release_notes', loginUrl, () => getReleaseNotes(client, args)),
  )

  server.registerTool(
    'get_recent_alerts',
    {
      description:
        'Read recent vehicle alerts and warnings (for example faults or service reminders) with their time and message.',
      inputSchema: { vin: vinInput },
      annotations: readOnly,
    },
    (args) => run('get_recent_alerts', loginUrl, () => getRecentAlerts(client, args)),
  )

  server.registerTool(
    'find_nearby_chargers',
    {
      description:
        'List Superchargers and destination chargers near the vehicle with distance (km) and available stalls. Only works while the vehicle is online; does not wake it.',
      inputSchema: { vin: vinInput },
      annotations: readOnly,
    },
    (args) => run('find_nearby_chargers', loginUrl, () => findNearbyChargers(client, args)),
  )

  server.registerTool(
    'get_account_info',
    {
      description:
        "Read the owner's Tesla account profile, vehicle orders with delivery status, and the additional drivers each vehicle is shared with.",
      annotations: readOnly,
    },
    () => run('get_account_info', loginUrl, () => getAccountInfo(client, { loginUrl })),
  )

  return server
}
