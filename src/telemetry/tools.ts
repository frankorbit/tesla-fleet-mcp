import { type FleetClient, TeslaApiError } from '../tesla/fleet-client.js'
import { resolveVin } from '../tools.js'
import { TELEMETRY_FIELDS } from './fields.js'
import type { AmapGeocoder } from '../geo/amap.js'
import { nameChargePlace, namePlaces, type TelemetrySettings } from './receiver.js'
import type { TelemetryStore } from './store.js'
import type { Drive } from './trips.js'

/** 推送配置有效期：特斯拉要求设置过期时间，到期前重新开通即可续期。 */
const CONFIG_TTL_DAYS = 360

export interface TripContext {
  store: TelemetryStore
  settings: TelemetrySettings
  userId: string
  virtualKeyUrl?: string | undefined
  /** 配置了高德 Key 时，给开通前记录的、或当时没查到地名的记录补地名。 */
  geocoder?: AmapGeocoder | undefined
}

/** 开通行程记录：确认虚拟钥匙已配对 → 经签名代理下发推送配置 → 记录 VIN 归属。 */
export async function enableTripRecording(client: FleetClient, ctx: TripContext, args: { vin?: string | undefined }) {
  const resolved = await resolveVin(client, args.vin)
  if (!resolved.ok) return resolved.result
  const { vin } = resolved
  if (!(await client.isKeyPaired(vin))) {
    return {
      vin,
      error: 'virtual_key_required',
      hint: `Trip recording needs this app's virtual key on the vehicle. The owner must open ${
        ctx.virtualKeyUrl ?? 'the virtual key pairing link'
      } on their phone next to the vehicle and approve it on the car screen with a key card.`,
    }
  }
  const expiresAt = Math.floor(Date.now() / 1000) + CONFIG_TTL_DAYS * 24 * 3600
  const response = await client.configureTelemetry(vin, {
    hostname: ctx.settings.hostname,
    port: ctx.settings.port,
    ca: ctx.settings.caPem,
    fields: Object.fromEntries(
      Object.entries(TELEMETRY_FIELDS).map(([field, interval]) => [field, { interval_seconds: interval }]),
    ),
    alert_types: ['service'],
    prefer_typed: true,
    exp: expiresAt,
  })
  const skipped = response['skipped_vehicles'] as Record<string, unknown[]> | undefined
  const skippedReasons = Object.entries(skipped ?? {})
    .filter(([, vins]) => Array.isArray(vins) && vins.includes(vin))
    .map(([reason]) => reason)
  if (skippedReasons.length) {
    return {
      vin,
      error: 'vehicle_skipped',
      reasons: skippedReasons,
      hint: 'Tesla refused to configure this vehicle (for example unsupported firmware or missing virtual key).',
    }
  }
  await ctx.store.enroll(vin, ctx.userId)
  return {
    vin,
    enabled: true,
    expiresAt: new Date(expiresAt * 1000).toISOString(),
    note: 'The vehicle starts streaming the next time it is awake; trips appear after the next drive ends in Park.',
  }
}

export async function getTripRecordingStatus(client: FleetClient, ctx: TripContext, args: { vin?: string | undefined }) {
  const resolved = await resolveVin(client, args.vin)
  if (!resolved.ok) return resolved.result
  const { vin } = resolved
  const [paired, config, errors, owner] = await Promise.all([
    client.isKeyPaired(vin),
    client.getTelemetryConfig(vin).catch((error: unknown): Record<string, unknown> => {
      if (error instanceof TeslaApiError && error.status === 404) return {}
      throw error
    }),
    client.getTelemetryErrors(vin).catch(() => []),
    ctx.store.ownerOf(vin),
  ])
  const vehicleConfig = config['config'] as { hostname?: unknown; exp?: unknown } | undefined
  return {
    vin,
    virtualKeyPaired: paired,
    recordingEnabled: owner === ctx.userId && vehicleConfig?.hostname === ctx.settings.hostname,
    configSynced: config['synced'] === true,
    ...(typeof vehicleConfig?.exp === 'number' ? { expiresAt: new Date(vehicleConfig.exp * 1000).toISOString() } : {}),
    // 车辆连接接收服务失败时，特斯拉会在这里给出原因（证书、网络等）。
    recentErrors: errors.slice(0, 5),
  }
}

/** 列表里不带轨迹点，避免撑爆上下文；详情另取。 */
function summarizeDrive({ route: _route, ...drive }: Drive) {
  return drive
}

async function named(ctx: TripContext, drive: Drive): Promise<Drive> {
  return ctx.geocoder ? namePlaces(drive, ctx.geocoder) : drive
}

export async function getRecentTrips(ctx: TripContext, args: { limit?: number | undefined }) {
  const drives = await ctx.store.recentDrives(ctx.userId, Math.min(args.limit ?? 10, 50))
  if (drives.length === 0) return { trips: [], hint: await emptyHint(ctx) }
  return { trips: (await Promise.all(drives.map((drive) => named(ctx, drive)))).map(summarizeDrive) }
}

export async function getTripDetail(ctx: TripContext, args: { trip_id: string }) {
  const drive = await ctx.store.findDrive(ctx.userId, args.trip_id)
  return drive ? named(ctx, drive) : { error: 'not_found', hint: 'Use get_recent_trips to find a trip id.' }
}

export async function getChargingSessions(ctx: TripContext, args: { limit?: number | undefined }) {
  const charges = await ctx.store.recentCharges(ctx.userId, Math.min(args.limit ?? 10, 50))
  if (charges.length === 0) return { sessions: [], hint: await emptyHint(ctx) }
  const geocoder = ctx.geocoder
  return { sessions: geocoder ? await Promise.all(charges.map((charge) => nameChargePlace(charge, geocoder))) : charges }
}

async function emptyHint(ctx: TripContext): Promise<string> {
  const vins = await ctx.store.vinsOf(ctx.userId)
  return vins.length
    ? 'Trip recording is on but nothing has been recorded yet; records appear after the next drive or charge finishes.'
    : 'Trip recording is not enabled. Call enable_trip_recording first (it needs the virtual key paired).'
}
