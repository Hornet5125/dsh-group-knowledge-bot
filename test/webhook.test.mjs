import test from 'node:test'
import assert from 'node:assert/strict'
import { createWorker } from '../src/index.mjs'

const SECRET = 'test-webhook-secret-0123456789abcdef'
const TOKEN = '123456:TEST-TOKEN-NOT-REAL'
const BASE_ENV = {
  WEBHOOK_SECRET: SECRET,
  TELEGRAM_BOT_TOKEN: TOKEN,
  ADMIN_ID: '1049877274',
  DB: {},
  FILES: {},
  AI: {},
  VECTORIZE: null,
}

function makeWorker(behavior = async () => {}, engineOverrides = {}) {
  const captured = []
  const logs = []
  const configs = []
  const worker = createWorker({
    parseConfig: env => {
      configs.push(env)
      return { adminId: env.ADMIN_ID }
    },
    createTelegram: token => ({ token, call: async () => true }),
    createStore: deps => ({ deps }),
    createAi: deps => ({ enabled: false, deps }),
    createVector: () => null,
    makeEngine: deps => ({
      deps,
      async handleUpdate(update) {
        captured.push(update)
        await behavior(update)
      },
      ...engineOverrides,
    }),
    logger: { error: (...args) => logs.push(args), warn() {}, log() {} },
  })
  return { worker, captured, logs, configs }
}

function requestPost(body, { secret = SECRET, env = BASE_ENV, headers = {} } = {}) {
  return new Request('https://worker.example/telegram/webhook', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(secret !== null ? { 'X-Telegram-Bot-Api-Secret-Token': secret } : {}),
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

function makeCtx() {
  const pending = []
  return { pending, waitUntil(promise) { pending.push(promise) } }
}

const UPDATE = { update_id: 1, message: { message_id: 1, from: { id: 1, is_bot: false }, chat: { id: 1, type: 'private' }, text: '/start' } }

test('GET / is a minimal health-check without secrets and unknown routes are 404', async () => {
  const { worker } = makeWorker()
  const response = await worker.fetch(new Request('https://worker.example/'), BASE_ENV, makeCtx())
  assert.equal(response.status, 200)
  const data = await response.json()
  assert.deepEqual(data, { ok: true, service: 'group-archive-bot' })
  const body = JSON.stringify(data)
  assert.doesNotMatch(body, new RegExp(SECRET))
  assert.doesNotMatch(body, /TEST-TOKEN/)

  assert.equal((await worker.fetch(new Request('https://worker.example/telegram/webhook'), BASE_ENV, makeCtx())).status, 404)
  assert.equal((await worker.fetch(new Request('https://worker.example/other', { method: 'POST', body: '{}' }), BASE_ENV, makeCtx())).status, 404)
})

test('webhook rejects a missing or wrong secret and never invokes the engine', async () => {
  const { worker, captured } = makeWorker()
  const ctx = makeCtx()
  const wrong = await worker.fetch(requestPost(UPDATE, { secret: 'wrong-secret' }), BASE_ENV, ctx)
  assert.equal(wrong.status, 403)
  const missing = await worker.fetch(requestPost(UPDATE, { secret: null }), BASE_ENV, ctx)
  assert.equal(missing.status, 403)
  assert.equal(captured.length, 0)
  assert.equal(ctx.pending.length, 0)
})

test('webhook fails closed when required secrets/admin config are missing and returns 400 for bad JSON', async () => {
  const { worker, captured } = makeWorker()
  const noSecret = await worker.fetch(requestPost(UPDATE), { ...BASE_ENV, WEBHOOK_SECRET: '' }, makeCtx())
  assert.equal(noSecret.status, 500)
  const noToken = await worker.fetch(requestPost(UPDATE), { ...BASE_ENV, TELEGRAM_BOT_TOKEN: '' }, makeCtx())
  assert.equal(noToken.status, 500)
  const noAdmin = await worker.fetch(requestPost(UPDATE), { ...BASE_ENV, ADMIN_ID: '' }, makeCtx())
  assert.equal(noAdmin.status, 500)
  const badJson = await worker.fetch(requestPost('{not json', {}), BASE_ENV, makeCtx())
  assert.equal(badJson.status, 400)
  const emptyBody = await worker.fetch(requestPost('null'), BASE_ENV, makeCtx())
  assert.equal(emptyBody.status, 400)
  assert.equal(captured.length, 0)
})

test('valid webhook returns 200 immediately, passes the parsed update to the engine via waitUntil, and wires dependencies', async () => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  const { worker, captured, configs } = makeWorker(async () => { await gate })
  const ctx = makeCtx()
  const response = await worker.fetch(requestPost(UPDATE), BASE_ENV, ctx)
  assert.equal(response.status, 200)
  assert.equal(await response.text(), 'ok')
  assert.equal(captured.length, 1)
  assert.deepEqual(captured[0], UPDATE)
  assert.equal(ctx.pending.length, 1, 'обработка отдана в waitUntil')
  release()
  await Promise.all(ctx.pending)

  assert.equal(configs.length, 1)
  assert.equal(configs[0].ADMIN_ID, BASE_ENV.ADMIN_ID)
})

test('an engine failure does not leak the update text, token or secret into logs, and the webhook still answers ok', async () => {
  const { worker, logs } = makeWorker(async () => { throw new Error('boom with /start and secret inside') })
  const ctx = makeCtx()
  const response = await worker.fetch(requestPost(UPDATE), BASE_ENV, ctx)
  assert.equal(response.status, 200)
  await Promise.all(ctx.pending)
  assert.equal(logs.length, 1)
  const logged = JSON.stringify(logs)
  assert.match(logged, /webhook processing failed/)
  assert.match(logged, /"error":"Error"/)
  assert.doesNotMatch(logged, /boom with/)
  assert.doesNotMatch(logged, /\/start/)
  assert.doesNotMatch(logged, new RegExp(SECRET))
  assert.doesNotMatch(logged, /TEST-TOKEN/)
})

test('a factory failure returns 500 without printing raw error details', async () => {
  const logs = []
  const worker = createWorker({
    parseConfig: () => ({}),
    createTelegram: () => { throw new Error(`cannot init with ${TOKEN}`) },
    createStore: () => ({}),
    createAi: () => ({}),
    createVector: () => null,
    logger: { error: (...args) => logs.push(args), warn() {}, log() {} },
  })
  const response = await worker.fetch(requestPost(UPDATE), BASE_ENV, makeCtx())
  assert.equal(response.status, 500)
  assert.equal(logs.length, 1)
  assert.doesNotMatch(JSON.stringify(logs), /TEST-TOKEN/)
  assert.doesNotMatch(JSON.stringify(logs), /cannot init/)
})
