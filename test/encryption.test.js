import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createSecrets, encryptConfigSecrets, decryptConfigSecrets } from '../src/configCrypto.js'
import { writeConfigAtomic } from '../src/configStore.js'
import { MiningManager } from '../src/botManager.js'

const SECRET_PASSWORD = 'test-secret-123'

function tempDir () {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'boxmining-crypto-'))
}

function makeSecrets () {
  const dir = tempDir()
  return { secrets: createSecrets(path.join(dir, '.secrets', 'config.key')), dir }
}

const sampleConfig = () => ({
  servers: [{ host: 'mc.test', port: 25565 }],
  accounts: [
    { username: 'a', password: SECRET_PASSWORD, auth: 'offline', flow: { loginCommands: [`/login ${SECRET_PASSWORD}`] } },
    { username: 'b', password: '', auth: 'offline' }
  ],
  flow: { loginCommands: [`/login ${SECRET_PASSWORD}`] },
  discord: { enabled: true, webhookUrl: 'https://discord.com/api/webhooks/1/x', botToken: 'token-abc', channelId: 'ch-1' }
})

test('encrypt/decrypt roundtrip and plaintext passthrough', () => {
  const { secrets, dir } = makeSecrets()
  try {
    const enc = secrets.encrypt(SECRET_PASSWORD)
    assert.ok(enc.startsWith('enc:v1:'), 'phải có prefix enc:v1:')
    assert.ok(!enc.includes(SECRET_PASSWORD))
    assert.equal(secrets.decrypt(enc), SECRET_PASSWORD)
    // Plaintext cũ không prefix: trả nguyên, không lỗi
    assert.equal(secrets.decrypt('plain-old-value'), 'plain-old-value')
    // Rỗng: không encrypt
    assert.equal(secrets.encrypt(''), '')
    // Key file được tạo thật
    assert.ok(fs.existsSync(path.join(dir, '.secrets', 'config.key')))
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('encryptConfigSecrets hides every secret field; decryptConfigSecrets restores', () => {
  const { secrets, dir } = makeSecrets()
  try {
    const enc = encryptConfigSecrets(sampleConfig(), secrets)
    const dump = JSON.stringify(enc)
    assert.ok(!dump.includes(SECRET_PASSWORD), 'on disk không được còn plaintext password')
    assert.ok(!dump.includes('token-abc'), 'botToken phải được encrypt')
    assert.ok(!dump.includes('discord.com/api/webhooks'), 'webhookUrl phải được encrypt')
    assert.equal(enc.accounts[1].password, '', 'password rỗng giữ nguyên rỗng')
    const dec = decryptConfigSecrets(enc, secrets)
    assert.deepEqual(dec, sampleConfig(), 'roundtrip phải trả về config gốc')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('manager reads plaintext config from encrypted file and writes ciphertext back', () => {
  const dir = tempDir()
  try {
    const configPath = path.join(dir, 'config.json')
    const secrets = createSecrets(path.join(dir, '.secrets', 'config.key'))
    // File trên disk đã encrypted
    writeConfigAtomic(configPath, encryptConfigSecrets(sampleConfig(), secrets))
    const disk = fs.readFileSync(configPath, 'utf8')
    assert.ok(!disk.includes(SECRET_PASSWORD))

    const manager = new MiningManager({ configPath, rootDir: dir })
    assert.equal(manager.config.accounts[0].password, SECRET_PASSWORD, 'in-memory phải là plaintext')
    assert.equal(manager.config.flow.loginCommands[0], `/login ${SECRET_PASSWORD}`)
    assert.equal(manager.config.discord.botToken, 'token-abc')

    // saveConfig một lần nữa -> disk vẫn ciphertext, không lộ secret
    manager.saveConfig({ flow: { commandDelayMs: 3000 } })
    const disk2 = fs.readFileSync(configPath, 'utf8')
    assert.ok(!disk2.includes(SECRET_PASSWORD), 'save không được ghi plaintext xuống disk')
    assert.ok(disk2.includes('enc:v1:'), 'save phải ghi ciphertext')
    assert.equal(manager.config.flow.commandDelayMs, 3000)
    assert.equal(manager.config.accounts[0].password, SECRET_PASSWORD)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('plaintext legacy config still loads and only secrets get encrypted on save', () => {
  const dir = tempDir()
  try {
    const configPath = path.join(dir, 'config.json')
    const legacy = sampleConfig()
    writeConfigAtomic(configPath, legacy)
    const manager = new MiningManager({ configPath, rootDir: dir })
    assert.deepEqual(manager.config.accounts[0].password, SECRET_PASSWORD)
    manager.saveConfig({ flow: { commandDelayMs: 4000 } })
    const disk = fs.readFileSync(configPath, 'utf8')
    assert.ok(!disk.includes(SECRET_PASSWORD), 'lần save đầu phải migrate plaintext sang ciphertext')
    assert.ok(disk.includes('enc:v1:'))
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})