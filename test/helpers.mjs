import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

import { parseConfig } from '../src/config.mjs'
import { createStore } from '../src/store-d1.mjs'
import { createEngine } from '../src/engine.mjs'
import { validateCard } from '../src/ai.mjs'
import { fastIntent } from '../src/intent.mjs'

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const ADMIN_ID = '1049877274'

const MIGRATIONS = fs.readdirSync(path.join(ROOT, 'migrations'))
  .filter(name => name.endsWith('.sql'))
  .sort()
  .map(name => fs.readFileSync(path.join(ROOT, 'migrations', name), 'utf8'))

export function d1FromSqlite(db) {
  return {
    prepare(sql) {
      const raw = () => db.prepare(sql)
      return {
        bind(...params) {
          return {
            async run() {
              const info = raw().run(...params)
              return { success: true, meta: { changes: Number(info.changes) || 0, last_row_id: Number(info.lastInsertRowid) || 0 } }
            },
            async first() {
              return raw().get(...params) ?? null
            },
            async all() {
              return { success: true, results: raw().all(...params) }
            },
          }
        },
      }
    },
  }
}

export function makeDb() {
  const sqlite = new DatabaseSync(':memory:')
  for (const sql of MIGRATIONS) sqlite.exec(sql)
  return { sqlite, db: d1FromSqlite(sqlite) }
}

export function createR2() {
  const objects = new Map()
  return {
    objects,
    async put(key, value, options = {}) {
      const bytes = value instanceof Uint8Array ? new Uint8Array(value) : new Uint8Array(value)
      objects.set(key, { bytes, contentType: options?.httpMetadata?.contentType || 'application/octet-stream' })
    },
    async get(key) {
      const object = objects.get(key)
      if (!object) return null
      return { async arrayBuffer() { return object.bytes.slice().buffer } }
    },
    async delete(key) {
      objects.delete(key)
    },
  }
}

export function createFakeTelegram() {
  const state = {
    calls: [],
    members: new Map(),
    files: new Map(),
    failMethods: new Set(),
    blockedChats: new Set(),
    rejectFileIds: new Set(),
    downloadCalls: [],
    nextMessageId: 1,
  }

  state.call = async (method, params = {}) => {
    state.calls.push({ method, params })
    if (params.chat_id !== undefined && params.chat_id !== null && state.blockedChats.has(String(params.chat_id))) {
      throw new Error(`Telegram ${method}: Forbidden: bot was blocked by the user`)
    }
    if (state.failMethods.has(method)) throw new Error(`Telegram ${method}: forced failure`)
    if (method === 'getChatMember') {
      const key = `${params.chat_id}:${params.user_id}`
      const entry = state.members.has(key) ? state.members.get(key) : state.members.get(String(params.user_id))
      if (entry === undefined) throw new Error('Telegram getChatMember: Bad Request: user not found')
      if (entry === 'ERROR') throw new Error('Telegram getChatMember: network error')
      return typeof entry === 'string' ? { status: entry } : entry
    }
    if (method === 'sendMessage') return { message_id: state.nextMessageId++ }
    if (method === 'sendPhoto' || method === 'sendDocument') {
      const mediaId = params.photo || params.document
      if (state.rejectFileIds.has(mediaId)) throw new Error(`Telegram ${method}: Bad Request: wrong file identifier`)
      return { message_id: state.nextMessageId++ }
    }
    if (method === 'sendMediaGroup') {
      if ((params.media || []).some(item => state.rejectFileIds.has(item.media))) {
        throw new Error('Telegram sendMediaGroup: Bad Request: wrong file identifier')
      }
      return [{ message_id: state.nextMessageId++ }]
    }
    if (method === 'copyMessage') return { message_id: state.nextMessageId++ }
    if (method === 'getFile') {
      const file = state.files.get(params.file_id)
      if (!file) throw new Error('Telegram getFile: Bad Request: file not found')
      return { file_path: `files/${params.file_id}`, file_size: file.bytes?.length || 0 }
    }
    return true
  }

  state.downloadFile = async fileId => {
    state.downloadCalls.push(fileId)
    const file = state.files.get(fileId)
    if (!file) throw new Error('Telegram downloadFile: Bad Request: file not found')
    if (file.fail) throw new Error('Telegram downloadFile: network error')
    const bytes = file.bytes instanceof Uint8Array ? file.bytes : new TextEncoder().encode(String(file.bytes ?? `fake:${fileId}`))
    return { bytes: bytes.slice(), filePath: `files/${fileId}` }
  }

  state.callMultipart = async (method, params = {}, fileField, file = {}) => {
    const bytes = file.bytes instanceof Uint8Array
      ? file.bytes
      : new Uint8Array(file.bytes instanceof ArrayBuffer ? file.bytes : [])
    state.calls.push({
      method,
      multipart: true,
      params: { ...params, [fileField]: `multipart:${file.filename || 'file'}` },
      file: {
        field: fileField,
        bytes,
        filename: file.filename || 'file',
        mime: file.mime || 'application/octet-stream',
      },
    })
    if (state.failMethods.has(method)) throw new Error(`Telegram ${method}: forced failure`)
    return { message_id: state.nextMessageId++ }
  }
  return state
}

export function createFakeKv() {
  const objects = new Map()
  return {
    objects,
    async put(key, value, options = {}) {
      const bytes = value instanceof Uint8Array
        ? value.slice()
        : new Uint8Array(value instanceof ArrayBuffer ? value.slice(0) : value)
      objects.set(key, { bytes, metadata: options.metadata, expirationTtl: options.expirationTtl })
    },
    async get(key, type = 'text') {
      const object = objects.get(key)
      if (!object) return null
      if (type === 'arrayBuffer') return object.bytes.slice().buffer
      return new TextDecoder().decode(object.bytes)
    },
    async delete(key) {
      objects.delete(key)
    },
  }
}

export const DEFAULT_CARD = {
  title: 'Условие лабораторной работы',
  summary: 'В файле собраны условие и варианты лабораторной работы.',
  categoryFields: { semester: '3 семестр', subject: 'БЖЧ', work: 'Лаба 2', type: 'Условие' },
  categoryPath: '3 семестр / БЖЧ / Лаба 2 / Условие',
  tags: ['бжч', 'лаба 2', 'условие'],
}

export function createFakeAi() {
  const smallTalk = /^(привет|здравствуйте|хай|добрый\s+(?:день|вечер)|как\s+дела|как\s+ты|спасибо|благодарю|пока|до\s+свидания)(?=\s|$|[,.!?;:])/iu
  const ai = {
    enabled: true,
    calls: { classify: [], embed: [], describe: [], route: [], chat: [], transcribe: [] },
    cards: [],
    failClassify: false,
    failEmbed: false,
    failRoute: false,
    failChat: false,
    failTranscribe: false,
    attachmentHint: null,
    voiceText: '',
    transcriber: null,
    classifier: null,
    embedder: null,
    router: null,
    chatReply: null,

    resetCalls() {
      ai.calls.classify.length = 0
      ai.calls.embed.length = 0
      ai.calls.describe.length = 0
      ai.calls.route.length = 0
      ai.calls.chat.length = 0
      ai.calls.transcribe.length = 0
    },

    async classify(input) {
      ai.calls.classify.push(input)
      if (ai.failClassify) throw new Error('AI is unavailable')
      if (ai.classifier) return ai.classifier(input, ai.calls.classify.length)
      const next = ai.cards.length ? ai.cards.shift() : DEFAULT_CARD
      if (next instanceof Error) throw next
      if (typeof next === 'string') return validateCard(next)
      return next
    },

    async embed(text) {
      ai.calls.embed.push(text)
      if (ai.failEmbed) throw new Error('embedding is unavailable')
      if (ai.embedder) return ai.embedder(text, ai.calls.embed.length)
      return [0.1, 0.2, 0.3]
    },

    async detectMessageIntent(text, options = {}) {
      ai.calls.route.push({ text, role: options.role })
      if (ai.failRoute) throw new Error('intent model is unavailable')
      if (ai.router) return ai.router(text, options)
      const fast = fastIntent(text)
      if (fast) return fast
      return smallTalk.test(String(text || '').trim()) ? 'chat' : 'question'
    },

    async chat({ text, history = [] } = {}) {
      ai.calls.chat.push({ text, history })
      if (ai.failChat) throw new Error('chat model is unavailable')
      if (ai.chatReply) return typeof ai.chatReply === 'function' ? ai.chatReply(text, history) : ai.chatReply
      return `Ответ модели: ${text}`
    },

    async describeAttachment(input) {
      ai.calls.describe.push(input)
      if (!ai.attachmentHint) throw new Error('attachment conversion is not available')
      if (ai.attachmentHint instanceof Error) throw ai.attachmentHint
      return ai.attachmentHint
    },

    async transcribe({ bytes, mime } = {}) {
      ai.calls.transcribe.push({ bytes, mime })
      if (ai.failTranscribe) throw new Error('transcription is unavailable')
      if (ai.transcriber) return ai.transcriber(bytes, mime)
      return ai.voiceText
    },
  }
  return ai
}

export function createFakeVector() {
  const vector = {
    enabled: true,
    items: new Map(),
    upserts: [],
    deletes: [],
    queries: [],
    queryHandler: null,
    failQuery: false,
    failUpsert: false,
    failDelete: false,

    async upsert(items) {
      vector.upserts.push(...items)
      if (vector.failUpsert) throw new Error('Vectorize upsert failed')
      for (const item of items) vector.items.set(item.id, item)
    },

    async query(values, topK = 12) {
      vector.queries.push({ values, topK })
      if (vector.failQuery) throw new Error('Vectorize query failed')
      if (vector.queryHandler) return vector.queryHandler(values, topK)
      return [...vector.items.values()].slice(0, topK).map(item => ({ id: item.id, score: 0.8 }))
    },

    async deleteByIds(ids) {
      vector.deletes.push(...ids)
      if (vector.failDelete) throw new Error('Vectorize delete failed')
      for (const id of ids) vector.items.delete(id)
    },
  }
  return vector
}

export const quietLogger = { warn() {}, error() {}, log() {} }

export function makeHarness({
  env = {}, ai: aiOverrides = {}, vector: vectorOverrides = {}, telegram: telegramOverrides = {},
  storage = 'r2', fetchImpl = null,
} = {}) {
  const { db, sqlite } = makeDb()
  const bucket = createR2()
  const kv = createFakeKv()
  const store = createStore({
    db,
    bucket: storage === 'r2' ? bucket : undefined,
    kv: storage === 'kv' ? kv : undefined,
  })
  const telegram = Object.assign(createFakeTelegram(), telegramOverrides)
  const ai = Object.assign(createFakeAi(), aiOverrides)
  const vector = vectorOverrides === null ? null : Object.assign(createFakeVector(), vectorOverrides)
  const config = parseConfig({
    ADMIN_ID,
    BOT_USERNAME: 'testbot',
    PUBLIC_URL: 'https://bot.test',
    ALBUM_DEBOUNCE_MS: '0',
    ...env,
  })
  const clock = {
    current: new Date('2026-12-30T10:00:00Z'),
    advance(ms) { clock.current = new Date(clock.current.getTime() + ms) },
  }
  const engine = createEngine({
    ai, vector, telegram, store, config,
    now: () => clock.current,
    // Небольшая реальная пауза вместо одного setImmediate: параллельные обновления альбома
    // успевают добавить все фото до атомарного claim, и тест не зависит от порядка микрозадач.
    sleep: async () => { await new Promise(resolve => setTimeout(resolve, 1)) },
    logger: quietLogger,
    // По умолчанию тесты не ходят в сеть: чтение метаданных ссылки просто не удаётся.
    fetchImpl: fetchImpl || (async () => { throw new Error('network disabled in tests') }),
  })
  return { db, sqlite, bucket: storage === 'r2' ? bucket : null, kv, store, telegram, ai, vector, config, clock, engine, env }
}

export function person(id, { first_name = 'Тест', username = `user${id}`, last_name = '' } = {}) {
  return { id: Number(id), is_bot: false, first_name, last_name, username }
}

export async function seedUser(store, id, { first_name = 'Тест', username = `user${id}`, role = 'reader', allowed = 0 } = {}) {
  const from = person(id, { first_name, username })
  await store.ensureUser(String(id), from, Date.now())
  if (role === 'author') await store.setAuthor(String(id), true)
  else if (allowed) await store.setAllowed(String(id), true)
  return from
}

function updateOf(message) {
  return { update_id: Math.floor(Math.random() * 1_000_000), message }
}

export function privateText(text, from, chatId = from.id, messageId = 1) {
  return updateOf({ message_id: messageId, from, chat: { id: Number(chatId), type: 'private' }, text })
}

export function privateVoice(from, { fileId, duration = 5, size = 0, chatId = from.id, messageId = 3 } = {}) {
  return updateOf({
    message_id: messageId,
    from,
    chat: { id: Number(chatId), type: 'private' },
    voice: {
      file_id: fileId,
      file_unique_id: `${fileId}-unique`,
      duration,
      mime_type: 'audio/ogg',
      ...(size ? { file_size: size } : {}),
    },
  })
}

export function privatePhoto(from, { fileId, caption, mediaGroupId, fileUniqueId = '', size = 100, chatId = from.id } = {}) {
  const unique = fileUniqueId || fileId
  return updateOf({
    message_id: 2,
    from,
    chat: { id: Number(chatId), type: 'private' },
    photo: [
      { file_id: `${fileId}-small`, file_unique_id: `${unique}-s`, file_size: 10, width: 90, height: 90 },
      { file_id: fileId, file_unique_id: unique, file_size: size, width: 1280, height: 720 },
    ],
    ...(caption !== undefined ? { caption } : {}),
    ...(mediaGroupId ? { media_group_id: mediaGroupId } : {}),
  })
}

export function privateDocument(from, { fileId, caption, mediaGroupId, fileName = 'file.pdf', mime = 'application/pdf', size = 100, fileUniqueId = '', chatId = from.id } = {}) {
  return updateOf({
    message_id: 3,
    from,
    chat: { id: Number(chatId), type: 'private' },
    document: {
      file_id: fileId,
      file_unique_id: fileUniqueId || fileId,
      file_name: fileName,
      mime_type: mime,
      file_size: size,
    },
    ...(caption !== undefined ? { caption } : {}),
    ...(mediaGroupId ? { media_group_id: mediaGroupId } : {}),
  })
}

export function groupText(chatId, from, text) {
  return updateOf({
    message_id: 5,
    from,
    chat: { id: Number(chatId), type: 'supergroup', title: 'Учебная группа' },
    text,
  })
}

export function sentTexts(telegram, chatId) {
  return telegram.calls
    .filter(call => call.method === 'sendMessage' && (chatId === undefined || String(call.params.chat_id) === String(chatId)))
    .map(call => call.params.text)
}

export function sentPhotoCaptions(telegram, chatId) {
  return telegram.calls
    .filter(call => call.method === 'sendPhoto' && call.params?.caption !== undefined
      && (chatId === undefined || String(call.params.chat_id) === String(chatId)))
    .map(call => call.params.caption)
}

export function callbackQuery(from, data, { id = 'cb-1', messageId = 10 } = {}) {
  return {
    update_id: Math.floor(Math.random() * 1_000_000),
    callback_query: {
      id,
      from,
      chat_instance: 'test-chat-instance',
      data,
      message: { message_id: messageId, chat: { id: Number(from.id), type: 'private' } },
    },
  }
}

export function callsOf(telegram, method, chatId) {
  return telegram.calls.filter(call => call.method === method && (chatId === undefined || String(call.params.chat_id) === String(chatId)))
}

export function addFakeFile(telegram, fileId, content = `содержимое ${fileId}`) {
  telegram.files.set(fileId, { bytes: new TextEncoder().encode(content) })
  return fileId
}

export function addAlbum(telegram, count, prefix = 'album') {
  const ids = []
  for (let index = 1; index <= count; index++) {
    const id = `${prefix}-${index}`
    addFakeFile(telegram, id, `photo ${prefix} ${index}`)
    ids.push(id)
  }
  return ids
}

/** Разбор ZIP методом store для проверок экспорта: имя, метод, CRC и данные каждого файла. */
export function readZipEntries(bytes) {
  const value = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  const view = new DataView(value.buffer, value.byteOffset, value.byteLength)
  let eocd = -1
  for (let i = value.length - 22; i >= 0; i--) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break }
  }
  if (eocd < 0) throw new Error('zip: end of central directory not found')
  const count = view.getUint16(eocd + 10, true)
  const centralOffset = view.getUint32(eocd + 16, true)
  const decoder = new TextDecoder()
  const entries = []
  let p = centralOffset
  for (let i = 0; i < count; i++) {
    if (view.getUint32(p, true) !== 0x02014b50) throw new Error('zip: bad central directory entry')
    const method = view.getUint16(p + 10, true)
    const crc = view.getUint32(p + 16, true)
    const size = view.getUint32(p + 24, true)
    const nameLength = view.getUint16(p + 28, true)
    const extraLength = view.getUint16(p + 30, true)
    const commentLength = view.getUint16(p + 32, true)
    const localOffset = view.getUint32(p + 42, true)
    const name = decoder.decode(value.subarray(p + 46, p + 46 + nameLength))
    if (view.getUint32(localOffset, true) !== 0x04034b50) throw new Error('zip: bad local header')
    const localNameLength = view.getUint16(localOffset + 26, true)
    const localExtraLength = view.getUint16(localOffset + 28, true)
    const dataStart = localOffset + 30 + localNameLength + localExtraLength
    entries.push({ name, method, crc, data: value.subarray(dataStart, dataStart + size) })
    p += 46 + nameLength + extraLength + commentLength
  }
  return entries
}
