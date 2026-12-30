import test from 'node:test'
import assert from 'node:assert/strict'

import { createStore } from '../src/store-d1.mjs'
import { createWorker } from '../src/index.mjs'
import {
  ADMIN_ID, makeDb, makeHarness, person, privateText, sentPhotoCaptions, sentTexts,
} from './helpers.mjs'

const DAY_MS = 24 * 60 * 60 * 1000
const ADMIN = person(ADMIN_ID, { first_name: 'Андрей', username: 'andrey' })
const OUTSIDER = person(4001, { first_name: 'Олег', username: 'oleg' })

test('chat history stores at most 10 messages per user and passes at most 10 to the model', async () => {
  const h = makeHarness({ env: { PER_USER_DAILY_LIMIT: '100', GLOBAL_DAILY_LIMIT: '1000' } })
  h.ai.router = () => 'chat'
  for (let turn = 1; turn <= 7; turn++) {
    await h.engine.handleUpdate(privateText(`Расскажи факт ${turn}`, ADMIN))
  }

  const rows = h.sqlite.prepare('SELECT chat_id, role, content FROM ai_chat_messages ORDER BY id').all()
  assert.equal(rows.length, 10, 'в D1 остаётся не больше 10 сообщений диалога')
  assert.equal(rows[0].content, 'Расскажи факт 3', 'хранятся последние сообщения, старые вытесняются')
  assert.equal(rows.at(-1).content, 'Ответ модели: Расскажи факт 7')
  assert.equal(h.ai.calls.chat.length, 7)
  const sentToModel = h.ai.calls.chat.at(-1).history
  assert.equal(sentToModel.length, 10, 'в модель уходит не больше 10 предыдущих сообщений')
  assert.equal(sentToModel[0].content, 'Расскажи факт 2')
  assert.equal(sentToModel.at(-1).content, 'Ответ модели: Расскажи факт 6')

  // История одного пользователя не смешивается с другим и тоже ограничена десятью.
  for (let index = 1; index <= 12; index++) {
    await h.store.addChatMessage('900001', index % 2 ? 'user' : 'assistant', `чужой ${index}`, Date.now(), 50)
  }
  const other = await h.store.getChatHistory('900001', 50)
  assert.equal(other.length, 10, 'запрос с большим лимитом всё равно возвращает максимум 10')
  assert.equal(other[0].content, 'чужой 3')
  assert.equal((await h.store.getChatHistory(ADMIN_ID, 10)).length, 10)
})

test('cleanupExpiredData deletes contact messages at 10 days, expired sessions and excess chat history', async () => {
  const h = makeHarness()
  const now = h.clock.current.getTime()
  const addContact = (createdAt, content) => h.store.createContactMessage({
    userId: String(OUTSIDER.id),
    chatId: String(OUTSIDER.id),
    username: 'oleg',
    firstName: 'Олег',
    kind: 'text',
    content,
    day: '2026-12-30',
    createdAt,
  })

  const oldId = await addContact(now - 11 * DAY_MS, 'старое обращение')
  const boundaryId = await addContact(now - 10 * DAY_MS, 'ровно десять дней')
  const freshId = await addContact(now - 10 * DAY_MS + 1, 'свежее обращение')

  await h.store.setContactSession('1001', now - 1)
  await h.store.setContactSession('1002', now + 60_000)
  // Просроченная и активная сессии поздравлений: cron/уборка снимает только просроченную.
  await h.store.setNewyearSession('1001', '2001', now - 1)
  await h.store.setNewyearSession('1002', '2001', now + 60_000)

  const insertChat = h.sqlite.prepare('INSERT INTO ai_chat_messages (chat_id, role, content, created_at) VALUES (?, ?, ?, ?)')
  for (let index = 0; index < 13; index++) insertChat.run('old-chat', index % 2 ? 'assistant' : 'user', `a${index}`, now + index)
  insertChat.run('other-chat', 'user', 'b0', now)
  insertChat.run('other-chat', 'assistant', 'b1', now + 1)

  const result = await h.store.cleanupExpiredData({
    nowMs: now,
    contactRetentionMs: 10 * DAY_MS,
    chatKeep: 10,
  })

  assert.deepEqual(result, {
    contactMessagesDeleted: 2,
    contactSessionsDeleted: 1,
    newyearSessionsDeleted: 1,
    chatMessagesDeleted: 3,
    privateMessagesDeleted: 0,
    gameRunsDeleted: 0,
  })
  assert.equal(await h.store.getContactMessage(oldId), null)
  assert.equal(await h.store.getContactMessage(boundaryId), null, 'ровно через 10 дней сообщение уже удалено')
  assert.equal((await h.store.getContactMessage(freshId)).content, 'свежее обращение')
  assert.equal(await h.store.getContactSession('1001'), null)
  assert.ok(await h.store.getContactSession('1002'), 'активная сессия остаётся')
  assert.equal(await h.store.getNewyearSession('1001'), null, 'просроченная сессия поздравления удалена')
  assert.ok(await h.store.getNewyearSession('1002'), 'активная сессия поздравления остаётся')

  const trimmed = await h.store.getChatHistory('old-chat', 10)
  assert.equal(trimmed.length, 10)
  assert.equal(trimmed[0].content, 'a3')
  assert.equal(trimmed.at(-1).content, 'a12')
  assert.deepEqual((await h.store.getChatHistory('other-chat', 10)).map(item => item.content), ['b0', 'b1'])
})

test('scheduled cron handler deletes old contact messages and trims chat history using config defaults', async () => {
  const { db, sqlite } = makeDb()
  const store = createStore({ db })
  const now = Date.now()
  const insertContact = (createdAt, content) => store.createContactMessage({
    userId: String(OUTSIDER.id), chatId: String(OUTSIDER.id), username: 'oleg', firstName: 'Олег',
    kind: 'text', content, day: '2026-12-30', createdAt,
  })
  await insertContact(now - 11 * DAY_MS, 'старое')
  await insertContact(now - 9 * DAY_MS, 'свежее')
  const insertChat = sqlite.prepare('INSERT INTO ai_chat_messages (chat_id, role, content, created_at) VALUES (?, ?, ?, ?)')
  for (let index = 0; index < 12; index++) insertChat.run('cron-chat', 'user', `m${index}`, now + index)

  const logs = []
  const worker = createWorker({
    logger: { log: (...args) => logs.push(args), warn() {}, error: (...args) => logs.push(['error', ...args]) },
  })
  await worker.scheduled({ cron: '0 3 * * *' }, { DB: db }, {})

  const contacts = sqlite.prepare('SELECT content FROM contact_messages ORDER BY id').all()
  assert.deepEqual(contacts.map(row => row.content), ['свежее'], 'входящие старше 10 дней удалены')
  const history = sqlite.prepare('SELECT content FROM ai_chat_messages WHERE chat_id = ? ORDER BY id').all('cron-chat')
  assert.equal(history.length, 10, 'cron подрезает старую историю чата до 10 сообщений')
  assert.equal(history[0].content, 'm2')
  assert.equal(logs.length, 1)
  assert.equal(logs[0][0], 'scheduled cleanup done')
  assert.deepEqual(logs[0][1], {
    contactMessagesDeleted: 1,
    contactSessionsDeleted: 0,
    newyearSessionsDeleted: 0,
    chatMessagesDeleted: 2,
    privateMessagesDeleted: 0,
    gameRunsDeleted: 0,
  })
})

test('cleanupExpiredData drops private chat tracking records older than 48 hours', async () => {
  const h = makeHarness()
  const now = h.clock.current.getTime()
  const insert = h.sqlite.prepare('INSERT INTO private_chat_messages (chat_id, message_id, created_at) VALUES (?, ?, ?)')
  insert.run('777', 1, now - 49 * 60 * 60 * 1000)
  insert.run('777', 2, now - 48 * 60 * 60 * 1000)
  insert.run('777', 3, now - 47 * 60 * 60 * 1000)

  const result = await h.store.cleanupExpiredData({ nowMs: now, contactRetentionMs: 10 * DAY_MS, chatKeep: 10 })
  assert.equal(result.privateMessagesDeleted, 2)
  const ids = h.sqlite.prepare('SELECT message_id FROM private_chat_messages ORDER BY message_id').all().map(row => row.message_id)
  assert.deepEqual(ids, [3], 'свежая запись остаётся для удаления при следующем действии')
})

test('cleanupExpiredData survives a missing private_chat_messages table and still trims the AI history', async () => {
  const h = makeHarness()
  const now = h.clock.current.getTime()
  h.sqlite.exec('DROP TABLE private_chat_messages')
  const insertChat = h.sqlite.prepare('INSERT INTO ai_chat_messages (chat_id, role, content, created_at) VALUES (?, ?, ?, ?)')
  for (let index = 0; index < 12; index++) insertChat.run('no-table-chat', 'user', `m${index}`, now + index)

  const result = await h.store.cleanupExpiredData({ nowMs: now, contactRetentionMs: 10 * DAY_MS, chatKeep: 10 })
  assert.equal(result.privateMessagesDeleted, 0)
  assert.equal(result.chatMessagesDeleted, 2, 'остальная уборка выполняется, даже если таблицы учёта ещё нет')
  assert.equal((await h.store.getChatHistory('no-table-chat', 10)).length, 10)
})

test('scheduled cleanup survives a D1 failure, logs no message text and does not throw', async () => {
  const logs = []
  const worker = createWorker({
    parseConfig: () => ({ limits: { contactRetentionMs: 10 * DAY_MS, maxChatHistory: 10 } }),
    createStore: () => ({
      async cleanupExpiredData() {
        throw new Error('secret contact text must not leak')
      },
    }),
    logger: { log() {}, warn() {}, error: (...args) => logs.push(args) },
  })
  await worker.scheduled({}, { DB: {} }, {})
  assert.deepEqual(logs, [['scheduled cleanup failed', { error: 'Error' }]])
  assert.doesNotMatch(JSON.stringify(logs), /secret contact text/)
})

test('old contact messages are purged lazily by /inbox, /message and a new /contact even without cron', async () => {
  const h = makeHarness()
  const now = h.clock.current.getTime()
  const addContact = (createdAt, content) => h.store.createContactMessage({
    userId: String(OUTSIDER.id), chatId: String(OUTSIDER.id), username: 'oleg', firstName: 'Олег',
    kind: 'text', content, day: '2026-12-30', createdAt,
  })
  const oldId = await addContact(now - 11 * DAY_MS, 'старое для inbox')
  await addContact(now - 9 * DAY_MS, 'свежее для inbox')

  await h.engine.handleUpdate(privateText('/inbox', ADMIN))
  const inbox = sentTexts(h.telegram, ADMIN_ID).at(-1)
  assert.match(inbox, /свежее для inbox/)
  assert.doesNotMatch(inbox, /старое для inbox/, 'просроченное не показывается в /inbox')
  assert.equal(await h.store.getContactMessage(oldId), null, 'просроченная запись удалена из D1 при открытии /inbox')

  await h.engine.handleUpdate(privateText(`/message ${oldId}`, ADMIN))
  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /не найдено/)

  const oldId2 = await addContact(now - 10 * DAY_MS, 'старое перед новым обращением')
  await h.engine.handleUpdate(privateText('/contact', OUTSIDER))
  await h.engine.handleUpdate(privateText('новое обращение', OUTSIDER))
  assert.equal(await h.store.getContactMessage(oldId2), null, 'старое удаляется и при отправке нового обращения')
  const remaining = h.sqlite.prepare('SELECT content FROM contact_messages ORDER BY id').all().map(row => row.content)
  assert.deepEqual(remaining, ['свежее для inbox', 'новое обращение'])
})

test('contact prompt tells an outsider that the message is kept for 10 days', async () => {
  const h = makeHarness()
  await h.engine.handleUpdate(privateText('/contact', OUTSIDER))
  const caption = sentPhotoCaptions(h.telegram, OUTSIDER.id).at(-1)
  assert.match(caption, /хранится в боте 10 дней/)
  assert.equal(h.sqlite.prepare('SELECT COUNT(*) AS count FROM contact_messages').get().count, 0)
})

test('CONTACT_RETENTION_DAYS overrides the retention period consistently', () => {
  const { config } = makeHarness({ env: { CONTACT_RETENTION_DAYS: '3' } })
  assert.equal(config.limits.contactRetentionDays, 3)
  assert.equal(config.limits.contactRetentionMs, 3 * DAY_MS)
})
