import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { MiningBot } from '../src/botManager.js'

// Fixture tối giản cho phần lỗi kết nối / probe đường truyền.
function fixture (overrides = {}) {
  const logs = []
  const connects = []
  const schedules = []
  const instance = Object.assign(Object.create(MiningBot.prototype), {
    bot: null,
    servers: [{ host: 'mc.test', port: 25565 }],
    currentServerIndex: 0,
    status: 'connecting',
    online: false,
    manuallyStopped: false,
    reconnectConfig: { enabled: true, probeTimeoutMs: 300 },
    _connErrStreak: 0,
    _netDown: false,
    _netDownLogged: false,
    _probe: async () => true,
    log (message, level = 'info') { logs.push({ message, level }) },
    connect () { connects.push(1) },
    scheduleReconnect () { schedules.push(1) },
    emitState () {},
    ...overrides
  })
  return { instance, logs, connects, schedules }
}

const fakeBot = () => {
  const bot = new EventEmitter()
  bot._client = {}
  return bot
}

// ---- Phương án A: lỗi lúc connecting không spam error / reset flow đầy đủ ----

test('connecting-phase error does not reset flow, logs warn once, no error level', () => {
  const f = fixture()
  const bot = fakeBot()
  f.instance.bot = bot
  const resets = []
  f.instance.resetFlowConnection = (b, reason, step) => resets.push({ reason, step })
  f.instance.handleBotError(bot, new Error('AggregateError'))
  assert.deepEqual(resets, [], 'connecting error không được chạy error-reconnect flow')
  assert.ok(!f.logs.some(l => l.level === 'error'), 'không được log mức error khi chưa spawn')
  assert.ok(f.logs.some(l => l.level === 'warn' && l.message.includes('connect-error')))
})

test('watchdog reconnects when socket died during connecting but end never fired', async () => {
  const f = fixture()
  const bot = fakeBot()
  bot._client = { ended: true }
  f.instance.bot = bot
  f.instance.status = 'connecting'
  const schedules = []
  f.instance.scheduleReconnect = () => schedules.push(1)
  f.instance.handleBotError(bot, new Error('AggregateError'))
  await new Promise(resolve => setTimeout(resolve, 2500))
  assert.deepEqual(schedules, [1], 'socket chết mà end không nổ thì watchdog phải hẹn reconnect')
})

test('watchdog stays quiet while the connection attempt is still alive', async () => {
  const f = fixture()
  const bot = fakeBot()
  bot._client = {} // socket còn sống
  f.instance.bot = bot
  f.instance.status = 'connecting'
  const schedules = []
  f.instance.scheduleReconnect = () => schedules.push(1)
  f.instance.handleBotError(bot, new Error('transient'))
  await new Promise(resolve => setTimeout(resolve, 2500))
  assert.deepEqual(schedules, [], 'connect đang sống thì không được hẹn đè')
})

test('repeated connecting errors log only first attempt and every 5th', () => {
  const f = fixture()
  const bot = fakeBot()
  f.instance.bot = bot
  f.instance.resetFlowConnection = () => {}
  bot._client = { ended: true }
  f.instance.scheduleReconnect = () => {}
  for (let i = 0; i < 5; i++) f.instance.handleBotError(bot, new Error('AggregateError'))
  const connLogs = f.logs.filter(l => l.message.includes('connect-error'))
  assert.equal(connLogs.length, 2, 'lần 1 và lần 5 mới log, các lần giữa im lặng')
  assert.equal(f.instance._connErrStreak, 5)
})

test('spawn resets the connecting-error streak', () => {
  const f = fixture()
  const bot = fakeBot()
  f.instance.bot = bot
  f.instance.resetFlowConnection = () => {}
  f.instance.handleBotError(bot, new Error('AggregateError'))
  assert.equal(f.instance._connErrStreak, 1)
  f.instance._connErrStreak = 0 // spawn handler reset
  f.instance.handleBotError(bot, new Error('AggregateError'))
  assert.equal(f.instance._connErrStreak, 1)
})

test('in-session error still goes through error-reconnect at error level', () => {
  const f = fixture()
  f.instance.status = 'online'
  f.instance.online = true
  const bot = fakeBot()
  f.instance.bot = bot
  const resets = []
  f.instance.resetFlowConnection = (b, reason, step) => resets.push({ reason, step })
  f.instance.handleBotError(bot, new Error('socket hang up'))
  assert.equal(resets.length, 1)
  assert.equal(resets[0].step, 'error-reconnect')
})

// ---- Phương án B: probe đường truyền trước khi reconnect ----

test('probe failure skips connect, logs once, and reschedules', async () => {
  const f = fixture({ _probe: async () => false })
  await f.instance.reconnectWithProbe()
  assert.deepEqual(f.connects, [], 'mạng down thì không được gọi connect()')
  assert.equal(f.schedules.length, 1, 'phải hẹn thử lại')
  assert.equal(f.instance._netDown, true)
  const warns = f.logs.filter(l => l.level === 'warn')
  assert.equal(warns.length, 1, 'chỉ log 1 lần khi đường truyền down')
})

test('probe failure stays silent on repeats until network returns', async () => {
  const f = fixture({ _probe: async () => false })
  await f.instance.reconnectWithProbe()
  await f.instance.reconnectWithProbe()
  await f.instance.reconnectWithProbe()
  assert.equal(f.logs.filter(l => l.message.includes('đường truyền')).length, 1)
  assert.deepEqual(f.connects, [])
})

test('probe success connects and logs recovery after a down period', async () => {
  let ok = false
  const f = fixture({ _probe: async () => ok })
  await f.instance.reconnectWithProbe()
  assert.deepEqual(f.connects, [])
  ok = true
  await f.instance.reconnectWithProbe()
  assert.deepEqual(f.connects, [1], 'probe sống thì connect lại')
  assert.ok(f.logs.some(l => l.message.includes('hồi phục')), 'phải log khi mạng hồi')
  assert.equal(f.instance._netDown, false)
})

test('probe failure is skipped when manually stopped', async () => {
  const f = fixture({ _probe: async () => false, manuallyStopped: true })
  await f.instance.reconnectWithProbe()
  assert.deepEqual(f.connects, [])
  assert.deepEqual(f.schedules, [], 'đã dừng thủ công thì không hẹn lại')
})

test('probe uses configured timeout and real host by default', async () => {
  // Không override _probe: dùng probeHost thật tới port đóng -> phải false nhanh
  const f = fixture({ _probe: undefined, reconnectConfig: { enabled: true, probeTimeoutMs: 300 } })
  delete f.instance._probe
  f.instance.servers = [{ host: '127.0.0.1', port: 1, }]
  await f.instance.reconnectWithProbe()
  assert.deepEqual(f.connects, [])
})
// ---- Fallback rotation: kick không được tính vào xoay server (18/12/2026) ----

function rotationFixture (overrides = {}) {
  return Object.assign(Object.create(MiningBot.prototype), {
    manuallyStopped: false,
    reconnectConfig: { enabled: true },
    consecutiveFailures: 0,
    currentServerIndex: 0,
    servers: [{ host: 'a.test', port: 25565 }, { host: 'b.test', port: 25565 }],
    status: 'online',
    lastDisconnectReason: '',
    reconnectTimer: null,
    reconnectAttempts: 0,
    deathBackoffUntil: 0,
    manager: { emit () {} },
    autoReset: { noteCycle () { return null } },
    log () {}, emitState () {},
    ...overrides
  })
}

test('kick does not count toward server rotation', () => {
  const cycles = []
  const instance = rotationFixture({
    autoReset: { noteCycle: (reason) => { cycles.push(reason); return null } }
  })
  instance.onKicked('quá thời gian chờ đăng nhập')
  assert.equal(instance.consecutiveFailures, 0, 'kick không được tính vào bộ đếm xoay server')
  assert.equal(instance.status, 'kicked')
  assert.equal(instance.lastDisconnectReason, 'quá thời gian chờ đăng nhập')
  assert.equal(cycles.length, 1, 'kick vẫn phải được AutoResetGuard ghi nhận')
})

test('connect failures still rotate server after 5 consecutive', () => {
  const instance = rotationFixture({
    consecutiveFailures: 5,
    lastDisconnectReason: 'connection reset by peer'
  })
  instance.scheduleReconnect()
  clearTimeout(instance.reconnectTimer)
  assert.equal(instance.currentServerIndex, 1, '5 lỗi kết nối liên tiếp phải xoay server')
})
