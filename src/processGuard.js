function isPacketParseError (error) {
  const msg = String(error?.message ?? '')
  const name = String(error?.name ?? '')
  const stack = String(error?.stack ?? '')
  const field = String(error?.field ?? '')
  return name === 'PartialReadError' ||
    msg.includes('PartialReadError') ||
    msg.includes('Parse error for') ||
    msg.includes('Serialization error for') ||
    msg.includes('world_particles') ||
    msg.includes('Read error for undefined') ||
    field.includes('world_particles') ||
    (stack.includes('world_particles') && stack.includes('protodef'))
}

let lastWarn = 0
let fileLogHook = null
let installed = false

export function setProcessGuardLogger (fn) {
  fileLogHook = typeof fn === 'function' ? fn : null
}

function describeError (err) {
  try {
    return String(err?.stack || err) || 'unknown error'
  } catch {
    return 'unknown error'
  }
}

export function installProcessGuard (options = {}) {
  if (typeof options.fileLog === 'function') fileLogHook = options.fileLog
  if (installed) return
  installed = true

  process.on('uncaughtException', (err) => {
    if (isPacketParseError(err)) {
      const now = Date.now()
      if (now - lastWarn > 5000) {
        lastWarn = now
        console.warn('[packet] ignored protocol parse error (particle/version mismatch)')
      }
      return
    }
    console.error('Uncaught exception:', err)
    try { fileLogHook?.('system', `uncaught exception: ${describeError(err)}`, 'error') } catch {}
    // Không tiếp tục vận hành với state có thể đã hỏng.
    process.exitCode = 1
    process.emit('SIGTERM')
    setTimeout(() => process.exit(1), 5000).unref()
  })

  process.on('unhandledRejection', (reason) => {
    if (isPacketParseError(reason)) return
    console.error('Unhandled rejection:', reason)
    try { fileLogHook?.('system', `unhandled rejection: ${describeError(reason)}`, 'error') } catch {}
  })
}
