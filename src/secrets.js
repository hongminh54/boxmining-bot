export function redactSecrets (value) {
  return String(value ?? '').replace(/\/(login|register|l|reg|changepassword)\b[^\r\n]*/gi, '/$1 [REDACTED]')
}
