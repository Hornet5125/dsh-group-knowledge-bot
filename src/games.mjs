/**
 * Игры Mini App: проверка Telegram initData, выдача одноразовых попыток и рейтинг.
 * Сервер не доверяет клиенту: личность берётся только из подписанных initData,
 * доступ проверяется по текущему белому списку, а результат — по времени попытки.
 */

export const GAMES = {
  doodle: {
    key: 'doodle',
    title: 'Дудл Джамп',
    maxScore: 100_000,
    // Максимальный темп счёта с запасом: честная игра укладывается с большим запасом.
    maxPointsPerSecond: 40,
    scoreGrace: 5,
  },
  flappy: {
    key: 'flappy',
    title: 'Флеппи Бёрд',
    maxScore: 10_000,
    maxPointsPerSecond: 3,
    scoreGrace: 2,
  },
}

export const GAME_KEYS = Object.keys(GAMES)
export const GAME_RUN_TTL_MS = 2 * 60 * 60 * 1000
export const GAME_AUTH_MAX_AGE_SECONDS = 24 * 60 * 60
const MAX_BODY_BYTES = 16 * 1024
const MAX_INIT_DATA_CHARS = 8192
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu

const encoder = new TextEncoder()

function toHex(bytes) {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
}

function timingSafeEqualHex(a, b) {
  const left = String(a || '')
  const right = String(b || '')
  if (left.length !== right.length) return false
  let diff = 0
  for (let index = 0; index < left.length; index++) {
    diff |= left.charCodeAt(index) ^ right.charCodeAt(index)
  }
  return diff === 0
}

async function hmacSha256(keyBytes, dataBytes) {
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const signature = await crypto.subtle.sign('HMAC', key, dataBytes)
  return new Uint8Array(signature)
}

/**
 * Проверка подписи Telegram WebApp initData по алгоритму Bot API:
 * secret = HMAC_SHA256(key "WebAppData", data bot_token),
 * hash = HMAC_SHA256(key secret, data data_check_string).
 * Возвращает только факт валидности и данные пользователя; initData не логируется.
 */
export async function verifyTelegramInitData(initData, botToken, {
  nowMs = Date.now(),
  maxAgeSeconds = GAME_AUTH_MAX_AGE_SECONDS,
} = {}) {
  const token = String(botToken || '')
  const raw = String(initData || '')
  if (!token) return { ok: false, reason: 'config' }
  if (!raw || raw.length > MAX_INIT_DATA_CHARS) return { ok: false, reason: 'missing' }

  let params
  try {
    params = new URLSearchParams(raw)
  } catch {
    return { ok: false, reason: 'malformed' }
  }
  const hash = String(params.get('hash') || '').toLowerCase()
  if (!/^[0-9a-f]{64}$/u.test(hash)) return { ok: false, reason: 'hash' }

  const pairs = [...params.entries()]
    .filter(([key]) => key !== 'hash')
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
  const dataCheckString = pairs.map(([key, value]) => `${key}=${value}`).join('\n')
  let computed
  try {
    const secret = await hmacSha256(encoder.encode('WebAppData'), encoder.encode(token))
    computed = toHex(await hmacSha256(secret, encoder.encode(dataCheckString)))
  } catch {
    return { ok: false, reason: 'crypto' }
  }
  if (!timingSafeEqualHex(computed, hash)) return { ok: false, reason: 'signature' }

  const authDate = Number(params.get('auth_date'))
  if (!Number.isInteger(authDate) || authDate <= 0) return { ok: false, reason: 'auth_date' }
  const nowSeconds = Math.floor(Number(nowMs) / 1000)
  if (authDate > nowSeconds + 60) return { ok: false, reason: 'auth_date' }
  if (nowSeconds - authDate > maxAgeSeconds) return { ok: false, reason: 'expired' }

  let user
  try {
    user = JSON.parse(params.get('user') || 'null')
  } catch {
    return { ok: false, reason: 'user' }
  }
  if (!user || typeof user !== 'object' || Array.isArray(user)) return { ok: false, reason: 'user' }
  const userId = String(user.id ?? '')
  if (!/^\d{1,20}$/u.test(userId) || Number(userId) <= 0) return { ok: false, reason: 'user' }
  if (user.is_bot === true) return { ok: false, reason: 'user' }

  return {
    ok: true,
    authDate,
    user: {
      id: userId,
      first_name: String(user.first_name || '').slice(0, 80),
      last_name: String(user.last_name || '').slice(0, 80),
      username: String(user.username || '').slice(0, 64),
    },
  }
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...headers,
    },
  })
}

function fail(status, error, message, headers = {}) {
  return json({ ok: false, error, message }, status, headers)
}

/** Читает тело с жёстким лимитом: не тянем в память воркера мегабайты от непроверенного клиента. */
async function readLimitedBody(request, maxBytes) {
  const declared = Number(request.headers.get('content-length') || 0)
  if (Number.isFinite(declared) && declared > maxBytes) {
    try { await request.body?.cancel?.() } catch { /* тело уже недоступно */ }
    return { tooLarge: true }
  }
  if (!request.body) return { text: '' }
  const reader = request.body.getReader()
  const chunks = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        try { await reader.cancel() } catch { /* поток уже закрыт */ }
        return { tooLarge: true }
      }
      chunks.push(value)
    }
  } catch {
    return { failed: true }
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return { text: new TextDecoder().decode(merged) }
}

const MESSAGES = {
  unauthorized: 'Не удалось подтвердить вход через Telegram. Открой игру заново из бота.',
  forbidden: '🎮 Игры доступны только участникам из белого списка — администратору, авторам и тем, кому открыт доступ.',
  invalidGame: 'Неизвестная игра.',
  invalidScore: 'Некорректный счёт.',
  invalidRun: 'Не удалось найти эту попытку. Начни игру заново.',
  runUsed: 'Результат этой попытки уже учтён. Обнови рейтинг или сыграй ещё раз.',
  runMismatch: 'Эта попытка относится к другой игре или другому игроку. Начни игру заново.',
  expired: 'Время попытки истекло. Начни игру заново.',
  tooFast: 'Счёт слишком большой для такой короткой игры. Начни попытку заново.',
  server: 'Не удалось обработать запрос. Попробуй ещё раз.',
}

/**
 * HTTP-обработчик /api/games/*. Зависимости внедряются, чтобы API тестировалось без Cloudflare.
 */
export function createGamesApi({
  store,
  botToken = '',
  adminId = '',
  now = () => new Date(),
  logger = console,
  runTtlMs = GAME_RUN_TTL_MS,
  authMaxAgeSeconds = GAME_AUTH_MAX_AGE_SECONDS,
} = {}) {
  if (!store) throw new Error('store is required')
  const admin = String(adminId || '')
  const nowDate = () => {
    const value = now()
    return value instanceof Date ? value : new Date(value)
  }

  async function handle(request) {
    const url = new URL(request.url)
    const path = url.pathname.replace(/\/+$/u, '')
    const actions = {
      '/api/games/leaderboard': 'leaderboard',
      '/api/games/start': 'start',
      '/api/games/score': 'score',
    }
    const action = actions[path]
    if (!action) return fail(404, 'not_found', 'Такого метода нет.')
    if (request.method !== 'POST') {
      return fail(405, 'method_not_allowed', 'Нужен POST-запрос.', { allow: 'POST' })
    }
    if (!String(botToken || '')) {
      logger.error?.('games api is not configured', {})
      return fail(500, 'server_error', MESSAGES.server)
    }

    const bodyRead = await readLimitedBody(request, MAX_BODY_BYTES)
    if (bodyRead.tooLarge) return fail(413, 'payload_too_large', 'Слишком большой запрос.')
    if (bodyRead.failed) return fail(400, 'bad_request', 'Некорректный запрос.')
    const bodyText = bodyRead.text
    let body
    try {
      body = JSON.parse(bodyText)
    } catch {
      return fail(400, 'bad_request', 'Некорректный запрос.')
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return fail(400, 'bad_request', 'Некорректный запрос.')
    }

    const verified = await verifyTelegramInitData(body.initData, botToken, {
      nowMs: nowDate().getTime(),
      maxAgeSeconds: authMaxAgeSeconds,
    })
    if (!verified.ok) {
      if (verified.reason === 'config' || verified.reason === 'crypto') {
        logger.error?.('games initData check failed', { reason: verified.reason })
        return fail(500, 'server_error', MESSAGES.server)
      }
      logger.warn?.('games auth rejected', { reason: verified.reason })
      return fail(401, 'unauthorized', MESSAGES.unauthorized)
    }

    const chatId = String(verified.user.id)
    let at
    try {
      at = nowDate().getTime()
      // ensureUser не выдаёт доступ: он лишь сохраняет имя и last_seen для рейтинга.
      await store.ensureUser(chatId, verified.user, at)
    } catch (error) {
      logger.error?.('games user check failed', { error: error?.name || 'Error' })
      return fail(500, 'server_error', MESSAGES.server)
    }

    try {
      let row = null
      try {
        row = await store.getUser(chatId)
      } catch (error) {
        logger.error?.('games user lookup failed', { error: error?.name || 'Error' })
        return fail(500, 'server_error', MESSAGES.server)
      }
      const whitelisted = Boolean(admin && chatId === admin)
        || row?.role === 'author'
        || Number(row?.allowed) === 1
      if (!whitelisted) {
        return fail(403, 'forbidden', MESSAGES.forbidden)
      }

      const gameKey = typeof body.game === 'string' ? body.game : ''
      const game = Object.prototype.hasOwnProperty.call(GAMES, gameKey) ? GAMES[gameKey] : null
      if (!game) return fail(400, 'invalid_game', MESSAGES.invalidGame)

      if (action === 'leaderboard') {
        const board = await store.getGameLeaderboard({ game: game.key, viewerId: chatId, adminId: admin })
        return json({ ok: true, game: game.key, entries: board.entries, me: board.me })
      }

      if (action === 'start') {
        const runId = crypto.randomUUID()
        await store.createGameRun({
          id: runId,
          chatId,
          game: game.key,
          startedAt: at,
          expiresAt: at + Number(runTtlMs),
        })
        return json({ ok: true, runId, startedAt: at })
      }

      // score
      const score = body.score
      if (typeof score !== 'number' || !Number.isInteger(score) || score < 0 || score > game.maxScore) {
        return fail(400, 'invalid_score', MESSAGES.invalidScore)
      }
      const runId = typeof body.runId === 'string' ? body.runId : ''
      if (!UUID_RE.test(runId)) return fail(409, 'invalid_run', MESSAGES.invalidRun)

      const consumed = await store.consumeGameRun({ id: runId, chatId, game: game.key, nowMs: at })
      if (!consumed.ok) {
        if (consumed.reason === 'used') return fail(409, 'run_used', MESSAGES.runUsed)
        if (consumed.reason === 'expired') return fail(409, 'expired', MESSAGES.expired)
        if (consumed.reason === 'mismatch') return fail(409, 'run_mismatch', MESSAGES.runMismatch)
        return fail(409, 'invalid_run', MESSAGES.invalidRun)
      }

      const elapsedMs = Math.max(0, at - consumed.run.startedAt)
      const allowed = Math.floor((elapsedMs / 1000) * game.maxPointsPerSecond) + game.scoreGrace
      if (score > allowed) {
        logger.warn?.('games score rejected', { game: game.key, reason: 'too_fast' })
        return fail(409, 'too_fast', MESSAGES.tooFast)
      }

      let saved
      try {
        saved = await store.saveGameScore({ chatId, game: game.key, score, nowMs: at })
      } catch (error) {
        // Счёт не записан — возвращаем попытку, чтобы повтор не превратился в ложный run_used.
        try {
          await store.releaseGameRun({ id: runId, chatId, game: game.key })
        } catch {
          logger.error?.('games run release failed', { game: game.key })
        }
        throw error
      }
      const board = await store.getGameLeaderboard({ game: game.key, viewerId: chatId, adminId: admin })
      logger.log?.('game score saved', {
        game: game.key,
        score: saved.score,
        best: saved.best,
        improved: saved.improved,
      })
      return json({
        ok: true,
        game: game.key,
        score: saved.score,
        best: saved.best,
        improved: saved.improved,
        rank: board.me?.rank ?? null,
        plays: saved.plays,
        entries: board.entries,
        me: board.me,
      })
    } catch (error) {
      logger.error?.('games api failed', { error: error?.name || 'Error' })
      return fail(500, 'server_error', MESSAGES.server)
    }
  }

  return { handle }
}
