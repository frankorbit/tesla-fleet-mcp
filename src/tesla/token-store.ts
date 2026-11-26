import { z } from 'zod'

export const storedTokenSchema = z.object({
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1),
  /** access token 过期时间（ISO）。 */
  expiresAt: z.string().datetime(),
  scopes: z.array(z.string()),
  /** 特斯拉账号的 OIDC subject，用来区分车主。 */
  subject: z.string().optional(),
})
export type StoredToken = z.infer<typeof storedTokenSchema>

/** 单个车主的 token 存取。clear 只清 token，不删车主记录。 */
export interface TokenStore {
  load(): Promise<StoredToken | null>
  save(token: StoredToken): Promise<void>
  clear(): Promise<void>
}
