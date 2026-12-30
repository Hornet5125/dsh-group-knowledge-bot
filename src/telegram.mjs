/** Минимальный клиент Telegram Bot API. Токен не попадает в тексты ошибок и логи. */

export class TelegramError extends Error {
  constructor(method, description, code = 0) {
    super(`Telegram ${method}: ${description}`)
    this.name = 'TelegramError'
    this.method = method
    this.code = Number(code) || 0
  }
}

/** Таймаут на сетевой запрос: зависший Telegram не должен держать обработку вечно. */
function timeoutSignal(ms) {
  return typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(ms) : undefined
}

export function createTelegram(token, apiBase = 'https://api.telegram.org') {
  if (!token) throw new Error('Telegram bot token is not configured')
  const base = String(apiBase).replace(/\/+$/u, '')

  async function parseResponse(method, response) {
    let data = {}
    try { data = await response.json() } catch { data = {} }
    if (!response.ok || data.ok === false) {
      throw new TelegramError(method, data.description || `HTTP ${response.status}`, data.error_code || response.status)
    }
    return data.result
  }

  async function call(method, params = {}) {
    let response
    try {
      response = await fetch(`${base}/bot${token}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(params),
        signal: timeoutSignal(20000),
      })
    } catch {
      throw new TelegramError(method, 'network error')
    }
    return parseResponse(method, response)
  }

  /** Запасной путь отправки файла: multipart из байтов R2, без публичных ссылок. */
  async function callMultipart(method, params = {}, fileField, file = {}) {
    const form = new FormData()
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined || value === null) continue
      if (typeof value === 'object') form.append(key, JSON.stringify(value))
      else form.append(key, String(value))
    }
    const bytes = file.bytes instanceof Uint8Array ? file.bytes : new Uint8Array(file.bytes || [])
    form.append(fileField, new Blob([bytes], { type: file.mime || 'application/octet-stream' }), file.filename || 'file')
    let response
    try {
      response = await fetch(`${base}/bot${token}/${method}`, { method: 'POST', body: form, signal: timeoutSignal(60000) })
    } catch {
      throw new TelegramError(method, 'network error')
    }
    return parseResponse(method, response)
  }

  /** getFile + скачивание. Bot API отдаёт файлы только до 20 МБ; проверка размера — выше. */
  async function downloadFile(fileId) {
    const file = await call('getFile', { file_id: fileId })
    if (!file?.file_path) throw new TelegramError('getFile', 'no file_path')
    let response
    try {
      response = await fetch(`${base}/file/bot${token}/${file.file_path}`, { signal: timeoutSignal(30000) })
    } catch {
      throw new TelegramError('downloadFile', 'network error')
    }
    if (!response.ok) throw new TelegramError('downloadFile', `HTTP ${response.status}`, response.status)
    return { bytes: new Uint8Array(await response.arrayBuffer()), filePath: file.file_path }
  }

  return { call, callMultipart, downloadFile }
}
