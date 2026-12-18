import fs from 'node:fs'
import path from 'node:path'

const MIN = 60_000

const DEFAULTS = {
  enabled: true,
  kickThreshold: 4,
  windowMin: 10,
  stableMin: 5,
  softResetMax: 3,
  softResetWindowMin: 60,
  cooldownMin: [2, 5, 15],
  minExitIntervalMin: 10
}

/**
 * Circuit-breaker cho vòng lặp kick/error-reconnect: đếm chu kỳ lỗi trong
 * cửa sổ thời gian (KHÔNG reset khi spawn), leo thang cooldown 2'→5'→15',
 * và đề xuất reset process OS (exit 42) khi soft reset nhiều lần vẫn lặp.
 *
 * Thuần logic — không import mineflayer; `now` và `stateFile` inject được
 * để test. Process exit là quyết định của người gọi (guard chỉ đề xuất).
 */
export class AutoResetGuard {
  constructor ({ config = {}, now = () => Date.now(), stateFile = null } = {}) {
    this.config = { ...DEFAULTS, ...config }
    if (!Array.isArray(this.config.cooldownMin) || !this.config.cooldownMin.length) {
      this.config.cooldownMin = DEFAULTS.cooldownMin
    }
    this.now = now
    this.stateFile = stateFile
    this.cycles = []
    this.escalations = []
    this.lastCycleAt = 0
    this.lastResetAt = this.readLastResetAt()
  }

  // ---- state file chống crash-loop ----

  readLastResetAt () {
    if (!this.stateFile) return 0
    try {
      const data = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'))
      return Number(data.lastResetAt) || 0
    } catch {
      return 0
    }
  }

  markProcessReset () {
    this.lastResetAt = this.now()
    if (!this.stateFile) return
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true })
      fs.writeFileSync(this.stateFile, JSON.stringify({ lastResetAt: this.lastResetAt }))
    } catch {}
  }

  suppressed () {
    const intervalMs = this.config.minExitIntervalMin * MIN
    return this.lastResetAt > 0 && this.now() - this.lastResetAt < intervalMs
  }

  // ---- vòng lặp chính ----

  /**
   * @param {string} reason
   * @returns {null | {action:'cooldown', ms:number, level:number} | {action:'process-reset'}}
   */
  noteCycle (reason) {
    if (!this.config.enabled) return null
    this.lastCycleAt = this.now()
    if (this.suppressed()) {
      // Vừa reset process gần đây — không được exit tiếp; chờ dài 15 phút.
      const ladder = this.config.cooldownMin
      return { action: 'cooldown', ms: ladder[ladder.length - 1] * MIN, level: ladder.length }
    }
    const windowMs = this.config.windowMin * MIN
    this.cycles.push(this.lastCycleAt)
    this.cycles = this.cycles.filter(t => this.lastCycleAt - t <= windowMs)
    if (this.cycles.length < this.config.kickThreshold) return null

    // Đủ ngưỡng: 1 escalation, bắt đầu cửa sổ leo thang mới.
    this.cycles = []
    this.escalations.push(this.lastCycleAt)
    const softWindowMs = this.config.softResetWindowMin * MIN
    this.escalations = this.escalations.filter(t => this.lastCycleAt - t <= softWindowMs)

    const level = this.escalations.length
    if (level >= this.config.softResetMax) return { action: 'process-reset' }
    const ladder = this.config.cooldownMin
    return { action: 'cooldown', ms: ladder[(level - 1) % ladder.length] * MIN, level }
  }

  /** Bot vừa spawn: nếu im lặng ≥ stableMin thì cycle cũ không còn ý nghĩa. */
  noteSpawn () {
    const stableMs = this.config.stableMin * MIN
    if (this.lastCycleAt > 0 && this.now() - this.lastCycleAt >= stableMs) {
      this.cycles = []
    }
  }

  /** Manual restart từ dashboard/CLI: xóa sạch mọi bộ đếm. */
  reset () {
    this.cycles = []
    this.escalations = []
    this.lastCycleAt = 0
  }

  /** Apply config mới (dashboard sửa giữa chừng) mà không mất bộ đếm đang có. */
  reconfigure (config) {
    this.config = { ...DEFAULTS, ...(config ?? {}) }
    if (!Array.isArray(this.config.cooldownMin) || !this.config.cooldownMin.length) {
      this.config.cooldownMin = DEFAULTS.cooldownMin
    }
  }
}