const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))

export function isAuraEnabledMessage (message) {
  const text = String(message ?? '')
    .replace(/§[0-9a-fk-orx]/gi, '')
    .normalize('NFC')
    .replace(/\s+/g, ' ')
    .trim()
  return /đã bật hư vô luân(?:\s|\(|$)/iu.test(text)
}

// Đăng ký trước thao tác gửi lệnh/click để không bỏ lỡ phản hồi nhanh.
function waitFor (bot, event, check, timeoutMs, isValid) {
  let finish
  let timer
  let poll
  const promise = new Promise(resolve => {
    let done = false
    finish = (value) => {
      if (done) return
      done = true
      clearTimeout(timer)
      clearInterval(poll)
      bot.removeListener(event, onEvent)
      bot.removeListener('end', onEnd)
      resolve(value)
    }
    const onEvent = (...args) => {
      if (!isValid()) return finish(false)
      if (check(...args)) finish(true)
    }
    const onEnd = () => finish(false)
    bot.on(event, onEvent)
    bot.once('end', onEnd)
    timer = setTimeout(() => finish(false), timeoutMs)
    poll = setInterval(() => {
      if (!isValid()) finish(false)
    }, 50)
  })
  return { promise, cancel: () => finish(false) }
}

export async function enableAura (bot, {
  isValid,
  sendCommand,
  log,
  guiTimeoutMs = 5000,
  confirmTimeoutMs = 5000,
  maxAttempts = 3,
  retryDelayMs = 1500
}) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (!isValid()) return false
    if (bot.currentWindow) bot.closeWindow(bot.currentWindow)
    let auraWindow = null
    const opened = waitFor(bot, 'windowOpen', (win) => {
      auraWindow = win
      return true
    }, guiTimeoutMs, isValid)
    try {
      log(`aura: opening /aura (${attempt}/${maxAttempts})`)
      await sendCommand('/aura')
      if (!await opened.promise) {
        if (!isValid()) return false
        log('aura: GUI did not open', 'warn')
      } else {
        // windowOpen có thể xảy ra trước packet chứa item trong các slot.
        const deadline = Date.now() + guiTimeoutMs
        while (isValid() && bot.currentWindow === auraWindow &&
          auraWindow.slots?.[13]?.name !== 'ender_eye' && Date.now() < deadline) {
          await sleep(50)
        }
        if (!isValid()) return false
        if (bot.currentWindow === auraWindow && auraWindow.slots?.[13]?.name === 'ender_eye') {
          const confirmed = waitFor(bot, 'messagestr', isAuraEnabledMessage, confirmTimeoutMs, isValid)
          try {
            log('aura: clicking ender_eye at slot 13')
            await bot.clickWindow(13, 0, 0)
            const enabled = await confirmed.promise
            if (!isValid()) return false
            if (!enabled) {
              // Không click lại khi kết quả không rõ: nút có thể là toggle.
              throw new Error('Aura: đã click slot 13 nhưng không nhận được chat "Đã bật HƯ VÔ LUÂN"; dừng farm')
            }
            log('aura: HƯ VÔ LUÂN enabled (any level)')
            return true
          } finally {
            confirmed.cancel()
          }
        }
        log(`aura: expected ender_eye at slot 13, got ${auraWindow.slots?.[13]?.name ?? 'empty/closed GUI'}`, 'warn')
      }
    } finally {
      opened.cancel()
      if (isValid() && auraWindow && bot.currentWindow === auraWindow) {
        try { bot.closeWindow(auraWindow) } catch {}
      }
    }
    if (attempt < maxAttempts && isValid()) await sleep(retryDelayMs)
  }
  if (!isValid()) return false
  throw new Error(`Aura: không mở được GUI hoặc slot 13 không phải ender_eye sau ${maxAttempts} lần; dừng farm`)
}
