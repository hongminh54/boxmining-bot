import { redactSecrets } from './secrets.js'

// Validate cấu hình thuần (không phụ thuộc mineflayer) để cả daemon và CLI
// dùng chung một nguồn kiểm tra.
export function validateConfig (cfg) {
  const problems = []
  if (!Array.isArray(cfg.servers) || !cfg.servers.length) problems.push('servers is empty')
  else {
    for (const s of cfg.servers) {
      if (!s.host) problems.push('server.host is empty')
      if (!Number.isInteger(Number(s.port)) || Number(s.port) < 1 || Number(s.port) > 65535) problems.push(`server.port invalid for ${s.host}`)
    }
  }
  if (!Array.isArray(cfg.accounts) || !cfg.accounts.length) problems.push('accounts is empty')
  else {
    cfg.accounts.forEach((a, i) => {
      if (!String(a.username ?? '').trim()) problems.push(`accounts[${i}].username is empty`)
      if (cfg.accounts.slice(0, i).some(other => String(other.username).toLowerCase() === String(a.username).toLowerCase())) {
        problems.push(`duplicate account username: ${a.username}`)
      }
      const tag = a.username || `#${i + 1}`
      const ws = a.flow?.warpSlot
      if (ws !== undefined && ws !== '' && !(Number.isInteger(Number(ws)) && Number(ws) >= 0 && Number(ws) <= 53)) {
        problems.push(`accounts[${tag}].flow.warpSlot must be 0..53`)
      }
      const tp2 = a.flow?.targetPosition
      if (tp2 !== undefined && (!Number.isFinite(Number(tp2.x)) || !Number.isFinite(Number(tp2.y)) || !Number.isFinite(Number(tp2.z)))) {
        problems.push(`accounts[${tag}].flow.targetPosition must be numbers`)
      }
      const tr = a.flow?.targetRadius
      if (tr !== undefined && tr !== '' && !(Number(tr) > 0)) {
        problems.push(`accounts[${tag}].flow.targetRadius must be > 0`)
      }
      if (a.flow?.allowParkour !== undefined && typeof a.flow.allowParkour !== 'boolean') {
        problems.push(`accounts[${tag}].flow.allowParkour must be boolean`)
      }
      if (a.flow?.autoCheckAura !== undefined && typeof a.flow.autoCheckAura !== 'boolean') {
        problems.push(`accounts[${tag}].flow.autoCheckAura must be boolean`)
      }
      const vt = a.flow?.verifyTolerance
      if (vt !== undefined && vt !== '' && !(Number(vt) > 0)) {
        problems.push(`accounts[${tag}].flow.verifyTolerance must be > 0`)
      }
      const nt = a.flow?.nudgeTimeoutMs
      if (nt !== undefined && nt !== '' && !(Number(nt) >= 0)) {
        problems.push(`accounts[${tag}].flow.nudgeTimeoutMs must be >= 0`)
      }
    })
  }
  const tp = cfg.flow?.targetPosition
  if (tp && (!Number.isFinite(Number(tp.x)) || !Number.isFinite(Number(tp.y)) || !Number.isFinite(Number(tp.z)))) {
    problems.push('flow.targetPosition must be numbers')
  }
  if (cfg.flow?.allowParkour !== undefined && typeof cfg.flow.allowParkour !== 'boolean') {
    problems.push('flow.allowParkour must be boolean')
  }
  if (cfg.flow?.autoCheckAura !== undefined && typeof cfg.flow.autoCheckAura !== 'boolean') {
    problems.push('flow.autoCheckAura must be boolean')
  }
  for (const k of ['commandDelayMs', 'settleDelayMs', 'guiOpenDelayMs', 'clickDelayMs', 'moveTimeoutMs', 'moveStuckMs']) {
    const v = cfg.flow?.[k]
    if (v != null && !(Number(v) >= 0)) problems.push(`flow.${k} must be >= 0`)
  }
  const hs = cfg.flow?.hotbarSlot
  if (hs != null && !(Number.isInteger(Number(hs)) && Number(hs) >= 0 && Number(hs) <= 8)) {
    problems.push('flow.hotbarSlot must be 0..8')
  }
  const ws = cfg.flow?.warpSlot
  if (ws != null && !(Number.isInteger(Number(ws)) && Number(ws) >= 0 && Number(ws) <= 53)) {
    problems.push('flow.warpSlot must be 0..53')
  }
  const ds = cfg.daily?.slot
  if (ds != null && !(Number.isInteger(Number(ds)) && Number(ds) >= 0 && Number(ds) <= 53)) {
    problems.push('daily.slot must be 0..53')
  }
  const dc = cfg.discord ?? {}
  for (const section of ['reconnect', 'recovery', 'velocity', 'daily', 'balCheck', 'autoReset', 'discord']) {
    if (cfg[section]?.enabled !== undefined && typeof cfg[section].enabled !== 'boolean') problems.push(`${section}.enabled must be boolean`)
  }
  for (const key of ['kickThreshold', 'windowMin', 'stableMin', 'softResetMax', 'softResetWindowMin', 'minExitIntervalMin']) {
    const value = cfg.autoReset?.[key]
    if (value !== undefined && (!Number.isFinite(Number(value)) || Number(value) < 0)) problems.push(`autoReset.${key} must be finite and >= 0`)
  }
  const ladder = cfg.autoReset?.cooldownMin
  if (ladder !== undefined && (!Array.isArray(ladder) || !ladder.length || ladder.some(v => !Number.isFinite(Number(v)) || Number(v) <= 0))) {
    problems.push('autoReset.cooldownMin must be a non-empty array of positive numbers')
  }
  for (const key of ['delayMs', 'jitterMs', 'maxAttempts', 'connectTimeoutMs', 'probeTimeoutMs']) {
    const value = cfg.reconnect?.[key]
    if (value !== undefined && (!Number.isFinite(Number(value)) || Number(value) < 0)) problems.push(`reconnect.${key} must be finite and >= 0`)
  }
  for (const key of ['checkIntervalMinMs', 'checkIntervalMaxMs', 'jitterMs', 'responseTimeoutMs', 'noGainAlertAfter', 'recoverAfterFlat', 'minChatGapMs']) {
    const value = cfg.balCheck?.[key]
    if (value !== undefined && (!Number.isFinite(Number(value)) || Number(value) < 0)) problems.push(`balCheck.${key} must be finite and >= 0`)
  }
  if (cfg.balCheck?.command !== undefined && !String(cfg.balCheck.command).trim()) {
    problems.push('balCheck.command must be a non-empty string')
  }
  if (dc.enabled) {
    if (!dc.webhookUrl) problems.push('discord.webhookUrl is required when discord is enabled')
    else if (!String(dc.webhookUrl).startsWith('https://discord.com/api/webhooks/') &&
             !String(dc.webhookUrl).startsWith('https://discordapp.com/api/webhooks/')) {
      problems.push('discord.webhookUrl must be a Discord webhook URL')
    }
    if (dc.botToken && !dc.channelId) problems.push('discord.channelId is required when botToken is set')
    if (dc.channelId && !dc.botToken) problems.push('discord.botToken is required when channelId is set')
    if (dc.notifyLevel != null && !['error', 'important', 'all'].includes(dc.notifyLevel)) {
      problems.push('discord.notifyLevel must be error|important|all')
    }
  }
  return problems
}

// Bản config an toàn để in ra console/dashboard: không lộ password, webhook,
// token hay nội dung lệnh login.
export function sanitizeConfig (config) {
  const copy = JSON.parse(JSON.stringify(config ?? {}))
  if (copy.flow?.loginCommands) copy.flow.loginCommands = copy.flow.loginCommands.map(redactSecrets)
  if (Array.isArray(copy.accounts)) {
    copy.accounts = copy.accounts.map((a) => ({
      username: a.username,
      password: a.password ? '***' : '',
      auth: a.auth || 'offline',
      flow: a.flow ? JSON.parse(JSON.stringify(a.flow)) : {}
    }))
    for (const account of copy.accounts) {
      if (account.flow.loginCommands) account.flow.loginCommands = account.flow.loginCommands.map(redactSecrets)
    }
  }
  if (copy.discord) {
    if (copy.discord.webhookUrl) copy.discord.webhookUrl = '***'
    if (copy.discord.botToken) copy.discord.botToken = '***'
  }
  return copy
}
