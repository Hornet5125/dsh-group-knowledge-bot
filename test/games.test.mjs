import test from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'

import {
  ADMIN_ID, makeHarness, person, quietLogger, seedUser,
} from './helpers.mjs'
import {
  GAME_AUTH_MAX_AGE_SECONDS, GAME_RUN_TTL_MS, GAMES, createGamesApi, verifyTelegramInitData,
} from '../src/games.mjs'

const TOKEN = '123456:TEST-GAME-TOKEN-NOT-REAL'
const READER = person(2001, { first_name: 'Маша', username: 'masha' })
const AUTHOR = person(2002, { first_name: 'Петя', username: 'petya' })
const OUTSIDER = person(4001, { first_name: 'Олег', username: 'oleg' })
const ADMIN = person(ADMIN_ID, { first_name: 'Андрей', username: 'andrey' })
const PEOPLE = new Map([READER, AUTHOR, OUTSIDER, ADMIN].map(person => [person.id, person]))

function signInitData(user, { authDate, botToken = TOKEN, extra = {}, bot = false } = {}) {
  const fields = {
    auth_date: String(authDate),
    query_id: 'AAHdF6IQAAAAAN0XohDhrOrc',
    user: JSON.stringify({
      id: user.id,
      is_bot: bot,
      first_name: user.first_name,
      last_name: user.last_name || '',
      username: user.username,
      language_code: 'ru',
    }),
    ...extra,
  }
  const dataCheckString = Object.entries(fields)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join('\n')
  const secret = createHmac('sha256', 'WebAppData').update(botToken).digest()
  const hash = createHmac('sha256', secret).update(dataCheckString).digest('hex')
  return new URLSearchParams({ ...fields, hash }).toString()
}

function setupApi(overrides = {}) {
  const h = makeHarness()
  const logs = []
  const logger = {
    log: (...args) => logs.push(args),
    warn: (...args) => logs.push(['warn', ...args]),
    error: (...args) => logs.push(['error', ...args]),
  }
  const api = createGamesApi({
    store: overrides.store || h.store,
    botToken: TOKEN,
    adminId: ADMIN_ID,
    now: () => h.clock.current,
    logger,
    ...overrides.api,
  })
  async function raw(path, body, { method = 'POST' } = {}) {
    const response = await api.handle(new Request(`https://bot.test${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(method === 'GET' ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    }))
    let data = null
    try { data = await response.json() } catch { data = null }
    return { status: response.status, body: data, headers: response.headers }
  }
  function client(user, { botToken = TOKEN, authDate = Math.floor(h.clock.current.getTime() / 1000), extra = {}, rawInitData } = {}) {
    const initData = rawInitData ?? signInitData(user, { authDate, botToken, extra })
    return {
      initData,
      post: (path, body = {}) => raw(path, { initData, ...body }),
      leaderboard: game => raw('/api/games/leaderboard', { initData, game }),
      start: (game = 'doodle') => raw('/api/games/start', { initData, game }),
      score: (game, score, runId) => raw('/api/games/score', { initData, game, score, runId }),
    }
  }
  return { h, api, logs, raw, client }
}

async function whitelistAccounts(h) {
  await seedUser(h.store, READER.id, { first_name: READER.first_name, username: READER.username, allowed: 1 })
  await seedUser(h.store, AUTHOR.id, { first_name: AUTHOR.first_name, username: AUTHOR.username, allowed: 0 })
  h.sqlite.prepare("UPDATE users SET role = 'author' WHERE chat_id = ?").run(String(AUTHOR.id))
  await seedUser(h.store, OUTSIDER.id, { first_name: OUTSIDER.first_name, username: OUTSIDER.username, allowed: 0 })
}

test('verifyTelegramInitData accepts valid signed data and rejects tampering, wrong token, bots and stale dates', async () => {
  const nowMs = Date.parse('2026-12-30T10:00:00Z')
  const authDate = Math.floor(nowMs / 1000)
  const valid = signInitData(READER, { authDate })
  const verified = await verifyTelegramInitData(valid, TOKEN, { nowMs })
  assert.equal(verified.ok, true)
  assert.deepEqual(verified.user, {
    id: String(READER.id), first_name: 'Маша', last_name: '', username: 'masha',
  })

  assert.equal((await verifyTelegramInitData('', TOKEN, { nowMs })).ok, false)
  assert.equal((await verifyTelegramInitData(valid.slice(0, -1) + (valid.endsWith('0') ? '1' : '0'), TOKEN, { nowMs })).ok, false)
  assert.equal((await verifyTelegramInitData(valid, '123456:OTHER-TOKEN', { nowMs })).ok, false)
  assert.equal((await verifyTelegramInitData(signInitData(READER, { authDate, bot: true }), TOKEN, { nowMs })).ok, false)
  assert.equal((await verifyTelegramInitData(signInitData(READER, { authDate: authDate + 120 }), TOKEN, { nowMs })).ok, false)
  assert.equal(
    (await verifyTelegramInitData(signInitData(READER, { authDate }), TOKEN, { nowMs: nowMs + (GAME_AUTH_MAX_AGE_SECONDS + 1) * 1000 })).reason,
    'expired',
  )
  assert.equal((await verifyTelegramInitData('user=%D0%9C%D0%B0%D1%88%D0%B0&auth_date=1&hash=abc', TOKEN, { nowMs })).ok, false)

  // Подпись считается по декодированным значениям: кириллица и пробелы не ломают проверку.
  const named = person(2999, { first_name: 'Анна Мария', username: 'anna' })
  assert.equal((await verifyTelegramInitData(signInitData(named, { authDate, extra: { start_param: 'games' } }), TOKEN, { nowMs })).ok, true)
})

test('games API requires POST, JSON and valid initData and does not leak secrets in rejections', async () => {
  const { client, raw, logs } = setupApi()
  assert.equal((await raw('/api/games/unknown', {})).status, 404)
  assert.equal((await raw('/api/games/leaderboard', {}, { method: 'GET' })).status, 405)
  assert.equal((await raw('/api/games/leaderboard', '{not json')).status, 400)
  assert.equal((await raw('/api/games/leaderboard', 'null')).status, 400)

  const noAuth = await raw('/api/games/leaderboard', { game: 'doodle' })
  assert.equal(noAuth.status, 401)
  assert.equal(noAuth.body.ok, false)
  assert.equal(noAuth.body.error, 'unauthorized')
  assert.match(noAuth.body.message, /Telegram/)

  const bad = await raw('/api/games/leaderboard', { initData: 'auth_date=1&user=%7B%7D&hash=deadbeef', game: 'doodle' })
  assert.equal(bad.status, 401)

  const unknownGame = await client(ADMIN).leaderboard('chess')
  assert.equal(unknownGame.status, 400)
  assert.equal(unknownGame.body.error, 'invalid_game')

  const oversized = await raw('/api/games/leaderboard', { initData: 'x'.repeat(20 * 1024), game: 'doodle' })
  assert.equal(oversized.status, 413)

  const logged = JSON.stringify(logs)
  assert.doesNotMatch(logged, new RegExp(TOKEN))
  assert.doesNotMatch(logged, /query_id|AAHdF6IQ/)
})

test('only the current whitelist can open games: admin, authors and allowed readers; everyone else gets 403', async () => {
  const { h, client } = setupApi()
  await whitelistAccounts(h)

  const reader = await client(READER).leaderboard('doodle')
  assert.equal(reader.status, 200)
  assert.deepEqual(reader.body, { ok: true, game: 'doodle', entries: [], me: null })

  const author = await client(AUTHOR).leaderboard('doodle')
  assert.equal(author.status, 200, 'автор в белом списке, даже если allowed=0')

  const admin = await client(ADMIN).leaderboard('flappy')
  assert.equal(admin.status, 200, 'администратор определяется по ADMIN_ID')
  const adminRow = h.sqlite.prepare('SELECT role, allowed FROM users WHERE chat_id = ?').get(String(ADMIN_ID))
  assert.equal(adminRow.allowed, 0, 'вход в игры не открывает доступ к архиву')

  const outsider = await client(OUTSIDER).leaderboard('doodle')
  assert.equal(outsider.status, 403)
  assert.equal(outsider.body.error, 'forbidden')
  assert.match(outsider.body.message, /белого списка/)
  assert.equal((await client(OUTSIDER).start('doodle')).status, 403, 'чужак не получает попытку')

  await h.store.setAllowed(READER.id, false)
  assert.equal((await client(READER).leaderboard('doodle')).status, 403, 'снятый с белого списка теряет игры сразу')
})

test('score flow stores personal bests, ranks only whitelisted players and updates ranks as results change', async () => {
  const { h, client, logs } = setupApi()
  await whitelistAccounts(h)
  const masha = client(READER)
  const petya = client(AUTHOR)
  const admin = client(ADMIN)
  const oleg = client(OUTSIDER)
  await h.store.setAllowed(OUTSIDER.id, true)

  async function play(apiClient, score, { game = 'doodle', waitSeconds = 10 } = {}) {
    const started = await apiClient.start(game)
    assert.equal(started.status, 200, JSON.stringify(started.body))
    h.clock.advance(waitSeconds * 1000)
    const saved = await apiClient.score(game, score, started.body.runId)
    assert.equal(saved.status, 200, JSON.stringify(saved.body))
    return saved
  }

  const first = await play(masha, 5)
  assert.equal(first.body.best, 5)
  assert.equal(first.body.improved, true)
  assert.equal(first.body.rank, 1)
  assert.equal(first.body.plays, 1)
  assert.deepEqual(first.body.me, { best: 5, rank: 1, plays: 1, lastScore: 5 })
  assert.equal(first.body.entries.length, 1)
  assert.equal(first.body.entries[0].name, 'Маша')
  assert.equal(first.body.entries[0].username, 'masha')
  assert.equal(first.body.entries[0].isMe, true)

  await play(petya, 12, { waitSeconds: 20 })
  await play(admin, 3, { waitSeconds: 5 })
  const withOleg = await play(oleg, 50, { waitSeconds: 25 })
  assert.equal(withOleg.body.rank, 1)
  assert.deepEqual(withOleg.body.entries.map(entry => [entry.rank, entry.username, entry.best]), [
    [1, 'oleg', 50], [2, 'petya', 12], [3, 'masha', 5], [4, 'andrey', 3],
  ])

  // Олег вне белого списка: его рекорд остаётся в D1, но исчезает из рейтинга и не занимает место.
  await h.store.setAllowed(OUTSIDER.id, false)
  let board = await masha.leaderboard('doodle')
  assert.equal(board.status, 200)
  assert.deepEqual(board.body.entries.map(entry => [entry.rank, entry.username, entry.best]), [
    [1, 'petya', 12], [2, 'masha', 5], [3, 'andrey', 3],
  ])
  assert.equal(board.body.entries.some(entry => entry.username === 'oleg'), false)
  assert.deepEqual(board.body.me, { best: 5, rank: 2, plays: 1, lastScore: 5 })
  assert.equal(board.body.entries.filter(entry => entry.isMe).length, 1)
  assert.equal(board.body.entries.find(entry => entry.username === 'petya').isMe, false)
  assert.equal(Number(h.sqlite.prepare("SELECT best_score FROM game_scores WHERE chat_id = ? AND game = 'doodle'").get(String(OUTSIDER.id)).best_score), 50)

  // Худшая попытка не портит рекорд, но увеличивает число игр и обновляет последний счёт.
  let second = await play(masha, 4, { waitSeconds: 5 })
  assert.equal(second.body.best, 5)
  assert.equal(second.body.improved, false)
  assert.equal(second.body.plays, 2)
  assert.equal(second.body.me.lastScore, 4)
  assert.equal(second.body.rank, 2)

  // Нулевая попытка засчитывается как игра, но не попадает в рейтинг.
  const zero = await play(masha, 0, { waitSeconds: 3 })
  assert.equal(zero.body.best, 5)
  assert.equal(zero.body.improved, false)
  assert.equal(zero.body.plays, 3)
  assert.equal(zero.body.me.rank, 2)
  assert.deepEqual(zero.body.entries.map(entry => entry.best), [12, 5, 3])

  // Новый рекорд поднимает на первое место.
  const record = await play(masha, 20, { waitSeconds: 5 })
  assert.equal(record.body.best, 20)
  assert.equal(record.body.improved, true)
  assert.equal(record.body.rank, 1)
  assert.equal(record.body.plays, 4)
  assert.deepEqual(record.body.entries.map(entry => [entry.rank, entry.username, entry.best]), [
    [1, 'masha', 20], [2, 'petya', 12], [3, 'andrey', 3],
  ])

  // Вторая игра ведёт отдельный рейтинг и не смешивается с первой.
  const flappy = await play(petya, 2, { game: 'flappy', waitSeconds: 5 })
  assert.equal(flappy.body.rank, 1)
  assert.equal((await masha.leaderboard('flappy')).body.entries.length, 1)
  assert.equal((await masha.leaderboard('doodle')).body.entries[0].username, 'masha')

  assert.ok(logs.some(entry => entry[0] === 'game score saved'))
  assert.doesNotMatch(JSON.stringify(logs), /query_id|AAHdF6IQ/)
})

test('a run is single-use: missing, foreign, mismatched, expired and replayed runs are rejected', async () => {
  const { h, client } = setupApi()
  await whitelistAccounts(h)
  const masha = client(READER)
  const petya = client(AUTHOR)
  const unknown = '00000000-0000-4000-8000-000000000000'

  const noRun = await masha.score('doodle', 1, '')
  assert.equal(noRun.status, 409)
  assert.equal(noRun.body.error, 'invalid_run')
  assert.equal((await masha.score('doodle', 1, 'not-a-uuid')).body.error, 'invalid_run')
  assert.equal((await masha.score('doodle', 1, unknown)).body.error, 'invalid_run')

  const started = await masha.start('doodle')
  assert.match(started.body.runId, /^[0-9a-f-]{36}$/u)
  assert.equal(started.body.startedAt, h.clock.current.getTime())

  // Чужая попытка не тратится и не засчитывается другому игроку.
  h.clock.advance(1000)
  const foreign = await petya.score('doodle', 1, started.body.runId)
  assert.equal(foreign.status, 409)
  assert.equal(foreign.body.error, 'run_mismatch')
  assert.equal((await petya.leaderboard('doodle')).body.me, null)

  // Попытка для другой игры не подходит и остаётся доступной для своей игры.
  const wrongGame = await masha.score('flappy', 1, started.body.runId)
  assert.equal(wrongGame.status, 409)
  assert.equal(wrongGame.body.error, 'run_mismatch')
  const ok = await masha.score('doodle', 1, started.body.runId)
  assert.equal(ok.status, 200)
  const replay = await masha.score('doodle', 1, started.body.runId)
  assert.equal(replay.status, 409)
  assert.equal(replay.body.error, 'run_used')
  assert.equal((await masha.leaderboard('doodle')).body.me.plays, 1, 'повтор не увеличивает число игр')

  const expired = await masha.start('flappy')
  h.clock.advance(GAME_RUN_TTL_MS + 1)
  const late = await masha.score('flappy', 0, expired.body.runId)
  assert.equal(late.status, 409)
  assert.equal(late.body.error, 'expired')
  assert.equal((await masha.leaderboard('flappy')).body.me, null)
})

test('the first zero-score attempt is not a record and does not enter the leaderboard', async () => {
  const { h, client } = setupApi()
  await whitelistAccounts(h)
  const masha = client(READER)
  const started = await masha.start('flappy')
  h.clock.advance(1200)
  const zero = await masha.score('flappy', 0, started.body.runId)
  assert.equal(zero.status, 200)
  assert.equal(zero.body.best, 0)
  assert.equal(zero.body.improved, false, 'ноль очков — не новый рекорд')
  assert.equal(zero.body.rank, null)
  assert.equal(zero.body.plays, 1)
  assert.deepEqual(zero.body.entries, [])
  assert.deepEqual(zero.body.me, { best: 0, rank: null, plays: 1, lastScore: 0 })

  const second = await masha.start('flappy')
  h.clock.advance(1200)
  const one = await masha.score('flappy', 1, second.body.runId)
  assert.equal(one.status, 200)
  assert.equal(one.body.best, 1)
  assert.equal(one.body.improved, true)
  assert.equal(one.body.rank, 1)
  assert.equal(one.body.entries.length, 1)
  assert.equal(one.body.me.plays, 2)
})

test('scores are validated by type, game limits, elapsed time and per-game pace', async () => {
  const { h, client } = setupApi()
  await whitelistAccounts(h)
  const masha = client(READER)
  const started = await masha.start('doodle')

  for (const score of [-1, 1.5, '5', null, 100001]) {
    const invalid = await masha.score('doodle', score, started.body.runId)
    assert.equal(invalid.status, 400, `счёт ${String(score)}`)
    assert.equal(invalid.body.error, 'invalid_score')
  }
  assert.equal((await masha.leaderboard('doodle')).body.me, null, 'некорректный счёт не сохраняется')

  // Некорректный счёт не сжёг попытку: ею ещё можно воспользоваться.
  h.clock.advance(2000)
  const valid = await masha.score('doodle', 5, started.body.runId)
  assert.equal(valid.status, 200)
  assert.equal(valid.body.best, 5)

  // Слишком большой счёт за мгновение отклоняется и не сохраняется, но попытка уже потрачена.
  const fastRun = await masha.start('doodle')
  h.clock.advance(100)
  const tooFast = await masha.score('doodle', 100, fastRun.body.runId)
  assert.equal(tooFast.status, 409)
  assert.equal(tooFast.body.error, 'too_fast')
  assert.equal((await masha.score('doodle', 1, fastRun.body.runId)).body.error, 'run_used')
  assert.equal((await masha.leaderboard('doodle')).body.me.plays, 1)
  assert.equal((await masha.leaderboard('doodle')).body.me.best, 5)

  // Темп у Флеппи строже: 5 очков за секунду — допустимый запас, 100 — уже нет.
  const flappyRun = await masha.start('flappy')
  h.clock.advance(1000)
  assert.equal((await masha.score('flappy', 100, flappyRun.body.runId)).body.error, 'too_fast')
  const flappyRun2 = await masha.start('flappy')
  h.clock.advance(1000)
  const flappyOk = await masha.score('flappy', 5, flappyRun2.body.runId)
  assert.equal(flappyOk.status, 200)
  assert.equal(flappyOk.body.best, 5)
  assert.ok(GAMES.flappy.maxPointsPerSecond < GAMES.doodle.maxPointsPerSecond)
})

test('an expired Telegram session is rejected before the run is consumed', async () => {
  const { h, client } = setupApi()
  await whitelistAccounts(h)
  const masha = client(READER)
  const started = await masha.start('doodle')
  h.clock.advance((GAME_AUTH_MAX_AGE_SECONDS + 60) * 1000)
  const late = await masha.score('doodle', 1, started.body.runId)
  assert.equal(late.status, 401)
  assert.equal(late.body.error, 'unauthorized')
  assert.equal((await h.store.getGameLeaderboard({ game: 'doodle', viewerId: String(READER.id), adminId: ADMIN_ID })).me, null)
})

test('an unexpected storage failure returns a generic 500, releases the run and leaks neither token nor error text', async () => {
  const h = makeHarness()
  const logs = []
  let failed = false
  const brokenStore = {
    ...h.store,
    async saveGameScore(args) {
      if (!failed) {
        failed = true
        throw new Error(`database exploded with ${TOKEN} and initData`)
      }
      return h.store.saveGameScore(args)
    },
  }
  const { client } = setupApi({
    store: brokenStore,
    api: { logger: { log() {}, warn() {}, error: (...args) => logs.push(args) } },
  })
  await seedUser(h.store, READER.id, { first_name: 'Маша', username: 'masha', allowed: 1 })
  const masha = client(READER)
  const run = await masha.start('doodle')
  h.clock.advance(2000)
  const response = await masha.score('doodle', 3, run.body.runId)
  assert.equal(response.status, 500)
  assert.equal(response.body.error, 'server_error')
  assert.doesNotMatch(response.body.message, /database exploded|TEST-GAME-TOKEN/u)
  const logged = JSON.stringify(logs)
  assert.match(logged, /games api failed/)
  assert.match(logged, /"error":"Error"/)
  assert.doesNotMatch(logged, /database exploded|TEST-GAME-TOKEN|query_id/u)

  // Сбой записи счёта не сжигает попытку: тот же runId можно отправить повторно.
  const retry = await masha.score('doodle', 3, run.body.runId)
  assert.equal(retry.status, 200, JSON.stringify(retry.body))
  assert.equal(retry.body.best, 3)
  assert.equal(retry.body.plays, 1)
  assert.equal((await masha.leaderboard('doodle')).body.me.best, 3)
})

test('concurrent score saves return consistent personal bests and plays to both callers', async () => {
  const h = makeHarness()
  await seedUser(h.store, READER.id, { first_name: 'Маша', username: 'masha', allowed: 1 })
  const base = h.clock.current.getTime()
  const [first, second] = await Promise.all([
    h.store.saveGameScore({ chatId: String(READER.id), game: 'doodle', score: 8, nowMs: base }),
    h.store.saveGameScore({ chatId: String(READER.id), game: 'doodle', score: 5, nowMs: base + 1 }),
  ])
  assert.deepEqual([first.plays, second.plays].sort((a, b) => a - b), [1, 2], 'каждая запись получила свой номер попытки')
  assert.equal(first.best, 8)
  assert.equal(first.improved, true)
  assert.equal(second.best, 8, 'вторая, худшая попытка видит уже обновлённый рекорд')
  assert.equal(second.improved, false)
  const row = h.sqlite.prepare('SELECT best_score, plays, last_score FROM game_scores WHERE chat_id = ?').get(String(READER.id))
  assert.equal(row.best_score, 8)
  assert.equal(row.plays, 2)
  assert.equal(row.last_score, 5)
})

test('scheduled cleanup removes only expired game runs and keeps active attempts', async () => {
  const h = makeHarness()
  const now = h.clock.current.getTime()
  for (const [id, expiresAt] of [['old-1', now - 1], ['old-2', now - 1000], ['fresh', now + 1000]]) {
    await h.store.createGameRun({ id, chatId: String(READER.id), game: 'doodle', startedAt: now - 5000, expiresAt })
  }
  const result = await h.store.cleanupExpiredData({ nowMs: now, contactRetentionMs: 10 * 24 * 60 * 60 * 1000, chatKeep: 10 })
  assert.equal(result.gameRunsDeleted, 2)
  assert.deepEqual(h.sqlite.prepare('SELECT id FROM game_runs ORDER BY id').all().map(row => row.id), ['fresh'])
})
