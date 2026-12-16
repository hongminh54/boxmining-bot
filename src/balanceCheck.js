// Đọc số dư từ chat /bal và theo dõi "tiền kẹt" (không tăng khi đang autoclick).
// Module thuần — không import mineflayer để test độc lập (pattern của aura.js).

const COLOR_CODES = /§[0-9a-fk-orx]/gi

// Tách token số đầu tiên trong câu, cho phép phân/ngày ngăn cách nghìn.
const NUMBER_TOKEN = /[0-9][0-9.,]*/

export function parseBalance (text) {
  const s = String(text ?? '')
    .replace(COLOR_CODES, '')
    .normalize('NFC')
    .replace(/\s+/g, ' ')
  const match = s.match(NUMBER_TOKEN)
  if (!match) return null
  const value = normalizeNumber(match[0].replace(/[.,]+$/, ''))
  return Number.isFinite(value) ? value : null
}

// "1.234.567" -> 1234567 (VN), "1,234" -> 1234, "1.234,56" -> 1234.56,
// "1.5"/"12.34" -> thập phân. Quy tắc: separator xuất hiện sau cùng là
// thập phân; còn lại là ngăn cách nghìn theo nhóm 3 chữ số.
function normalizeNumber (token) {
  if (!token) return NaN
  const lastDot = token.lastIndexOf('.')
  const lastComma = token.lastIndexOf(',')
  if (lastDot >= 0 && lastComma >= 0) {
    const decimalSep = Math.max(lastDot, lastComma)
    const thousandSep = decimalSep === lastDot ? ',' : '.'
    return Number(token.split(thousandSep).join('').replace('.', '').replace(',', '.'))
  }
  const sep = lastDot >= 0 ? '.' : lastComma >= 0 ? ',' : null
  if (!sep) return Number(token)
  const groups = token.split(sep)
  const isThousands = groups.length > 1 && groups.every((g, i) => i === 0 ? g.length > 0 && g.length <= 3 : g.length === 3)
  if (isThousands) return Number(groups.join(''))
  if (sep === ',') return Number(token.replace(',', '.'))
  return Number(token)
}

export class BalanceTracker {
  constructor ({ noGainAlertAfter = 5, recoverAfterFlat = 0, reAlertEvery = 10 } = {}) {
    this.noGainAlertAfter = Math.max(1, Number(noGainAlertAfter) || 5)
    this.recoverAfterFlat = Math.max(0, Number(recoverAfterFlat) || 0)
    this.reAlertEvery = Math.max(1, Number(reAlertEvery) || 10)
    this.value = null
    this.flatStreak = 0
  }

  // status: baseline | increased | decreased | flat
  // alert: tới hạn cảnh báo (once per streak rồi mỗi reAlertEvery lần)
  // recover: tới ngưỡng cấu hình recoverAfterFlat (0 = tắt)
  record (value) {
    const v = Number(value)
    if (!Number.isFinite(v)) return { status: 'invalid', alert: false, recover: false }
    if (this.value == null) {
      this.value = v
      return { status: 'baseline', alert: false, recover: false }
    }
    if (v > this.value) {
      this.value = v
      this.flatStreak = 0
      return { status: 'increased', alert: false, recover: false }
    }
    if (v < this.value) {
      // Giảm thường do chủ farm tự tiêu/chuyển tiền — bỏ qua, cập nhật tham chiếu.
      this.value = v
      this.flatStreak = 0
      return { status: 'decreased', alert: false, recover: false }
    }
    this.value = v
    this.flatStreak++
    const alert = this.flatStreak >= this.noGainAlertAfter &&
      ((this.flatStreak - this.noGainAlertAfter) % this.reAlertEvery === 0)
    const recover = this.recoverAfterFlat > 0 && this.flatStreak >= this.recoverAfterFlat
    return { status: 'flat', alert, recover }
  }

  reset () {
    this.value = null
    this.flatStreak = 0
  }
}