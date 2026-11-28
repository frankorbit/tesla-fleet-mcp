import { type ChildProcess, spawn } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { createInterface } from 'node:readline'
import type { AmapGeocoder } from '../geo/amap.js'
import { parseLogLine, parsePayload } from './fields.js'
import type { TelemetryStore } from './store.js'
import { type ChargeSession, type Drive, type TrackerOutput, TripTracker } from './trips.js'

const RESTART_DELAY_MS = 5_000
const SWEEP_INTERVAL_MS = 60_000

/**
 * 接收服务自身的告警/错误只保留级别、消息和错误类型；原始行可能带 VIN、位置等字段，不打印。
 */
export function summarizeProblem(line: string): string | undefined {
  let entry: { level?: unknown; msg?: unknown; error?: unknown }
  try {
    entry = JSON.parse(line) as typeof entry
  } catch {
    return undefined
  }
  if (entry.level !== 'error' && entry.level !== 'warning' && entry.level !== 'fatal') return undefined
  const text = (value: unknown) => (typeof value === 'string' ? value.replace(/\b[A-HJ-NPR-Z0-9]{17}\b/gu, '***').slice(0, 160) : '')
  return [entry.level, text(entry.msg), text(entry.error)].filter(Boolean).join(' ')
}

/** 给行程起终点补地名（已有地名的不重复查）。 */
export async function namePlaces(drive: Drive, geocoder: AmapGeocoder): Promise<Drive> {
  const [start, end] = await Promise.all([
    drive.start.name ? undefined : geocoder.reverse(drive.start.lat, drive.start.lon),
    drive.end.name ? undefined : geocoder.reverse(drive.end.lat, drive.end.lon),
  ])
  return {
    ...drive,
    start: start ? { ...drive.start, name: start.name } : drive.start,
    end: end ? { ...drive.end, name: end.name } : drive.end,
  }
}

export async function nameChargePlace(charge: ChargeSession, geocoder: AmapGeocoder): Promise<ChargeSession> {
  if (charge.location.name) return charge
  const place = await geocoder.reverse(charge.location.lat, charge.location.lon)
  return place ? { ...charge, location: { ...charge.location, name: place.name } } : charge
}

export interface TelemetrySettings {
  /** 车辆连接的主机名（必须和服务端证书一致）。 */
  hostname: string
  port: number
  /** 下发给车辆的 CA 证书（PEM），车辆用它校验我们的服务端证书。 */
  caPem: string
}

/**
 * 拉起特斯拉官方 fleet-telemetry 接收服务，读取它的 JSON 日志拿到车辆数据。
 * 选 logger 输出而不是 Kafka/MQTT：单机部署不需要额外的消息队列。
 * 数据日志含位置，绝不原样打印；只把服务自身的告警/错误转到控制台。
 */
export class TelemetryReceiver {
  private child: ChildProcess | undefined
  private stopped = false
  private sweepTimer: NodeJS.Timeout | undefined
  private readonly tracker = new TripTracker()

  constructor(
    private readonly options: {
      binary: string
      tlsDir: string
      port: number
      store: TelemetryStore
      geocoder?: AmapGeocoder | undefined
    },
  ) {}

  /** 读取 entrypoint 生成的 CA，供下发配置使用。 */
  static settings(tlsDir: string, hostname: string, port: number): TelemetrySettings {
    return { hostname, port, caPem: readFileSync(path.join(tlsDir, 'ca.pem'), 'utf8') }
  }

  /** 先恢复上次的行程状态再开始接收，避免重启把正在进行的行程切成两段。 */
  async start(): Promise<void> {
    const snapshot = await this.options.store.loadTrackerState()
    if (snapshot && typeof snapshot === 'object') this.tracker.restore(snapshot as Parameters<TripTracker['restore']>[0])
    const configPath = path.join(this.options.tlsDir, 'server-config.json')
    writeFileSync(configPath, JSON.stringify(this.serverConfig()), { mode: 0o600 })
    this.spawn(configPath)
    this.sweepTimer = setInterval(() => void this.tick(), SWEEP_INTERVAL_MS)
    this.sweepTimer.unref()
  }

  /** 停止前保存一次快照（部署、机器迁移时由 SIGTERM 触发）。 */
  async stop(): Promise<void> {
    this.stopped = true
    if (this.sweepTimer) clearInterval(this.sweepTimer)
    this.child?.kill()
    await this.saveSnapshot()
  }

  private async tick(): Promise<void> {
    await this.persist(this.tracker.sweep(Date.now()))
    await this.saveSnapshot()
  }

  private async saveSnapshot(): Promise<void> {
    await this.options.store.saveTrackerState(this.tracker.snapshot()).catch((error: unknown) => {
      console.error(`[telemetry] failed to save trip state: ${error instanceof Error ? error.name : 'unknown'}`)
    })
  }

  /** 处理一行日志（导出给测试用）。 */
  async handleLine(line: string): Promise<void> {
    const data = parseLogLine(line)
    if (!data) {
      const summary = summarizeProblem(line)
      if (summary) console.error(`[telemetry] ${summary}`)
      return
    }
    const sample = parsePayload(data)
    if (sample) await this.persist(this.tracker.ingest(sample))
  }

  private serverConfig() {
    return {
      host: '0.0.0.0',
      port: this.options.port,
      log_level: 'info',
      json_log_enable: true,
      namespace: 'tesla_telemetry',
      reliable_ack: false,
      rate_limit: { enabled: true, message_interval_time: 30, message_limit: 1000 },
      records: { V: ['logger'], alerts: ['logger'], errors: ['logger'], connectivity: ['logger'] },
      tls: {
        server_cert: path.join(this.options.tlsDir, 'server.pem'),
        server_key: path.join(this.options.tlsDir, 'server-key.pem'),
      },
    }
  }

  private spawn(configPath: string) {
    const child = spawn(this.options.binary, ['-config', configPath], { stdio: ['ignore', 'pipe', 'pipe'] })
    this.child = child
    for (const stream of [child.stdout, child.stderr]) {
      // 逐行顺序处理，保证同一辆车的数据按到达顺序进入状态机。
      let chain: Promise<void> = Promise.resolve()
      createInterface({ input: stream }).on('line', (line) => {
        chain = chain.then(() => this.handleLine(line)).catch((error: unknown) => {
          console.error(`[telemetry] failed to handle record: ${error instanceof Error ? error.name : 'unknown'}`)
        })
      })
    }
    child.on('exit', (code) => {
      if (this.stopped) return
      console.error(`[telemetry] fleet-telemetry exited (${code ?? 'signal'}); restarting`)
      setTimeout(() => this.spawn(configPath), RESTART_DELAY_MS).unref()
    })
    child.on('error', (error) => console.error(`[telemetry] failed to start fleet-telemetry: ${error.name}`))
  }

  /** 行程/充电结束时补上地名，落盘到开通这辆车的车主名下；没人开通的 VIN 直接丢弃。 */
  private async persist(output: TrackerOutput): Promise<void> {
    const geocoder = this.options.geocoder
    for (const drive of output.drives) {
      const owner = await this.options.store.ownerOf(drive.vin)
      if (!owner) continue
      await this.options.store.appendDrive(owner, geocoder ? await namePlaces(drive, geocoder) : drive)
    }
    for (const charge of output.charges) {
      const owner = await this.options.store.ownerOf(charge.vin)
      if (!owner) continue
      await this.options.store.appendCharge(owner, geocoder ? await nameChargePlace(charge, geocoder) : charge)
    }
  }
}
