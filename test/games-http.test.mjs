import test from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'

import { createWorker } from '../src/index.mjs'
import {
  ADMIN_ID, callbackQuery, callsOf, makeHarness, person, quietLogger, seedUser,
} from './helpers.mjs'

const TOKEN = '123456:TEST-HTTP-TOKEN-NOT-REAL'
const WEBHOOK_SECRET = 'test-webhook-secret-games-0123456789abcdef'
const ADMIN = person(ADMIN_ID, { first_name: 'Андрей', username: 'andrey' })
const READER = person(2001, { first_name: 'Маша', username: 'masha' })

function signInitData(user, authDate, botToken = TOKEN) {
  const fields = {
    auth_date: String(authDate),
    query_id: 'AAHdF6IQAAAAAN0XohDhrOrc',
    user: JSON.stringify({
      id: user.id, is_bot: false, first_name: user.first_name, last_name: '', username: user.username, language_code: 'ru',
    }),
  }
  const dataCheckString = Object.entries(fields)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join('\n')
  const secret = createHmac('sha256', 'WebAppData').update(botToken).digest()
  const hash = createHmac('sha256', secret).update(dataCheckString).digest('hex')
  return new URLSearchParams({ ...fields, hash }).toString()
}

function makeGameWorker({ env: envExtra = {}, overrides = {} } = {}) {
  const h = makeHarness()
  const worker = createWorker({
    createStore: () => h.store,
    createTelegram: () => h.telegram,
    createAi: () => h.ai,
    createVector: () => h.vector,
    now: () => h.clock.current,
    logger: quietLogger,
    ...overrides,
  })
  const env = {
    TELEGRAM_BOT_TOKEN: TOKEN,
    WEBHOOK_SECRET,
    ADMIN_ID,
    DB: {},
    FILES_KV: {},
    ...envExtra,
  }
  return { h, worker, env }
}

function ctxFor() {
  const pending = []
  return { pending, waitUntil(promise) { pending.push(promise) } }
}

function postJson(path, body) {
  return new Request(`https://request.example${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

test('GET /games serves a self-contained cached-off Mini App page without secrets', async () => {
  const { worker, env } = makeGameWorker()
  for (const path of ['/games', '/games/']) {
    const response = await worker.fetch(new Request(`https://request.example${path}`), env, ctxFor())
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type'), /^text\/html/u)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
    assert.match(response.headers.get('content-security-policy'), /telegram\.org/u)
    const html = await response.text()
    assert.match(html, /<!doctype html>/iu)
    assert.match(html, /<canvas/iu)
    assert.match(html, /Дудл Джамп/u)
    assert.match(html, /Флеппи Бёрд/u)
    assert.ok(html.length > 3000)
    assert.doesNotMatch(html, new RegExp(TOKEN))
    assert.doesNotMatch(html, new RegExp(WEBHOOK_SECRET))
    assert.equal(response.headers.get('set-cookie'), null)
  }
  const postPage = await worker.fetch(new Request('https://request.example/games', { method: 'POST', body: '{}' }), env, ctxFor())
  assert.equal(postPage.status, 404)
})

test('the real worker wires /api/games/* to D1 and enforces the whitelist over HTTP', async () => {
  const { h, worker, env } = makeGameWorker()
  const reader = await seedUser(h.store, READER.id, { first_name: READER.first_name, username: READER.username, allowed: 1 })
  await seedUser(h.store, 4001, { first_name: 'Олег', username: 'oleg', allowed: 0 })
  const initData = signInitData(reader, Math.floor(h.clock.current.getTime() / 1000))

  const board = await worker.fetch(postJson('/api/games/leaderboard', { initData, game: 'doodle' }), env, ctxFor())
  assert.equal(board.status, 200)
  assert.deepEqual(await board.json(), { ok: true, game: 'doodle', entries: [], me: null })
  assert.equal(board.headers.get('cache-control'), 'no-store')

  const start = await worker.fetch(postJson('/api/games/start', { initData, game: 'doodle' }), env, ctxFor())
  assert.equal(start.status, 200)
  const run = await start.json()
  assert.equal(run.ok, true)

  const outsiderInit = signInitData(person(4001, { first_name: 'Олег', username: 'oleg' }), Math.floor(h.clock.current.getTime() / 1000))
  const forbidden = await worker.fetch(postJson('/api/games/leaderboard', { initData: outsiderInit, game: 'doodle' }), env, ctxFor())
  assert.equal(forbidden.status, 403)
  assert.equal((await forbidden.json()).error, 'forbidden')

  const noAuth = await worker.fetch(postJson('/api/games/leaderboard', { game: 'doodle' }), env, ctxFor())
  assert.equal(noAuth.status, 401)
  const badJson = await worker.fetch(new Request('https://request.example/api/games/leaderboard', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{oops',
  }), env, ctxFor())
  assert.equal(badJson.status, 400)
  assert.equal((await badJson.json()).ok, false)

  // Неизвестный путь под /api/games остаётся API-404, а не HTML и не webhook.
  const unknown = await worker.fetch(new Request('https://request.example/api/games/nope', { method: 'POST', body: '{}' }), env, ctxFor())
  assert.equal(unknown.status, 404)
  assert.equal((await unknown.json()).error, 'not_found')
})

test('a webhook callback opens games with the current request origin even if PUBLIC_URL is configured differently', async () => {
  const { h, worker } = makeGameWorker()
  const env = {
    TELEGRAM_BOT_TOKEN: TOKEN,
    WEBHOOK_SECRET,
    ADMIN_ID,
    DB: {},
    FILES_KV: {},
    PUBLIC_URL: 'https://configured.example',
  }
  const ctx = ctxFor()
  const update = callbackQuery(ADMIN, 'menu:games', { id: 'cb-live-games', messageId: 10 })
  const response = await worker.fetch(new Request('https://request.example/telegram/webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': WEBHOOK_SECRET },
    body: JSON.stringify(update),
  }), env, ctx)
  assert.equal(response.status, 200)
  await Promise.all(ctx.pending)
  const section = callsOf(h.telegram, 'sendMessage', ADMIN_ID).at(-1)
  assert.ok(section, 'бот отправил раздел «Игры»')
  const open = section.params.reply_markup.inline_keyboard.flat().find(button => button.web_app)
  assert.equal(open.web_app.url, 'https://request.example/games', 'ссылка Mini App идёт с origin текущего запроса')
})

test('a broken games setup answers a generic 500 without leaking error details or secrets', async () => {
  const logs = []
  const h = makeHarness()
  const worker = createWorker({
    createStore: () => { throw new Error(`cannot open DB with ${TOKEN}`) },
    logger: { log() {}, warn() {}, error: (...args) => logs.push(args) },
  })
  const env = { TELEGRAM_BOT_TOKEN: TOKEN, ADMIN_ID, DB: {}, FILES_KV: {} }
  const response = await worker.fetch(postJson('/api/games/leaderboard', { initData: 'x', game: 'doodle' }), env, ctxFor())
  assert.equal(response.status, 500)
  const body = await response.json()
  assert.equal(body.error, 'server_error')
  assert.doesNotMatch(JSON.stringify(body), /cannot open|TEST-HTTP-TOKEN/u)
  assert.match(JSON.stringify(logs), /games api setup failed/)
  assert.doesNotMatch(JSON.stringify(logs), /cannot open|TEST-HTTP-TOKEN/u)
})
