import test from 'node:test'
import assert from 'node:assert/strict'
import { validateCard, validateIntent } from '../src/ai.mjs'
import { formatEventLine, eventSearchLine, groundEventsToText, normalizeEvents } from '../src/events.mjs'
import { fastIntent, isExplicitArchiveSearch } from '../src/intent.mjs'
import {
  ADMIN_ID, DEFAULT_CARD, makeHarness, person, privateText, seedUser, sentTexts,
} from './helpers.mjs'

const ADMIN = person(ADMIN_ID, { first_name: 'Андрей', username: 'andrey' })

function count(h, table) {
  return Number(h.sqlite.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count)
}

function historyCard() {
  return validateCard({
    title: 'Зачёт по истории',
    summary: 'Зачёт по истории в 10:35.',
    category: { semester: '', subject: 'История', work: '', type: 'Зачёт' },
    tags: ['история', 'зачёт'],
    // ИИ может «додумать» дату к времени — бот обязан её отбросить, раз даты в тексте нет.
    events: [{ kind: 'зачёт', subject: 'История', date: '2027-01-15', time: '10:35', place: '' }],
  }, { now: new Date('2026-12-30T10:00:00Z') })
}

test('fast intent: explicit archive requests and event notices are recognised without calling the model', () => {
  assert.equal(fastIntent('скинь условие 4 лабы по БЖЧ'), 'question')
  assert.equal(fastIntent('что было про диффузию'), 'question')
  assert.equal(fastIntent('Когда зачёт по истории?'), 'question')
  assert.equal(fastIntent('зачёт по истории 10:35'), 'add')
  assert.equal(fastIntent('Зачёт по БЖЧ 15 января в 10:00, ауд. 305'), 'add')
  assert.equal(fastIntent('Когда зачёт по истории 15 января?'), 'question', 'вопрос с датой остаётся вопросом')
  assert.equal(fastIntent('привет'), null, 'светскую беседу решает нейросеть')
  assert.equal(fastIntent('Объясни, что такое диффузия'), null, 'общий вопрос решает нейросеть')
  assert.equal(fastIntent('Лаба 2, вариант 4: ответы у старосты'), null)
  assert.equal(isExplicitArchiveSearch('что нового в архиве?'), true)
})

test('validateIntent accepts only question/add/chat and their obvious aliases', () => {
  assert.equal(validateIntent('{"intent":"question"}'), 'question')
  assert.equal(validateIntent('{"intent":"add"}'), 'add')
  assert.equal(validateIntent('{"intent":"chat"}'), 'chat')
  assert.equal(validateIntent('```json\n{"intent":"вопрос"}\n```'), 'question')
  assert.throws(() => validateIntent('{"intent":"delete"}'), /unknown intent/)
  assert.throws(() => validateIntent('{}'), /empty intent/)
  assert.throws(() => validateIntent('not json'), /not JSON|JSON/)
})

test('time-only events are valid for credits/exams, but empty or unrecognised events are dropped', () => {
  const now = new Date('2026-12-30T10:00:00Z')
  const events = normalizeEvents([
    { kind: 'зачёт', subject: 'История', date: '', time: '10:35' },
    { kind: 'экзамен', subject: 'Физика', time: '9' },
    { kind: 'другое', subject: '', time: '12:00' },
    { kind: 'зачёт', subject: 'Без времени', date: '' },
    { kind: 'зачёт', subject: 'История', date: '15.01.2027', time: '10:35' },
  ], { now })
  assert.equal(events.length, 3)
  assert.equal(events[0].date, '')
  assert.equal(events[0].time, '10:35')
  assert.equal(formatEventLine(events[0]), '📅 Зачёт по истории: время 10:35 (дата не указана)')
  assert.equal(eventSearchLine(events[0]), 'Зачёт по истории: 10:35 (дата не указана)')
  assert.equal(events[1].time, '09:00')
  assert.equal(events[2].date, '2027-01-15')
  assert.equal(formatEventLine(events[2]), '📅 Зачёт по истории: 15 января 2027, 10:35')
})

test('groundEventsToText drops invented dates/times and keeps only what is present in the source', () => {
  const now = new Date('2026-12-30T10:00:00Z')
  const invented = groundEventsToText(
    [{ kind: 'зачёт', subject: 'История', date: '2027-01-15', time: '10:35' }],
    'зачёт по истории 10:35',
    { now },
  )
  assert.deepEqual(invented, [{ kind: 'зачёт', subject: 'История', date: '', time: '10:35', place: '' }])

  const wordDate = groundEventsToText(
    [{ kind: 'экзамен', subject: 'Физика', date: '2027-01-20', time: '09:00', place: 'ауд. 412' }],
    'Экзамен по физике 20 января 2027 в 9:00, ауд. 412',
    { now },
  )
  assert.equal(wordDate[0].date, '2027-01-20')
  assert.equal(wordDate[0].time, '09:00')

  const numericDate = groundEventsToText(
    [{ kind: 'зачёт', subject: 'БЖЧ', date: '2027-01-15', time: '10:00' }],
    'Зачёт по БЖЧ 15.01.2027, 10:00',
    { now },
  )
  assert.equal(numericDate[0].date, '2027-01-15')

  const relativeDate = groundEventsToText(
    [{ kind: 'зачёт', subject: 'История', date: '2026-12-31', time: '10:35' }],
    'завтра зачёт по истории в 10:35',
    { now },
  )
  assert.equal(relativeDate[0].date, '2026-12-31', '«завтра» — подтверждённая дата, если модель верно её перевела')
  assert.equal(relativeDate[0].time, '10:35')

  const dropped = groundEventsToText(
    [{ kind: 'зачёт', subject: 'История', date: '2027-01-15', time: '' }],
    'зачёт по истории',
    { now },
  )
  assert.deepEqual(dropped, [], 'событие без подтверждённой даты и времени не сохраняется')
})

test('«зачёт по истории 10:35» is saved without /add, and «когда зачёт по истории?» gets the answer with the source', async () => {
  const h = makeHarness()
  h.ai.cards.push(historyCard())
  await h.engine.handleUpdate(privateText('зачёт по истории 10:35', ADMIN))

  assert.equal(count(h, 'materials'), 1, 'сообщение о событии сохраняется без команды')
  const material = await h.store.getMaterial(1)
  assert.equal(material.title, 'Зачёт по истории')
  assert.deepEqual(material.events, [{ kind: 'зачёт', subject: 'История', date: '', time: '10:35', place: '' }])
  const saved = sentTexts(h.telegram, ADMIN_ID).join('\n')
  assert.match(saved, /#1 — Зачёт по истории/)
  assert.match(saved, /Полка: 3 семестр \/ История \/ Зачёт/)
  assert.match(saved, /время 10:35 \(дата не указана\)/)
  assert.match(saved, /сохранил её как материал/)
  assert.equal(h.ai.calls.route.length, 0, 'очевидное объявление не тратит вызов маршрутизатора')

  const reader = await seedUser(h.store, 2001, { first_name: 'Маша', username: 'masha', allowed: 1 })
  h.telegram.calls.length = 0
  h.ai.resetCalls()
  h.vector.queryHandler = () => [{ id: 'm1', score: 0.72 }]
  await h.engine.handleUpdate(privateText('Когда зачёт по истории?', reader))

  const texts = sentTexts(h.telegram, reader.id)
  assert.equal(texts.length, 2, 'сначала короткий ответ, потом исходный материал')
  assert.match(texts[0], /^Коротко: 📅 Зачёт по истории: время 10:35 \(дата не указана\)/)
  assert.match(texts[0], /Источник: #1 — «Зачёт по истории»/)
  assert.match(texts[1], /время 10:35 \(дата не указана\)/)
  assert.match(texts[1], /Теги: #история #зачет/)
  assert.equal(h.ai.calls.route.length, 0, 'явный вопрос о дате сразу идёт в поиск')
  assert.equal(h.ai.calls.chat.length, 0, 'вопрос по архиву не уходит в общий чат')
  assert.equal(count(h, 'materials'), 1, 'вопрос ничего не добавляет')

  h.telegram.calls.length = 0
  await h.engine.handleUpdate(privateText('/dates', reader))
  const dates = sentTexts(h.telegram, reader.id).at(-1)
  assert.match(dates, /Без даты — известно только время/)
  assert.match(dates, /Зачёт по истории: время 10:35/)
  assert.match(dates, /#1 «Зачёт по истории»/)
})

test('free-form new information is routed to add by AI, saved, and filed by the classifier', async () => {
  const h = makeHarness()
  h.ai.router = () => 'add'
  h.ai.cards.push({
    ...DEFAULT_CARD,
    title: 'Лаба 2, вариант 4 — ответы',
    summary: 'Ответы к варианту 4 лабораторной работы по БЖЧ.',
    categoryFields: { semester: '', subject: 'БЖЧ', work: 'Лаба 2', type: 'Ответы' },
    categoryPath: 'БЖЧ / Лаба 2 / Ответы',
    tags: ['бжч', 'лаба 2', 'ответы'],
  })
  await h.engine.handleUpdate(privateText('Лаба 2 по БЖЧ, вариант 4: ответы у старосты', ADMIN))

  assert.equal(h.ai.calls.route.length, 1)
  assert.equal(h.ai.calls.route[0].role, 'admin')
  assert.equal(count(h, 'materials'), 1, 'ИИ распознал новую информацию и сохранил её')
  const material = await h.store.getMaterial(1)
  assert.equal(material.title, 'Лаба 2, вариант 4 — ответы')
  assert.equal(material.category_path, '3 семестр / БЖЧ / Лаба 2 / Ответы')
  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /сохранил её как материал/)
})

test('AI routing to question searches the archive and never saves; a reader cannot add', async () => {
  const h = makeHarness()
  h.ai.router = () => 'question'
  await h.engine.handleUpdate(privateText('А зачёт по истории когда будет?', ADMIN))
  assert.equal(h.ai.calls.route.length, 1)
  assert.equal(count(h, 'materials'), 0)

  const reader = await seedUser(h.store, 2001, { first_name: 'Маша', username: 'masha', allowed: 1 })
  h.ai.router = () => 'add'
  await h.engine.handleUpdate(privateText('Завтра зачёт по истории в 305', reader))
  assert.equal(count(h, 'materials'), 0, 'читатель не меняет базу')
  assert.match(sentTexts(h.telegram, reader.id).at(-1), /Добавлять материалы могут только авторы/)
  assert.equal(h.ai.calls.classify.length, 0)
})

test('AI chat: small talk gets a model reply, history is kept and passed to the next turn', async () => {
  const h = makeHarness()
  h.ai.router = () => 'chat'
  h.ai.chatReply = (text, history) => (history.length ? 'Помню наш разговор. ' : 'Привет! ') + `Вы написали: ${text}`
  await h.engine.handleUpdate(privateText('Привет, как дела?', ADMIN))

  assert.equal(h.ai.calls.route.length, 1)
  assert.equal(h.ai.calls.chat.length, 1)
  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /^Привет! Вы написали: Привет, как дела\?/)
  assert.equal(count(h, 'materials'), 0, 'разговор ничего не сохраняет в архив')
  let history = await h.store.getChatHistory(ADMIN_ID, 8)
  assert.deepEqual(history.map(item => item.role), ['user', 'assistant'])
  assert.equal(history[0].content, 'Привет, как дела?')

  await h.engine.handleUpdate(privateText('Объясни, что такое диффузия', ADMIN))
  assert.equal(h.ai.calls.chat.length, 2)
  assert.deepEqual(h.ai.calls.chat[1].history.map(item => item.role), ['user', 'assistant'])
  assert.equal(h.ai.calls.chat[1].history[0].content, 'Привет, как дела?')
  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /^Помню наш разговор\./)
  history = await h.store.getChatHistory(ADMIN_ID, 8)
  assert.equal(history.length, 4)
  assert.equal(count(h, 'materials'), 0)
})

test('chat quota: routing may pass, but a chat reply is refused honestly when the daily limit is spent', async () => {
  const h = makeHarness({ env: { PER_USER_DAILY_LIMIT: '3', GLOBAL_DAILY_LIMIT: '200' } })
  h.ai.router = () => 'chat'
  await h.engine.handleUpdate(privateText('Привет', ADMIN))
  assert.equal(h.ai.calls.chat.length, 1)
  assert.equal(Number(h.sqlite.prepare('SELECT count FROM usage WHERE chat_id = ?').get(ADMIN_ID).count), 2,
    'маршрутизация и ответ ИИ — две операции')

  await h.engine.handleUpdate(privateText('Как дела?', ADMIN))
  assert.equal(h.ai.calls.chat.length, 1, 'на ответ ИИ лимита уже не хватило')
  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /ИИ-лимит на сегодня исчерпан — поговорить не получится/)
})

test('if the intent model fails, the bot safely searches by keywords and saves nothing', async () => {
  const h = makeHarness()
  h.ai.failRoute = true
  await h.engine.handleUpdate(privateText('Лаба 2 по БЖЧ, вариант 4: ответы у старосты', ADMIN))
  assert.equal(h.ai.calls.route.length, 1)
  assert.equal(count(h, 'materials'), 0, 'при сбое ИИ новая информация не сохраняется автоматически')
  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /В 3 семестре пока нет|Не получилось выполнить поиск|близкого/)
})

test('if the intent model fails while the quota is spent, search still works by keywords', async () => {
  const h = makeHarness({ env: { PER_USER_DAILY_LIMIT: '1', GLOBAL_DAILY_LIMIT: '200' } })
  const spent = await h.store.reserveQuota(ADMIN_ID, '2026-12-30', 1, 200)
  assert.equal(spent.allowed, true)
  await h.engine.handleUpdate(privateText('Лаба 2 по БЖЧ, вариант 4: ответы у старосты', ADMIN))
  assert.equal(h.ai.calls.route.length, 0, 'маршрутизатор не вызывается без лимита')
  assert.equal(count(h, 'materials'), 0)
  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /В 3 семестре пока нет точного совпадения/)
  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /ИИ-лимит на сегодня исчерпан/)
})
