import fs from 'node:fs'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import mineflayer from 'mineflayer'
import pathfinderPkg from 'mineflayer-pathfinder'
import { lockVelocity, unlockVelocity } from './velocity.js'
import { FileLogger } from './logger.js'
import { setProcessGuardLogger } from './processGuard.js'
import { enableAura } from './aura.js'
import { parseBalance, BalanceTracker } from './balanceCheck.js'
import { probeHost } from './netProbe.js'
import { AutoResetGuard } from './autoReset.js'
import { redactSecrets } from './secrets.js'
import { writeConfigAtomic } from './configStore.js'
import { createSecrets, encryptConfigSecrets, decryptConfigSecrets } from './configCrypto.js'
import { sanitizeConfig, validateConfig } from './configSchema.js'

const { pathfinder, Movements, goals } = pathfinderPkg

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))

function errText (error) {
  if (!error) return 'unknown error'
  if (typeof error === 'string') return error
  const msg = error.message
  if (typeof msg === 'string' && msg) return msg
  return String(error) || 'unknown error'
}

function formatReason (reason) {
  if (typeof reason === 'string') return reason
  try {
    // Server thường kick bằng chat component {text, extra, ...} — bóc text cho gọn
    if (reason && typeof reason === 'object') {
      if (typeof reason.text === 'string' && reason.text) {
        const extra = Array.isArray(reason.extra)
          ? reason.extra.map((e) => typeof e === 'string' ? e : (e?.text ?? '')).join('')
          : ''
        return reason.text + extra
      }
      if (typeof reason.translate === 'string') return reason.translate
    }
    return JSON.stringify(reason)
  } catch { return String(reason) }
}

function isPermanentDisconnectReason (reason) {
  const text = String(reason ?? '').toLowerCase()
  return [
    'ban', 'blacklist', 'whitelist', 'not whitelisted',
    'invalid session', 'failed to verify username',
    'authentication servers are down', 'not authenticated', 'wrong password'
  ].some(pattern => text.includes(pattern))
}

function isNoisyPacketMessage (message) {
  const text = String(message ?? '').toLowerCase()
  return text.includes('partial packet') || text.includes('world_particles')
}

function isPacketParseError (error) {
  const msg = String(error?.message ?? '')
  const name = String(error?.name ?? '')
  const field = String(error?.field ?? '')
  return name === 'PartialReadError' ||
    msg.includes('PartialReadError') ||
    msg.includes('Parse error for') ||
    msg.includes('Serialization error for') ||
    msg.includes('Read error for undefined') ||
    field.includes('world_particles') ||
    msg.includes('world_particles')
}

function numberConfig (value, fallback) {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

function positiveIntConfig (value, fallback) {
  const parsed = Number.parseInt(value, 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

// Chuẩn khớp vị trí: Ô BLOCK LÂN CẬN + Y CHÂN.
// Bot thực tế hay đứng lệch 0.5-1 ô so với tọa độ cấu hình (vd target
// -12,64,-19 nhưng bot đứng -11.5,64,-17.5) mà vẫn /autoclick ngon.
// Nên khớp = cột block kề nhau (Chebyshev <= 1) + |Y chân - targetY| <= 1.
// Việc mining đúng/sai đã có server confirm qua chat làm gate chính.
// NOTE: chuẩn lỏng này giữ cho acc legacy (vd kietym). Acc strict
// (có verifyTolerance riêng, vd OnyxWard) dùng blockExact bên dưới.
function blockAligned (pos, target) {
  if (!pos || !target) return false
  if (!Number.isFinite(pos.x) || !Number.isFinite(pos.z)) return false
  if (!Number.isFinite(Number(target.x)) || !Number.isFinite(Number(target.z))) return false
  const nearColumn = Math.abs(Math.floor(pos.x) - Math.floor(Number(target.x))) <= 1 &&
    Math.abs(Math.floor(pos.z) - Math.floor(Number(target.z))) <= 1
  if (!nearColumn) return false
  const feetY = Math.floor(pos.y)
  return Math.abs(feetY - Number(target.y)) <= 1
}

// Chuẩn STRICT "đúng ô block": floor(X,Z) trùng khít + floor(Y chân) trùng.
// Dùng cho acc cấu hình verifyTolerance riêng (OnyxWard). Không thay thế
// blockAligned để tránh đổi hành vi acc legacy đang chạy ổn.
function blockExact (pos, target) {
  if (!pos || !target) return false
  if (!Number.isFinite(pos.x) || !Number.isFinite(pos.y) || !Number.isFinite(pos.z)) return false
  const tx = Number(target.x)
  const ty = Number(target.y)
  const tz = Number(target.z)
  if (![tx, ty, tz].every(Number.isFinite)) return false
  return Math.floor(pos.x) === Math.floor(tx) &&
    Math.floor(pos.z) === Math.floor(tz) &&
    Math.floor(pos.y) === Math.floor(ty)
}

// Acc nào có verifyTolerance hữu hạn thì chạy mode strict (đúng ô block).
function isStrictTarget (flow) {
  return Number.isFinite(Number(flow?.verifyTolerance)) && Number(flow.verifyTolerance) > 0
}

function verifyToleranceOf (flow) {
  const v = Number(flow?.verifyTolerance)
  return Number.isFinite(v) && v > 0 ? v : 0.6
}

function configureMovements (movements, flow = {}) {
  movements.canDig = false
  movements.allow1by1towers = false
  movements.allowParkour = flow.allowParkour !== false
  movements.allowSprinting = true
  movements.avoidWater = false
  return movements
}

function fixPhysicsCollisionPrecision (bot) {
  const physics = bot?.physics
  if (!physics || physics.playerHalfWidth !== 0.3) return false
  // Match the server's float32 player width when converted back to a double.
  physics.playerHalfWidth = Math.fround(0.6) / 2
  return true
}

// Giữ SỐ THẬP PHÂN của tọa độ (tọa độ chuẩn vanilla vd -11.280).
// Chỉ Number() + round 3 chữ số chống rác float, KHÔNG floor.
function normalizeTarget (tp) {
  if (!tp) return tp
  const out = { ...tp }
  for (const k of ['x', 'y', 'z']) {
    if (out[k] !== undefined && out[k] !== null && out[k] !== '') {
      const n = Number(out[k])
      if (Number.isFinite(n)) out[k] = Math.round(n * 1000) / 1000
    }
  }
  return out
}

// Merge flow riêng của account đè lên flow global.
// Thiếu field nào thì thừa hưởng global (targetPosition merge sâu).
function effectiveFlow (accountFlow, globalFlow) {
  const base = { ...(globalFlow ?? {}) }
  const over = accountFlow ?? {}
  const merged = { ...base, ...over }
  merged.targetPosition = { ...(base.targetPosition ?? {}), ...(over.targetPosition ?? {}) }
  // Giữ số thập phân của target (vd -11.453) — normalizeTarget chỉ round
  // 3 chữ số chống rác float, KHÔNG floor. GoalNear floor ở tầng pathfinder,
  // còn verify strict (blockExact) so trên floor nên decimals vẫn có nghĩa
  // cho nudge/log.
  if (merged.targetPosition && Object.keys(merged.targetPosition).length) {
    merged.targetPosition = normalizeTarget(merged.targetPosition)
  }
  return merged
}

class MiningBot {
  constructor ({ manager, index, username, password, auth, servers, serverVersion, flow, accountFlow, recovery, velocity, reconnect, daily, balCheck, autoReset, autoResetStateFile, processExit }) {
    this.autoResetConfig = autoReset || {}
    this.autoReset = new AutoResetGuard({ config: this.autoResetConfig, stateFile: autoResetStateFile || null })
    this.processExit = processExit || ((code) => process.exit(code))
    this.manager = manager
    this.index = index
    this.username = username
    this.password = password
    this.auth = auth || 'offline'
    this.servers = servers
    this.serverVersion = serverVersion
    this.globalFlow = flow
    this.accountFlow = accountFlow ?? null
    this.flow = effectiveFlow(this.accountFlow, this.globalFlow)
    this.recovery = recovery
    this.velocityConfig = velocity
    this.reconnectConfig = reconnect
    this.daily = daily || { enabled: true, command: '/daily', altCommand: '/nhanqua', slot: 4, guiTimeoutMs: 3000 }
    this.balCheckConfig = balCheck || {}
    this.balance = null
    this.balanceAt = null
    this._balFails = 0
    this._balTimer = null
    this._balWait = null
    this.balanceTracker = new BalanceTracker(this.balCheckConfig)

    this.bot = null
    this.status = 'stopped'
    this.online = false
    this.manuallyStopped = false
    this.flowRunning = false
    this.miningActive = false

    this.currentServerIndex = 0
    this.consecutiveFailures = 0
    this.reconnectTimer = null
    this.connectTimer = null
    this.reconnectAttempts = 0
    this.nextReconnectAt = null

    this.recoveryTimer = null
    this.recoveryAttempts = 0
    this.lastRecoveryAt = 0

    this.lastMessage = ''
    this.lastError = ''
    this.lastDisconnectReason = ''
    this.velocityEnabled = this.velocityConfig?.enabled !== false

    this.flowGeneration = 0
    this._lookDownInterval = null
    this._lookLockTimer = null
    this._activeMoveCancel = null
    this._nudging = false
    this.recoveryRunning = false
    this.lastChatAt = 0
    this.miningConfirmedAt = 0
    this.lastFlowStep = ''
    this.chatLog = []
    this.dailyActive = false
    this.dailyAt = null
    this.dailyResult = ''
    this.manualMiningStop = false
    this.lastLowHealthWarn = 0
    this.lastMineChatAt = 0
    this.driftStreak = 0
    this.lastDriftAt = 0
    this.recoveryBackoffUntil = 0
    this.deathReconnectPending = false
    this.deathTimes = []
    this.deathCount = 0
    this.totalReconnects = 0
    this.lastDeathAt = null
    this.deathBackoffUntil = 0
    this.farmingSince = null
  }

  pushChat (text, dir = 'in') {
    const clean = redactSecrets(text)
    if (!clean) return
    // Bỏ qua spam packet đã lọc ở nơi khác, giữ đúng chat server gửi
    const entry = { time: new Date().toISOString(), dir, text: clean }
    this.chatLog.push(entry)
    if (this.chatLog.length > 100) this.chatLog.splice(0, this.chatLog.length - 100)
    this.lastMessage = clean
    try { this.manager.emit('chat', { index: this.index, username: this.username, ...entry }) } catch {}
  }

  clearChat () {
    this.chatLog = []
    return this.getState()
  }

  log (message, level = 'info') {
    this.manager.log(this.username, redactSecrets(message), level)
  }

  getState () {
    const bot = this.bot
    const tp = this.flow?.targetPosition
    return {
      index: this.index,
      username: this.username,
      status: this.status,
      online: this.online,
      flowRunning: this.flowRunning,
      miningActive: this.miningActive,
      deathCount: this.deathCount,
      totalReconnects: this.totalReconnects,
      lastDeathAt: this.lastDeathAt,
      farmingSince: this.miningActive ? this.farmingSince : null,
      miningConfirmedAt: this.miningConfirmedAt || null,
      lastFlowStep: this.lastFlowStep || '',
      recoveryAttempts: this.recoveryAttempts,
      recoveryRunning: this.recoveryRunning,
      dailyActive: this.dailyActive,
      dailyAt: this.dailyAt,
      dailyResult: this.dailyResult || '',
      balance: this.balance,
      balanceAt: this.balanceAt,
      flatStreak: this.balanceTracker?.flatStreak ?? 0,
      balCheckEnabled: this.balCheckEnabled(),
      warpSlot: this.flow?.warpSlot ?? 16,
      target: tp ? { x: Number(tp.x), y: Number(tp.y), z: Number(tp.z) } : null,
      targetRadius: this.flow?.targetRadius ?? 1.5,
      verifyTolerance: Number.isFinite(Number(this.flow?.verifyTolerance)) ? Number(this.flow.verifyTolerance) : null,
      nudgeTimeoutMs: Number.isFinite(Number.parseInt(this.flow?.nudgeTimeoutMs, 10)) ? Number.parseInt(this.flow.nudgeTimeoutMs, 10) : null,
      strict: isStrictTarget(this.flow),
      autoCheckAura: this.flow?.autoCheckAura !== false,
      velocityEnabled: this.velocityEnabled,
      currentServer: this.servers[this.currentServerIndex]?.host ?? '',
      reconnectAttempts: this.reconnectAttempts,
      nextReconnectAt: this.nextReconnectAt,
      lastMessage: this.lastMessage,
      lastError: this.lastError,
      lastDisconnectReason: this.lastDisconnectReason,
      health: bot?.health ?? null,
      food: bot?.food ?? null,
      position: bot?.entity?.position
        ? {
            x: Number(bot.entity.position.x.toFixed(2)),
            y: Number(bot.entity.position.y.toFixed(2)),
            z: Number(bot.entity.position.z.toFixed(2))
          }
        : null,
      chat: this.chatLog.slice(-30)
    }
  }

  isBotValid (gen) {
    if (gen !== this.flowGeneration) return false
    if (this.deathReconnectPending) return false
    if (this.manuallyStopped) return false
    if (!this.bot || this.bot._client?.ended) return false
    return true
  }

  // Tính lại flow đã merge sau khi config đổi (global hoặc override riêng)
  syncFlow (accountFlow, globalFlow) {
    if (accountFlow !== undefined) this.accountFlow = accountFlow ?? null
    if (globalFlow !== undefined) this.globalFlow = globalFlow
    this.flow = effectiveFlow(this.accountFlow, this.globalFlow)
  }

  async safeChat (message, minIntervalMs = 1000) {
    const bot = this.bot
    const gen = this.flowGeneration
    if (!bot || bot._client?.ended) throw new Error('Bot is not online')
    const now = Date.now()
    const wait = minIntervalMs - (now - this.lastChatAt)
    if (wait > 0) await sleep(wait)
    if (bot !== this.bot || bot._client?.ended || gen !== this.flowGeneration || this.deathReconnectPending || this.manuallyStopped) {
      throw new Error('Chat cancelled: bot stopped or connection/flow changed')
    }
    this.lastChatAt = Date.now()
    this.pushChat(message, 'out')
    this.log(`chat: ${message}`)
    bot.chat(message)
    this.emitState()
  }

  start () {
    if (this.bot && !this.bot._client?.ended) {
      this.log('start skipped: already running')
      return
    }
    this.manuallyStopped = false
    this.reconnectAttempts = 0
    this.nextReconnectAt = null
    this.consecutiveFailures = 0
    this.currentServerIndex = 0
    this.connect()
  }

  stop () {
    this.manuallyStopped = true
    this.flowRunning = false
    this.miningActive = false
    this.recoveryRunning = false
    this.dailyActive = false
    this.stopRecoveryMonitor()
    this.stopBalanceCheck()
    this.balanceTracker?.reset()
    this.flowGeneration++
    this.cancelMovement('stopped')
    this.removeLookDownListeners()
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    if (this.connectTimer) clearTimeout(this.connectTimer)
    this.reconnectTimer = null
    this.connectTimer = null
    this.nextReconnectAt = null
    if (this.bot && !this.bot._client?.ended) {
      try {
        this.bot.quit('Stopped from dashboard')
        this.bot.removeAllListeners()
        this.bot.on('error', () => {})
        try { this.bot._client?.socket?.destroy() } catch {}
      } catch {}
    }
    this.bot = null
    this.online = false
    this.status = 'stopped'
    this.log('stopped')
  }

  connect () {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
    this.nextReconnectAt = null
    this.teardownBot()
    this.deathReconnectPending = false
    const server = this.servers[this.currentServerIndex]
    if (!server) {
      this.log('no server available', 'error')
      return
    }

    this.status = 'connecting'
    this.manager.emit('state')

    let bot
    try {
      bot = mineflayer.createBot({
        host: server.host,
        port: server.port,
        username: this.username,
        password: this.password,
        version: this.serverVersion || false,
        auth: this.auth,
        // Tắt handler console.log(err) mặc định của mineflayer (loader.js:
        // bot.on('error', console.log)) — nếu không mỗi packet world_particles
        // lỗi sẽ spam stack ra console. Lỗi vẫn tới handler riêng bên dưới
        // và đã được lọc bởi isPacketParseError.
        hideErrors: true,
        logErrors: false
      })
    } catch (error) {
      this.lastError = errText(error)
      this.log(`bot creation failed: ${this.lastError}`, 'error')
      this.consecutiveFailures++
      this.scheduleReconnect()
      return
    }

    this.bot = bot
    bot.loadPlugin(pathfinder)
    this.log(`connecting to ${server.host}:${server.port}`)

    const connectTimeoutMs = positiveIntConfig(this.reconnectConfig?.connectTimeoutMs, 120000)
    if (this.connectTimer) clearTimeout(this.connectTimer)
    this.connectTimer = setTimeout(() => {
      this.connectTimer = null
      if (this.manuallyStopped || this.status !== 'connecting') return
      if (this.bot !== bot || bot._client?.ended) return
      this.log(`connect timed out after ${connectTimeoutMs}ms`, 'warn')
      this.consecutiveFailures++
      this.teardownBot()
      this.scheduleReconnect()
    }, connectTimeoutMs)
    if (this.connectTimer.unref) this.connectTimer.unref()

    bot.once('spawn', async () => {
      if (this.connectTimer) clearTimeout(this.connectTimer)
      this.connectTimer = null
      this.status = 'online'
      this.online = true
      this._connErrStreak = 0
      this._netDown = false
      this._netDownLogged = false
      this.reconnectAttempts = 0
      this.nextReconnectAt = null
      this.lastDisconnectReason = ''
      this.lastError = ''
      this.consecutiveFailures = 0
      this.autoReset?.noteSpawn()
      this.log('spawned')
      if (fixPhysicsCollisionPrecision(bot)) {
        this.log(`physics collision precision adjusted (playerHalfWidth=${bot.physics.playerHalfWidth})`)
      }
      this.emitState()

      if (this.velocityEnabled) {
        lockVelocity(bot)
        this.log('velocity lock enabled')
      }

      try {
        await this.runFlow()
      } catch (error) {
        if (bot !== this.bot || bot._client?.ended) return
        this.resetFlowConnection(bot, `flow error: ${errText(error)}`)
      }
    })

    bot.on('messagestr', (message) => {
      if (isNoisyPacketMessage(message)) return
      this.pushChat(message, 'in')
      this.emitState()
      this.handleMiningMessage(message)
    })

    bot.on('death', () => this.handleFarmDeath(bot))

    bot.on('kicked', (reason) => this.onKicked(reason))

    bot.on('error', (error) => {
      if (bot !== this.bot) return
      if (isNoisyPacketMessage(errText(error))) return
      if (isPacketParseError(error)) return
      this.handleBotError(bot, error)
    })

    bot.on('end', (reason) => {
      if (bot !== this.bot) return
      if (this.connectTimer) clearTimeout(this.connectTimer)
      this.connectTimer = null
      const wasConnecting = this.status === 'connecting'
      if (wasConnecting) this.consecutiveFailures++
      this.status = 'stopped'
      this.online = false
      this.flowRunning = false
      this.miningActive = false
      this.recoveryRunning = false
      this.dailyActive = false
      this.stopRecoveryMonitor()
      try { unlockVelocity(bot) } catch {}
      this.removeLookDownListeners()
      this.flowGeneration++
      this.lastDisconnectReason = typeof reason === 'string' && reason
        ? reason
        : (this.lastDisconnectReason || 'connection closed')
      this.log(`ended: ${this.lastDisconnectReason}`)
      this.emitState()
      if (!this.manuallyStopped) this.scheduleReconnect()
    })
  }

  teardownBot () {
    // Dừng mọi attempt moveToTarget còn treo trước khi gỡ listener.
    this.cancelMovement('bot teardown')
    this.stopBalanceCheck()
    const old = this.bot
    if (!old) return
    try { unlockVelocity(old) } catch {}
    try {
      old.removeAllListeners()
      old.on('error', () => {})
      try { old.quit() } catch {}
      try { old._client?.socket?.destroy() } catch {}
    } catch {}
    if (this.bot === old) this.bot = null
  }

  handleFarmDeath (bot) {
    if (bot !== this.bot || this.manuallyStopped || this.deathReconnectPending) return
    if (this.manualMiningStop || (!this.miningActive && !this.recoveryRunning)) return

    const now = Date.now()
    this.deathCount = (this.deathCount || 0) + 1
    this.lastDeathAt = now
    this.farmingSince = null
    this.deathTimes = (this.deathTimes || []).filter(time => now - time < 10 * 60 * 1000)
    this.deathTimes.push(now)
    if (this.deathTimes.length >= 3) {
      this.deathBackoffUntil = now + 2 * 60 * 1000
      this.log('death: chết ít nhất 3 lần/10 phút; chờ tối thiểu 2 phút trước khi rejoin', 'error')
    }
    this.resetFlowConnection(bot, 'death while AFK farming', 'death-reconnect')
  }

  // Invalidate the old session before teardown: pending actions must never
  // send commands to the new connection. Only this path schedules reconnect.
  // Lỗi bot error: phân biệt lỗi lúc CHƯA spawn (thường là mạng/đường truyền
  // chết — AggregateError/ECONNREFUSED...) với lỗi giữa phiên. lúc connecting
  // thì không spam "error-reconnect" mức error mỗi attempt: log lần 1 và mỗi
  // lần thứ 5, phần còn lại im lặng (reconnect vẫn được 'end' handler lên lịch).
  handleBotError (bot, error) {
    if (!this.online && this.status === 'connecting') {
      this._connErrStreak = (this._connErrStreak ?? 0) + 1
      if (this._connErrStreak === 1 || this._connErrStreak % 5 === 0) {
        this.log(`connect-error: ${errText(error)} (chưa spawn — có thể do đường truyền; attempt #${this._connErrStreak})`, 'warn')
      }
      // Watchdog: thường 'end' sẽ nổ ngay sau error và tự lên lịch reconnect.
      // Nếu 2.5s sau socket đã chết mà reconnectTimer vẫn trống -> tự hẹn
      // (scheduleReconnect có guard chống hẹn trùng).
      const watchdog = setTimeout(() => {
        if (this._connErrWatchdog === watchdog) this._connErrWatchdog = null
        if (this.manuallyStopped || this.bot !== bot || this.status !== 'connecting') return
        if (bot._client?.ended && !this.reconnectTimer) this.scheduleReconnect()
      }, 2500)
      if (watchdog.unref) watchdog.unref()
      if (this._connErrWatchdog) clearTimeout(this._connErrWatchdog)
      this._connErrWatchdog = watchdog
      return
    }
    this.resetFlowConnection(bot, `bot error: ${errText(error)}`, 'error-reconnect')
  }

  // Probe đường truyền TRƯỚC khi reconnect: mạng WiFi chết thì connect() chỉ
  // tổn thời gian và spawn log error. down thì im lặng (log 1 lần) và hẹn lại.
  async reconnectWithProbe () {
    if (this.manuallyStopped) return
    const server = this.servers[this.currentServerIndex]
    const timeoutMs = Math.max(500, numberConfig(this.reconnectConfig?.probeTimeoutMs, 4000))
    const probe = this._probe ?? ((host, port) => probeHost(host, port, timeoutMs))
    let up = true
    if (server) {
      try {
        up = await probe(server.host, server.port)
      } catch {
        up = false
      }
    }
    if (this.manuallyStopped) return
    if (!up) {
      this._netDown = true
      if (!this._netDownLogged) {
        this._netDownLogged = true
        this.log('không connect được server (đường truyền down hoặc server/chrome chưa sống) — tạm dừng attempt, sẽ tự kết nối lại khi hồi phục', 'warn')
      }
      this.scheduleReconnect()
      return
    }
    if (this._netDown) {
      this._netDown = false
      this._netDownLogged = false
      this.log('đường truyền hồi phục — kết nối lại')
    }
    try {
      this.connect()
    } catch (error) {
      this.log(`reconnect failed: ${errText(error)}`, 'error')
      this.scheduleReconnect()
    }
  }

  resetFlowConnection (bot, reason, step = 'error-reconnect') {
    if (!bot || bot !== this.bot || this.manuallyStopped || this.deathReconnectPending) return
    this.deathReconnectPending = true
    this.flowGeneration++
    this.flowRunning = false
    this.miningActive = false
    this.recoveryRunning = false
    this.dailyActive = false
    this.online = false
    this.status = 'stopped'
    this.lastFlowStep = step
    this.lastDisconnectReason = reason
    this.lastError = step === 'death-reconnect' ? '' : reason
    this.farmingSince = null
    this.miningConfirmedAt = 0
    this.lastMiningResult = 'cancelled'
    this.lastMineChatAt = 0
    this.lastChatAt = 0
    this.recoveryAttempts = 0
    this.lastRecoveryAt = 0
    this.driftStreak = 0
    this.lastDriftAt = 0
    this.recoveryBackoffUntil = 0
    this._nudging = false
    if (this.connectTimer) clearTimeout(this.connectTimer)
    this.connectTimer = null
    this.stopRecoveryMonitor()
    this.removeLookDownListeners()
    this.stopBalanceCheck()
    this.balanceTracker?.reset()
    this.cancelMovement('flow reset')
    try { bot.pathfinder?.stop() } catch {}
    try { bot.clearControlStates() } catch {}
    this.log(`${step}: ${reason}; ngắt kết nối và chạy lại toàn bộ flow sau reconnect`, step === 'death-reconnect' ? 'warn' : 'error')
    // Chỉ error-reconnect mới tính vào kick-loop circuit breaker; death đã có
    // backoff riêng (deathBackoffUntil 3 lần/10 phút).
    if (step === 'error-reconnect') this.handleAutoResetCycle(reason)

    // teardown gỡ listener end, vì vậy chủ động lên lịch reconnect đúng một lần.
    // Không dùng stop(): stop đánh dấu dừng thủ công và chặn reconnect.
    this.teardownBot()
    this.scheduleReconnect()
    if (!this.reconnectConfig?.enabled) {
      this.log('auto reconnect đang tắt; bot đã ngắt kết nối, cần Start thủ công', 'warn')
    }
    this.emitState()
  }

  async runFlow () {
    if (this.flowRunning) return
    if (this.dailyActive) {
      this.log('flow skipped (daily running)', 'warn')
      return
    }
    this.flowRunning = true
    this.manualMiningStop = false
    const gen = ++this.flowGeneration
    this.emitState()

    try {
      const cfg = this.flow
      const cmdDelay = numberConfig(cfg.commandDelayMs, 2500)
      const settleDelay = numberConfig(cfg.settleDelayMs, 3000)

      this.log('flow started')
      this.lastFlowStep = 'login'

      if (!this.isBotValid(gen)) return

      for (const cmd of cfg.loginCommands ?? []) {
        if (!this.isBotValid(gen)) return
        await this.safeChat(cmd, Math.max(1000, cmdDelay))
        await sleep(cmdDelay)
      }

      if (!this.isBotValid(gen)) return
      await sleep(settleDelay)

      if (!this.isBotValid(gen)) return
      this.lastFlowStep = 'server-command'
      const beforePos = this.bot.entity?.position?.clone() ?? null
      await this.safeChat(cfg.serverCommand, 1000)

      const teleported = await this.waitForTeleportChange(beforePos, 30000, gen)
      if (!this.isBotValid(gen)) return
      if (!teleported) return this.abortFlow(gen, 'No teleport detected after serverCommand')
      await sleep(settleDelay)

      if (!this.isBotValid(gen)) return
      // Account không có aura (hoặc server không hỗ trợ) có thể tắt bước này
      // để flow không bị abort vì không mở được GUI / không thấy ender_eye.
      if (cfg.autoCheckAura === false) {
        this.lastFlowStep = 'aura-skipped'
        this.log('aura-check skipped (autoCheckAura=false cho tài khoản này)')
        this.emitState()
      } else {
        this.lastFlowStep = 'aura-check'
        this.emitState()
        const auraBot = this.bot
        try {
          const auraEnabled = await enableAura(auraBot, {
            isValid: () => this.bot === auraBot && this.isBotValid(gen),
            sendCommand: async (command) => {
              const wait = 1000 - (Date.now() - this.lastChatAt)
              if (wait > 0) await sleep(wait)
              if (this.bot !== auraBot || !this.isBotValid(gen)) return
              await this.safeChat(command, 0)
            },
            log: (message, level) => this.log(message, level)
          })
          if (!auraEnabled) return this.abortFlow(gen, 'Không thể bật aura')
        } catch (error) {
          if (!this.isBotValid(gen)) return
          return this.abortFlow(gen, error.message)
        }
      }

      if (!this.isBotValid(gen)) return
      this.lastFlowStep = 'hotbar-check'
      this.bot.setQuickBarSlot(cfg.hotbarSlot ?? 0)
      await sleep(500)

      if (!this.isBotValid(gen)) return
      const wantTool = cfg.requiredTool ?? 'netherite_shovel'
      const heldOk = this.isHoldingTool(wantTool)
      if (!heldOk) {
        this.log(`warning: not holding ${wantTool}, retrying slot set`, 'warn')
        this.bot.setQuickBarSlot(cfg.hotbarSlot ?? 0)
        await sleep(800)
        if (!this.isBotValid(gen)) return
        if (!this.isHoldingTool(wantTool)) {
          if (!this.isBotValid(gen)) return
          return this.abortFlow(gen, `Không cầm đúng ${wantTool} (held=${this.bot.heldItem?.name ?? 'empty'})`)
        }
      }

      if (!this.isBotValid(gen)) return
      this.lastFlowStep = 'warp-gui'
      await this.safeChat(cfg.warpCommand, 1000)
      const windowOpened = await this.waitForWindow((cfg.guiOpenDelayMs ?? 1500) + 3000, gen)

      if (!this.isBotValid(gen)) return
      if (windowOpened) {
        const title = this.windowTitleText(this.bot.currentWindow)
        this.log(`warp GUI opened (title="${title}")`)
        // Verify slot exists and has an item before clicking
        const slotIndex = cfg.warpSlot ?? 16
        const win = this.bot.currentWindow
        const slotCount = Number(win?.slotCount ?? win?.slots?.length ?? 0)
        if (slotCount > 0 && (slotIndex < 0 || slotIndex >= slotCount)) {
          this.log(`warning: warp slot ${slotIndex} out of range for "${title}" (${slotCount} slots). Expected ${slotCount > 9 ? 'chest-like' : 'dispenser-like'} GUI — check warpSlot config`, 'warn')
          try { this.bot.closeWindow(win) } catch {}
          return this.abortFlow(gen, `Warp slot ${slotIndex} out of range (${slotCount} slots)`)
        } else {
          const slot = win?.slots?.[slotIndex]
          const slotName = slot?.name ?? 'empty'
          const slotLabel = this.slotLabelText(slot)
          if (!slot || !slot.name || slot.name === 'air') {
            return this.abortFlow(gen, `Warp slot ${slotIndex} is empty/air (title="${title}")`)
          } else {
            this.log(`warp slot ${slotIndex}: ${slotName} "${slotLabel}"`)
          }
          this.log(`clicking warp slot ${slotIndex}`)
          try {
            await this.bot.clickWindow(slotIndex, 0, 0)
            await sleep(cfg.clickDelayMs ?? 600)
          } catch (err) {
            return this.abortFlow(gen, `warp click failed: ${err.message}`)
          }
          if (!this.isBotValid(gen)) return
          try { this.bot.closeWindow(this.bot.currentWindow) } catch {}
        }
        await sleep(500)
      } else {
        return this.abortFlow(gen, 'GUI did not open for warps')
      }

      if (!this.isBotValid(gen)) return
      this.lastFlowStep = 'settle-after-warp'
      const beforeWarpPos = this.bot.entity?.position?.clone() ?? null
      await sleep(settleDelay)
      if (!this.isBotValid(gen)) return
      // Warp via GUI usually teleports; log if position barely changed
      if (beforeWarpPos && this.bot.entity?.position) {
        const moved = beforeWarpPos.distanceTo(this.bot.entity.position)
        if (moved < 1) this.log('warning: position unchanged after warp click (maybe wrong slot?)', 'warn')
      }

      if (!this.isBotValid(gen)) return
      this.lastFlowStep = 'move-to-target'
      const reached = await this.moveToTarget(gen)
      if (!this.isBotValid(gen)) return
      if (!reached) {
        const t = cfg.targetPosition ?? {}
        const hint = isStrictTarget(cfg)
          ? `move failed (target ${t.x},${t.y},${t.z}, strict đúng block). Ô target có thể không đứng được — kiểm tra warp slot hoặc recalibrate bằng Set Pos.`
          : `move failed (target ${t.x},${t.y},${t.z}). Kiểm tra warp slot đúng chưa / target đứng được không?`
        return this.abortFlow(gen, hint)
      }

      if (!this.isBotValid(gen)) return
      this.lastFlowStep = 'look-down'
      await this.lookDown()

      if (!this.isBotValid(gen)) return
      this.lastFlowStep = 'start-mining'
      const miningOk = await this.startMining(gen)
      if (!this.isBotValid(gen)) return
      if (!miningOk) {
        return this.abortFlow(gen, `mining không được xác nhận (${this.lastMiningResult}): "${String(this.lastMessage).slice(0, 100)}". Kiểm tra vị trí đứng/tool.`)
      }

      this.lastFlowStep = 'done'
      this.log('flow complete')
    } catch (error) {
      return this.abortFlow(gen, `flow error: ${errText(error)}`)
    } finally {
      if (gen === this.flowGeneration) {
        this.flowRunning = false
        this.emitState()
      }
    }
  }

  abortFlow (gen, reason) {
    if (!this.isBotValid(gen)) return
    this.resetFlowConnection(this.bot, reason)
  }

  buildMovements () {
    return configureMovements(new Movements(this.bot), this.flow)
  }

  emitState () {
    this.manager.emit('state')
  }

  isHoldingTool (wantTool) {
    const held = this.bot?.heldItem
    if (!held) return false
    if (!wantTool) return true
    return String(held.name ?? '').includes(wantTool)
  }

  textOfComponent (comp, depth = 0) {
    if (comp == null) return ''
    if (typeof comp === 'string') return comp
    if (depth > 4) return ''
    try {
      // Gói NBT của 1.21: {type:'compound',value:{...}} / {type:'string',value:'...'}
      if (typeof comp.type === 'string' && 'value' in comp) {
        const v = comp.value
        if (comp.type === 'string') return typeof v === 'string' ? v : this.textOfComponent(v, depth + 1)
        if (comp.type === 'compound' && v && typeof v === 'object') {
          const parts = []
          for (const k of ['text', 'translate']) {
            if (v[k] !== undefined) parts.push(this.textOfComponent(v[k], depth + 1))
          }
          if (Array.isArray(v.extra)) parts.push(v.extra.map((e) => this.textOfComponent(e, depth + 1)).join(''))
          if (Array.isArray(v.with)) parts.push(v.with.map((e) => this.textOfComponent(e, depth + 1)).join(','))
          const joined = parts.filter(Boolean).join('')
          if (joined) return joined
          return this.textOfComponent(v.text ?? v.translate ?? '', depth + 1)
        }
        return this.textOfComponent(v, depth + 1)
      }
      // prismarine-chat JSON message
      if (typeof comp.toString === 'function' && comp.type) {
        const s = String(comp)
        if (s && s !== '[object Object]') return s
      }
      if (typeof comp.text === 'string') {
        const extra = Array.isArray(comp.extra) ? comp.extra.map((e) => this.textOfComponent(e, depth + 1)).join('') : ''
        return comp.text + extra
      }
      if (typeof comp.translate === 'string') {
        const withArgs = Array.isArray(comp.with) ? comp.with.map((e) => this.textOfComponent(e, depth + 1)).join(',') : ''
        return withArgs ? `${comp.translate}(${withArgs})` : comp.translate
      }
      const s = JSON.stringify(comp)
      return s.length > 120 ? s.slice(0, 120) + '…' : s
    } catch {
      return ''
    }
  }

  windowTitleText (win) {
    const t = win?.title
    const text = this.textOfComponent(t)
    return text || '(unknown)'
  }

  slotLabelText (slot) {
    try {
      const comp = slot?.nbt?.value?.display?.value?.Name?.value
      if (!comp) return ''
      if (typeof comp === 'string') {
        try {
          const parsed = JSON.parse(comp)
          return this.textOfComponent(parsed)
        } catch {
          return comp.slice(0, 60)
        }
      }
      return this.textOfComponent(comp)
    } catch {
      return ''
    }
  }

  waitForWindow (timeoutMs = 4500, gen = null) {
    const bot = this.bot
    if (!bot || bot._client?.ended) return Promise.resolve(false)
    if (bot.currentWindow) return Promise.resolve(true)
    return new Promise((resolve) => {
      let done = false
      let poll = null
      const finish = (val) => {
        if (done) return
        done = true
        clearTimeout(timer)
        if (poll) clearInterval(poll)
        try { bot.removeListener('windowOpen', onOpen) } catch {}
        resolve(val)
      }
      const onOpen = () => finish(true)
      bot.once('windowOpen', onOpen)
      const timer = setTimeout(() => finish(!!bot?.currentWindow), timeoutMs)
      if (timer.unref) timer.unref()
      // Gen changed -> abort early via polling
      if (gen != null) {
        poll = setInterval(() => {
          if (gen !== this.flowGeneration || !this.bot || this.bot._client?.ended) {
            finish(false)
          } else if (this.bot.currentWindow) {
            finish(true)
          }
        }, 200)
      }
    })
  }

  waitForTeleportChange (beforePos, timeoutMs = 30000, gen = null) {
    const bot = this.bot
    if (!bot || bot._client?.ended) return Promise.resolve(false)
    return new Promise((resolve) => {
      let done = false
      const client = bot._client
      const finish = (val) => {
        if (done) return
        done = true
        clearTimeout(timer)
        try { bot.removeListener('forcedMove', onMove) } catch {}
        try { client?.removeListener('teleport_confirm', onMove) } catch {}
        resolve(val)
      }
      const hasMoved = () => {
        try {
          if (!bot.entity?.position || !beforePos) return false
          return bot.entity.position.distanceTo(beforePos) > 3
        } catch { return false }
      }
      const onMove = () => {
        // Debounce: teleport may fire before position applied
        setTimeout(() => { if (hasMoved()) finish(true) }, 300)
      }
      try {
        bot.on('forcedMove', onMove)
        bot._client?.on('teleport_confirm', onMove)
      } catch {}
      // Poll position in case events are missed (some servers use relative moves)
      const poll = setInterval(() => {
        if (gen != null && gen !== this.flowGeneration) {
          clearInterval(poll)
          finish(false)
          return
        }
        if (!this.bot || this.bot._client?.ended) {
          clearInterval(poll)
          finish(false)
          return
        }
        if (hasMoved()) {
          clearInterval(poll)
          finish(true)
        }
      }, 500)
      const timer = setTimeout(() => {
        clearInterval(poll)
        finish(hasMoved())
      }, timeoutMs)
      if (timer.unref) timer.unref()
    })
  }

  waitForTeleport (timeoutMs = 30000) {
    const before = this.bot?.entity?.position?.clone() ?? null
    return this.waitForTeleportChange(before, timeoutMs, null)
  }

  cancelMovement (reason = 'cancelled') {
    const cancel = this._activeMoveCancel
    this._activeMoveCancel = null
    if (cancel) {
      try { cancel(reason) } catch {}
    }
  }

  async moveToTarget (gen = null) {
    const bot = this.bot
    if (!bot || bot._client?.ended || !bot.entity) return false

    const target = this.flow.targetPosition
    const radius = this.flow.targetRadius ?? 1.5
    if (!target) return false
    const strict = isStrictTarget(this.flow)
    const verifyTol = verifyToleranceOf(this.flow)
    const goal = strict
      ? new goals.GoalBlock(Math.floor(Number(target.x)), Math.floor(Number(target.y)), Math.floor(Number(target.z)))
      : new goals.GoalNear(target.x, target.y, target.z, radius)

    this.log(`moving to ${target.x}, ${target.y}, ${target.z} (pathR=${strict ? 'exact block' : radius}${strict ? `, tol=${verifyTol}` : ''})`)
    bot.pathfinder.setMovements(this.buildMovements())

    const timeoutMs = positiveIntConfig(this.flow.moveTimeoutMs, 60000)
    const stuckAfterMs = positiveIntConfig(this.flow.moveStuckMs, 6000)
    // Poll đủ nhanh so với ngưỡng stuck (tối đa 1s như hành vi cũ).
    const stuckPollMs = Math.min(1000, Math.max(25, Math.floor(stuckAfterMs / 2)))
    const deadline = Date.now() + timeoutMs
    const maxReplans = 2
    let reached = false

    for (let attempt = 0; attempt <= maxReplans && !reached; attempt++) {
      if (bot !== this.bot || (gen != null && !this.isBotValid(gen))) return false
      const remainingMs = deadline - Date.now()
      if (remainingMs <= 0) break

      let lastProgressPos = bot.entity.position.clone()
      let lastProgressAt = Date.now()
      let stuck = false
      let timedOut = false
      let stuckLogged = false
      let forcedMoveCount = 0
      let lastPathStatus = null
      let abortReason = null
      let abortResolve = null
      const abortPromise = new Promise((resolve) => { abortResolve = resolve })
      // Abort độc lập với event của mineflayer-pathfinder. Khi teardownBot()
      // gỡ listener, goto() có thể treo vĩnh viễn; race bên dưới đảm bảo
      // attempt luôn kết thúc và timer luôn được dọn.
      const abortAttempt = (reason) => {
        if (abortReason) return
        abortReason = reason
        try { bot.pathfinder.setGoal(null) } catch {}
        try { bot.clearControlStates?.() } catch {}
        abortResolve(reason)
      }
      this._activeMoveCancel = abortAttempt

      const onForcedMove = () => { forcedMoveCount++ }
      const onPathUpdate = (result = {}) => {
        const status = result.status ?? 'unknown'
        if (status === lastPathStatus && status !== 'noPath' && status !== 'timeout') return
        lastPathStatus = status
        const path = Array.isArray(result.path) ? result.path : []
        const nextNodes = path.slice(0, 3).map(node => `${node.x},${node.y},${node.z}`).join(' > ')
        this.log(`pathfinder ${status}: ${path.length} nodes${nextNodes ? `; next ${nextNodes}` : ''}`, status === 'noPath' || status === 'timeout' ? 'warn' : 'info')
      }
      bot.on('forcedMove', onForcedMove)
      bot.on('path_update', onPathUpdate)

      // Không await trực tiếp goto(): luôn race với abort để không bị treo
      // khi bot mất kết nối / bị teardown giữa lúc pathfinder đang chạy.
      const gotoOutcome = bot.pathfinder.goto(goal).then(
        () => ({ ok: true }),
        err => ({ ok: false, err })
      )

      const stuckTimer = setInterval(() => {
        try {
          // Luôn validate trước, kể cả khi đã abort/stuck trước đó.
          if (bot !== this.bot || (gen != null && !this.isBotValid(gen)) || bot._client?.ended || !bot.entity) {
            abortAttempt('invalid')
            return
          }
          if (abortReason) return
          const pos = bot.entity.position
          if (!pos) return
          if (pos.distanceTo(lastProgressPos) >= 0.25) {
            lastProgressPos = pos.clone()
            lastProgressAt = Date.now()
            return
          }
          if (Date.now() - lastProgressAt < stuckAfterMs) return
          stuck = true
          if (!stuckLogged) {
            stuckLogged = true
            const seconds = Math.round(stuckAfterMs / 1000)
            this.log(`move made no progress for ${seconds}s; recalculating path (${attempt + 1}/${maxReplans + 1})`, 'warn')
          }
          abortAttempt('stuck')
        } catch {}
      }, stuckPollMs)

      const timeout = setTimeout(() => {
        timedOut = true
        abortAttempt('timeout')
      }, remainingMs)

      try {
        const outcome = await Promise.race([
          gotoOutcome,
          abortPromise.then(reason => ({ ok: false, aborted: true, reason }))
        ])

        if (outcome.ok) {
          reached = true
        } else if (outcome.aborted) {
          if (outcome.reason === 'invalid') return false
          if (stuck && forcedMoveCount > 0) {
            this.log(`server corrected bot position ${forcedMoveCount} times during this path attempt`, 'warn')
          }
          if (outcome.reason === 'stuck' && attempt < maxReplans && Date.now() < deadline) {
            await sleep(250)
            continue
          }
          if (outcome.reason === 'timeout') this.log('move timeout', 'warn')
          break
        } else {
          if (stuck && forcedMoveCount > 0) {
            this.log(`server corrected bot position ${forcedMoveCount} times during this path attempt`, 'warn')
          }
          if (stuck && attempt < maxReplans && Date.now() < deadline) {
            await sleep(250)
            continue
          }
          if (timedOut) this.log('move timeout', 'warn')
          else this.log(`move failed: ${errText(outcome.err)}`, 'warn')
          break
        }
      } finally {
        clearInterval(stuckTimer)
        clearTimeout(timeout)
        bot.removeListener('forcedMove', onForcedMove)
        bot.removeListener('path_update', onPathUpdate)
        if (this._activeMoveCancel === abortAttempt) this._activeMoveCancel = null
      }
    }

    try { bot.setControlState('jump', false) } catch {}
    try { bot.setControlState('sprint', false) } catch {}
    if (!reached) {
      try { bot.pathfinder.setGoal(null) } catch {}
    }
    if (bot !== this.bot || (gen != null && !this.isBotValid(gen))) return false
    if (gen != null && gen !== this.flowGeneration) return false
    // VERIFY: pathfinder báo reached nhưng vị trí thực có thể vẫn sai ô
    // (GoalNear so trên block nguyên, dung sai ~1 ô).
    // Legacy giữ chuẩn ô lân cận blockAligned; strict dùng blockExact
    // (floor trùng khít) để không còn case "đúng ô (cách 1.5)".
    if (reached && bot.entity?.position && target) {
      const p = bot.entity.position
      const rem = Math.sqrt((p.x - target.x) ** 2 + (p.y - target.y) ** 2 + (p.z - target.z) ** 2)
      const aligned = strict ? blockExact(p, target) : blockAligned(p, target)
      if (!aligned) {
        this.log(`move verify FAILED: sai ô đứng (bot ${p.x.toFixed(1)},${p.y.toFixed(1)},${p.z.toFixed(1)} [block ${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}] vs target ${target.x},${target.y},${target.z} [block ${Math.floor(Number(target.x))},${Math.floor(Number(target.y))},${Math.floor(Number(target.z))}], cách ${rem.toFixed(1)})`, 'warn')
        return false
      }
      this.log(strict
        ? `move verified: đúng block (cách ${rem.toFixed(1)})`
        : `move verified: đúng ô (cách ${rem.toFixed(1)})`)
      this.driftStreak = 0
    }
    return reached
  }

  resolveLookPitch () {
    // IMPORTANT: thực nghiệm trên luckyvn/grassmine 1.21.11 cho thấy
    // pitch = -1.56 mới là cúi xuống. Tôn trọng tuyệt đối giá trị config,
    // KHÔNG tự đảo dấu. Default giữ -1.56 như code cũ đang chạy.
    const raw = Number(this.flow?.lookDownPitch)
    if (Number.isFinite(raw)) return raw
    return -1.56
  }

  async lookDown () {
    const bot = this.bot
    const gen = this.flowGeneration
    if (!bot || bot._client?.ended || !bot.entity) return

    try { bot.pathfinder.stop() } catch {}
    try { bot.clearControlStates() } catch {}
    await sleep(500)
    if (bot !== this.bot || !this.isBotValid(gen) || !bot.entity) return

    const yaw = Number.isFinite(this.flow?.lookYaw) ? this.flow.lookYaw : (bot.entity.yaw ?? 0)
    const pitch = this.resolveLookPitch()

    this.log(
      `looking down - yaw: ${Number(yaw).toFixed(2)}, pitch: ${Number(pitch).toFixed(2)}`
    )

    try {
      await bot.look(yaw, pitch, true)
    } catch (err) {
      if (bot === this.bot && this.isBotValid(gen)) this.resetFlowConnection(bot, `look failed: ${errText(err)}`)
      return
    }

    if (bot !== this.bot || !this.isBotValid(gen)) return
    this.log(
      `look-down applied - actual pitch: ${(bot.entity.pitch ?? 0).toFixed(2)}`
    )
    this.startLookLock(yaw, pitch)
  }

  startLookLock (yaw, pitch) {
    this.removeLookDownListeners()
    // Re-apply look every 3s — servers with knockback/anti-cheat rotate head
    // and autoclick stops when not facing the block.
    this._lookLockTimer = setInterval(() => {
      try {
        const bot = this.bot
        if (!bot || bot._client?.ended || !bot.entity) return
        if (!this.miningActive || this.dailyActive || this._nudging) return
        const dp = Math.abs((bot.entity.pitch ?? 0) - pitch)
        if (dp > 0.3) {
          bot.look(yaw, pitch, true).catch(error => {
            this.resetFlowConnection(bot, `look lock failed: ${errText(error)}`)
          })
        } else if (this.flow?.keepaliveSwing !== false && Date.now() - (this._lastSwingAt ?? 0) > 45000) {
          // Anti-AFK without moving: swing arm keeps connection alive,
          // does not change position/yaw so autoclick keeps running.
          this._lastSwingAt = Date.now()
          try { bot.swingArm('right') } catch {}
        }
      } catch {}
    }, 3000)
    if (this._lookLockTimer?.unref) this._lookLockTimer.unref()
    this._lookDownInterval = this._lookLockTimer
  }

  removeLookDownListeners () {
    if (this._lookDownInterval) {
      clearInterval(this._lookDownInterval)
      this._lookDownInterval = null
    }
    if (this._lookLockTimer) {
      try { clearInterval(this._lookLockTimer) } catch {}
      this._lookLockTimer = null
    }
  }

  // Server có thể TỪ CHỐI bật mine (vd "phải nhìn vào block autoclick").
  // True = lệnh mine đã gửi (hoặc vừa gửi xong), False = bị từ chối.
  // QUAN TRỌNG: message thành công của server này là
  // "Đã bật autoclick regen. Gõ lại /autoclick để tắt." — chứa chữ "tắt"
  // nhưng nghĩa là ĐÃ BẬT. Nên "đã bật" luôn được ưu tiên trước mọi heuristic "tắt".
  isMiningEnabled (message) {
    const t = String(message ?? '').toLowerCase()
    if (!t) return false
    const mine = t.includes('autoclick') || t.includes('automine') || t.includes('auto mine')
    if (!mine) return false
    return ['đã bật', 'da bat', 'được bật', 'duoc bat', 'enabled', 'đang chạy', 'dang chay',
      'bắt đầu đào', 'bat dau dao', 'mining on', 'mining: on',
      'đã kích hoạt', 'da kich hoat'].some(k => t.includes(k))
  }

  isMiningRejected (message) {
    // Đã bật rõ ràng thì không bao giờ là reject, kể cả khi câu chứa "tắt"
    // (vd "Gõ lại /autoclick để tắt" chỉ là hướng dẫn)
    try { if (this.isMiningEnabled(message)) return false } catch {}
    const t = String(message ?? '').toLowerCase()
    if (!t) return false
    const mine = t.includes('autoclick') || t.includes('automine') || t.includes('auto mine')
    if (!mine) return false
    // Chỉ match cụm TỪ CHỐI/TẮT rõ ràng — KHÔNG match chữ "tắt"/"dừng"/"off" đứng lẻ
    // vì hay nằm trong câu hướng dẫn ("gõ lại để tắt").
    return ['phải nhìn vào block', 'nhìn vào block', 'không thể bật', 'chưa thể',
      'thất bại', 'failed', 'cannot', "can't", 'đã tắt', 'da tat', 'bị tắt', 'bi tat',
      'turned off', 'is off', 'now off', 'disabled', 'sai vị trí',
      'sai tool', 'tạm dừng', 'tam dung'].some(k => t.includes(k))
  }

  async startMining (gen = null) {
    this.lastMiningResult = 'cancelled'
    const bot = this.bot
    if (!bot || bot._client?.ended || !bot.entity) return false
    if (gen != null && gen !== this.flowGeneration) return false

    const cfg = this.flow
    try { bot.setQuickBarSlot(cfg.hotbarSlot ?? 0) } catch {}
    await sleep(300)
    if (bot !== this.bot || this.manualMiningStop || this.deathReconnectPending || (gen != null && !this.isBotValid(gen))) return false

    // Chống spam /autoclick: nếu vừa gửi <30s trước mà mining vẫn ON thì thôi.
    // Một số server dùng lệnh toggle — gửi dồn có thể TẮT automine đang chạy.
    if (this.miningActive && Date.now() - this.lastMineChatAt < 30000) {
      this.log('mining chat skipped (vừa gửi <30s, mining vẫn ON)')
      this.startRecoveryMonitor()
      this.startBalanceCheck()
      this.manager.emit('state')
      return true
    }
    this.lastMineChatAt = Date.now()

    const primary = cfg.autoMineCommand ?? '/autoclick'
    const alt = cfg.autoMineAltCommand ?? '/automine'
    const sendAndConfirm = async (command) => {
      const pending = this.waitForMiningConfirm(4000, gen)
      try {
        await this.safeChat(command, 1500)
        return await pending
      } finally {
        pending.cancel()
      }
    }
    // Wait for server confirmation; if it says unknown command, try alt.
    let confirmed = await sendAndConfirm(primary)
    if (bot !== this.bot || this.manualMiningStop || this.deathReconnectPending || (gen != null && !this.isBotValid(gen))) return false
    if (!confirmed) {
      const last = String(this.lastMessage ?? '').toLowerCase()
      if (last.includes('unknown') || last.includes('không rõ') || last.includes('sai cú pháp')) {
        this.log(`primary mining cmd no confirm, trying alt: ${alt}`, 'warn')
        confirmed = await sendAndConfirm(alt)
        if (bot !== this.bot || this.manualMiningStop || this.deathReconnectPending || (gen != null && !this.isBotValid(gen))) return false
      }
    }
    // Server từ chối bật mine -> fail, KHÔNG set miningActive, KHÔNG "flow complete"
    if (!confirmed) {
      this.miningActive = false
      this.log(`mining not confirmed: "${String(this.lastMessage).slice(0, 120)}"`, 'warn')
      this.lastMiningResult = this.isMiningRejected(this.lastMessage) ? 'rejected' : 'timeout'
      this.emitState()
      return false
    }
    this.miningActive = true
    this.farmingSince = this.farmingSince || Date.now()
    this.lastMiningResult = 'enabled'
    this.miningConfirmedAt = Date.now()
    this.manualMiningStop = false
    this.recoveryAttempts = 0
    this.lastRecoveryAt = Date.now()
    this.startRecoveryMonitor()
    this.startBalanceCheck()
    this.manager.emit('state')
    return true
  }

  waitForMiningConfirm (timeoutMs = 4000, gen = null) {
    const bot = this.bot
    let cancel = () => {}
    const promise = new Promise((resolve) => {
      if (!bot) return resolve(false)
      let done = false
      let timer
      let poll
      const finish = (val) => {
        if (done) return
        done = true
        clearTimeout(timer)
        clearInterval(poll)
        try { bot.removeListener('messagestr', onMsg) } catch {}
        try { bot.removeListener('end', onEnd) } catch {}
        resolve(val)
      }
      const valid = () => this.bot === bot && !this.manuallyStopped && !this.manualMiningStop && !this.deathReconnectPending && (gen == null || gen === this.flowGeneration)
      const onMsg = (m) => {
        if (!valid()) return finish(false)
        if (this.isMiningEnabled(m)) finish(true)
        else if (this.isMiningRejected(m)) finish(false)
      }
      const onEnd = () => finish(false)
      cancel = () => finish(false)
      bot.on('messagestr', onMsg)
      bot.once('end', onEnd)
      timer = setTimeout(() => finish(false), timeoutMs)
      poll = setInterval(() => { if (!valid()) finish(false) }, 100)
    })
    promise.cancel = () => cancel()
    return promise
  }

  stopMining () {
    const bot = this.bot
    if (!bot || bot._client?.ended) return

    try { bot.chat('/automine stop') } catch {}
    this.pushChat('/automine stop', 'out')
    this.log('chat: /automine stop')
    this.miningActive = false
    this.manualMiningStop = true
    this.stopRecoveryMonitor()
    this.removeLookDownListeners()
    this.stopBalanceCheck()
    this.balanceTracker?.reset()
    this.manager.emit('state')
  }

  isDailyGui (win) {
    if (!win) return false
    const type = String(win.type ?? '').toLowerCase()
    const slotCount = Number(win.slotCount ?? win.slots?.length ?? 0)
    const typeOk = type.includes('dispenser') || type.includes('container') ||
      type.includes('generic') || type.includes('trapped') || type.includes('barrel')
    return typeOk && slotCount >= 5
  }

  async startDaily () {
    const bot = this.bot
    if (!bot || bot._client?.ended || !this.online) throw new Error(`Bot ${this.username} is not online (start it first)`)
    if (this.flowRunning) throw new Error('Flow is running, try again after flow completes')
    if (this.dailyActive) throw new Error('Daily already running')
    if (this.daily?.enabled === false) throw new Error('Daily feature is disabled in config')
    if (!this.miningActive) throw new Error(`Bot ${this.username} is not automining (daily only runs during automine)`)

    const wasMining = this.miningActive
    const gen = this.flowGeneration
    const cfg = this.daily || {}
    const slot = Number.isInteger(cfg.slot) ? cfg.slot : 4
    const guiTimeout = positiveIntConfig(cfg.guiTimeoutMs, 3000)
    const primary = cfg.command || '/daily'
    const alt = cfg.altCommand || '/nhanqua'

    this.dailyActive = true
    this.dailyAt = new Date().toISOString()
    this.dailyResult = 'running'
    this.stopRecoveryMonitor()
    this.log(`daily started (wasMining=${wasMining})`)
    this.emitState()

    try {
      if (!this.isBotValid(gen)) throw new Error('Bot disconnected before daily')
      if (bot.currentWindow) bot.closeWindow(bot.currentWindow)
      await this.safeChat(primary, 1500)
      // Chờ GUI mở tối đa guiTimeoutMs — server có thể cần 1-2s
      let opened = await this.waitForWindow(guiTimeout, gen)
      if (!opened && alt && alt !== primary && this.isBotValid(gen)) {
        this.log(`daily: no GUI after ${primary}, trying alt ${alt}`, 'warn')
        await this.safeChat(alt, 1500)
        opened = await this.waitForWindow(guiTimeout, gen)
      }
      if (!this.isBotValid(gen)) throw new Error('Bot disconnected during daily')
      if (!opened || !bot.currentWindow) {
        // GUI không mở: có thể đã nhận rồi hoặc lệnh sai — không fail, chỉ warn
        this.dailyResult = 'no-gui'
        this.log('daily: no GUI opened (maybe already claimed?)', 'warn')
      } else {
        const win = bot.currentWindow
        const wtype = String(win.type ?? '?')
        const scount = Number(win.slotCount ?? win.slots?.length ?? 0)
        if (!this.isDailyGui(win)) {
          this.dailyResult = 'wrong-gui'
          this.log(`daily: unexpected GUI type "${wtype}" (${scount} slots), skip click`, 'warn')
          try { bot.closeWindow(win) } catch {}
        } else if (slot < 0 || slot >= scount) {
          this.dailyResult = 'bad-slot'
          this.log(`daily: slot ${slot} out of range for "${wtype}" (${scount} slots)`, 'warn')
          try { bot.closeWindow(win) } catch {}
        } else {
          const target = win.slots?.[slot]
          this.log(`daily: clicking slot ${slot} in "${wtype}" (${target?.name ?? 'empty'})`)
          try {
            await bot.clickWindow(slot, 0, 0)
          } catch (err) {
            this.dailyResult = 'click-failed'
            throw err
          }
          await sleep(numberConfig(this.flow?.clickDelayMs, 600))
          try { if (bot.currentWindow) bot.closeWindow(bot.currentWindow) } catch {}
          if (!this.dailyResult || this.dailyResult === 'running') {
            this.dailyResult = 'clicked'
            this.log('daily: slot clicked, GUI closed')
          }
        }
      }
      // Chat server trả về (nếu có) đã vào Bot Chat qua messagestr — không wait ở đây theo yêu cầu
    } catch (err) {
      if (!this.isBotValid(gen) || this.bot !== bot) return this.getState()
      this.dailyResult = 'error'
      this.resetFlowConnection(bot, `daily error: ${errText(err)}`)
      throw err
    } finally {
      if (this.isBotValid(gen) && this.bot === bot) {
      this.dailyActive = false
      // Auto-resume: chỉ restart khi automine đã bị dừng trong lúc mở GUI,
      // và user không chủ động stop mining giữa chừng
      if (wasMining && !this.miningActive && !this.flowRunning && !this.manualMiningStop) {
        this.log('daily done, automine was interrupted — resuming')
        try {
          await this.lookDown()
          const resumed = await this.startMining(gen)
          this.dailyResult = resumed ? `${this.dailyResult}+resumed` : `${this.dailyResult}+resume-failed`
          if (!resumed && this.isBotValid(gen)) this.resetFlowConnection(bot, 'daily resume: mining not confirmed')
        } catch (err) {
          if (this.isBotValid(gen)) this.resetFlowConnection(bot, `daily resume failed: ${errText(err)}`)
        }
      } else {
        // Vẫn mining (hoặc recovery tự xử) → để nguyên, bật lại monitor
        this.log(`daily done, automine still running (miningActive=${this.miningActive})`)
        if (this.miningActive) this.startRecoveryMonitor()
      }
      this.emitState()
      }
    }
    return this.getState()
  }

  handleMiningMessage (message) {
    // Track positive confirm so waitForMiningConfirm can resolve
    const t = String(message ?? '').toLowerCase()
    let positive = false
    try { positive = this.isMiningEnabled(message) } catch {}
    if (positive) {
      this.miningConfirmedAt = Date.now()
      return
    }
    const wasFarming = this.miningActive || this.recoveryRunning
    if (this.isMiningRejected(message)) {
      this.miningActive = false
      this.farmingSince = null
    }
    if (!this.recovery?.enabled || this.manualMiningStop || this.manuallyStopped || !wasFarming) return
    const lower = t
    const bot = this.bot
    if (!bot || bot._client?.ended) return
    if (this.recoveryRunning || this.flowRunning || this.dailyActive) return

    if (lower.includes('không còn nhìn đúng mặt block') ||
        (lower.includes('autoclick') && lower.includes('tắt'))) {
      this.log('recovery: lost block focus, reconnecting')
      void this.doRecovery('look')
      return
    }

    if (lower.includes('đã di chuyển') ||
        (lower.includes('automine') && lower.includes('tắt'))) {
      this.log('recovery: moved, reconnecting')
      void this.doRecovery('move')
      return
    }

    if (lower.includes('tool hiện tại không thể đào')) {
      this.log('recovery: wrong tool, reconnecting')
      void this.doRecovery('tool')
      return
    }
    // Watchdog dựa trên phản hồi server: không probe bằng lệnh toggle.
    if (this.isMiningRejected(message)) {
      this.log('watchdog: server báo farm không hoạt động, ngắt kết nối và reset flow', 'warn')
      void this.doRecovery('look')
    }
  }

  async doRecovery (type) {
    if (this.manualMiningStop || this.manuallyStopped || this.deathReconnectPending) return
    if (this.flowRunning || this.dailyActive) return
    this.resetFlowConnection(this.bot, `recovery required: ${type}`)
  }

  startRecoveryMonitor () {
    this.stopRecoveryMonitor()
    const interval = this.recovery.checkIntervalMs ?? 5000
    if (interval <= 0) return

    this.recoveryTimer = setInterval(() => {
      try {
        const bot = this.bot
        if (!bot || bot._client?.ended || !bot.entity) {
          this.stopRecoveryMonitor()
          return
        }
        if (this.manuallyStopped || this.manualMiningStop || this.deathReconnectPending || this.flowRunning || this.recoveryRunning || this.dailyActive) return
        // Health check — warn tối đa 1 lần/5 phút để khỏi spam log
        if ((bot.health ?? 20) <= 4 && Date.now() - this.lastLowHealthWarn > 5 * 60 * 1000) {
          this.lastLowHealthWarn = Date.now()
          this.log(`warning: low health ${bot.health}`, 'warn')
        }
        const target = this.flow.targetPosition
        if (!target) return
        const pos = bot.entity.position
        const dx = pos.x - target.x
        const dy = pos.y - target.y
        const dz = pos.z - target.z
        const dist = Math.sqrt(dx * dx + dy * dy + dz * dz)
        const tolerance = this.flow.targetRadius ?? 1.5
        // Legacy (kietym): chuẩn ô lân cận blockAligned + dist > tolerance+2.
        // Strict (OnyxWard, có verifyTolerance): chuẩn đúng block blockExact
        // + dist > verifyTol+0.5 để lệch 1.5 blocks cũng kích recovery,
        // tránh lặp lại case "đúng ô (cách 1.5)" mà không bao giờ về đúng ô.
        const strictDrift = isStrictTarget(this.flow)
        const aligned = strictDrift ? blockExact(pos, target) : blockAligned(pos, target)
        const driftLimit = strictDrift ? (verifyToleranceOf(this.flow) + 0.5) : (tolerance + 2)
        // Chuẩn khớp: ô block + Y chân (số 3D chỉ để log debug)
        if (!aligned && dist > driftLimit) {
          const now = Date.now()
          // Streak: drift lặp <90s thì đếm, yên >90s thì reset
          this.driftStreak = (now - this.lastDriftAt < 90000) ? this.driftStreak + 1 : 1
          this.lastDriftAt = now
          this.log(`recovery: drifted ${dist.toFixed(1)} blocks from target (bot ${pos.x.toFixed(1)},${pos.y.toFixed(1)},${pos.z.toFixed(1)} vs ${target.x},${target.y},${target.z}, lần ${this.driftStreak})`, 'warn')
          void this.doRecovery('move')
          return
        } else if (aligned) {
          // Yên vị đúng ô -> reset streak (strict: đúng block, legacy: ô lân cận)
          this.driftStreak = 0
        }
        // Pitch drift — look lock should handle small drift, recover on big drift
        const wantPitch = this.resolveLookPitch()
        const dp = Math.abs((bot.entity.pitch ?? 0) - wantPitch)
        if (this.miningActive && dp > 0.6) {
          this.log(`recovery: pitch drifted ${dp.toFixed(2)}, re-applying look`, 'warn')
          void this.doRecovery('look')
        }
      } catch (error) {
        this.resetFlowConnection(this.bot, `recovery monitor error: ${errText(error)}`)
      }
    }, interval)
    if (this.recoveryTimer?.unref) this.recoveryTimer.unref()
  }

  stopRecoveryMonitor () {
    if (this.recoveryTimer) {
      clearInterval(this.recoveryTimer)
      this.recoveryTimer = null
    }
  }

  // ==== /bal check: theo dõi số dư để phát hiện bot "kẹt" (autoclick chết) ====

  balCheckEnabled () {
    return this.balCheckConfig?.enabled === true
  }

  canRunBalanceCheck () {
    const bot = this.bot
    return this.balCheckEnabled() && this.miningActive &&
      !this.flowRunning && !this.recoveryRunning && !this.dailyActive &&
      !this.deathReconnectPending && !this.manualMiningStop && !this.manuallyStopped &&
      !!bot && !bot._client?.ended && !bot.currentWindow
  }

  startBalanceCheck () {
    if (!this.balCheckEnabled() || this._balTimer) return
    this.scheduleBalanceCheck()
  }

  scheduleBalanceCheck (delayOverrideMs = null) {
    if (this._balTimer) {
      clearTimeout(this._balTimer)
      this._balTimer = null
    }
    if (!this.balCheckEnabled()) return
    const cfg = this.balCheckConfig
    const min = Math.max(5000, numberConfig(cfg.checkIntervalMinMs, 30000))
    const max = Math.max(min, numberConfig(cfg.checkIntervalMaxMs, 60000))
    const jitter = Math.max(0, numberConfig(cfg.jitterMs, 5000))
    // 3 lần check failed liên tiếp -> nới interval tối đa 4x để không spam lệnh.
    const mult = this._balFails >= 3 ? 4 : 1
    const base = delayOverrideMs ?? (min * mult + Math.random() * (max * mult - min * mult))
    const delay = Math.max(5000, base + (Math.random() * 2 - 1) * jitter)
    this._balTimer = setTimeout(() => {
      this._balTimer = null
      void this.runBalanceCheck()
    }, delay)
    if (this._balTimer.unref) this._balTimer.unref()
  }

  stopBalanceCheck () {
    // Token chống race: stop giữa lúc runBalanceCheck đang chờ safeChat,
    // wait chưa kịp đăng ký thì continuation phải tự biết đã bị hủy.
    this._balToken = (this._balToken ?? 0) + 1
    if (this._balTimer) {
      clearTimeout(this._balTimer)
      this._balTimer = null
    }
    try { this._balWait?.cancel() } catch {}
    this._balWait = null
  }

  async runBalanceCheck () {
    if (!this.canRunBalanceCheck()) {
      // Bận thật sự (flow/recovery/daily/GUI) — thử lại sau 10s.
      // Phiên đã chết hoặc farm đã dừng thủ công: KHÔNG hẹn lại — startMining
      // sẽ gọi startBalanceCheck khi farm quay lại.
      const sessionAlive = !!this.bot && !this.bot._client?.ended &&
        !this.manuallyStopped && !this.manualMiningStop && !this.deathReconnectPending
      if (this.balCheckEnabled() && sessionAlive) this.scheduleBalanceCheck(10000)
      return
    }
    const bot = this.bot
    const gen = this.flowGeneration
    const balToken = this._balToken ?? 0
    try {
      await this.safeChat(String(this.balCheckConfig.command ?? '/bal'), Math.max(0, numberConfig(this.balCheckConfig.minChatGapMs, 3000)))
    } catch {
      if ((this._balToken ?? 0) !== balToken) return
      this._balFails++
      this.log(`balance: không gửi được lệnh kiểm tra số dư (fail ${this._balFails})`, 'warn')
      this.scheduleBalanceCheck()
      return
    }
    if (this.bot !== bot || gen !== this.flowGeneration || (this._balToken ?? 0) !== balToken) return
    const value = await this.waitForBalanceMessage(bot, gen, balToken)
    if (this.bot !== bot || gen !== this.flowGeneration || (this._balToken ?? 0) !== balToken) return
    // Cancelled (stop/reconnect/mining off giữa chừng): không tính fail, không hẹn lại.
    if (value === 'cancelled') return
    if (Number.isFinite(value)) {
      this._balFails = 0
      this.balance = value
      this.balanceAt = Date.now()
      const result = this.balanceTracker.record(value)
      if (result.alert) {
        this.log(`balance: tiền kẹt — không tăng ${this.balanceTracker.flatStreak} lần check liên tục (số dư ${value}); kiểm tra bot còn /autoclick thật không`, 'warn')
      }
      if (result.recover) {
        this.log(`balance: tiền kẹt đạt ngưỡng recoverAfterFlat=${this.balCheckConfig.recoverAfterFlat} — yêu cầu recovery`, 'warn')
        void this.doRecovery('balance')
      }
      this.emitState()
    } else {
      this._balFails++
      this.log(`balance: check failed — không nhận được số dư sau ${numberConfig(this.balCheckConfig.responseTimeoutMs, 10000)}ms`, 'warn')
    }
    this.scheduleBalanceCheck()
  }

  // Chờ một tin nhắn chat chứa số dư: number = thành công, null = timeout,
  // 'cancelled' = bị hủy chủ động (stop/reconnect) — phân biệt để không tính fail.
  waitForBalanceMessage (bot, gen, balToken = this._balToken ?? 0) {
    let cancel = () => {}
    const promise = new Promise((resolve) => {
      let done = false
      let timer
      const finish = (val) => {
        if (done) return
        done = true
        clearTimeout(timer)
        try { bot.removeListener('messagestr', onMsg) } catch {}
        try { bot.removeListener('end', onEnd) } catch {}
        if (this._balWait?.cancel === cancel) this._balWait = null
        resolve(val)
      }
      const onMsg = (m) => {
        if (this.bot !== bot || gen !== this.flowGeneration) return finish(null)
        const value = parseBalance(m)
        if (Number.isFinite(value)) finish(value)
      }
      const onEnd = () => finish(null)
      cancel = () => finish('cancelled')
      this._balWait = { cancel }
      bot.on('messagestr', onMsg)
      bot.once('end', onEnd)
      // Stop đã chạy trong lúc chờ safeChat: wait này đã vô hiệu hoá.
      if ((this._balToken ?? 0) !== balToken) return finish('cancelled')
      timer = setTimeout(() => finish(null), Math.max(1000, numberConfig(this.balCheckConfig.responseTimeoutMs, 10000)))
      if (timer.unref) timer.unref()
    })
    return promise
  }

  waitForSpawn (timeoutMs = 30000) {
    const bot = this.bot
    if (!bot) return Promise.resolve(false)
    if (bot.entity && !bot._client?.ended) return Promise.resolve(true)

    return new Promise((resolve) => {
      let resolved = false
      const timer = setTimeout(() => {
        if (!resolved) {
          resolved = true
          try { bot.removeListener('spawn', onSpawn) } catch {}
          resolve(false)
        }
      }, timeoutMs)
      if (timer.unref) timer.unref()

      const onSpawn = () => {
        if (!resolved) {
          resolved = true
          clearTimeout(timer)
          resolve(true)
        }
      }
      bot.once('spawn', onSpawn)
    })
  }

  async restartFlow () {
    if (!this.bot || this.bot._client?.ended) throw new Error(`Bot ${this.username} is not online (start it first)`)
    if (this.flowRunning) throw new Error('Flow already running')
    if (this.dailyActive) throw new Error('Daily is running, try again after daily completes')
    this.recoveryRunning = false
    this.recoveryAttempts = 0
    this.miningActive = false
    this.stopRecoveryMonitor()
    this.log('manual flow restart requested')
    void this.runFlow()
    return this.getState()
  }

  recalibrateHere () {
    const bot = this.bot
    if (!bot?.entity?.position) throw new Error('Bot is not spawned yet')
    const p = bot.entity.position
    // Giữ full precision (round 3) để bắt đúng tọa độ vanilla đang đứng
    const r3 = (v) => Math.round(Number(v) * 1000) / 1000
    const next = {
      x: r3(p.x),
      y: r3(p.y),
      z: r3(p.z)
    }
    this.flow.targetPosition = next
    this.driftStreak = 0
    this.recoveryBackoffUntil = 0
    try {
      // Bot có override riêng -> ghi vào account, không đụng global
      this.manager.persistTargetPosition(this.index, next)
    } catch {}
    this.log(`recalibrated target to ${next.x}, ${next.y}, ${next.z}`)
    return this.getState()
  }

  scheduleReconnect () {
    if (this.manuallyStopped || !this.reconnectConfig?.enabled) return
    if (this.reconnectTimer) return

    if (isPermanentDisconnectReason(this.lastDisconnectReason)) {
      this.status = 'stopped'
      this.nextReconnectAt = null
      this.log(`reconnect stopped: permanent disconnect (${this.lastDisconnectReason})`, 'warn')
      return
    }

    const maxAttempts = Number(this.reconnectConfig.maxAttempts ?? 0)
    if (maxAttempts > 0 && this.reconnectAttempts >= maxAttempts) {
      this.status = 'stopped'
      this.nextReconnectAt = null
      this.log(`reconnect stopped: reached ${maxAttempts} attempts`, 'warn')
      return
    }

    const consecutiveThreshold = 5
    if (this.consecutiveFailures >= consecutiveThreshold) {
      this.currentServerIndex = (this.currentServerIndex + 1) % this.servers.length
      this.consecutiveFailures = 0
      this.log(`fallback to ${this.servers[this.currentServerIndex].host}`)
    }

    this.reconnectAttempts += 1
    // Delay cố định, KHÔNG backoff tăng dần theo thời gian — mặc định 3s.
    const baseDelay = Math.max(500, numberConfig(this.reconnectConfig.delayMs, 3000))
    const jitter = Math.max(0, numberConfig(this.reconnectConfig.jitterMs, 0))
    const delay = Math.max(Math.round(baseDelay + Math.random() * jitter), (this.deathBackoffUntil || 0) - Date.now())
    this.totalReconnects = (this.totalReconnects || 0) + 1

    this.status = 'reconnecting'
    this.nextReconnectAt = Date.now() + delay
    this.log(`reconnecting attempt ${this.reconnectAttempts} in ${delay}ms`)
    this.manager.emit('state')

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      this.nextReconnectAt = null
      if (this.manuallyStopped) return
      void this.reconnectWithProbe()
    }, delay)
  }

  // Kick-loop circuit breaker: ghi nhận 1 chu kỳ lỗi (kick / error-reconnect).
  // Cooldown leo thang dùng lại deathBackoffUntil (scheduleReconnect đã tôn
  // trọng); đủ escalation thì tự reset process OS (exit 42) — supervisor bat
  // sẽ tự mở lại.
  // Kick = server sống nhưng từ chối tài khoản (anti-bot, quá thời gian đăng
  // nhập, ...). KHÔNG được tính vào consecutiveFailures: bộ đếm đó chỉ dành cho
  // lỗi mức kết nối (không spawn được) — trước đây kick vẫn xoay server và kéo
  // bot sang mạng khác nơi tài khoản không tồn tại (kietym kẹt minepink 17/12).
  onKicked (reason) {
    this.status = 'kicked'
    this.lastDisconnectReason = formatReason(reason)
    this.lastError = this.lastDisconnectReason
    this.log(`kicked: ${this.lastDisconnectReason}`, 'warn')
    this.handleAutoResetCycle(`kicked: ${this.lastDisconnectReason}`)
  }

  handleAutoResetCycle (reason) {
    const action = this.autoReset?.noteCycle(reason)
    if (!action) return
    if (action.action === 'cooldown') {
      const until = Date.now() + action.ms
      if (until > (this.deathBackoffUntil || 0)) this.deathBackoffUntil = until
      this.log(`auto-reset: kick-loop level ${action.level} — tạm dừng ${Math.round(action.ms / 60000)} phút trước khi thử lại`, 'error')
      return
    }
    this.log('auto-reset: vượt ngưỡng kick-loop — RESET PROCESS (exit 42), supervisor sẽ tự mở lại', 'error')
    this.autoReset.markProcessReset()
    this.processExit(42)
  }

  toggleVelocity (enabled) {
    this.velocityEnabled = enabled
    try {
      if (enabled) lockVelocity(this.bot)
      else unlockVelocity(this.bot)
    } catch {}
    this.log(`velocity lock ${enabled ? 'enabled' : 'disabled'}`)
    this.manager.emit('state')
  }
}

export class MiningManager extends EventEmitter {
  constructor ({ configPath, rootDir } = {}) {
    super()
    this.configPath = configPath
    this.rootDir = rootDir || (configPath ? path.dirname(configPath) : process.cwd())
    this.config = configPath ? this.readConfig() : {}
    this.config.flow ??= {}
    this.config.recovery ??= {}
    this.config.velocity ??= {}
    this.config.reconnect ??= {}
    this.config.daily ??= {}
    this.config.balCheck ??= {}
    this.config.autoReset ??= {}
    this.config.discord ??= {}
    this.bots = new Map()
    this.logs = []
    this.startedAt = Date.now()
    try {
      this.fileLogger = new FileLogger(this.rootDir, { subdir: 'logs' })
      setProcessGuardLogger((name, message, level) => {
        try { this.fileLogger?.write(name, message, level) } catch {}
      })
    } catch {
      this.fileLogger = null
    }
    this.discord = null
    this.discordBot = null
    // Discord khởi động async, không block manager. Dùng dynamic import để
    // thiếu dependency cũng không crash khi discord đang disabled.
    void this.startDiscord().catch((err) => {
      try { this.log('system', `discord init failed: ${errText(err)}`, 'warn') } catch {}
    })
  }

  discordConfig () {
    return this.config.discord ?? {}
  }

  async startDiscord () {
    const cfg = this.discordConfig()
    if (!cfg.enabled) return
    const { DiscordNotifier } = await import('./discord.js')
    this.discord = new DiscordNotifier(this)
    this.discord.attach()
    if (cfg.botToken && cfg.channelId) {
      try {
        const { DiscordControlBot } = await import('./discordBot.js')
        this.discordBot = new DiscordControlBot(this)
        await this.discordBot.start()
      } catch (err) {
        this.log('system', `discord control bot failed: ${errText(err)} (webhook vẫn chạy)`, 'warn')
      }
    } else if (cfg.botToken && !cfg.channelId) {
      this.log('system', 'discord: có botToken nhưng thiếu channelId — bỏ qua control bot', 'warn')
    }
    this.emit('state')
  }

  async stopDiscord () {
    try { await this.discordBot?.destroy() } catch {}
    this.discordBot = null
    try { this.discord?.detach() } catch {}
    this.discord = null
  }

  readConfig () {
    let parsed
    try {
      const raw = fs.readFileSync(this.configPath, 'utf8').replace(/^\uFEFF/, '')
      parsed = JSON.parse(raw)
    } catch (error) {
      console.error(`[config] failed to read: ${errText(error)}`)
      return {}
    }
    // Giải mã secrets in-memory; ciphertext còn đó mà thiếu key thì fail rõ ràng
    // thay vì chạy với config rỗng.
    return decryptConfigSecrets(parsed, this.secrets())
  }

  secrets () {
    // Manager in-memory (test/embed, không có configPath): không có gì để mã hóa.
    if (!this.configPath) return null
    this._secrets ??= createSecrets(path.join(path.dirname(this.configPath), '.secrets', 'config.key'))
    return this._secrets
  }

  encryptForDisk (cfg) {
    const secrets = this.secrets()
    return secrets ? encryptConfigSecrets(cfg, secrets) : cfg
  }

  log (name, message, level = 'info') {
    message = redactSecrets(message)
    if (isNoisyPacketMessage(message)) return
    const entry = { time: new Date().toISOString(), name, message, level }
    this.logs.push(entry)
    if (this.logs.length > 600) this.logs.splice(0, this.logs.length - 600)
    try { this.fileLogger?.write(name, message, level) } catch {}
    this.emit('log', entry)
    this.emit('state')
    console.log(`[${entry.time}] [${name}] ${message}`)
  }

  get maxBots () {
    return Math.max(1, this.config.accounts?.length ?? 1)
  }

  sanitizeConfigForClient (config) {
    return sanitizeConfig(config)
  }

  discordStatus () {
    const cfg = this.discordConfig()
    return {
      enabled: cfg.enabled === true,
      webhook: Boolean(this.discord && cfg.webhookUrl),
      controlBot: Boolean(this.discordBot?.ready)
    }
  }

  getState () {
    const bots = []
    for (let i = 1; i <= this.maxBots; i++) {
      const bot = this.bots.get(i)
      if (bot) {
        bots.push(bot.getState())
        continue
      }
      // Placeholder cũng phải phản ánh flow đã merge của account
      const accFlow = effectiveFlow(this.config.accounts?.[i - 1]?.flow, this.config.flow)
      bots.push({
        index: i,
        username: this.config.accounts?.[i - 1]?.username ?? `bot${i}`,
        status: 'stopped',
        online: false,
        flowRunning: false,
        miningActive: false,
        lastFlowStep: '',
        recoveryAttempts: 0,
        recoveryRunning: false,
        dailyActive: false,
        dailyAt: null,
        dailyResult: '',
        warpSlot: accFlow.warpSlot ?? 16,
        target: accFlow.targetPosition ?? null,
        targetRadius: accFlow.targetRadius ?? 1.5,
        verifyTolerance: Number.isFinite(Number(accFlow.verifyTolerance)) ? Number(accFlow.verifyTolerance) : null,
        nudgeTimeoutMs: Number.isFinite(Number.parseInt(accFlow.nudgeTimeoutMs, 10)) ? Number.parseInt(accFlow.nudgeTimeoutMs, 10) : null,
        strict: isStrictTarget(accFlow),
        autoCheckAura: accFlow.autoCheckAura !== false,
        velocityEnabled: this.config.velocity?.enabled !== false,
        currentServer: '',
        reconnectAttempts: 0,
        nextReconnectAt: null,
        lastMessage: '',
        lastError: '',
        lastDisconnectReason: '',
        health: null,
        food: null,
        position: null,
        chat: []
      })
    }
    const online = bots.filter(b => b.online).length
    const mining = bots.filter(b => b.miningActive).length
    return {
      maxBots: this.maxBots,
      online,
      mining,
      bots,
      logs: this.logs.slice(-160),
      config: this.sanitizeConfigForClient(this.config),
      discord: this.discordStatus()
    }
  }

  ensureBot (index) {
    let bot = this.bots.get(index)
    if (!bot) {
      const account = this.config.accounts?.[index - 1]
      if (!account) return null

      bot = new MiningBot({
        manager: this,
        index,
        username: account.username,
        password: account.password,
        auth: account.auth || 'offline',
        servers: this.config.servers,
        serverVersion: this.config.serverVersion,
        flow: this.config.flow,
        accountFlow: account.flow,
        recovery: this.config.recovery,
        velocity: this.config.velocity,
        reconnect: this.config.reconnect,
        daily: this.config.daily,
        balCheck: this.config.balCheck,
        autoReset: this.config.autoReset,
        autoResetStateFile: path.join(this.rootDir, 'logs', 'auto-reset-state.json')
      })
      this.bots.set(index, bot)
    } else {
      // Keep live bots in sync when config was reloaded/saved
      const account = this.config.accounts?.[index - 1]
      bot.servers = this.config.servers
      bot.serverVersion = this.config.serverVersion
      bot.syncFlow(account?.flow, this.config.flow)
      bot.recovery = this.config.recovery
      bot.velocityConfig = this.config.velocity
      bot.reconnectConfig = this.config.reconnect
      bot.daily = this.config.daily
      bot.balCheckConfig = this.config.balCheck ?? {}
      bot.autoResetConfig = this.config.autoReset ?? {}
      if (bot.autoReset) bot.autoReset.config = { ...bot.autoResetConfig }
    }
    return bot
  }

  reloadConfig () {
    if (!this.configPath) throw new Error('No config path')
    const fresh = this.readConfig()
    const problems = this.validateConfig(fresh)
    if (problems.length) throw new Error(`Invalid config on disk: ${problems.join('; ')}`)
    this.reconcileAccounts(fresh)
    this.config = fresh
    this.config.flow ??= {}
    this.config.recovery ??= {}
    this.config.velocity ??= {}
    this.config.reconnect ??= {}
    this.config.daily ??= {}
    this.config.balCheck ??= {}
    this.config.autoReset ??= {}
    this.config.discord ??= {}
    for (const bot of this.bots.values()) {
      const account = this.config.accounts?.[bot.index - 1]
      bot.servers = this.config.servers
      bot.serverVersion = this.config.serverVersion
      bot.syncFlow(account?.flow, this.config.flow)
      bot.recovery = this.config.recovery
      bot.velocityConfig = this.config.velocity
      bot.reconnectConfig = this.config.reconnect
      bot.daily = this.config.daily
      bot.balCheckConfig = this.config.balCheck ?? {}
      bot.autoResetConfig = this.config.autoReset ?? {}
      if (bot.autoReset) bot.autoReset.config = { ...bot.autoResetConfig }
    }
    this.log('system', `configuration reloaded (pitch=${this.config.flow?.lookDownPitch}, target=${JSON.stringify(this.config.flow?.targetPosition)})`)
    // Discord đọc config live nên chỉ cần restart khi bật/tắt
    void this.refreshDiscord().catch(error => this.log('system', `discord reload failed: ${errText(error)}`, 'error'))
    return this.getState()
  }

  async restartDiscordIfNeeded () {
    const enabled = this.discordConfig().enabled === true
    if (enabled && !this.discord) {
      await this.startDiscord()
    } else if (!enabled && (this.discord || this.discordBot)) {
      await this.stopDiscord()
      this.log('system', 'discord disabled, notifier stopped')
    }
    this.emit('state')
  }

  async testDiscord () {
    if (!this.discord) throw new Error('Discord chưa bật (discord.enabled=false hoặc thiếu webhookUrl)')
    await this.discord.sendTest()
    return this.getState()
  }

  async shutdown () {
    this.stopAll()
    try { await this.stopDiscord() } catch {}
    try { this.fileLogger?.close() } catch {}
    return this.getState()
  }

  startBot (index) {
    const bot = this.ensureBot(index)
    if (!bot) {
      this.log('system', `no account for index ${index}`, 'error')
      return this.getState()
    }
    bot.start()
    return this.getState()
  }

  stopBot (index) {
    // Giữ instance để không mất chat history / dailyResult / lastError.
    // start() gọi lại qua ensureBot sẽ tái sử dụng.
    const bot = this.bots.get(Number(index))
    if (bot) bot.stop()
    return this.getState()
  }

  async startAll () {
    const batch = this.startBatchGeneration = (this.startBatchGeneration ?? 0) + 1
    // Stagger để 2 acc cùng IP không login dồn 1 lúc
    for (let i = 1; i <= this.maxBots; i++) {
      if (batch !== this.startBatchGeneration) break
      this.startBot(i)
      if (i < this.maxBots) await sleep(2500)
    }
    return this.getState()
  }

  async startRange (startIndex, count) {
    const batch = this.startBatchGeneration = (this.startBatchGeneration ?? 0) + 1
    const first = Math.max(1, Math.min(Number(startIndex) || 1, this.maxBots))
    const last = Math.min(first + Math.max(1, Number(count) || 1) - 1, this.maxBots)
    for (let index = first; index <= last; index++) {
      if (batch !== this.startBatchGeneration) break
      this.startBot(index)
      if (index < last) await sleep(2000)
    }
    return this.getState()
  }

  stopAll () {
    this.startBatchGeneration = (this.startBatchGeneration ?? 0) + 1
    // Giữ instances để không mất chat history; shutdown process vẫn thoát bình thường
    for (const bot of this.bots.values()) {
      bot.stop()
    }
    return this.getState()
  }

  async sendCommand (index, command) {
    const bot = this.bots.get(Number(index))
    if (!bot || !bot.bot || bot.bot._client?.ended) throw new Error('Bot is not online')
    const clean = String(command ?? '').trim()
    if (!clean) throw new Error('Command is empty')
    bot.pushChat(clean, 'out')
    bot.bot.chat(clean)
    this.log(bot.username, `manual chat: ${clean}`)
    return this.getState()
  }

  async sendCommandAll (command) {
    const clean = String(command ?? '').trim()
    if (!clean) throw new Error('Command is empty')
    let sent = 0
    for (const [index, bot] of this.bots) {
      if (bot.bot && !bot.bot._client?.ended) {
        bot.pushChat(clean, 'out')
        bot.bot.chat(clean)
        sent++
      }
    }
    this.log('system', `command broadcast to ${sent} bot(s): ${clean}`)
    return this.getState()
  }

  clearChat (index) {
    const bot = this.bots.get(Number(index))
    if (!bot) throw new Error(`Bot ${index} is not started yet`)
    bot.clearChat()
    return this.getState()
  }

  toggleVelocityAll (enabled) {
    for (const bot of this.bots.values()) {
      bot.toggleVelocity(enabled)
    }
    // Persist for future bots even if none are online
    if (this.config.velocity) this.config.velocity.enabled = enabled
    else this.config.velocity = { enabled }
    this.log('system', `velocity ${enabled ? 'enabled' : 'disabled'} for all bots`)
    try { this.persistConfig() } catch {}
    return this.getState()
  }

  persistConfig () {
    writeConfigAtomic(this.configPath, this.encryptForDisk(this.config))
  }

  persistTargetPosition (index, pos) {
    const i = Number(index) - 1
    const account = this.config.accounts?.[i]
    if (account && account.flow && Object.keys(account.flow).length) {
      // Bot dùng override riêng -> lưu vào account
      account.flow.targetPosition = pos
    } else {
      this.config.flow ??= {}
      this.config.flow.targetPosition = pos
    }
    this.persistConfig()
  }

  // Đặt target trực tiếp từ CLI. index = 'all' nghĩa là ghi vào flow global.
  setTargetPosition (index, position) {
    const pos = {
      x: Number(position?.x),
      y: Number(position?.y),
      z: Number(position?.z)
    }
    if (![pos.x, pos.y, pos.z].every(Number.isFinite)) {
      throw new Error('target position must be finite numbers (x y z)')
    }
    if (String(index).toLowerCase() === 'all') {
      this.config.flow ??= {}
      this.config.flow.targetPosition = { ...pos }
      this.persistConfig()
      this.reloadConfig()
      this.log('system', `global target set to ${pos.x}, ${pos.y}, ${pos.z}`)
      return this.getState()
    }
    const i = Number(index)
    if (!Number.isInteger(i) || i < 1 || i > this.maxBots) {
      throw new Error(`Bot ${index} does not exist (1..${this.maxBots})`)
    }
    this.persistTargetPosition(i, pos)
    // Đọc lại từ đĩa để bot đang chạy nhận target mới ngay.
    this.reloadConfig()
    this.log('system', `target for bot ${i} set to ${pos.x}, ${pos.y}, ${pos.z}`)
    return this.getState()
  }

  async restartFlow (index) {
    const bot = this.bots.get(Number(index))
    if (!bot) throw new Error(`Bot ${index} is not started yet (press Start first)`)
    await bot.restartFlow()
    return this.getState()
  }

  async recalibrate (index) {
    const bot = this.bots.get(Number(index))
    if (!bot) throw new Error(`Bot ${index} is not started yet (press Start first)`)
    await bot.recalibrateHere()
    return this.getState()
  }

  async startDaily (index) {
    const bot = this.bots.get(Number(index))
    if (!bot) throw new Error(`Bot ${index} is not started yet (press Start first)`)
    await bot.startDaily()
    return this.getState()
  }

  saveConfig (partial) {
    const next = JSON.parse(JSON.stringify(this.config))
    if (partial.servers) next.servers = partial.servers
    if (partial.accounts) {
      // '***' from client means "keep existing password"
      next.accounts = partial.accounts.map((a) => {
        const previousUsername = String(a.originalUsername ?? a.username ?? '').trim().toLowerCase()
        const prev = this.config.accounts?.find(old => old.username?.toLowerCase() === previousUsername)
        if (a.password === '***' && !prev) throw new Error('Không tìm thấy tài khoản gốc; hãy nhập lại mật khẩu')
        const entry = {
          username: String(a.username ?? '').trim(),
          password: a.password === '***' ? (prev?.password ?? '') : String(a.password ?? ''),
          auth: a.auth || 'offline'
        }
        // Per-account flow override (warpSlot/target/radius). Client chỉ gửi
        // field đã điền; thiếu/rỗng thì giữ cũ, rỗng hết thì xóa override.
        if (a.flow === null) {
          // Reset explicite: xóa override và kế thừa global.
        } else if (a.flow !== undefined) {
          const prevFlow = prev?.flow ?? {}
          const cleaned = {}
          const nonEmpty = (v) => v !== '' && v !== null && v !== undefined
          if (nonEmpty(a.flow.warpSlot)) {
            cleaned.warpSlot = Number(a.flow.warpSlot)
          } else if (nonEmpty(prevFlow.warpSlot)) {
            cleaned.warpSlot = Number(prevFlow.warpSlot)
          }
          // targetPosition merge từng trục: ô trống giữ giá trị cũ
          const prevTp = prevFlow.targetPosition ?? {}
          const inTp = a.flow.targetPosition ?? {}
          const tx = nonEmpty(inTp.x) ? Number(inTp.x) : (nonEmpty(prevTp.x) ? Number(prevTp.x) : null)
          const ty = nonEmpty(inTp.y) ? Number(inTp.y) : (nonEmpty(prevTp.y) ? Number(prevTp.y) : null)
          const tz = nonEmpty(inTp.z) ? Number(inTp.z) : (nonEmpty(prevTp.z) ? Number(prevTp.z) : null)
          if (tx !== null && ty !== null && tz !== null) {
            cleaned.targetPosition = { x: tx, y: ty, z: tz }
          }
          if (nonEmpty(a.flow.targetRadius)) {
            cleaned.targetRadius = Number(a.flow.targetRadius)
          } else if (nonEmpty(prevFlow.targetRadius)) {
            cleaned.targetRadius = Number(prevFlow.targetRadius)
          }
          if (typeof a.flow.allowParkour === 'boolean') {
            cleaned.allowParkour = a.flow.allowParkour
          } else if (typeof prevFlow.allowParkour === 'boolean') {
            cleaned.allowParkour = prevFlow.allowParkour
          }
          // Tắt tự động check aura cho account không có aura: kế thừa global
          // khi client không gửi, giữ giá trị cũ khi ô để trống.
          if (typeof a.flow.autoCheckAura === 'boolean') {
            cleaned.autoCheckAura = a.flow.autoCheckAura
          } else if (typeof prevFlow.autoCheckAura === 'boolean') {
            cleaned.autoCheckAura = prevFlow.autoCheckAura
          }
          // Strict per-account (OnyxWard): verifyTolerance + nudgeTimeoutMs.
          // Giữ cũ khi client không gửi, để dashboard không làm mất config tay.
          if (nonEmpty(a.flow.verifyTolerance)) {
            cleaned.verifyTolerance = Number(a.flow.verifyTolerance)
          } else if (nonEmpty(prevFlow.verifyTolerance)) {
            cleaned.verifyTolerance = Number(prevFlow.verifyTolerance)
          }
          if (nonEmpty(a.flow.nudgeTimeoutMs)) {
            cleaned.nudgeTimeoutMs = Number(a.flow.nudgeTimeoutMs)
          } else if (nonEmpty(prevFlow.nudgeTimeoutMs)) {
            cleaned.nudgeTimeoutMs = Number(prevFlow.nudgeTimeoutMs)
          }
          const toolIn = typeof a.flow.requiredTool === 'string' ? a.flow.requiredTool.trim() : ''
          if (toolIn) {
            cleaned.requiredTool = toolIn
          } else if (typeof prevFlow.requiredTool === 'string' && prevFlow.requiredTool.trim()) {
            cleaned.requiredTool = prevFlow.requiredTool.trim()
          }
          if (Object.keys(cleaned).length) entry.flow = cleaned
        } else if (prev?.flow) {
          entry.flow = prev.flow
        }
        return entry
      }).filter((a) => a.username || a.password)
    }
    if (partial.flow) Object.assign(next.flow ??= {}, partial.flow)
    if (partial.recovery) Object.assign(next.recovery ??= {}, partial.recovery)
    if (partial.velocity) Object.assign(next.velocity ??= {}, partial.velocity)
    if (partial.reconnect) Object.assign(next.reconnect ??= {}, partial.reconnect)
    if (partial.daily) Object.assign(next.daily ??= {}, partial.daily)
    if (partial.balCheck) Object.assign(next.balCheck ??= {}, partial.balCheck)
    if (partial.autoReset) Object.assign(next.autoReset ??= {}, partial.autoReset)
    if (partial.discord) {
      // '***' from client means "keep existing secret"
      const prev = this.config.discord ?? {}
      const merged = { ...partial.discord }
      if (merged.webhookUrl === '***') merged.webhookUrl = prev.webhookUrl ?? ''
      if (merged.botToken === '***') merged.botToken = prev.botToken ?? ''
      Object.assign(next.discord ??= {}, merged)
    }
    if (partial.dashboard) Object.assign(next.dashboard ??= {}, partial.dashboard)
    if (partial.serverVersion) next.serverVersion = partial.serverVersion

    const problems = this.validateConfig(next)
    if (problems.length) throw new Error(`Invalid config: ${problems.join('; ')}`)

    const previousDiscord = JSON.stringify(this.config.discord ?? {})
    writeConfigAtomic(this.configPath, this.encryptForDisk(next))
    this.reconcileAccounts(next)
    this.config = next
    // Push new references to live bots
    for (const bot of this.bots.values()) {
      const account = next.accounts?.[bot.index - 1]
      bot.servers = next.servers
      bot.serverVersion = next.serverVersion
      bot.syncFlow(account?.flow, next.flow)
      bot.recovery = next.recovery
      bot.velocityConfig = next.velocity
      bot.reconnectConfig = next.reconnect
      bot.daily = next.daily
      bot.balCheckConfig = next.balCheck ?? {}
      if (partial.autoReset) bot.autoReset?.reconfigure(next.autoReset)
    }
    this.log('system', 'configuration saved')
    if (JSON.stringify(next.discord ?? {}) !== previousDiscord) {
      void this.refreshDiscord().catch(error => this.log('system', `discord restart failed: ${errText(error)}`, 'error'))
    }
    return this.getState()
  }

  validateConfig (cfg) {
    return validateConfig(cfg)
  }

  reconcileAccounts (next) {
    this.startBatchGeneration = (this.startBatchGeneration ?? 0) + 1
    for (const [index, bot] of this.bots) {
      const account = next.accounts?.[index - 1]
      if (!account || bot.username !== account.username || bot.password !== account.password || bot.auth !== (account.auth || 'offline')) {
        bot.stop()
        this.bots.delete(index)
      }
    }
  }

  async refreshDiscord () {
    const previous = this.discordRestart ?? Promise.resolve()
    this.discordRestart = previous.catch(() => {}).then(async () => {
      await this.stopDiscord()
      await this.startDiscord()
    })
    return this.discordRestart
  }
}

export function loadManagerFromRoot (rootDir, options = {}) {
  const configPath = path.join(rootDir, 'config.json')
  return new MiningManager({ configPath, rootDir, ...options })
}

// Export helpers thuần để test unit (không ảnh hưởng code chạy)
export { MiningBot, blockAligned, blockExact, isStrictTarget, verifyToleranceOf, configureMovements, fixPhysicsCollisionPrecision, normalizeTarget, effectiveFlow }
