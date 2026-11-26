import { Buffer } from 'node:buffer'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'

/**
 * 单车主部署：一个服务只保存一份特斯拉授权。token 用 AES-256-GCM 加密后落盘，
 * 文件权限 0600，写入走「临时文件 + rename」，避免进程中断留下半截文件。
 */
export const storedTokenSchema = z.object({
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1),
  /** access token 过期时间（ISO）。 */
  expiresAt: z.string().datetime(),
  scopes: z.array(z.string()),
  /** 特斯拉账号的 OIDC subject，用于识别是否换了账号。 */
  subject: z.string().optional(),
})
export type StoredToken = z.infer<typeof storedTokenSchema>

const FILE_NAME = 'tesla-token.enc'
const VERSION = 1

export interface TokenStore {
  load(): Promise<StoredToken | null>
  save(token: StoredToken): Promise<void>
  clear(): Promise<void>
}

export class FileTokenStore implements TokenStore {
  private readonly filePath: string

  constructor(
    dataDir: string,
    private readonly key: Buffer,
  ) {
    this.filePath = path.join(dataDir, FILE_NAME)
  }

  async load(): Promise<StoredToken | null> {
    let raw: string
    try {
      raw = await readFile(this.filePath, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
    return storedTokenSchema.parse(JSON.parse(this.decrypt(raw)))
  }

  async save(token: StoredToken): Promise<void> {
    const payload = this.encrypt(JSON.stringify(storedTokenSchema.parse(token)))
    await mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 })
    const tmp = `${this.filePath}.${process.pid}.tmp`
    await writeFile(tmp, payload, { mode: 0o600 })
    await rename(tmp, this.filePath)
  }

  async clear(): Promise<void> {
    await rm(this.filePath, { force: true })
  }

  private encrypt(plaintext: string): string {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.key, iv)
    const data = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
    return JSON.stringify({
      v: VERSION,
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      data: data.toString('base64'),
    })
  }

  private decrypt(raw: string): string {
    const envelope = z.object({
      v: z.literal(VERSION),
      iv: z.string(),
      tag: z.string(),
      data: z.string(),
    }).parse(JSON.parse(raw))
    const decipher = createDecipheriv('aes-256-gcm', this.key, Buffer.from(envelope.iv, 'base64'))
    decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'))
    // 密钥不对或文件被篡改时 final() 会抛错，不会返回垃圾数据。
    return Buffer.concat([
      decipher.update(Buffer.from(envelope.data, 'base64')),
      decipher.final(),
    ]).toString('utf8')
  }
}
