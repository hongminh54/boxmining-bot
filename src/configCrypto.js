import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

// Mã hóa AES-256-GCM cho các giá trị nhạy cảm trong config.json.
// Định dạng ciphertext: "enc:v1:<iv-hex>:<authtag-hex>:<data-hex>".
// Key 32 bytes lưu ở file riêng (mặc định <repo>/.secrets/config.key) —
// config.json chỉ chứa ciphertext; bot giải mã trong RAM khi đọc nên việc
// đăng nhập không bị ảnh hưởng. Plaintext không prefix đi qua nguyên vẹn
// (tương thích ngược với config cũ chưa migrate).
//
// Giới hạn đã thống nhất với user: chống lộ file config (share/commit/copy),
// KHÔNG chống người có toàn quyền trên máy (key nằm cùng máy).

const PREFIX = 'enc:v1:'
const CIPHER_RE = /^enc:v1:([0-9a-f]+):([0-9a-f]+):([0-9a-f]+)$/

export function createSecrets (keyFile) {
  let cachedKey

  function readKey () {
    if (cachedKey) return cachedKey
    try {
      const key = Buffer.from(fs.readFileSync(keyFile, 'utf8').trim(), 'hex')
      if (key.length !== 32) throw new Error('key sai độ dài')
      cachedKey = key
    } catch {
      cachedKey = null
    }
    return cachedKey
  }

  function ensureKey () {
    const existing = readKey()
    if (existing) return existing
    const key = crypto.randomBytes(32)
    // mkdir KHÔNG recursive: thư mục config không tồn tại thì phải fail ở đây
    // (tránh tạo dir vô tình làm thay đổi hành vi ghi config — xem test
    // "failed config write leaves runtime and account instances untouched").
    try {
      fs.mkdirSync(path.dirname(keyFile))
    } catch (error) {
      if (error.code !== 'EEXIST') throw new Error(`Không tạo được thư mục chứa key (${keyFile}): ${error.message}`)
    }
    fs.writeFileSync(keyFile, `${key.toString('hex')}\n`, { encoding: 'utf8', mode: 0o600 })
    cachedKey = key
    return key
  }

  return {
    keyFile,

    /** Plaintext → ciphertext. Rỗng hoặc đã enc: trả nguyên. */
    encrypt (value) {
      const text = String(value ?? '')
      if (!text || text.startsWith(PREFIX)) return value
      const iv = crypto.randomBytes(12)
      const cipher = crypto.createCipheriv('aes-256-gcm', ensureKey(), iv)
      const data = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()])
      return `${PREFIX}${iv.toString('hex')}:${cipher.getAuthTag().toString('hex')}:${data.toString('hex')}`
    },

    /** Ciphertext → plaintext. Không prefix: trả nguyên (config chưa migrate). */
    decrypt (value) {
      const text = String(value ?? '')
      if (!text.startsWith(PREFIX)) return value
      const match = CIPHER_RE.exec(text)
      const key = readKey()
      if (!match || !key) {
        throw new Error(`Không giải mã được giá trị trong config — thiếu hoặc hỏng key: ${keyFile}. Khôi phục file key từ backup hoặc nhập lại giá trị gốc.`)
      }
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(match[1], 'hex'))
      decipher.setAuthTag(Buffer.from(match[2], 'hex'))
      return Buffer.concat([decipher.update(Buffer.from(match[3], 'hex')), decipher.final()]).toString('utf8')
    }
  }
}

function encryptField (cfg, secrets, get, set) {
  const value = get(cfg)
  if (typeof value === 'string' && value) set(cfg, secrets.encrypt(value))
}

function encryptList (cfg, secrets, get, set) {
  const list = get(cfg)
  if (Array.isArray(list)) set(cfg, list.map(v => (typeof v === 'string' && v ? secrets.encrypt(v) : v)))
}

function transform (cfg, secrets, fn) {
  const out = JSON.parse(JSON.stringify(cfg ?? {}))
  if (Array.isArray(out.accounts)) {
    for (const account of out.accounts) {
      encryptField(account, secrets, a => a.password, (a, v) => { a.password = v })
      if (account.flow) encryptList(account.flow, secrets, f => f.loginCommands, (f, v) => { f.loginCommands = v })
    }
  }
  if (out.flow) {
    encryptList(out.flow, secrets, f => f.loginCommands, (f, v) => { f.loginCommands = v })
  }
  if (out.discord) {
    encryptField(out.discord, secrets, d => d.webhookUrl, (d, v) => { d.webhookUrl = v })
    encryptField(out.discord, secrets, d => d.botToken, (d, v) => { d.botToken = v })
  }
  fn(out)
  return out
}

/** Deep-copy config với các secret field đã thành ciphertext — chỉ dùng để ghi ra đĩa. */
export function encryptConfigSecrets (config, secrets) {
  return transform(config, secrets, out => {})
}

/** Deep-copy config đã giải mã secret fields — dùng khi đọc từ đĩa. */
export function decryptConfigSecrets (config, secrets) {
  return transform(config, secrets, (out) => {
    const dec = (obj, key) => { if (obj && typeof obj[key] === 'string') obj[key] = secrets.decrypt(obj[key]) }
    if (Array.isArray(out.accounts)) {
      for (const account of out.accounts) {
        dec(account, 'password')
        if (account.flow) {
          if (Array.isArray(account.flow.loginCommands)) {
            account.flow.loginCommands = account.flow.loginCommands.map(v => secrets.decrypt(v))
          }
        }
      }
    }
    if (out.flow) {
      if (Array.isArray(out.flow.loginCommands)) {
        out.flow.loginCommands = out.flow.loginCommands.map(v => secrets.decrypt(v))
      }
    }
    if (out.discord) {
      dec(out.discord, 'webhookUrl')
      dec(out.discord, 'botToken')
    }
  })
}