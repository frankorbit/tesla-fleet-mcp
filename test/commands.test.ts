import { describe, expect, it, vi } from 'vitest'
import { COMMAND_TOOLS, minutesAfterMidnight, runVehicleCommand, wakeVehicle } from '../src/commands.js'
import { FleetClient } from '../src/tesla/fleet-client.js'
import { TeslaSession } from '../src/tesla/session.js'
import { json, MemoryTokenStore, testConfig, validToken } from './helpers.js'

const BASE = 'https://fleet-api.prd.cn.vn.cloud.tesla.cn'
const PROXY = 'https://127.0.0.1:4443'
const VIN = 'LRW3E7FA0NC000001'
const timing = { pollMs: 1, timeoutMs: 50 }

const tool = (name: string) => {
  const found = COMMAND_TOOLS.find((item) => item.name === name)
  if (!found) throw new Error(`missing tool ${name}`)
  return found
}

interface Call {
  method: string
  url: URL
  body: unknown
  auth: string | null
}

/** 假的 Fleet API + 签名代理：记录每次请求，车辆状态可按调用次数变化。 */
function fakeTesla(options: {
  states?: string[]
  commandResponse?: Response
  liveData?: unknown
} = {}) {
  const calls: Call[] = []
  const states = [...(options.states ?? ['online'])]
  const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
    calls.push({ method: init?.method ?? 'GET', url, body, auth: new Headers(init?.headers).get('authorization') })
    const path = url.pathname.replace(/^\/api\/1\//u, '')
    if (path === `vehicles/${VIN}`) {
      const state = states.length > 1 ? states.shift() : states[0]
      return json(200, { response: { vin: VIN, state } })
    }
    if (path === `vehicles/${VIN}/wake_up`) return json(200, { response: { vin: VIN, state: 'asleep' } })
    if (path === `vehicles/${VIN}/vehicle_data`) {
      return json(200, { response: options.liveData ?? { location_data: { latitude: 31.2, longitude: 121.5 } } })
    }
    if (path.startsWith(`vehicles/${VIN}/command/`)) {
      return options.commandResponse?.clone() ?? json(200, { response: { result: true, reason: '' } })
    }
    throw new Error(`unexpected request ${url}`)
  })
  const session = new TeslaSession(testConfig(), new MemoryTokenStore(validToken()), fetcher)
  return { client: new FleetClient(BASE, session, fetcher, PROXY), calls }
}

const commandCalls = (calls: Call[]) => calls.filter((call) => call.url.pathname.includes('/command/'))

describe('vehicle commands', () => {
  it('sends a signed command through the local proxy with the owner token', async () => {
    const { client, calls } = fakeTesla()
    const result = await runVehicleCommand(client, tool('vehicle_alert'), { vin: VIN, action: 'honk' }, timing)

    expect(result).toEqual({ vin: VIN, action: 'honk', ok: true })
    const [call] = commandCalls(calls)
    expect(call?.method).toBe('POST')
    expect(`${call?.url.origin}${call?.url.pathname}`).toBe(`${PROXY}/api/1/vehicles/${VIN}/command/honk_horn`)
    expect(call?.auth).toBe('Bearer access-1')
    expect(call?.body).toEqual({})
  })

  it('refuses high-risk actions without confirm and never contacts the car', async () => {
    const { client, calls } = fakeTesla()
    const result = await runVehicleCommand(client, tool('vehicle_access'), { vin: VIN, action: 'unlock' }, timing)
    expect(result).toMatchObject({ error: 'confirmation_required', action: 'unlock' })
    expect(calls).toEqual([])

    const confirmed = await runVehicleCommand(
      client,
      tool('vehicle_access'),
      { vin: VIN, action: 'unlock', confirm: true },
      timing,
    )
    expect(confirmed).toMatchObject({ ok: true })
    expect(commandCalls(calls)[0]?.url.pathname).toMatch(/command\/door_unlock$/u)
  })

  it('wakes a sleeping vehicle before sending the command', async () => {
    const { client, calls } = fakeTesla({ states: ['asleep', 'asleep', 'online'] })
    const result = await runVehicleCommand(client, tool('vehicle_climate'), { vin: VIN, action: 'start' }, timing)
    expect(result).toEqual({ vin: VIN, action: 'start', ok: true, woke: true })
    expect(calls.some((call) => call.url.pathname.endsWith('/wake_up') && call.method === 'POST')).toBe(true)
  })

  it('does not wake the vehicle when wake_if_asleep is false', async () => {
    const { client, calls } = fakeTesla({ states: ['asleep'] })
    const result = await runVehicleCommand(
      client,
      tool('vehicle_alert'),
      { vin: VIN, action: 'flash_lights', wake_if_asleep: false },
      timing,
    )
    expect(result).toMatchObject({ error: 'vehicle_asleep' })
    expect(calls.some((call) => call.url.pathname.endsWith('/wake_up'))).toBe(false)
  })

  it('reports a wake timeout when the vehicle never comes online', async () => {
    const { client } = fakeTesla({ states: ['offline'] })
    expect(await wakeVehicle(client, { vin: VIN }, timing)).toMatchObject({ error: 'wake_timeout' })
  })

  it('passes through a vehicle-side refusal as ok=false with its reason', async () => {
    const { client } = fakeTesla({ commandResponse: json(200, { response: { result: false, reason: 'is_charging' } }) })
    const result = await runVehicleCommand(client, tool('vehicle_charging'), { vin: VIN, action: 'start' }, timing)
    expect(result).toEqual({ vin: VIN, action: 'start', ok: false, reason: 'is_charging' })
  })

  it('maps friendly parameters to the proxy request bodies', async () => {
    const cases: Array<[string, Record<string, unknown>, string, unknown]> = [
      ['vehicle_climate', { action: 'set_temps', driver_temp_c: 22 }, 'set_temps', { driver_temp: 22, passenger_temp: 22 }],
      [
        'vehicle_climate',
        { action: 'seat_cooler', seat: 'front_right', level: 2 },
        'remote_seat_cooler_request',
        { seat_position: 2, seat_cooler_level: 3 },
      ],
      [
        'vehicle_climate',
        { action: 'seat_heater', seat: 'rear_left', level: 3 },
        'remote_seat_heater_request',
        { seat_position: 2, level: 3 },
      ],
      [
        'vehicle_climate',
        { action: 'climate_keeper', mode: 'dog' },
        'set_climate_keeper_mode',
        { climate_keeper_mode: 2, manual_override: false },
      ],
      ['vehicle_charging', { action: 'set_limit', percent: 80 }, 'set_charge_limit', { percent: 80 }],
      [
        'vehicle_charging',
        { action: 'scheduled_charging', enable: true, time: '23:30' },
        'set_scheduled_charging',
        { enable: true, time: 1410 },
      ],
      ['vehicle_access', { action: 'open_frunk', confirm: true }, 'actuate_trunk', { which_trunk: 'front' }],
      ['vehicle_security', { action: 'speed_limit_set', limit_kmh: 120, confirm: true }, 'speed_limit_set_limit', {
        limit_mph: 74.6,
      }],
      ['vehicle_security', { action: 'sentry_mode', on: true }, 'set_sentry_mode', { on: true }],
      ['vehicle_software', { action: 'schedule_update', delay_minutes: 30 }, 'schedule_software_update', {
        offset_sec: 1800,
      }],
    ]
    for (const [toolName, args, command, body] of cases) {
      const { client, calls } = fakeTesla()
      await runVehicleCommand(client, tool(toolName), { vin: VIN, ...args } as never, timing)
      const call = commandCalls(calls)[0]
      expect(call?.url.pathname).toBe(`/api/1/vehicles/${VIN}/command/${command}`)
      expect(call?.body).toEqual(body)
    }
  })

  it('uses the current vehicle location for HomeLink and schedules', async () => {
    const { client, calls } = fakeTesla()
    await runVehicleCommand(
      client,
      tool('vehicle_access'),
      { vin: VIN, action: 'trigger_homelink', confirm: true },
      timing,
    )
    expect(commandCalls(calls)[0]?.body).toEqual({ lat: 31.2, lon: 121.5 })

    const second = fakeTesla()
    await runVehicleCommand(
      second.client,
      tool('vehicle_charging'),
      { vin: VIN, action: 'add_charge_schedule', days: ['mon', 'fri'], start_time: '01:00' },
      timing,
    )
    expect(commandCalls(second.calls)[0]?.body).toEqual({
      lat: 31.2,
      lon: 121.5,
      days_of_week: 'mon,fri',
      start_enabled: true,
      end_enabled: false,
      start_time: 60,
      enabled: true,
      one_time: false,
    })
  })

  it('rejects missing or invalid parameters before sending anything', async () => {
    const { client, calls } = fakeTesla()
    const result = await runVehicleCommand(client, tool('vehicle_charging'), { vin: VIN, action: 'set_limit' }, timing)
    expect(result).toMatchObject({ error: 'invalid_arguments', hint: 'percent (number) is required.' })
    expect(commandCalls(calls)).toEqual([])
    expect(() => minutesAfterMidnight('25:00', 'time')).toThrow()
  })

  it('covers every command the official proxy supports except fleet-only and unimplemented ones', () => {
    const covered = new Set(COMMAND_TOOLS.flatMap((item) => Object.values(item.actions).map((action) => action.command)))
    const supported = [
      'adjust_volume', 'media_next_fav', 'media_prev_fav', 'media_next_track', 'media_prev_track',
      'media_volume_down', 'media_volume_up', 'media_toggle_playback', 'auto_conditioning_start',
      'auto_conditioning_stop', 'charge_max_range', 'remote_seat_cooler_request', 'remote_seat_heater_request',
      'remote_auto_seat_climate_request', 'remote_steering_wheel_heater_request', 'set_bioweapon_mode',
      'set_cabin_overheat_protection', 'set_climate_keeper_mode', 'set_cop_temp', 'set_preconditioning_max',
      'set_temps', 'actuate_trunk', 'charge_port_door_open', 'charge_port_door_close', 'flash_lights', 'honk_horn',
      'remote_start_drive', 'open_tonneau', 'close_tonneau', 'stop_tonneau', 'set_low_power_mode',
      'keep_accessory_power_mode', 'charge_standard', 'charge_start', 'charge_stop', 'set_charging_amps',
      'set_scheduled_charging', 'set_charge_limit', 'set_scheduled_departure', 'add_charge_schedule',
      'add_precondition_schedule', 'remove_charge_schedule', 'remove_precondition_schedule', 'set_pin_to_drive',
      'clear_pin_to_drive_admin', 'door_lock', 'door_unlock', 'erase_user_data', 'reset_pin_to_drive_pin',
      'reset_valet_pin', 'guest_mode', 'set_sentry_mode', 'set_valet_mode', 'set_vehicle_name',
      'speed_limit_activate', 'speed_limit_deactivate', 'speed_limit_clear_pin', 'speed_limit_clear_pin_admin',
      'speed_limit_set_limit', 'parental_controls_activate', 'parental_controls_deactivate',
      'parental_controls_enable_setting', 'parental_controls_set_speed_limit', 'parental_controls_clear_pin_admin',
      'trigger_homelink', 'schedule_software_update', 'cancel_software_update', 'navigation_request',
      'window_control',
    ]
    expect(supported.filter((command) => !covered.has(command))).toEqual([])
  })
})
