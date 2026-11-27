import { z } from 'zod'
import { type FleetClient, TeslaApiError } from './tesla/fleet-client.js'
import { resolveVin, vehicleLocation } from './tools.js'

/**
 * 控车指令目录：按功能分组成若干工具，每个工具用 action 选择具体指令。
 * 指令名与参数对齐特斯拉官方签名代理（teslamotors/vehicle-command v0.4.1 pkg/proxy/command.go）。
 *
 * 安全约定：
 * - 高风险动作（解锁、开箱、远程启动、清除数据、PIN 与限速管理等）必须带 confirm=true，
 *   否则只返回 confirmation_required，让模型先向用户确认。
 * - 车辆休眠时默认先唤醒再执行（用户明确要求操作时才会走到这里），可用 wake_if_asleep=false 关闭。
 */

const KM_PER_MILE = 1.609344
const WAKE_POLL_INTERVAL_MS = 3_000
// 唤醒等待 + 指令执行要落在 MCP 客户端常见的 60~90 秒超时内。
const WAKE_TIMEOUT_MS = 30_000

export class CommandInputError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CommandInputError'
  }
}

type Args = Record<string, unknown>

interface CommandContext {
  /** 车辆当前位置；HomeLink 与充电/预热计划需要。 */
  location(): Promise<{ lat: number; lon: number }>
}

interface ActionSpec {
  command: string
  high?: boolean
  body?: (args: Args, ctx: CommandContext) => Args | Promise<Args>
}

function requireValue<T>(value: T | undefined, name: string): T {
  if (value === undefined || value === null || value === '') throw new CommandInputError(`${name} is required.`)
  return value
}

function bool(args: Args, name: string): boolean {
  const value = args[name]
  if (typeof value !== 'boolean') throw new CommandInputError(`${name} (true or false) is required.`)
  return value
}

function number(args: Args, name: string): number {
  const value = args[name]
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new CommandInputError(`${name} (number) is required.`)
  return value
}

function text(args: Args, name: string): string {
  const value = args[name]
  if (typeof value !== 'string' || !value.trim()) throw new CommandInputError(`${name} is required.`)
  return value.trim()
}

/** "HH:MM" → 午夜后的分钟数。 */
export function minutesAfterMidnight(value: unknown, name: string): number {
  const match = typeof value === 'string' ? /^([01]?\d|2[0-3]):([0-5]\d)$/u.exec(value.trim()) : null
  if (!match) throw new CommandInputError(`${name} must be a time like "07:30".`)
  return Number(match[1]) * 60 + Number(match[2])
}

const kmhToMph = (kmh: number) => Math.round((kmh / KM_PER_MILE) * 10) / 10

const SEATS = [
  'front_left',
  'front_right',
  'rear_left',
  'rear_left_back',
  'rear_center',
  'rear_right',
  'rear_right_back',
  'third_row_left',
  'third_row_right',
] as const
/** 座椅通风与自动座椅空调只支持前排，协议里前左=1、前右=2。 */
const FRONT_SEAT_CODES: Record<string, number> = { front_left: 1, front_right: 2 }
const CLIMATE_KEEPER_MODES = { off: 0, keep: 1, dog: 2, camp: 3 } as const
const OVERHEAT_TEMPS = { low: 1, medium: 2, high: 3 } as const
const PARENTAL_SETTINGS = {
  speed_limit: 'SpeedLimit',
  acceleration: 'Acceleration',
  safety_features: 'SafetyFeatures',
  curfew: 'Curfew',
  browser_blocked: 'BrowserBlocked',
  theater_blocked: 'TheaterBlocked',
  arcade_blocked: 'ArcadeBlocked',
} as const
const DAYS = ['sun', 'mon', 'tues', 'wed', 'thurs', 'fri', 'sat'] as const

function seatIndex(args: Args): number {
  const seat = text(args, 'seat')
  const index = SEATS.indexOf(seat as (typeof SEATS)[number])
  if (index < 0) throw new CommandInputError(`seat must be one of ${SEATS.join(', ')}.`)
  return index
}

function frontSeat(args: Args): number {
  const code = FRONT_SEAT_CODES[text(args, 'seat')]
  if (code === undefined) throw new CommandInputError('seat must be front_left or front_right for this action.')
  return code
}

function level0to3(args: Args): number {
  const level = number(args, 'level')
  if (!Number.isInteger(level) || level < 0 || level > 3) throw new CommandInputError('level must be 0 (off) to 3 (high).')
  return level
}

function days(args: Args): string {
  const value = args['days']
  if (!Array.isArray(value) || value.length === 0) {
    throw new CommandInputError(`days must list at least one of ${DAYS.join(', ')}.`)
  }
  for (const day of value) {
    if (!DAYS.includes(day as (typeof DAYS)[number])) throw new CommandInputError(`Unknown day: ${String(day)}.`)
  }
  return value.join(',')
}

function optionalId(args: Args): Args {
  return typeof args['schedule_id'] === 'number' ? { id: args['schedule_id'] } : {}
}

function pin(args: Args): string {
  const value = text(args, 'pin')
  if (!/^\d{4}$/u.test(value)) throw new CommandInputError('pin must be 4 digits.')
  return value
}

/** 每个工具：名字、说明、动作表，以及动作需要的额外参数（全部可选，由动作自行校验）。 */
interface ToolSpec {
  name: string
  description: string
  actions: Record<string, ActionSpec>
  params: z.ZodRawShape
}

const onParam = { on: z.boolean().describe('true to turn on, false to turn off.').optional() }

export const COMMAND_TOOLS: ToolSpec[] = [
  {
    name: 'vehicle_access',
    description:
      'Lock or unlock the vehicle, open the frunk, open or close the rear trunk, vent or close the windows, enable keyless driving (remote_start), operate the Cybertruck tonneau, or trigger HomeLink (garage door). unlock, open_frunk, toggle_trunk, vent_windows, remote_start, open_tonneau and trigger_homelink need confirm=true after the user explicitly agrees.',
    actions: {
      lock: { command: 'door_lock' },
      unlock: { command: 'door_unlock', high: true },
      open_frunk: { command: 'actuate_trunk', high: true, body: () => ({ which_trunk: 'front' }) },
      toggle_trunk: { command: 'actuate_trunk', high: true, body: () => ({ which_trunk: 'rear' }) },
      vent_windows: { command: 'window_control', high: true, body: () => ({ command: 'vent' }) },
      close_windows: { command: 'window_control', body: () => ({ command: 'close' }) },
      remote_start: { command: 'remote_start_drive', high: true },
      open_tonneau: { command: 'open_tonneau', high: true },
      close_tonneau: { command: 'close_tonneau' },
      stop_tonneau: { command: 'stop_tonneau' },
      trigger_homelink: { command: 'trigger_homelink', high: true, body: async (_args, ctx) => ctx.location() },
    },
    params: {},
  },
  {
    name: 'vehicle_alert',
    description: 'Honk the horn or flash the lights, for example to find the vehicle in a parking lot.',
    actions: {
      honk: { command: 'honk_horn' },
      flash_lights: { command: 'flash_lights' },
    },
    params: {},
  },
  {
    name: 'vehicle_climate',
    description:
      'Control cabin climate: start or stop climate, set temperatures (°C), max defrost, seat heaters (level 0-3), front seat coolers (level 0-3), front auto seat climate, steering wheel heater, climate keeper (off, keep, dog, camp), cabin overheat protection and its temperature, and bioweapon defense mode.',
    actions: {
      start: { command: 'auto_conditioning_start' },
      stop: { command: 'auto_conditioning_stop' },
      set_temps: {
        command: 'set_temps',
        body: (args) => {
          const driver = number(args, 'driver_temp_c')
          const passenger = typeof args['passenger_temp_c'] === 'number' ? args['passenger_temp_c'] : driver
          return { driver_temp: driver, passenger_temp: passenger }
        },
      },
      max_defrost: { command: 'set_preconditioning_max', body: (args) => ({ on: bool(args, 'on'), manual_override: false }) },
      seat_heater: {
        command: 'remote_seat_heater_request',
        body: (args) => ({ seat_position: seatIndex(args), level: level0to3(args) }),
      },
      seat_cooler: {
        command: 'remote_seat_cooler_request',
        // 协议里通风档位 1-4 对应关闭到高档。
        body: (args) => ({ seat_position: frontSeat(args), seat_cooler_level: level0to3(args) + 1 }),
      },
      auto_seat_climate: {
        command: 'remote_auto_seat_climate_request',
        body: (args) => ({ auto_seat_position: frontSeat(args), auto_climate_on: bool(args, 'on') }),
      },
      steering_wheel_heater: { command: 'remote_steering_wheel_heater_request', body: (args) => ({ on: bool(args, 'on') }) },
      climate_keeper: {
        command: 'set_climate_keeper_mode',
        body: (args) => {
          const mode = CLIMATE_KEEPER_MODES[text(args, 'mode') as keyof typeof CLIMATE_KEEPER_MODES]
          if (mode === undefined) throw new CommandInputError('mode must be off, keep, dog or camp.')
          return { climate_keeper_mode: mode, manual_override: false }
        },
      },
      cabin_overheat_protection: {
        command: 'set_cabin_overheat_protection',
        body: (args) => ({ on: bool(args, 'on'), fan_only: args['fan_only'] === true }),
      },
      cabin_overheat_temp: {
        command: 'set_cop_temp',
        body: (args) => {
          const level = OVERHEAT_TEMPS[text(args, 'overheat_temp') as keyof typeof OVERHEAT_TEMPS]
          if (level === undefined) throw new CommandInputError('overheat_temp must be low, medium or high.')
          return { cop_temp: level }
        },
      },
      bioweapon_mode: { command: 'set_bioweapon_mode', body: (args) => ({ on: bool(args, 'on'), manual_override: false }) },
    },
    params: {
      ...onParam,
      driver_temp_c: z.number().min(15).max(28).describe('Driver temperature in °C (set_temps).').optional(),
      passenger_temp_c: z.number().min(15).max(28).describe('Passenger temperature in °C; defaults to driver.').optional(),
      seat: z.enum(SEATS).describe('Seat for seat_heater, seat_cooler or auto_seat_climate.').optional(),
      level: z.number().int().min(0).max(3).describe('0 off, 1 low, 2 medium, 3 high.').optional(),
      mode: z.enum(['off', 'keep', 'dog', 'camp']).describe('Climate keeper mode.').optional(),
      fan_only: z.boolean().describe('Cabin overheat protection with fan only (no A/C).').optional(),
      overheat_temp: z.enum(['low', 'medium', 'high']).describe('Cabin overheat protection threshold.').optional(),
    },
  },
  {
    name: 'vehicle_charging',
    description:
      'Control charging: start or stop charging, set the charge limit (%), standard or max range limit, charging current (A), open or close the charge port, scheduled charging, scheduled departure with preconditioning and off-peak charging, and add or remove charge and precondition schedules (at the current vehicle location). Charging commands have a small daily quota (5 per vehicle in China), so do not retry repeatedly.',
    actions: {
      start: { command: 'charge_start' },
      stop: { command: 'charge_stop' },
      set_limit: {
        command: 'set_charge_limit',
        body: (args) => {
          const percent = number(args, 'percent')
          if (percent < 50 || percent > 100) throw new CommandInputError('percent must be between 50 and 100.')
          return { percent }
        },
      },
      standard_range: { command: 'charge_standard' },
      max_range: { command: 'charge_max_range' },
      set_amps: { command: 'set_charging_amps', body: (args) => ({ charging_amps: number(args, 'amps') }) },
      open_port: { command: 'charge_port_door_open' },
      close_port: { command: 'charge_port_door_close' },
      scheduled_charging: {
        command: 'set_scheduled_charging',
        body: (args) => {
          const enable = bool(args, 'enable')
          return enable ? { enable, time: minutesAfterMidnight(args['time'], 'time') } : { enable }
        },
      },
      scheduled_departure: {
        command: 'set_scheduled_departure',
        body: (args) => {
          const enable = bool(args, 'enable')
          if (!enable) return { enable }
          return {
            enable,
            departure_time: minutesAfterMidnight(args['time'], 'time'),
            preconditioning_enabled: args['preconditioning'] === true,
            preconditioning_weekdays_only: args['weekdays_only'] === true && args['preconditioning'] === true,
            off_peak_charging_enabled: args['off_peak_end_time'] !== undefined,
            off_peak_charging_weekdays_only: args['weekdays_only'] === true && args['off_peak_end_time'] !== undefined,
            ...(args['off_peak_end_time'] === undefined
              ? {}
              : { end_off_peak_time: minutesAfterMidnight(args['off_peak_end_time'], 'off_peak_end_time') }),
          }
        },
      },
      add_charge_schedule: {
        command: 'add_charge_schedule',
        body: async (args, ctx) => {
          const { lat, lon } = await ctx.location()
          const start = args['start_time'] === undefined ? undefined : minutesAfterMidnight(args['start_time'], 'start_time')
          const end = args['end_time'] === undefined ? undefined : minutesAfterMidnight(args['end_time'], 'end_time')
          if (start === undefined && end === undefined) throw new CommandInputError('start_time or end_time is required.')
          return {
            lat,
            lon,
            days_of_week: days(args),
            start_enabled: start !== undefined,
            end_enabled: end !== undefined,
            ...(start === undefined ? {} : { start_time: start }),
            ...(end === undefined ? {} : { end_time: end }),
            enabled: true,
            one_time: args['one_time'] === true,
            ...optionalId(args),
          }
        },
      },
      remove_charge_schedule: {
        command: 'remove_charge_schedule',
        body: (args) => ({ id: requireValue(args['schedule_id'], 'schedule_id') }),
      },
      add_precondition_schedule: {
        command: 'add_precondition_schedule',
        body: async (args, ctx) => {
          const { lat, lon } = await ctx.location()
          return {
            lat,
            lon,
            precondition_time: minutesAfterMidnight(args['time'], 'time'),
            days_of_week: days(args),
            enabled: true,
            one_time: args['one_time'] === true,
            ...optionalId(args),
          }
        },
      },
      remove_precondition_schedule: {
        command: 'remove_precondition_schedule',
        body: (args) => ({ id: requireValue(args['schedule_id'], 'schedule_id') }),
      },
    },
    params: {
      percent: z.number().int().min(50).max(100).describe('Charge limit percent (set_limit).').optional(),
      amps: z.number().int().min(1).max(48).describe('Charging current in amps (set_amps).').optional(),
      enable: z.boolean().describe('Enable or disable (scheduled_charging, scheduled_departure).').optional(),
      time: z.string().describe('Local time "HH:MM" (scheduled charging start, departure or precondition time).').optional(),
      preconditioning: z.boolean().describe('Precondition the cabin and battery before departure.').optional(),
      off_peak_end_time: z.string().describe('"HH:MM" when off-peak rates end; enables off-peak charging.').optional(),
      weekdays_only: z.boolean().describe('Apply departure settings on weekdays only.').optional(),
      start_time: z.string().describe('"HH:MM" charge schedule start.').optional(),
      end_time: z.string().describe('"HH:MM" charge schedule end.').optional(),
      days: z.array(z.enum(DAYS)).describe('Days for a charge or precondition schedule.').optional(),
      one_time: z.boolean().describe('Schedule runs once instead of repeating.').optional(),
      schedule_id: z.number().int().describe('Schedule id to update or remove.').optional(),
    },
  },
  {
    name: 'vehicle_security',
    description:
      'Security and driver controls: sentry mode, valet mode, guest mode, PIN to drive, speed limit mode, parental controls, PIN resets, and erasing user data from the vehicle. Everything except sentry_mode and guest_mode needs confirm=true after the user explicitly agrees; erase_user_data permanently removes driver profiles and personal data from the car.',
    actions: {
      sentry_mode: { command: 'set_sentry_mode', body: (args) => ({ on: bool(args, 'on') }) },
      guest_mode: { command: 'guest_mode', body: (args) => ({ enable: bool(args, 'on') }) },
      valet_mode: {
        command: 'set_valet_mode',
        high: true,
        body: (args) => ({ on: bool(args, 'on'), ...(args['pin'] === undefined ? {} : { password: pin(args) }) }),
      },
      reset_valet_pin: { command: 'reset_valet_pin', high: true },
      pin_to_drive: {
        command: 'set_pin_to_drive',
        high: true,
        body: (args) => ({ on: bool(args, 'on'), ...(args['pin'] === undefined ? {} : { password: pin(args) }) }),
      },
      reset_pin_to_drive_pin: { command: 'reset_pin_to_drive_pin', high: true },
      clear_pin_to_drive_admin: { command: 'clear_pin_to_drive_admin', high: true },
      speed_limit_activate: { command: 'speed_limit_activate', high: true, body: (args) => ({ pin: pin(args) }) },
      speed_limit_deactivate: { command: 'speed_limit_deactivate', high: true, body: (args) => ({ pin: pin(args) }) },
      speed_limit_set: {
        command: 'speed_limit_set_limit',
        high: true,
        body: (args) => ({ limit_mph: kmhToMph(number(args, 'limit_kmh')) }),
      },
      speed_limit_clear_pin: { command: 'speed_limit_clear_pin', high: true, body: (args) => ({ pin: pin(args) }) },
      speed_limit_clear_pin_admin: { command: 'speed_limit_clear_pin_admin', high: true },
      parental_controls_activate: { command: 'parental_controls_activate', high: true, body: (args) => ({ pin: pin(args) }) },
      parental_controls_deactivate: {
        command: 'parental_controls_deactivate',
        high: true,
        body: (args) => ({ pin: pin(args) }),
      },
      parental_controls_setting: {
        command: 'parental_controls_enable_setting',
        high: true,
        body: (args) => {
          const setting = PARENTAL_SETTINGS[text(args, 'setting') as keyof typeof PARENTAL_SETTINGS]
          if (!setting) throw new CommandInputError(`setting must be one of ${Object.keys(PARENTAL_SETTINGS).join(', ')}.`)
          return { setting, enable: bool(args, 'on') }
        },
      },
      parental_controls_speed_limit: {
        command: 'parental_controls_set_speed_limit',
        high: true,
        body: (args) => ({ limit_mph: kmhToMph(number(args, 'limit_kmh')) }),
      },
      parental_controls_clear_pin_admin: { command: 'parental_controls_clear_pin_admin', high: true },
      erase_user_data: { command: 'erase_user_data', high: true },
    },
    params: {
      ...onParam,
      pin: z.string().regex(/^\d{4}$/u).describe('4-digit PIN for valet, PIN to drive, speed limit or parental controls.')
        .optional(),
      limit_kmh: z.number().min(80).max(200).describe('Speed limit in km/h.').optional(),
      setting: z.enum(Object.keys(PARENTAL_SETTINGS) as [string, ...string[]]).describe('Parental control setting.')
        .optional(),
    },
  },
  {
    name: 'vehicle_media',
    description: 'Control media playback in the vehicle: play or pause, next or previous track or favorite, and volume.',
    actions: {
      toggle_playback: { command: 'media_toggle_playback' },
      next_track: { command: 'media_next_track' },
      previous_track: { command: 'media_prev_track' },
      next_favorite: { command: 'media_next_fav' },
      previous_favorite: { command: 'media_prev_fav' },
      volume_up: { command: 'media_volume_up' },
      volume_down: { command: 'media_volume_down' },
      set_volume: {
        command: 'adjust_volume',
        body: (args) => {
          const volume = number(args, 'volume')
          if (volume < 0 || volume > 11) throw new CommandInputError('volume must be between 0 and 11.')
          return { volume }
        },
      },
    },
    params: { volume: z.number().min(0).max(11).describe('Volume 0-11 (set_volume).').optional() },
  },
  {
    name: 'vehicle_software',
    description: 'Schedule installation of a downloaded software update after a delay, or cancel a scheduled update.',
    actions: {
      schedule_update: {
        command: 'schedule_software_update',
        body: (args) => ({ offset_sec: Math.round((typeof args['delay_minutes'] === 'number' ? args['delay_minutes'] : 0) * 60) }),
      },
      cancel_update: { command: 'cancel_software_update' },
    },
    params: {
      delay_minutes: z.number().min(0).max(1440).describe('Minutes from now to start installing (default 0).').optional(),
    },
  },
  {
    name: 'vehicle_settings',
    description: 'Rename the vehicle, toggle low power mode, or keep accessory power on after leaving the car.',
    actions: {
      rename: { command: 'set_vehicle_name', body: (args) => ({ vehicle_name: text(args, 'name') }) },
      low_power_mode: { command: 'set_low_power_mode', body: (args) => ({ enable: bool(args, 'on') }) },
      keep_accessory_power: { command: 'keep_accessory_power_mode', body: (args) => ({ enable: bool(args, 'on') }) },
    },
    params: {
      ...onParam,
      name: z.string().min(1).max(40).describe('New vehicle name (rename).').optional(),
    },
  },
  {
    name: 'vehicle_navigate',
    description: 'Send a destination (address or place name) to the vehicle navigation.',
    actions: {
      send_destination: {
        command: 'navigation_request',
        body: (args) => ({
          type: 'share_ext_content_raw',
          locale: 'zh-CN',
          timestamp_ms: String(Date.now()),
          value: { 'android.intent.extra.TEXT': text(args, 'destination') },
        }),
      },
    },
    params: { destination: z.string().min(1).max(200).describe('Address or place name.').optional() },
  },
]

export function commandToolInputSchema(tool: ToolSpec): z.ZodRawShape {
  return {
    vin: z.string().trim().regex(/^[A-HJ-NPR-Z0-9]{17}$/u).describe(
      'Vehicle VIN from list_vehicles. Omit when the owner has exactly one vehicle.',
    ).optional(),
    action: z.enum(Object.keys(tool.actions) as [string, ...string[]]),
    confirm: z.boolean().describe('Set true only after the user explicitly confirmed a high-risk action.').optional(),
    wake_if_asleep: z.boolean().describe('Wake the vehicle first if it is asleep (default true).').optional(),
    ...tool.params,
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** 确保车辆在线：休眠时唤醒并轮询，最多等 30 秒。 */
export async function ensureOnline(
  client: FleetClient,
  vin: string,
  options: { wake: boolean; pollMs?: number; timeoutMs?: number },
): Promise<{ online: boolean; woke: boolean }> {
  const current = await client.getVehicle(vin)
  if (current.state === 'online') return { online: true, woke: false }
  if (!options.wake) return { online: false, woke: false }
  await client.wakeUp(vin)
  const deadline = Date.now() + (options.timeoutMs ?? WAKE_TIMEOUT_MS)
  while (Date.now() < deadline) {
    await sleep(options.pollMs ?? WAKE_POLL_INTERVAL_MS)
    if ((await client.getVehicle(vin)).state === 'online') return { online: true, woke: true }
  }
  return { online: false, woke: true }
}

export async function wakeVehicle(
  client: FleetClient,
  args: { vin?: string | undefined },
  timing: { pollMs?: number; timeoutMs?: number } = {},
) {
  const resolved = await resolveVin(client, args.vin)
  if (!resolved.ok) return resolved.result
  const status = await ensureOnline(client, resolved.vin, { wake: true, ...timing })
  return status.online
    ? { vin: resolved.vin, state: 'online', woke: status.woke }
    : { vin: resolved.vin, error: 'wake_timeout', hint: 'The vehicle did not come online within 30 seconds. It may be in a no-signal area; try again later.' }
}

export async function runVehicleCommand(
  client: FleetClient,
  tool: ToolSpec,
  args: Args & { vin?: string | undefined; action: string; confirm?: boolean | undefined; wake_if_asleep?: boolean | undefined },
  timing: { pollMs?: number; timeoutMs?: number } = {},
) {
  const spec = tool.actions[args.action]
  if (!spec) return { error: 'invalid_arguments', hint: `Unknown action ${args.action}.` }
  if (spec.high && args.confirm !== true) {
    return {
      error: 'confirmation_required',
      action: args.action,
      hint: 'This is a high-risk action. Describe exactly what will happen, ask the user to confirm, then call again with confirm=true.',
    }
  }
  const resolved = await resolveVin(client, args.vin)
  if (!resolved.ok) return resolved.result
  const { vin } = resolved

  const status = await ensureOnline(client, vin, { wake: args.wake_if_asleep !== false, ...timing })
  if (!status.online) {
    return status.woke
      ? { vin, action: args.action, error: 'wake_timeout', hint: 'The vehicle did not come online within 30 seconds.' }
      : { vin, action: args.action, error: 'vehicle_asleep', hint: 'The vehicle is asleep. Call again with wake_if_asleep=true to wake it first.' }
  }

  const ctx: CommandContext = {
    location: async () => {
      const position = vehicleLocation(await client.getLiveVehicleData(vin, { includeLocation: true }))
      const lat = position?.latitude
      const lon = position?.longitude
      if (lat === undefined || lon === undefined) {
        throw new CommandInputError('The vehicle location is unavailable, which this action needs.')
      }
      return { lat, lon }
    },
  }
  let body: Args
  try {
    body = spec.body ? await spec.body(args, ctx) : {}
  } catch (error) {
    if (error instanceof CommandInputError) return { vin, action: args.action, error: 'invalid_arguments', hint: error.message }
    throw error
  }

  const result = await client.sendCommand(vin, spec.command, body)
  return {
    vin,
    action: args.action,
    ok: result.result,
    ...(result.reason ? { reason: result.reason } : {}),
    ...(status.woke ? { woke: true } : {}),
  }
}

/** 签名代理/车辆拒绝时的原因里出现钥匙相关字样，提示车主配对虚拟钥匙。 */
export function isVirtualKeyError(error: unknown): boolean {
  return error instanceof TeslaApiError && /key|pair|whitelist|unknown.*signer/iu.test(error.reason ?? '')
}
