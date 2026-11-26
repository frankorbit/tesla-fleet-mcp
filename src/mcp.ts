import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { TeslaApiError, type FleetClient } from './tesla/fleet-client.js'
import { TeslaAuthError } from './tesla/oauth.js'
import { NotAuthorizedError } from './tesla/session.js'
import { getVehicleStatus, listVehicles } from './tools.js'

const VIN_PATTERN = /^[A-HJ-NPR-Z0-9]{17}$/u

function jsonResult(data: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(data) }] }
}

/** 把可预期的失败转成结构化错误，供模型据此回复用户；不带上游原文。 */
function errorResult(error: unknown) {
  let code = 'remote_error'
  let hint: string | undefined
  if (error instanceof NotAuthorizedError || (error instanceof TeslaAuthError && error.code === 'login_required')) {
    code = 'auth_required'
    hint = 'The Tesla account is not connected or the authorization expired. Ask the owner to sign in again.'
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

async function run(task: () => Promise<unknown>) {
  try {
    return jsonResult(await task())
  } catch (error) {
    return errorResult(error)
  }
}

/** 每个请求新建一个无状态 MCP server，只注册只读工具。 */
export function createMcpServer(client: FleetClient): McpServer {
  const server = new McpServer({ name: 'tesla-fleet-mcp', version: '0.1.0' })

  server.registerTool(
    'list_vehicles',
    {
      description:
        "List the owner's Tesla vehicles with VIN, display name and connectivity state (online, asleep or offline). Does not wake any vehicle.",
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    () => run(() => listVehicles(client)),
  )

  server.registerTool(
    'get_vehicle_status',
    {
      description:
        "Read a Tesla vehicle's battery, range (km), charging, cabin climate, lock, door, window and trunk status. Never wakes the vehicle: by default it returns the last data the vehicle reported, which may be hours old, so tell the user each block's updatedAt. Use freshness='live' only when the user asks for current data; it reads live data only if the vehicle is already online. When source is 'unavailable', say no recent data exists because the vehicle is asleep or offline. If the result has error 'vehicle_required', ask which vehicle and pass its VIN.",
      inputSchema: {
        vin: z.string().trim().regex(VIN_PATTERN).describe(
          'Vehicle VIN from list_vehicles. Omit when the owner has exactly one vehicle.',
        ).optional(),
        freshness: z.enum(['cached', 'live']).describe(
          "'cached' (default) returns the last reported data; 'live' reads current data when the vehicle is online.",
        ).optional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (args) => run(() => getVehicleStatus(client, args)),
  )

  return server
}
