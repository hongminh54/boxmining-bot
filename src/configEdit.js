const BLOCKED_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function badPath (path) {
  return new Error(`Đường dẫn config không hợp lệ: ${path}`)
}

function assertSafeKey (key, path) {
  if (BLOCKED_KEYS.has(String(key))) throw badPath(path)
}

// Chuyển "accounts.OnyxWard.flow.warpSlot" hoặc "servers[0].host"
// thành danh sách đoạn: ['accounts', 1, 'flow', 'warpSlot'].
export function parseConfigPath (pathText) {
  const path = String(pathText ?? '').trim()
  if (!path) throw new Error('Thiếu đường dẫn config')
  const parts = []
  for (const raw of path.split('.')) {
    if (!raw) throw badPath(path)
    const match = /^([^[\]]+)((?:\[\d+\])*)$/.exec(raw)
    if (!match) throw badPath(path)
    assertSafeKey(match[1], path)
    parts.push(match[1])
    for (const index of match[2].matchAll(/\[(\d+)\]/g)) parts.push(Number(index[1]))
  }
  return parts
}

function resolveAccountSegment (config, parts) {
  const resolved = [...parts]
  if (resolved[0] === 'accounts' && typeof resolved[1] === 'string') {
    const token = resolved[1]
    if (/^\d+$/.test(token)) {
      // accounts.2 -> index 1 (1-based như CLI)
      resolved[1] = Number(token) - 1
      return resolved
    }
    const accounts = Array.isArray(config.accounts) ? config.accounts : []
    const index = accounts.findIndex(a => String(a.username ?? '').toLowerCase() === token.toLowerCase())
    if (index < 0) {
      const names = accounts.map(a => a.username).filter(Boolean).join(', ')
      throw new Error(`Không tìm thấy account "${token}". Có: ${names || '(trống)'}`)
    }
    resolved[1] = index
  }
  return resolved
}

// Đọc giá trị theo path. Trả về undefined nếu không tồn tại.
export function getConfigPath (config, pathText) {
  const parts = resolveAccountSegment(config, parseConfigPath(pathText))
  let current = config
  for (const part of parts) {
    if (current == null) return undefined
    current = current[part]
  }
  return current
}

// Ghi giá trị vào config (mutate trực tiếp object được truyền vào).
export function setConfigPath (config, pathText, value) {
  const parts = resolveAccountSegment(config, parseConfigPath(pathText))
  let current = config
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i]
    const nextPart = parts[i + 1]
    const existing = current[part]
    if (existing === undefined || existing === null) {
      current[part] = typeof nextPart === 'number' ? [] : {}
    } else if (typeof existing !== 'object') {
      throw new Error(`Không thể ghi vào "${parts.slice(0, i + 1).join('.')}": giá trị hiện tại không phải object/array`)
    }
    current = current[part]
  }
  const last = parts[parts.length - 1]
  if (Array.isArray(current) && typeof last !== 'number') throw badPath(pathText)
  if (typeof last === 'number' && !Array.isArray(current)) throw badPath(pathText)
  current[last] = value
  return config
}

// Parse giá trị người dùng nhập: true/false/null/số/JSON, còn lại là string.
export function parseConfigValue (raw) {
  const text = String(raw ?? '').trim()
  if (!text.length) return ''
  const lower = text.toLowerCase()
  if (lower === 'true') return true
  if (lower === 'false') return false
  if (lower === 'null') return null
  if (/^-?\d+$/.test(text)) return Number(text)
  if (/^-?(?:\d+\.\d*|\.\d+)$/.test(text)) return Number(text)
  if (/^["[{]/.test(text)) {
    try { return JSON.parse(text) } catch {}
  }
  return text
}

// true nếu path chứa dữ liệu nhạy cảm (dùng để mask khi in ra).
export function isSensitiveConfigPath (pathText) {
  return /(^|\.)(password|webhookUrl|botToken|loginCommands)(\.|$)/i.test(String(pathText ?? ''))
}

// Resolve selector bot: "1", "1-3", "all", username (không phân biệt hoa thường).
export function resolveBotIndexes (selector, bots) {
  const list = Array.isArray(bots) ? bots : []
  const text = String(selector ?? '').trim()
  if (!text || text.toLowerCase() === 'all') return list.map(bot => Number(bot.index))

  const range = /^(\d+)\s*-\s*(\d+)$/.exec(text)
  if (range) {
    const from = Number(range[1])
    const to = Number(range[2])
    if (from > to) throw new Error(`Khoảng bot không hợp lệ: ${text}`)
    const indexes = list.map(bot => Number(bot.index)).filter(index => index >= from && index <= to)
    if (!indexes.length) throw new Error(`Không có bot nào trong khoảng ${text}`)
    return indexes
  }

  if (/^\d+$/.test(text)) {
    const index = Number(text)
    if (!list.some(bot => Number(bot.index) === index)) {
      throw new Error(`Bot ${index} không tồn tại (1..${list.length || 1})`)
    }
    return [index]
  }

  const matches = list.filter(bot => String(bot.username ?? '').toLowerCase() === text.toLowerCase())
  if (matches.length === 1) return [Number(matches[0].index)]
  if (matches.length > 1) throw new Error(`Username "${text}" bị trùng, hãy dùng số thứ tự bot`)

  const names = list.map(bot => `${bot.index}=${bot.username}`).join(', ')
  throw new Error(`Không tìm thấy bot "${text}". Có: ${names || '(trống)'}`)
}
