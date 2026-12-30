import test from 'node:test'
import assert from 'node:assert/strict'

import {
  ADMIN_ID, addFakeFile, callsOf, makeHarness, person, privatePhoto, privateText, privateVoice, seedUser, sentTexts,
} from './helpers.mjs'

const ADMIN = person(ADMIN_ID, { first_name: 'Андрей', username: 'andrey' })

const materials = h => Number(h.sqlite.prepare('SELECT COUNT(*) AS n FROM materials').get().n)
const usageOf = (h, id = ADMIN_ID) => Number(h.sqlite.prepare('SELECT count FROM usage WHERE chat_id = ?').get(String(id))?.count || 0)

test('author voice: speech is transcribed, shown to the author and saved as a note', async () => {
  const h = makeHarness()
  addFakeFile(h.telegram, 'voice-1', 'ogg-bytes')
  h.ai.voiceText = 'Зачёт по истории завтра в 10:35, аудитория 305'

  await h.engine.handleUpdate(privateVoice(ADMIN, { fileId: 'voice-1', duration: 6, size: 9 }))

  assert.equal(h.ai.calls.transcribe.length, 1)
  assert.equal(new TextDecoder().decode(h.ai.calls.transcribe[0].bytes), 'ogg-bytes')
  assert.equal(h.ai.calls.transcribe[0].mime, 'audio/ogg')
  assert.equal(materials(h), 1)
  const material = await h.store.getMaterial(1)
  assert.equal(material.kind, 'note')
  assert.match(material.content, /Зачёт по истории завтра в 10:35/)
  assert.match(material.description, /Зачёт по истории завтра в 10:35/)
  assert.match(h.ai.calls.classify[0], /Зачёт по истории завтра в 10:35/)
  const texts = sentTexts(h.telegram, ADMIN_ID)
  assert.match(texts[0], /🎤 <b>Распознал:<\/b>/)
  assert.match(texts[0], /Зачёт по истории/)
  assert.match(texts.at(-1), /#1 —/)
  assert.ok(usageOf(h) >= 1, 'распознавание списало ИИ-операцию')
})

test('reader voice question: transcribed and searched, nothing is added to the archive', async () => {
  const h = makeHarness()
  const reader = await seedUser(h.store, 2001, { first_name: 'Маша', username: 'masha', allowed: 1 })
  addFakeFile(h.telegram, 'voice-r', 'reader-ogg')
  h.ai.voiceText = 'скинь конспект по матану'

  await h.engine.handleUpdate(privateVoice(reader, { fileId: 'voice-r', duration: 4 }))

  assert.equal(h.ai.calls.transcribe.length, 1)
  assert.equal(materials(h), 0)
  assert.equal(h.ai.calls.embed.length, 1, 'после распознавания сработал семантический поиск')
  assert.match(sentTexts(h.telegram, reader.id)[0], /Распознал/)
})

test('reader cannot add a note by voice: the request is transcribed but refused as author-only', async () => {
  const h = makeHarness()
  const reader = await seedUser(h.store, 2002, { first_name: 'Петя', username: 'petya', allowed: 1 })
  addFakeFile(h.telegram, 'voice-r2', 'reader-ogg')
  h.ai.voiceText = 'зачёт по истории 10:35'

  await h.engine.handleUpdate(privateVoice(reader, { fileId: 'voice-r2', duration: 3 }))

  assert.equal(h.ai.calls.transcribe.length, 1)
  assert.equal(materials(h), 0)
  assert.match(sentTexts(h.telegram, reader.id).at(-1), /Добавлять материалы могут только авторы/)
})

test('voice message answers a pending /add note', async () => {
  const h = makeHarness()
  await h.engine.handleUpdate(privateText('/add', ADMIN))
  assert.ok(await h.store.getPending(ADMIN_ID))
  addFakeFile(h.telegram, 'voice-note', 'ogg')
  h.ai.voiceText = 'конспект по матану: пределы и производные'

  await h.engine.handleUpdate(privateVoice(ADMIN, { fileId: 'voice-note' }))

  const material = await h.store.getMaterial(1)
  assert.equal(material.kind, 'note')
  assert.equal(material.content, 'конспект по матану: пределы и производные')
  assert.equal(await h.store.getPending(ADMIN_ID), null)
})

test('voice message works as the description for a photo saved without a caption', async () => {
  const h = makeHarness()
  addFakeFile(h.telegram, 'photo-voice', 'jpeg-bytes')
  await h.engine.handleUpdate(privatePhoto(ADMIN, { fileId: 'photo-voice' }))
  assert.ok(await h.store.getPending(ADMIN_ID))
  addFakeFile(h.telegram, 'voice-desc', 'ogg')
  h.ai.voiceText = 'БЖЧ, лаба 2 — условие и вариант 4'

  await h.engine.handleUpdate(privateVoice(ADMIN, { fileId: 'voice-desc' }))

  assert.equal(materials(h), 1)
  const material = await h.store.getMaterial(1)
  assert.equal(material.files.length, 1)
  assert.equal(material.description, 'БЖЧ, лаба 2 — условие и вариант 4')
  assert.equal(await h.store.getPending(ADMIN_ID), null)
})

test('voice transcription spends the daily AI limit: the next voice is not transcribed and is refused honestly', async () => {
  const h = makeHarness({ env: { PER_USER_DAILY_LIMIT: '1' } })
  addFakeFile(h.telegram, 'voice-1', 'one')
  addFakeFile(h.telegram, 'voice-2', 'two')
  h.ai.voiceText = 'что было про диффузию'

  await h.engine.handleUpdate(privateVoice(ADMIN, { fileId: 'voice-1' }))
  assert.equal(h.ai.calls.transcribe.length, 1)
  await h.engine.handleUpdate(privateVoice(ADMIN, { fileId: 'voice-2' }))

  assert.equal(h.ai.calls.transcribe.length, 1, 'второе голосовое не распознаётся и не тратит ИИ')
  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /лимит ИИ-операций исчерпан/)
  assert.equal(usageOf(h), 1)
})

test('voice larger than the size limit is rejected before downloading and without spending AI quota', async () => {
  const h = makeHarness()
  addFakeFile(h.telegram, 'voice-big', 'ogg')
  h.ai.voiceText = 'не должно распознаваться'

  await h.engine.handleUpdate(privateVoice(ADMIN, { fileId: 'voice-big', size: 10 * 1024 * 1024 + 1 }))

  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /Голосовое больше 10 МБ/)
  assert.equal(h.telegram.downloadCalls.length, 0)
  assert.equal(h.ai.calls.transcribe.length, 0)
  assert.equal(usageOf(h), 0)
  assert.equal(materials(h), 0)
})

test('global AI limit refusal is reported as the shared limit, not the per-user one', async () => {
  const h = makeHarness({ env: { PER_USER_DAILY_LIMIT: '0', GLOBAL_DAILY_LIMIT: '1' } })
  addFakeFile(h.telegram, 'voice-g1', 'one')
  addFakeFile(h.telegram, 'voice-g2', 'two')
  h.ai.voiceText = 'что было про диффузию'

  await h.engine.handleUpdate(privateVoice(ADMIN, { fileId: 'voice-g1' }))
  assert.equal(h.ai.calls.transcribe.length, 1)
  await h.engine.handleUpdate(privateVoice(ADMIN, { fileId: 'voice-g2' }))

  assert.equal(h.ai.calls.transcribe.length, 1)
  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /общий ИИ-лимит бота исчерпан/)
})

test('too long voice is rejected before downloading and without spending AI quota', async () => {
  const h = makeHarness()
  addFakeFile(h.telegram, 'voice-long', 'ogg')
  h.ai.voiceText = 'не должно распознаваться'

  await h.engine.handleUpdate(privateVoice(ADMIN, { fileId: 'voice-long', duration: 181 }))

  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /Голосовое слишком длинное — распознаю до 180 секунд/)
  assert.equal(h.ai.calls.transcribe.length, 0)
  assert.equal(h.telegram.downloadCalls.length, 0)
  assert.equal(usageOf(h), 0)
  assert.equal(materials(h), 0)
})

test('voice download failure is reported politely and saves nothing', async () => {
  const h = makeHarness()
  h.ai.voiceText = 'зачёт по истории 10:35'

  await h.engine.handleUpdate(privateVoice(ADMIN, { fileId: 'missing-voice' }))

  assert.equal(h.ai.calls.transcribe.length, 0)
  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /Не получилось распознать голосовое/)
  assert.equal(usageOf(h), 0, 'сбой скачивания не списывает ИИ-операцию')
  assert.equal(materials(h), 0)
})

test('transcription failure and empty speech give different honest answers', async () => {
  const h = makeHarness()
  addFakeFile(h.telegram, 'voice-fail', 'ogg')
  h.ai.failTranscribe = true
  await h.engine.handleUpdate(privateVoice(ADMIN, { fileId: 'voice-fail' }))
  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /Не получилось распознать голосовое/)
  assert.equal(materials(h), 0)

  const empty = makeHarness()
  addFakeFile(empty.telegram, 'voice-empty', 'ogg')
  empty.ai.voiceText = '   '
  await empty.engine.handleUpdate(privateVoice(ADMIN, { fileId: 'voice-empty' }))
  assert.match(sentTexts(empty.telegram, ADMIN_ID).at(-1), /Не расслышал речь/)
  assert.equal(materials(empty), 0)
})

test('voice without AI binding reports unavailability instead of pretending to transcribe', async () => {
  const h = makeHarness({ ai: { enabled: false } })
  addFakeFile(h.telegram, 'voice-noai', 'ogg')
  h.ai.voiceText = 'зачёт по истории 10:35'

  await h.engine.handleUpdate(privateVoice(ADMIN, { fileId: 'voice-noai' }))

  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /ИИ сейчас недоступен/)
  assert.equal(h.telegram.downloadCalls.length, 0)
  assert.equal(materials(h), 0)
})

test('a transcript that looks like a command is treated as text, not executed', async () => {
  const h = makeHarness()
  h.ai.voiceText = 'зачёт по истории 10:35'
  await h.engine.handleUpdate(privateText('зачёт по истории 10:35', ADMIN))
  assert.equal(materials(h), 1)

  addFakeFile(h.telegram, 'voice-cmd', 'ogg')
  h.ai.voiceText = '/delete 1'
  await h.engine.handleUpdate(privateVoice(ADMIN, { fileId: 'voice-cmd' }))

  assert.equal(materials(h), 1, 'команда из расшифровки не удалила материал')
})

test('voice from a user without access is not downloaded or transcribed', async () => {
  const h = makeHarness()
  const stranger = person(3001, { first_name: 'Чужой', username: 'stranger' })
  addFakeFile(h.telegram, 'voice-stranger', 'ogg')
  h.ai.voiceText = 'зачёт по истории 10:35'

  await h.engine.handleUpdate(privateVoice(stranger, { fileId: 'voice-stranger' }))

  assert.equal(h.telegram.downloadCalls.length, 0)
  assert.equal(h.ai.calls.transcribe.length, 0)
  assert.equal(materials(h), 0)
  assert.ok(callsOf(h.telegram, 'sendPhoto', stranger.id).length > 0, 'чужаку показан экран доступа с картинкой')
})
