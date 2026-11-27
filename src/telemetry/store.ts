import { Buffer } from 'node:buffer'
import { appendFile, mkdir, readFile, rm } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import { decrypt, encrypt, readIfExists, writeAtomic } from '../storage/secure-file.js'
import type { ChargeSession, Drive } from './trips.js'

/**
 * 行程与充电记录存储：
 * - `telemetry/vins.json`：VIN → userId，记录哪位车主为这辆车开通了行程记录（推送数据里只有 VIN）。
 * - `telemetry/<userId>/drives.log`、`charges.log`：每行一条独立加密的记录，只追加。
 * 位置轨迹属于敏感数据，和 token 一样用 AES-256-GCM 加密落盘。
 */

const MAX_RECORDS = 2000
const registrySchema = z.object({ v: z.literal(1), vins: z.record(z.string(), z.string()) })

export class TelemetryStore {
  private registry: Map<string, string> | null = null
  private queue: Promise<unknown> = Promise.resolve()

  constructor(
    private readonly dataDir: string,
    private readonly encryptionKey: Buffer,
  ) {}

  async ownerOf(vin: string): Promise<string | undefined> {
    return (await this.loadRegistry()).get(vin)
  }

  async vinsOf(userId: string): Promise<string[]> {
    return [...(await this.loadRegistry())].filter(([, owner]) => owner === userId).map(([vin]) => vin)
  }

  /** 开通行程记录：同一辆车被另一位车主开通时，记录归属改为新车主。 */
  enroll(vin: string, userId: string): Promise<void> {
    return this.serialize(async () => {
      const next = new Map(await this.loadRegistry())
      next.set(vin, userId)
      await this.writeRegistry(next)
      this.registry = next
    })
  }

  /** 车主断开时调用：取消车辆归属并删除这位车主的全部行程与充电记录。 */
  removeUser(userId: string): Promise<void> {
    return this.serialize(async () => {
      const next = new Map([...(await this.loadRegistry())].filter(([, owner]) => owner !== userId))
      await this.writeRegistry(next)
      this.registry = next
      await rm(this.userDir(userId), { recursive: true, force: true })
    })
  }

  /** 保存行程状态机快照（含进行中的轨迹，属于敏感数据，加密落盘）。 */
  saveTrackerState(state: unknown): Promise<void> {
    return this.serialize(() =>
      writeAtomic(path.join(this.dataDir, 'telemetry', 'tracker-state.enc'), encrypt(this.encryptionKey, JSON.stringify(state)))
    )
  }

  /** 读不出来（文件不存在、换过密钥）就当没有快照，不影响启动。 */
  async loadTrackerState(): Promise<unknown> {
    const raw = await readIfExists(path.join(this.dataDir, 'telemetry', 'tracker-state.enc'))
    if (!raw) return undefined
    try {
      return JSON.parse(decrypt(this.encryptionKey, raw)) as unknown
    } catch {
      return undefined
    }
  }

  appendDrive(userId: string, drive: Drive): Promise<void> {
    return this.append(userId, 'drives.log', drive)
  }

  appendCharge(userId: string, charge: ChargeSession): Promise<void> {
    return this.append(userId, 'charges.log', charge)
  }

  /** 最近的行程，新的在前。 */
  async recentDrives(userId: string, limit: number): Promise<Drive[]> {
    return (await this.read<Drive>(userId, 'drives.log')).slice(-limit).reverse()
  }

  async findDrive(userId: string, id: string): Promise<Drive | undefined> {
    return (await this.read<Drive>(userId, 'drives.log')).find((drive) => drive.id === id)
  }

  async recentCharges(userId: string, limit: number): Promise<ChargeSession[]> {
    return (await this.read<ChargeSession>(userId, 'charges.log')).slice(-limit).reverse()
  }

  private append(userId: string, file: string, record: object): Promise<void> {
    return this.serialize(async () => {
      const filePath = path.join(this.userDir(userId), file)
      await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 })
      await appendFile(filePath, `${encrypt(this.encryptionKey, JSON.stringify(record))}\n`, { mode: 0o600 })
      await this.trim(filePath)
    })
  }

  /** 超过上限时只保留最近的记录，避免文件无限增长。 */
  private async trim(filePath: string): Promise<void> {
    const lines = (await readFile(filePath, 'utf8')).split('\n').filter(Boolean)
    if (lines.length <= MAX_RECORDS) return
    await writeAtomic(filePath, `${lines.slice(-MAX_RECORDS).join('\n')}\n`)
  }

  /** 解不开的行（例如换过加密密钥）跳过，不影响其他记录。 */
  private async read<T>(userId: string, file: string): Promise<T[]> {
    const raw = await readIfExists(path.join(this.userDir(userId), file))
    if (!raw) return []
    const records: T[] = []
    for (const line of raw.split('\n')) {
      if (!line) continue
      try {
        records.push(JSON.parse(decrypt(this.encryptionKey, line)) as T)
      } catch {
        // 跳过损坏或旧密钥加密的记录。
      }
    }
    return records
  }

  private userDir(userId: string): string {
    if (!/^[a-f0-9]{32}$/u.test(userId)) throw new Error('Invalid user id')
    return path.join(this.dataDir, 'telemetry', userId)
  }

  private async loadRegistry(): Promise<Map<string, string>> {
    if (this.registry) return this.registry
    const raw = await readIfExists(path.join(this.dataDir, 'telemetry', 'vins.json'))
    this.registry = new Map(raw === null ? [] : Object.entries(registrySchema.parse(JSON.parse(raw)).vins))
    return this.registry
  }

  private async writeRegistry(registry: Map<string, string>): Promise<void> {
    await writeAtomic(
      path.join(this.dataDir, 'telemetry', 'vins.json'),
      JSON.stringify({ v: 1, vins: Object.fromEntries(registry) }),
    )
  }

  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task)
    this.queue = run.catch(() => undefined)
    return run
  }
}
