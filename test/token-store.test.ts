import { randomBytes } from 'node:crypto'
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { FileTokenStore } from '../src/tesla/token-store.js'
import { validToken } from './helpers.js'

async function tempDir() {
  return mkdtemp(path.join(tmpdir(), 'tesla-fleet-mcp-'))
}

describe('FileTokenStore', () => {
  it('round-trips an encrypted token with owner-only permissions', async () => {
    const dir = await tempDir()
    const store = new FileTokenStore(dir, randomBytes(32))
    const token = validToken({ subject: 'tesla-user' })

    await store.save(token)

    expect(await store.load()).toEqual(token)
    const raw = await readFile(path.join(dir, 'tesla-token.enc'), 'utf8')
    expect(raw).not.toContain('access-1')
    expect(raw).not.toContain('refresh-1')
    expect((await stat(path.join(dir, 'tesla-token.enc'))).mode & 0o777).toBe(0o600)
  })

  it('returns null before any token is saved and after clear', async () => {
    const store = new FileTokenStore(await tempDir(), randomBytes(32))
    expect(await store.load()).toBeNull()
    await store.save(validToken())
    await store.clear()
    expect(await store.load()).toBeNull()
  })

  it('refuses to decrypt with a different key or a tampered file', async () => {
    const dir = await tempDir()
    await new FileTokenStore(dir, randomBytes(32)).save(validToken())
    await expect(new FileTokenStore(dir, randomBytes(32)).load()).rejects.toThrow()

    const file = path.join(dir, 'tesla-token.enc')
    const key = randomBytes(32)
    await new FileTokenStore(dir, key).save(validToken())
    const envelope = JSON.parse(await readFile(file, 'utf8')) as { data: string }
    envelope.data = Buffer.from('tampered').toString('base64')
    await writeFile(file, JSON.stringify(envelope))
    await expect(new FileTokenStore(dir, key).load()).rejects.toThrow()
  })
})
