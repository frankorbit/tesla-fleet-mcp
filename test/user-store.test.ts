import { randomBytes } from 'node:crypto'
import { mkdtemp, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { hashKey, MissingSubjectError, UserStore, userIdForSubject } from '../src/users/user-store.js'
import { validToken } from './helpers.js'

async function tempDir() {
  return mkdtemp(path.join(tmpdir(), 'tesla-fleet-mcp-'))
}

describe('UserStore', () => {
  it('issues a personal key that resolves to the owner and stores tokens encrypted', async () => {
    const dir = await tempDir()
    const store = new UserStore(dir, randomBytes(32))

    const { userId, key } = await store.connect(validToken({ subject: 'owner-a' }))

    expect(key).toMatch(/^tfm_[\w-]{43}$/u)
    expect(userId).toBe(userIdForSubject('owner-a'))
    expect(await store.findUserIdByKey(String(key))).toBe(userId)
    expect(await store.tokenStore(userId).load()).toMatchObject({ accessToken: 'access-1', subject: 'owner-a' })

    const record = await readFile(path.join(dir, 'users', `${userId}.enc`), 'utf8')
    expect(record).not.toContain('access-1')
    expect(record).not.toContain('refresh-1')
    expect((await stat(path.join(dir, 'users', `${userId}.enc`))).mode & 0o777).toBe(0o600)
    const index = await readFile(path.join(dir, 'keys.json'), 'utf8')
    expect(index).not.toContain(key)
    expect(index).toContain(hashKey(String(key)))
  })

  it('keeps owners apart and survives a restart', async () => {
    const dir = await tempDir()
    const encryptionKey = randomBytes(32)
    const store = new UserStore(dir, encryptionKey)
    const a = await store.connect(validToken({ subject: 'owner-a', accessToken: 'access-a' }))
    const b = await store.connect(validToken({ subject: 'owner-b', accessToken: 'access-b' }))

    const reopened = new UserStore(dir, encryptionKey)
    expect(await reopened.count()).toBe(2)
    expect(await reopened.findUserIdByKey(String(a.key))).toBe(a.userId)
    expect((await reopened.tokenStore(b.userId).load())?.accessToken).toBe('access-b')
  })

  it('keeps the key when the same owner signs in again, and updates the token', async () => {
    const store = new UserStore(await tempDir(), randomBytes(32))
    const first = await store.connect(validToken({ subject: 'owner-a' }))
    const second = await store.connect(validToken({ subject: 'owner-a', accessToken: 'access-2' }))

    expect(second).toEqual({ userId: first.userId })
    expect(await store.findUserIdByKey(String(first.key))).toBe(first.userId)
    expect((await store.tokenStore(first.userId).load())?.accessToken).toBe('access-2')
    expect(await store.count()).toBe(1)
  })

  it('rotates the key only when asked', async () => {
    const store = new UserStore(await tempDir(), randomBytes(32))
    const first = await store.connect(validToken({ subject: 'owner-a' }))
    const second = await store.connect(validToken({ subject: 'owner-a' }), { rotateKey: true })

    expect(second.userId).toBe(first.userId)
    expect(second.key).toBeDefined()
    expect(await store.findUserIdByKey(String(first.key))).toBeNull()
    expect(await store.findUserIdByKey(String(second.key))).toBe(first.userId)
    expect(await store.count()).toBe(1)
  })

  it('keeps the owner but drops the token when it is cleared, and deletes everything on remove', async () => {
    const dir = await tempDir()
    const store = new UserStore(dir, randomBytes(32))
    const { userId, key } = await store.connect(validToken({ subject: 'owner-a' }))

    const session = store.tokenStore(userId)
    await session.load()
    await session.clear()
    expect(await store.findUserIdByKey(String(key))).toBe(userId)
    expect(await store.tokenStore(userId).load()).toBeNull()

    await store.remove(userId)
    expect(await store.findUserIdByKey(String(key))).toBeNull()
    expect(await readdir(path.join(dir, 'users'))).toEqual([])
    // 删除后迟到的 token 刷新不能把记录写回来。
    await store.tokenStore(userId).save(validToken({ subject: 'owner-a' }))
    expect(await readdir(path.join(dir, 'users'))).toEqual([])
  })

  it('rejects tokens without a subject and unknown keys, and treats tampered records as signed out', async () => {
    const dir = await tempDir()
    const encryptionKey = randomBytes(32)
    const store = new UserStore(dir, encryptionKey)
    await expect(store.connect(validToken())).rejects.toBeInstanceOf(MissingSubjectError)
    expect(await store.findUserIdByKey('tfm_unknown')).toBeNull()
    expect(await store.findUserIdByKey('not-a-key')).toBeNull()

    const { userId } = await store.connect(validToken({ subject: 'owner-a' }))
    expect(await new UserStore(dir, randomBytes(32)).tokenStore(userId).load()).toBeNull()

    const file = path.join(dir, 'users', `${userId}.enc`)
    const envelope = JSON.parse(await readFile(file, 'utf8')) as { data: string }
    envelope.data = Buffer.from('tampered').toString('base64')
    await writeFile(file, JSON.stringify(envelope))
    expect(await store.tokenStore(userId).load()).toBeNull()
  })

  it('lets owners sign in again after the encryption key changes', async () => {
    const dir = await tempDir()
    const old = await new UserStore(dir, randomBytes(32)).connect(validToken({ subject: 'owner-a' }))

    const rotated = new UserStore(dir, randomBytes(32))
    // 旧记录解不开：工具侧按未授权处理，而不是报错。
    expect(await rotated.tokenStore(old.userId).load()).toBeNull()
    const fresh = await rotated.connect(validToken({ subject: 'owner-a', accessToken: 'access-new' }))

    expect(fresh.userId).toBe(old.userId)
    expect(await rotated.findUserIdByKey(String(old.key))).toBeNull()
    expect((await rotated.tokenStore(fresh.userId).load())?.accessToken).toBe('access-new')
  })

  it('ignores late writes from a session that predates a new sign-in', async () => {
    const store = new UserStore(await tempDir(), randomBytes(32))
    const { userId } = await store.connect(validToken({ subject: 'owner-a', accessToken: 'access-old' }))
    const oldSession = store.tokenStore(userId)
    await oldSession.load()

    await store.connect(validToken({ subject: 'owner-a', accessToken: 'access-new' }))
    await oldSession.save(validToken({ subject: 'owner-a', accessToken: 'access-stale' }))
    await oldSession.clear()

    expect((await store.tokenStore(userId).load())?.accessToken).toBe('access-new')
  })

  it('accepts writes from the current session', async () => {
    const store = new UserStore(await tempDir(), randomBytes(32))
    const { userId } = await store.connect(validToken({ subject: 'owner-a' }))
    const session = store.tokenStore(userId)
    await session.load()
    await session.save(validToken({ subject: 'owner-a', accessToken: 'access-refreshed' }))
    expect((await store.tokenStore(userId).load())?.accessToken).toBe('access-refreshed')
  })

  it('serializes concurrent sign-ins without losing keys', async () => {
    const store = new UserStore(await tempDir(), randomBytes(32))
    const results = await Promise.all(
      ['a', 'b', 'c', 'd'].map((name) => store.connect(validToken({ subject: `owner-${name}` }))),
    )
    for (const { userId, key } of results) expect(await store.findUserIdByKey(String(key))).toBe(userId)
    expect(await store.count()).toBe(4)
  })
})
