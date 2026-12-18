import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { createSecrets, encryptConfigSecrets } from '../src/configCrypto.js'
import { writeConfigAtomic } from '../src/configStore.js'

const CLI = path.join(import.meta.dirname, '..', 'src', 'cli.js')

// CLI config set phải chạy được trên config đã mã hóa và không ghi plaintext.
// Chạy CLI như một process thật (daemon không chạy -> nhánh offline của CLI).
function runCli (args, cwd, env = {}) {
  const result = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', timeout: 20000, env: { ...process.env, ...env } })
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

function encryptedFixture (dir) {
  const config = {
    servers: [{ host: 'mc.test', port: 25565 }],
    accounts: [{ username: 'a', password: 'test-secret-123', auth: 'offline' }],
    flow: { loginCommands: ['/login test-secret-123'] },
    discord: { enabled: true, webhookUrl: 'https://discord.com/api/webhooks/1/x', botToken: '', channelId: '' },
    dashboard: { port: 3999 }
  }
  const secrets = createSecrets(path.join(dir, '.secrets', 'config.key'))
  const configPath = path.join(dir, 'config.json')
  writeConfigAtomic(configPath, encryptConfigSecrets(config, secrets))
  return { configPath, secrets }
}

test('cli config set works on encrypted config and keeps disk encrypted', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'boxmining-cli-'))
  try {
    encryptedFixture(dir)
    // Không truyền --port: CLI cố nói chuyện với daemon ở port mặc định (không có)
    // nhưng config set vẫn phải ghi được file (nhánh offline).
    const result = runCli(['config', 'set', 'flow.commandDelayMs', '3000', '--port', '1'], dir, {
      BOXMINING_CONFIG: path.join(dir, 'config.json')
    })
    assert.equal(result.status, 0, `cli phải exit 0, stderr: ${result.stderr}`)
    const disk = fs.readFileSync(path.join(dir, 'config.json'), 'utf8')
    assert.ok(!disk.includes('test-secret-123'), 'disk không được lộ plaintext password')
    assert.ok(!disk.includes('discord.com/api/webhooks'), 'webhookUrl vẫn phải ciphertext')
    assert.ok(disk.includes('"commandDelayMs": 3000'), 'giá trị mới phải được ghi')
    // Password sau khi ghi vẫn giải mã được
    const secrets = createSecrets(path.join(dir, '.secrets', 'config.key'))
    const parsed = JSON.parse(disk)
    assert.equal(secrets.decrypt(parsed.accounts[0].password), 'test-secret-123')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})