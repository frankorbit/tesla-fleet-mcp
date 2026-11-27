import { Buffer } from 'node:buffer'
import { createHash, randomBytes } from 'node:crypto'
import { rm } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import { decrypt, encrypt, readIfExists, writeAtomic } from '../storage/secure-file.js'
import { type StoredToken, storedTokenSchema, type TokenStore } from '../tesla/token-store.js'

/**
 * 多车主存储：
 * - `users/<userId>.enc`：每位车主一份加密记录（个人 Key 的哈希 + 特斯拉 token）。
 * - `keys.json`：个人 Key 哈希 → userId 的索引，只存 sha256，不存 Key 原文。
 * userId 由特斯拉账号 subject 派生，同一车主重新授权会落到同一条记录。
 * 单进程部署，所有写操作串行执行，避免索引和记录互相覆盖。
 */

const KEY_PREFIX = 'tfm_'
const userRecordSchema = z.object({
  userId: z.string(),
  keyHash: z.string(),
  /** refresh token 失效后置空，车主重新授权前工具返回 auth_required。 */
  token: storedTokenSchema.nullable(),
  /** 每次授权加一。旧会话只能写回同一代的 token，防止覆盖或清掉重新授权后的新 token。 */
  generation: z.number().int().nonnegative().default(0),
  createdAt: z.string(),
  updatedAt: z.string(),
})
type UserRecord = z.infer<typeof userRecordSchema>

const keyIndexSchema = z.object({ v: z.literal(1), keys: z.record(z.string(), z.string()) })

export class MissingSubjectError extends Error {
  constructor() {
    super('Tesla did not return an account subject; cannot identify the owner.')
    this.name = 'MissingSubjectError'
  }
}

export function hashKey(key: string): string {
  return createHash('sha256').update(key).digest('hex')
}

export function userIdForSubject(subject: string): string {
  return createHash('sha256').update(`tesla-subject:${subject}`).digest('hex').slice(0, 32)
}

export class UserStore {
  private index: Map<string, string> | null = null
  private queue: Promise<unknown> = Promise.resolve()

  constructor(
    private readonly dataDir: string,
    private readonly encryptionKey: Buffer,
  ) {}

  /** 用个人 Key 找车主；找不到返回 null。 */
  async findUserIdByKey(key: string): Promise<string | null> {
    if (!key.startsWith(KEY_PREFIX)) return null
    return (await this.loadIndex()).get(hashKey(key)) ?? null
  }

  /**
   * 保存授权。新车主签发个人 Key（只在返回值里出现这一次）；
   * 老车主重新授权默认沿用原 Key（返回值里没有 key），客户端里存的 Key 不用改。
   * 只有 rotateKey=true（车主主动要求，比如 Key 丢了）才换新 Key，旧 Key 立即失效。
   */
  connect(
    token: StoredToken,
    options: { rotateKey?: boolean; now?: Date } = {},
  ): Promise<{ userId: string; key?: string }> {
    const now = options.now ?? new Date()
    return this.serialize(async () => {
      if (!token.subject) throw new MissingSubjectError()
      const userId = userIdForSubject(token.subject)
      // 读不出来（例如换了 TOKEN_ENCRYPTION_KEY）按新车主处理，让车主能重新授权。
      const existing = await this.readRecordOrNull(userId)
      const current = await this.loadIndex()
      if (existing && !options.rotateKey && current.get(existing.keyHash) === userId) {
        await this.writeRecord({
          ...existing,
          token,
          generation: existing.generation + 1,
          updatedAt: now.toISOString(),
        })
        return { userId }
      }
      const key = `${KEY_PREFIX}${randomBytes(32).toString('base64url')}`
      // 在副本上改，写盘成功后再替换内存索引，失败时内存与磁盘保持一致。
      const index = new Map(await this.loadIndex())
      for (const [hash, owner] of index) {
        if (owner === userId) index.delete(hash)
      }
      index.set(hashKey(key), userId)
      await this.writeRecord({
        userId,
        keyHash: hashKey(key),
        token,
        generation: (existing?.generation ?? 0) + 1,
        createdAt: existing?.createdAt ?? now.toISOString(),
        updatedAt: now.toISOString(),
      })
      await this.writeIndex(index)
      this.index = index
      return { userId, key }
    })
  }

  /** 删除车主记录和 Key（车主主动断开）。 */
  remove(userId: string): Promise<void> {
    return this.serialize(async () => {
      const index = new Map(await this.loadIndex())
      for (const [hash, owner] of index) {
        if (owner === userId) index.delete(hash)
      }
      await this.writeIndex(index)
      this.index = index
      await rm(this.recordPath(userId), { force: true })
    })
  }

  async count(): Promise<number> {
    return new Set((await this.loadIndex()).values()).size
  }

  /**
   * 给 TeslaSession 用的单车主 token 存取。
   * 记住最近一次 load 到的授权代数，save/clear 只在代数没变时生效：
   * 车主重新授权后，旧会话迟到的刷新结果或失败清理都会被丢弃。
   * 记录读不出来时按「未授权」处理，工具会提示车主重新授权。
   */
  tokenStore(userId: string): TokenStore {
    let generation: number | undefined
    return {
      load: async () => {
        const record = await this.readRecordOrNull(userId)
        generation = record?.generation
        return record?.token ?? null
      },
      save: (token) => this.updateToken(userId, token, generation),
      clear: () => this.updateToken(userId, null, generation),
    }
  }

  private updateToken(userId: string, token: StoredToken | null, generation: number | undefined): Promise<void> {
    return this.serialize(async () => {
      const existing = await this.readRecordOrNull(userId)
      // 记录已删除（车主断开）不再复活；代数变了说明车主已重新授权，旧会话的写入作废。
      if (!existing || generation === undefined || existing.generation !== generation) return
      await this.writeRecord({ ...existing, token, updatedAt: new Date().toISOString() })
    })
  }

  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task)
    this.queue = run.catch(() => undefined)
    return run
  }

  private recordPath(userId: string): string {
    if (!/^[a-f0-9]{32}$/u.test(userId)) throw new Error('Invalid user id')
    return path.join(this.dataDir, 'users', `${userId}.enc`)
  }

  /** 文件不存在、解密失败或格式不对都返回 null；解密失败记一行告警（不含内容）。 */
  private async readRecordOrNull(userId: string): Promise<UserRecord | null> {
    const raw = await readIfExists(this.recordPath(userId))
    if (raw === null) return null
    try {
      return userRecordSchema.parse(JSON.parse(decrypt(this.encryptionKey, raw)))
    } catch (error) {
      console.warn(`[users] unreadable record ${userId.slice(0, 8)}: ${error instanceof Error ? error.name : 'unknown'}`)
      return null
    }
  }

  private async writeRecord(record: UserRecord): Promise<void> {
    await writeAtomic(this.recordPath(record.userId), encrypt(this.encryptionKey, JSON.stringify(record)))
  }

  private async loadIndex(): Promise<Map<string, string>> {
    if (this.index) return this.index
    const raw = await readIfExists(path.join(this.dataDir, 'keys.json'))
    this.index = new Map(raw === null ? [] : Object.entries(keyIndexSchema.parse(JSON.parse(raw)).keys))
    return this.index
  }

  private async writeIndex(index: Map<string, string>): Promise<void> {
    await writeAtomic(
      path.join(this.dataDir, 'keys.json'),
      JSON.stringify({ v: 1, keys: Object.fromEntries(index) }),
    )
  }
}
