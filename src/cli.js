#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { writeConfigAtomic } from './configStore.js'
import { sanitizeConfig, validateConfig } from './configSchema.js'
import { createSecrets, encryptConfigSecrets, decryptConfigSecrets } from './configCrypto.js'
import {
  getConfigPath,
  isSensitiveConfigPath,
  parseConfigValue,
  resolveBotIndexes,
  setConfigPath
} from './configEdit.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT_DIR = path.join(__dirname, '..')
// Cho phép trỏ sang config khác (test/tooling); mặc định là config của repo.
const CONFIG_PATH = process.env.BOXMINING_CONFIG ? path.resolve(process.env.BOXMINING_CONFIG) : path.join(ROOT_DIR, 'config.json')

const HELP = `BoxMining Bot - điều khiển bằng lệnh (không cần mở web)

Cú pháp:
  start-bot.bat <lệnh> [tham số] [--port 3000]
  node src/cli.js <lệnh> ...

Lệnh:
  status [bot|all]              Xem trạng thái (mặc định all)
  start <bot|all|1-3>           Start bot
  stop  <bot|all|1-3>           Stop bot
  start-range <count> [from]    Start nhiều bot, cách nhau 2s
  flow <bot|all>                Chạy lại flow boxmining
  daily <bot|all>               Nhận daily
  recalibrate <bot>             Lấy vị trí hiện tại làm target
  target <bot|all> <x> <y> <z>  Đổi target (all = target global)
  target <bot> here             Giống recalibrate
  send <bot> <lệnh...>          Chat cho 1 bot
  send-all <lệnh...>            Chat cho tất cả bot
  velocity on|off               Bật/tắt velocity lock
  config get [path]             Xem config (đã mask password/token)
  config set <path> <value>     Sửa config + reload bot đang chạy
  config reload                 Nạp lại config từ đĩa
  logs [bot|all] [-n N] [-f]    Xem log, -f để theo dõi liên tục
  chat <bot> [-n N]             Xem chat gần đây
  ping                          Kiểm tra daemon còn chạy
  shutdown                      Dừng daemon + toàn bộ bot
  help                          In hướng dẫn này

Bot selector:
  1            số thứ tự bot
  OnyxWard     username (không phân biệt hoa thường)
  1-3          khoảng bot
  all          tất cả bot

Ví dụ:
  start-bot.bat status
  start-bot.bat start 1
  start-bot.bat start-range 2
  start-bot.bat daily OnyxWard
  start-bot.bat send OnyxWard /bal
  start-bot.bat target OnyxWard 2020.7 12 694.484
  start-bot.bat config set accounts.OnyxWard.flow.warpSlot 22
  start-bot.bat config set flow.moveTimeoutMs 90000
  start-bot.bat logs -f
  start-bot.bat shutdown

Ghi chú:
  - Cần chạy daemon trước: start-bot.bat (không tham số).
  - Không in password/webhook/token ra console.
  - Mặc định port 3000; đổi bằng --port hoặc biến BOXMINING_PORT.
`

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))

function readConfigFile () {
  try {
    const raw = fs.readFileSync(CONFIG_PATH, 'utf8').replace(/^\uFEFF/, '')
    return JSON.parse(raw)
  } catch {
    return {}
  }
}

function defaultPort () {
  const fromConfig = Number(readConfigFile()?.dashboard?.port)
  if (Number.isInteger(fromConfig) && fromConfig > 0 && fromConfig < 65536) return fromConfig
  return 3000
}

function parseArgv (argv) {
  const args = []
  const flags = { json: false, quiet: false, yes: false, force: false, follow: false, port: null, lines: 30, wait: null }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--port' || arg === '-p') {
      flags.port = Number(argv[++i])
      continue
    }
    if (arg === '--json') { flags.json = true; continue }
    if (arg === '--quiet' || arg === '-q') { flags.quiet = true; continue }
    if (arg === '--yes' || arg === '-y') { flags.yes = true; continue }
    if (arg === '--force') { flags.force = true; continue }
    if (arg === '--follow' || arg === '-f') { flags.follow = true; continue }
    if (arg === '--lines' || arg === '-n') {
      flags.lines = Math.max(1, Number.parseInt(argv[++i], 10) || 30)
      continue
    }
    if (arg === '--wait') {
      flags.wait = Math.max(0, Number.parseInt(argv[++i], 10) || 0)
      continue
    }
    if (arg === '--help' || arg === '-h') { args.push('help'); continue }
    args.push(arg)
  }
  return { args, flags }
}

function createClient (port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Port không hợp lệ: ${port}`)
  }
  const base = `http://127.0.0.1:${port}`

  async function request (method, pathname, body, { timeout = 30000 } = {}) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeout)
    try {
      const response = await fetch(`${base}${pathname}`, {
        method,
        headers: body === undefined ? undefined : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal
      })
      const text = await response.text()
      let data = {}
      if (text) {
        try { data = JSON.parse(text) } catch { data = { raw: text } }
      }
      if (!response.ok) throw new Error(data?.error || `HTTP ${response.status}`)
      return data
    } catch (error) {
      if (error.name === 'AbortError') {
        throw new Error(`Daemon không phản hồi sau ${timeout}ms (${base})`)
      }
      if (error?.cause?.code === 'ECONNREFUSED' || /fetch failed/i.test(String(error.message))) {
        throw new Error(`Không kết nối được daemon tại ${base}. Chạy "start-bot.bat" trước.`)
      }
      throw error
    } finally {
      clearTimeout(timer)
    }
  }

  return {
    base,
    port,
    getState: () => request('GET', '/api/state'),
    post: (pathname, body, options) => request('POST', pathname, body ?? {}, options)
  }
}

function shortValue (value) {
  if (value === undefined) return 'undefined'
  if (typeof value === 'string') return value
  return JSON.stringify(value)
}

function printJson (value) {
  console.log(JSON.stringify(value, null, 2))
}

function resolveIndexes (selector, state) {
  return resolveBotIndexes(selector, state.bots ?? [])
}

function stateBot (state, index) {
  return (state.bots ?? []).find(bot => Number(bot.index) === Number(index))
}

function statusLabel (bot) {
  if (bot.miningActive) return 'mining'
  return bot.status || 'unknown'
}

function printBots (state, indexes) {
  if (!indexes.length) {
    console.log('Không có bot nào.')
    return
  }
  for (const index of indexes) {
    const bot = stateBot(state, index)
    if (!bot) continue
    const pos = bot.position
      ? `${bot.position.x.toFixed(2)},${bot.position.y.toFixed(2)},${bot.position.z.toFixed(2)}`
      : '-'
    const target = bot.target ? `${bot.target.x},${bot.target.y},${bot.target.z}` : '-'
    const flow = bot.lastFlowStep ? ` flow=${bot.lastFlowStep}` : ''
    console.log(`#${bot.index} ${String(bot.username).padEnd(14)} ${statusLabel(bot).padEnd(10)} pos=${pos.padEnd(20)} target=${target}${flow}`)
    const extras = []
    if (bot.currentServer) extras.push(`server=${bot.currentServer}`)
    if (bot.reconnectAttempts) extras.push(`reconnects=${bot.reconnectAttempts}`)
    if (bot.dailyActive) extras.push('daily=running')
    if (bot.lastError) extras.push(`error=${bot.lastError}`)
    if (extras.length) console.log(`   ${extras.join(' | ')}`)
  }
  console.log(`Tổng: ${state.online}/${state.maxBots} online, ${state.mining} mining.`)
}

function printChat (bot, limit) {
  const entries = (bot.chat ?? []).slice(-limit)
  if (!entries.length) {
    console.log(`#${bot.index} ${bot.username}: chưa có chat.`)
    return
  }
  for (const entry of entries) {
    const time = String(entry.time ?? '').slice(11, 19)
    const arrow = entry.dir === 'out' ? '>' : '<'
    console.log(`[${time}] ${arrow} ${entry.text}`)
  }
}

function logKey (entry) {
  return `${entry.time}|${entry.name}|${entry.level}|${entry.message}`
}

function printLogs (logs, limit) {
  for (const entry of logs.slice(-limit)) {
    console.log(`[${entry.time}] [${entry.name}] ${entry.message}`)
  }
}

async function forEachBot (client, state, indexes, action, pathname, bodyFor, options) {
  let last = null
  const failures = []
  for (const index of indexes) {
    try {
      const body = bodyFor ? bodyFor(index) : { index }
      last = await client.post(pathname, body, options)
      if (indexes.length > 1) console.log(`${action} bot ${index}`)
    } catch (error) {
      failures.push(`bot ${index}: ${error.message}`)
      console.error(`[bot ${index}] ${error.message}`)
    }
  }
  if (failures.length && failures.length === indexes.length) {
    throw new Error(failures.join('; '))
  }
  return last
}

async function startBots (client, state, indexes) {
  const all = indexes.length === (state.bots?.length ?? 0)
  if (all) {
    await client.post('/api/bot/start-all')
    console.log('Đã start tất cả bot (stagger 2.5s/bot).')
    return
  }
  if (indexes.length === 1) {
    await client.post('/api/bot/start', { index: indexes[0] })
    console.log(`Đã start bot ${indexes[0]}.`)
    return
  }
  const contiguous = indexes.every((index, i) => i === 0 || index === indexes[i - 1] + 1)
  if (contiguous) {
    await client.post('/api/bot/start-range', { startIndex: indexes[0], count: indexes.length })
    console.log(`Đã start bot ${indexes[0]}..${indexes[indexes.length - 1]} (stagger 2s/bot).`)
    return
  }
  for (const index of indexes) {
    await client.post('/api/bot/start', { index })
    console.log(`Đã start bot ${index}.`)
  }
}

async function stopBots (client, state, indexes) {
  const all = indexes.length === (state.bots?.length ?? 0)
  if (all) {
    await client.post('/api/bot/stop-all')
    console.log('Đã stop tất cả bot.')
    return
  }
  await forEachBot(client, state, indexes, 'Đã stop', '/api/bot/stop')
}

function configGet (client, flags, pathText) {
  return (async () => {
    let config
    try {
      const state = await client.getState()
      config = state.config
    } catch {
      config = sanitizeConfig(readConfigFile())
    }
    if (!pathText) {
      printJson(config)
      return
    }
    const value = getConfigPath(config, pathText)
    if (value === undefined) throw new Error(`Không tìm thấy config path: ${pathText}`)
    if (flags.json || typeof value === 'object') printJson(value)
    else console.log(shortValue(value))
  })()
}

async function configSet (client, pathText, rawValue) {
  if (!pathText) throw new Error('Thiếu đường dẫn: config set <path> <value>')
  if (rawValue === undefined) throw new Error('Thiếu giá trị: config set <path> <value>')

  // Config trên đĩa có thể đã mã hóa: giải mã ra plaintext để set/validate,
  // rồi mã hóa lại trước khi ghi — CLI không được phá bất biến này.
  const secrets = createSecrets(path.join(path.dirname(CONFIG_PATH), '.secrets', 'config.key'))
  const originalText = fs.readFileSync(CONFIG_PATH, 'utf8').replace(/^\uFEFF/, '')
  const current = decryptConfigSecrets(JSON.parse(originalText), secrets)
  const next = JSON.parse(JSON.stringify(current))
  const value = parseConfigValue(rawValue)

  setConfigPath(next, pathText, value)

  const problems = validateConfig(next)
  if (problems.length) {
    throw new Error(`Config không hợp lệ, không ghi:\n  - ${problems.join('\n  - ')}`)
  }

  writeConfigAtomic(CONFIG_PATH, encryptConfigSecrets(next, secrets))

  let live = false
  try {
    await client.getState()
    live = true
  } catch {}

  if (live) {
    try {
      await client.post('/api/config/reload')
    } catch (error) {
      // Rollback để daemon không chạy với config sai.
      try { fs.writeFileSync(CONFIG_PATH, originalText, 'utf8') } catch {}
      try { await client.post('/api/config/reload') } catch {}
      throw new Error(`Reload thất bại, đã rollback config: ${error.message}`)
    }
  }

  const shown = isSensitiveConfigPath(pathText) ? '***' : shortValue(value)
  console.log(`Đã cập nhật ${pathText} = ${shown}`)
  if (live) console.log('Daemon đã reload config (bot đang chạy nhận ngay).')
  else console.log('Daemon chưa chạy; thay đổi sẽ có hiệu lực khi start-bot.bat.')
}

async function followLogs (client, flags, selector) {
  let state = await client.getState()
  const allLogs = !selector || String(selector).toLowerCase() === 'all'
  const indexes = allLogs ? null : resolveIndexes(selector, state)
  const names = indexes
    ? indexes.map(index => stateBot(state, index)?.username).filter(Boolean)
    : null
  const filter = (logs) => names ? logs.filter(entry => names.includes(entry.name)) : logs
  let previous = filter(state.logs ?? []).slice(-flags.lines)
  printLogs(previous, flags.lines)
  let lastKey = previous.length ? logKey(previous[previous.length - 1]) : null
  console.log('--- đang theo dõi log, Ctrl+C để dừng ---')
  process.on('SIGINT', () => process.exit(0))
  while (true) {
    await sleep(1000)
    try {
      state = await client.getState()
    } catch (error) {
      console.error(`[logs] ${error.message}`)
      return
    }
    const logs = filter(state.logs ?? [])
    let start = 0
    if (lastKey) {
      const found = logs.findIndex(entry => logKey(entry) === lastKey)
      if (found >= 0) start = found + 1
    }
    const fresh = logs.slice(start)
    if (fresh.length) {
      printLogs(fresh, fresh.length)
      lastKey = logKey(fresh[fresh.length - 1])
    }
  }
}

async function main () {
  const { args, flags } = parseArgv(process.argv.slice(2))
  const command = String(args[0] ?? 'help').toLowerCase()
  const rest = args.slice(1)

  if (command === 'help') {
    console.log(HELP)
    return
  }

  const port = Number.isInteger(flags.port) && flags.port > 0
    ? flags.port
    : (Number(process.env.BOXMINING_PORT) || defaultPort())

  const client = createClient(port)

  if (command === 'ping') {
    try {
      const state = await client.getState()
      if (!flags.quiet) console.log(`OK ${client.base} - ${state.online}/${state.maxBots} online, ${state.mining} mining`)
    } catch (error) {
      if (!flags.quiet) throw error
      process.exitCode = 1
    }
    return
  }

  if (command === 'shutdown') {
    await client.post('/api/shutdown', {}, { timeout: 10000 })
    console.log(`Đã gửi lệnh dừng daemon tại ${client.base}.`)
    return
  }

  if (command === 'config') {
    const action = String(rest[0] ?? 'get').toLowerCase()
    if (action === 'get') return configGet(client, flags, rest[1])
    if (action === 'set') return configSet(client, rest[1], rest.slice(2).join(' '))
    if (action === 'reload') {
      await client.post('/api/config/reload')
      console.log('Đã reload config.')
      return
    }
    throw new Error(`Lệnh config không hợp lệ: ${action}. Dùng: config get|set|reload`)
  }

  const state = await client.getState()

  if (command === 'status' || command === 'bots') {
    const indexes = resolveIndexes(rest[0] ?? 'all', state)
    if (flags.json) {
      printJson({
        maxBots: state.maxBots,
        online: state.online,
        mining: state.mining,
        bots: indexes.map(index => stateBot(state, index)).filter(Boolean)
      })
      return
    }
    printBots(state, indexes)
    return
  }

  if (command === 'start') {
    await startBots(client, state, resolveIndexes(rest[0] ?? '1', state))
    return
  }

  if (command === 'stop') {
    await stopBots(client, state, resolveIndexes(rest[0] ?? '1', state))
    return
  }

  if (command === 'start-range') {
    const count = Number.parseInt(rest[0] ?? '', 10)
    if (!Number.isFinite(count) || count < 1) throw new Error('Dùng: start-range <count> [from]')
    const from = Number.parseInt(rest[1] ?? '1', 10) || 1
    await client.post('/api/bot/start-range', { startIndex: from, count })
    console.log(`Đã start ${count} bot từ account ${from} (stagger 2s/bot).`)
    return
  }

  if (command === 'flow' || command === 'restart-flow') {
    const indexes = resolveIndexes(rest[0] ?? '1', state)
    await forEachBot(client, state, indexes, 'Đã chạy lại flow cho', '/api/bot/restart-flow')
    if (indexes.length === 1) console.log(`Đã chạy lại flow cho bot ${indexes[0]}.`)
    return
  }

  if (command === 'daily') {
    const indexes = resolveIndexes(rest[0] ?? '1', state)
    await forEachBot(client, state, indexes, 'Đã yêu cầu daily cho', '/api/bot/daily', null, { timeout: 120000 })
    if (indexes.length === 1) console.log(`Đã yêu cầu daily cho bot ${indexes[0]}.`)
    return
  }

  if (command === 'recalibrate' || command === 'recal') {
    const indexes = resolveIndexes(rest[0] ?? '1', state)
    await forEachBot(client, state, indexes, 'Đã lấy vị trí hiện tại làm target cho', '/api/bot/recalibrate')
    if (indexes.length === 1) console.log(`Đã đặt target bot ${indexes[0]} theo vị trí hiện tại.`)
    return
  }

  if (command === 'target') {
    const selector = rest[0]
    if (!selector) throw new Error('Dùng: target <bot|all> <x> <y> <z> | target <bot> here')
    if (String(rest[1] ?? '').toLowerCase() === 'here') {
      const indexes = resolveIndexes(selector, state)
      await forEachBot(client, state, indexes, 'Đã đặt target cho', '/api/bot/recalibrate')
      return
    }
    if (rest.length < 4) throw new Error('Dùng: target <bot|all> <x> <y> <z>')
    const [x, y, z] = rest.slice(1, 4).map(Number)
    if (![x, y, z].every(Number.isFinite)) throw new Error('x, y, z phải là số')
    if (String(selector).toLowerCase() === 'all') {
      await client.post('/api/bot/target', { index: 'all', position: { x, y, z } })
      console.log(`Đã đặt target global = ${x}, ${y}, ${z}.`)
      return
    }
    const indexes = resolveIndexes(selector, state)
    for (const index of indexes) {
      await client.post('/api/bot/target', { index, position: { x, y, z } })
      console.log(`Đã đặt target bot ${index} = ${x}, ${y}, ${z}.`)
    }
    return
  }

  if (command === 'send' || command === 'send-all') {
    const selector = command === 'send-all' ? 'all' : rest[0]
    const commandParts = command === 'send-all' ? rest : rest.slice(1)
    const chatCommand = commandParts.join(' ').trim()
    if (!selector || !chatCommand) throw new Error('Dùng: send <bot> <lệnh...> | send-all <lệnh...>')
    const indexes = resolveIndexes(selector, state)
    const before = new Map()
    for (const index of indexes) {
      const bot = stateBot(state, index)
      before.set(index, (bot?.chat ?? []).length)
    }
    const failures = []
    for (const index of indexes) {
      try {
        await client.post('/api/bot/command', { index, command: chatCommand })
        console.log(`Đã gửi tới bot ${index}: ${chatCommand}`)
      } catch (error) {
        failures.push(`bot ${index}: ${error.message}`)
        console.error(`[bot ${index}] ${error.message}`)
      }
    }
    if (failures.length && failures.length === indexes.length) throw new Error(failures.join('; '))
    const wait = flags.wait ?? (indexes.length === 1 ? 1200 : 0)
    if (wait > 0) {
      await sleep(wait)
      const after = await client.getState()
      for (const index of indexes) {
        const bot = stateBot(after, index)
        if (!bot) continue
        const all = bot.chat ?? []
        const from = before.get(index) ?? 0
        const expected = all.length - from
        // chat chỉ giữ 100 entry; nếu đã bị cắt thì in 10 dòng cuối.
        const entries = expected > 0 ? all.slice(-expected) : all.slice(-10)
        const fresh = entries.filter(entry => entry.dir === 'in')
        if (fresh.length) {
          console.log(`Phản hồi bot ${bot.username}:`)
          for (const entry of fresh.slice(-10)) console.log(`  ${entry.text}`)
        }
      }
    }
    return
  }

  if (command === 'velocity') {
    const arg = String(rest[0] ?? '').toLowerCase()
    const enabled = ['on', 'true', '1', 'enable', 'enabled'].includes(arg)
    const disabled = ['off', 'false', '0', 'disable', 'disabled'].includes(arg)
    if (!enabled && !disabled) throw new Error('Dùng: velocity on|off')
    await client.post('/api/bot/toggle-velocity', { enabled })
    console.log(`Velocity ${enabled ? 'ON' : 'OFF'}.`)
    return
  }

  if (command === 'logs') {
    if (flags.follow) {
      await followLogs(client, flags, rest[0])
      return
    }
    const allLogs = !rest[0] || String(rest[0]).toLowerCase() === 'all'
    const indexes = allLogs ? null : resolveIndexes(rest[0], state)
    const names = indexes
      ? indexes.map(index => stateBot(state, index)?.username).filter(Boolean)
      : null
    const logs = names
      ? (state.logs ?? []).filter(entry => names.includes(entry.name))
      : (state.logs ?? [])
    printLogs(logs, flags.lines)
    return
  }

  if (command === 'chat') {
    const indexes = resolveIndexes(rest[0] ?? '1', state)
    for (const index of indexes) printChat(stateBot(state, index), flags.lines)
    return
  }

  throw new Error(`Lệnh không hợp lệ: ${command}. Chạy "start-bot.bat help" để xem danh sách lệnh.`)
}

main().catch((error) => {
  console.error(`[ERROR] ${error.message}`)
  process.exitCode = 1
})
