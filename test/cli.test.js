import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  getConfigPath,
  isSensitiveConfigPath,
  parseConfigPath,
  parseConfigValue,
  resolveBotIndexes,
  setConfigPath
} from '../src/configEdit.js'
import { sanitizeConfig, validateConfig } from '../src/configSchema.js'

// Không để server.js tự listen khi import trong test.
process.env.BOXMINING_NO_AUTOSTART = 'true'
const { createDashboardServer } = await import('../src/server.js')

const baseConfig = () => ({
  servers: [{ host: 'localhost', port: 25565 }],
  serverVersion: '1.21.11',
  accounts: [
    { username: 'alpha', password: 'secret-a', auth: 'offline', flow: { warpSlot: 16, targetPosition: { x: 1, y: 2, z: 3 } } },
    { username: 'Beta', password: 'secret-b', auth: 'offline' }
  ],
  flow: { moveTimeoutMs: 60000 },
  recovery: { enabled: true },
  daily: { enabled: true },
  discord: { enabled: false, webhookUrl: 'https://discord.com/api/webhooks/1/abc', botToken: 'token' },
  velocity: { enabled: true },
  reconnect: { enabled: true },
  dashboard: { port: 3000 }
})

test('parseConfigValue chuyển đúng kiểu dữ liệu', () => {
  assert.equal(parseConfigValue('true'), true)
  assert.equal(parseConfigValue('FALSE'), false)
  assert.equal(parseConfigValue('null'), null)
  assert.equal(parseConfigValue('42'), 42)
  assert.equal(parseConfigValue('-1.5'), -1.5)
  assert.deepEqual(parseConfigValue('{"x":1}'), { x: 1 })
  assert.deepEqual(parseConfigValue('[1,2]'), [1, 2])
  assert.equal(parseConfigValue('netherite_axe'), 'netherite_axe')
  assert.equal(parseConfigValue(''), '')
})

test('config path đọc/ghi được theo username và index', () => {
  const config = baseConfig()
  setConfigPath(config, 'accounts.Beta.flow.warpSlot', 22)
  assert.equal(getConfigPath(config, 'accounts.Beta.flow.warpSlot'), 22)
  // 1-based account index
  setConfigPath(config, 'accounts.1.flow.targetRadius', 0.5)
  assert.equal(getConfigPath(config, 'accounts.alpha.flow.targetRadius'), 0.5)
  setConfigPath(config, 'servers[0].host', 'example.com')
  assert.equal(config.servers[0].host, 'example.com')
  setConfigPath(config, 'flow.newSection.enabled', true)
  assert.equal(config.flow.newSection.enabled, true)
})

test('config path chặn prototype pollution và account không tồn tại', () => {
  assert.throws(() => parseConfigPath('__proto__.polluted'), /không hợp lệ/i)
  assert.throws(() => parseConfigPath('flow.constructor'), /không hợp lệ/i)
  const config = baseConfig()
  assert.throws(() => setConfigPath(config, 'accounts.Unknown.flow.warpSlot', 1), /Không tìm thấy account/)
  assert.equal(getConfigPath(config, 'flow.missing'), undefined)
})

test('isSensitiveConfigPath nhận diện secret', () => {
  assert.equal(isSensitiveConfigPath('accounts.alpha.password'), true)
  assert.equal(isSensitiveConfigPath('discord.webhookUrl'), true)
  assert.equal(isSensitiveConfigPath('discord.botToken'), true)
  assert.equal(isSensitiveConfigPath('flow.loginCommands'), true)
  assert.equal(isSensitiveConfigPath('flow.moveTimeoutMs'), false)
})

test('resolveBotIndexes hỗ trợ index, username, khoảng và all', () => {
  const bots = [
    { index: 1, username: 'alpha' },
    { index: 2, username: 'Beta' },
    { index: 3, username: 'gamma' }
  ]
  assert.deepEqual(resolveBotIndexes('1', bots), [1])
  assert.deepEqual(resolveBotIndexes('beta', bots), [2])
  assert.deepEqual(resolveBotIndexes('1-2', bots), [1, 2])
  assert.deepEqual(resolveBotIndexes('all', bots), [1, 2, 3])
  assert.deepEqual(resolveBotIndexes('', bots), [1, 2, 3])
  assert.throws(() => resolveBotIndexes('9', bots), /không tồn tại/)
  assert.throws(() => resolveBotIndexes('nobody', bots), /Không tìm thấy bot/)
  assert.throws(() => resolveBotIndexes('3-1', bots), /Khoảng bot/)
})

test('sanitizeConfig mask password, webhook và token', () => {
  const config = baseConfig()
  config.flow.loginCommands = ['/login secretpass']
  const safe = sanitizeConfig(config)
  assert.equal(safe.accounts[0].password, '***')
  assert.equal(safe.discord.webhookUrl, '***')
  assert.equal(safe.discord.botToken, '***')
  assert.deepEqual(safe.flow.loginCommands, ['/login [REDACTED]'])
  // object gốc không bị sửa
  assert.equal(config.accounts[0].password, 'secret-a')
})

test('validateConfig phát hiện cấu hình sai', () => {
  assert.deepEqual(validateConfig(baseConfig()), [])
  const bad = baseConfig()
  bad.accounts[0].flow.warpSlot = 99
  bad.flow.moveTimeoutMs = -1
  const problems = validateConfig(bad)
  assert.ok(problems.some(p => p.includes('warpSlot')))
  assert.ok(problems.some(p => p.includes('moveTimeoutMs')))
})

test('server API: state, target, start-range validation và shutdown', async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'boxmining-cli-'))
  const config = baseConfig()
  config.accounts[1].flow = { warpSlot: 20, targetPosition: { x: 4, y: 5, z: 6 } }
  await fs.writeFile(path.join(rootDir, 'config.json'), `${JSON.stringify(config, null, 2)}\n`, 'utf8')

  const runtime = await createDashboardServer({ rootDir, port: 0 })
  const base = `http://127.0.0.1:${runtime.port}`
  const post = (pathname, body) => fetch(`${base}${pathname}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {})
  })

  try {
    const state = await (await fetch(`${base}/api/state`)).json()
    assert.equal(state.accounts, undefined)
    assert.equal(state.bots.length, 2)
    assert.equal(state.bots[0].username, 'alpha')
    assert.equal(state.config.accounts[0].password, '***')
    assert.equal(state.config.discord.webhookUrl, '***')

    const targetResponse = await post('/api/bot/target', { index: 2, position: { x: 9, y: 10, z: 11 } })
    assert.equal(targetResponse.status, 200)
    const targetState = await targetResponse.json()
    assert.deepEqual(targetState.bots[1].target, { x: 9, y: 10, z: 11 })

    const saved = JSON.parse(await fs.readFile(path.join(rootDir, 'config.json'), 'utf8'))
    assert.deepEqual(saved.accounts[1].flow.targetPosition, { x: 9, y: 10, z: 11 })

    const badRange = await post('/api/bot/start-range', { count: 0 })
    assert.equal(badRange.status, 400)

    const shutdownResponse = await post('/api/shutdown')
    assert.equal(shutdownResponse.status, 200)
    assert.equal((await shutdownResponse.json()).ok, true)

    await new Promise(resolve => setTimeout(resolve, 400))
    assert.equal(runtime.server.listening, false)
  } finally {
    await runtime.shutdown()
    await fs.rm(rootDir, { recursive: true, force: true })
  }
})
