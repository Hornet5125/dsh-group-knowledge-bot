/** HTTP-вход воркера: health-check и защищённый Telegram webhook. */
import { parseConfig } from './config.mjs'
import { createAi } from './ai.mjs'
import { createTelegram } from './telegram.mjs'
import { createStore } from './store-d1.mjs'
import { createVector } from './vector.mjs'
import { createEngine as defaultCreateEngine } from './engine.mjs'
import { createGamesApi } from './games.mjs'
import { GAME_PAGE_HTML } from './games-page.mjs'

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

const GAME_PAGE_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  // Страница небольшая и обновляется вместе с воркером: не даём Telegram/браузеру застрять на старой.
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
  // Инлайн-стили/скрипт нужны самодостаточному Mini App; внешний код — только официальный SDK Telegram.
  'content-security-policy': [
    "default-src 'none'",
    "script-src 'unsafe-inline' https://telegram.org",
    "style-src 'unsafe-inline'",
    "img-src data: blob:",
    "connect-src 'self'",
    "font-src data:",
    "base-uri 'none'",
    "form-action 'none'",
    'frame-ancestors https://web.telegram.org https://*.telegram.org',
  ].join('; '),
}

function gamePage() {
  return new Response(GAME_PAGE_HTML, { status: 200, headers: GAME_PAGE_HEADERS })
}

/**
 * Фабрика с внедрением зависимостей: тесты подменяют Telegram, AI, R2, D1 и движок.
 * В продакшене используется экспорт по умолчанию.
 */
export function createWorker(overrides = {}) {
  const configParser = overrides.parseConfig || parseConfig
  const telegramFactory = overrides.createTelegram || createTelegram
  const storeFactory = overrides.createStore || createStore
  const aiFactory = overrides.createAi || createAi
  const vectorFactory = overrides.createVector || createVector
  const engineFactory = overrides.makeEngine || (deps => (overrides.createEngine || defaultCreateEngine)(deps))
  const gamesApiFactory = overrides.createGamesApi || createGamesApi
  const now = overrides.now || (() => new Date())
  const logger = overrides.logger || console

  return {
    async fetch(request, env, ctx) {
      const url = new URL(request.url)
      if (request.method === 'GET' && url.pathname === '/') {
        return json({ ok: true, service: 'group-archive-bot' })
      }
      if (request.method === 'GET' && (url.pathname === '/games' || url.pathname === '/games/')) {
        return gamePage()
      }
      if (url.pathname === '/api/games' || url.pathname.startsWith('/api/games/')) {
        try {
          const config = configParser(env)
          const store = storeFactory({ db: env.DB, bucket: env.FILES, kv: env.FILES_KV })
          const api = gamesApiFactory({
            store,
            botToken: env.TELEGRAM_BOT_TOKEN || '',
            adminId: config?.adminId || '',
            now,
            logger,
          })
          return await api.handle(request)
        } catch (error) {
          logger.error('games api setup failed', { error: error?.name || 'Error' })
          return json({ ok: false, error: 'server_error', message: 'Не удалось обработать запрос. Попробуй ещё раз.' }, 500)
        }
      }
      if (request.method !== 'POST' || url.pathname !== '/telegram/webhook') {
        return new Response('not found', { status: 404 })
      }

      const secret = String(env.WEBHOOK_SECRET || '')
      if (!secret) return new Response('webhook secret is not configured', { status: 500 })
      if (request.headers.get('X-Telegram-Bot-Api-Secret-Token') !== secret) {
        return new Response('forbidden', { status: 403 })
      }
      if (!env.TELEGRAM_BOT_TOKEN) {
        return new Response('bot token is not configured', { status: 500 })
      }
      if (!env.ADMIN_ID) {
        return new Response('admin id is not configured', { status: 500 })
      }
      const length = Number(request.headers.get('content-length') || 0)
      if (length > 1_000_000) return new Response('payload too large', { status: 413 })

      let update
      try {
        update = await request.json()
      } catch {
        return new Response('bad request', { status: 400 })
      }
      if (!update || typeof update !== 'object') return new Response('bad request', { status: 400 })

      try {
        const config = configParser(env)
        const telegram = telegramFactory(env.TELEGRAM_BOT_TOKEN)
        // FILES (R2) — основной путь; FILES_KV — бесплатный резерв, пока R2 не активирован.
        const store = storeFactory({ db: env.DB, bucket: env.FILES, kv: env.FILES_KV })
        const ai = aiFactory({ AI: env.AI, config })
        const vector = vectorFactory(env.VECTORIZE)
        const engine = engineFactory({ ai, vector, telegram, store, config, publicUrl: url.origin, now })
        const work = engine.handleUpdate(update).catch(error => {
          // Никаких текстов запросов/описаний и никаких токенов — только тип ошибки.
          logger.error('webhook processing failed', { error: error?.name || 'Error' })
        })
        if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(work)
        else await work
      } catch (error) {
        logger.error('webhook setup failed', { error: error?.name || 'Error' })
        return new Response('internal error', { status: 500 })
      }
      return new Response('ok', { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' } })
    },

    /**
     * Cron-уборка: входящие «Написать нам» старше срока хранения и лишняя история чата.
     * Не требует Telegram, ИИ и секретов — только D1. Ошибки не раскрывают данные.
     */
    async scheduled(event, env) {
      try {
        const config = configParser(env)
        const store = storeFactory({ db: env.DB, bucket: env.FILES, kv: env.FILES_KV })
        const limits = config?.limits || {}
        const result = await store.cleanupExpiredData({
          nowMs: Date.now(),
          contactRetentionMs: Number(limits.contactRetentionMs) || 10 * 24 * 60 * 60 * 1000,
          chatKeep: Number(limits.maxChatHistory) || 10,
        })
        logger.log('scheduled cleanup done', result)
      } catch (error) {
        logger.error('scheduled cleanup failed', { error: error?.name || 'Error' })
      }
    },
  }
}

export default createWorker()
