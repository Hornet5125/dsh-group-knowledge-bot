import test from 'node:test'
import assert from 'node:assert/strict'

import {
  ADMIN_ID, callbackQuery, callsOf, makeHarness, person, privatePhoto, privateText, seedUser,
  sentPhotoCaptions, sentTexts,
} from './helpers.mjs'

const ADMIN = person(ADMIN_ID, { first_name: 'Андрей', username: 'andrey' })
const OUTSIDER = person(4001, { first_name: 'Олег', username: 'oleg' })
const READER = person(2001, { first_name: 'Маша', username: 'masha' })
const READER2 = person(2002, { first_name: 'Паша', username: 'pasha' })
const AUTHOR = person(3001, { first_name: 'Петя', username: 'petya' })

function greetingRows(h) {
  return h.sqlite.prepare('SELECT * FROM newyear_greetings ORDER BY id').all()
}

function inlineButtons(message) {
  return message.params.reply_markup.inline_keyboard.flat()
}

async function seedPeople(h) {
  await seedUser(h.store, ADMIN_ID, { first_name: ADMIN.first_name, username: ADMIN.username })
  await seedUser(h.store, READER.id, { first_name: READER.first_name, username: READER.username, allowed: 1 })
  await seedUser(h.store, READER2.id, { first_name: READER2.first_name, username: READER2.username, allowed: 1 })
  await seedUser(h.store, AUTHOR.id, { first_name: AUTHOR.first_name, username: AUTHOR.username, role: 'author' })
  // Чужак и человек без доступа не должны попасть в список получателей.
  await seedUser(h.store, OUTSIDER.id, { first_name: OUTSIDER.first_name, username: OUTSIDER.username })
  await h.store.ensureUser('5001', person(5001, { first_name: 'Кирилл', username: 'kirill' }), Date.now())
}

test('/newyear lists only people with access, excludes the sender, and the admin does not see themselves', async () => {
  const h = makeHarness()
  await seedPeople(h)

  await h.engine.handleUpdate(privateText('/newyear', READER, READER.id, 1001))
  const picker = callsOf(h.telegram, 'sendMessage', READER.id).at(-1)
  assert.equal(picker.params.parse_mode, 'HTML')
  assert.match(picker.params.text, /Анонимные поздравления с Новым годом/)
  assert.match(picker.params.text, /не узнает, от кого/)
  const buttons = inlineButtons(picker)
  const picks = buttons.map(button => button.callback_data).filter(data => data.startsWith('newyear:pick:')).sort()
  assert.deepEqual(
    picks,
    [`newyear:pick:${ADMIN_ID}`, `newyear:pick:${READER2.id}`, `newyear:pick:${AUTHOR.id}`].sort(),
    'в списке только свои с доступом, без отправителя, чужака и человека без доступа',
  )
  assert.ok(buttons.some(button => button.callback_data === 'menu:home'), 'есть возврат в меню')
  const adminButton = buttons.find(button => button.callback_data === `newyear:pick:${ADMIN_ID}`)
  assert.match(adminButton.text, /Андрей/)
  assert.match(adminButton.text, /@andrey/, 'отправитель понимает, кому пишет')

  // Кнопка «Поздравить» в меню открывает тот же выбор.
  await h.engine.handleUpdate(callbackQuery(READER, 'menu:newyear', { id: 'cb-ny-start', messageId: 1 }))
  assert.match(callsOf(h.telegram, 'sendMessage', READER.id).at(-1).params.text, /Выбери, кого поздравить/)

  // Администратор тоже может поздравлять, но себя в списке не видит.
  await h.engine.handleUpdate(privateText('/newyear', ADMIN))
  const adminPicker = callsOf(h.telegram, 'sendMessage', ADMIN_ID).at(-1)
  const adminPicks = inlineButtons(adminPicker).map(button => button.callback_data)
  assert.ok(!adminPicks.includes(`newyear:pick:${ADMIN_ID}`))
  assert.ok(adminPicks.includes(`newyear:pick:${READER.id}`))
})

test('a greeting is delivered anonymously: the sender picks the recipient, the recipient never sees the sender', async () => {
  const h = makeHarness()
  await seedPeople(h)

  await h.engine.handleUpdate(privateText('/newyear', READER, READER.id, 1001))
  await h.engine.handleUpdate(callbackQuery(READER, `newyear:pick:${READER2.id}`, { id: 'cb-pick', messageId: 2 }))
  const prompt = callsOf(h.telegram, 'sendMessage', READER.id).at(-1)
  assert.equal(prompt.params.parse_mode, 'HTML')
  assert.match(prompt.params.text, /Кому: Паша \(@pasha\)/)
  assert.match(prompt.params.text, /до 1000 символов/)
  assert.match(prompt.params.text, /Получатель увидит его без твоего имени/)
  assert.equal(prompt.params.reply_markup.inline_keyboard[0][0].callback_data, 'newyear:cancel')
  const session = await h.store.getNewyearSession(String(READER.id))
  assert.equal(session.recipient_id, String(READER2.id))

  const beforeRecipient = callsOf(h.telegram, 'sendMessage', READER2.id).length
  const greetingText = 'Паша, с Новым годом! Пусть сессия будет лёгкой <3 & всё получится!'
  await h.engine.handleUpdate(privateText(greetingText, READER, READER.id, 1003))

  const delivered = callsOf(h.telegram, 'sendMessage', READER2.id).slice(beforeRecipient)
  assert.equal(delivered.length, 1, 'получателю приходит ровно одно поздравление')
  const greeting = delivered[0]
  assert.equal(greeting.params.parse_mode, 'HTML')
  assert.match(greeting.params.text, /Анонимное поздравление с Новым годом/)
  assert.match(greeting.params.text, /Паша, кто-то из наших поздравляет тебя:/)
  assert.match(greeting.params.text, /<blockquote>Паша, с Новым годом! Пусть сессия будет лёгкой &lt;3 &amp; всё получится!<\/blockquote>/)
  assert.doesNotMatch(greeting.params.text, /Маша|masha|2001/, 'имя, username и id отправителя не раскрыты')
  assert.equal(greeting.params.reply_markup, undefined, 'на анонимное поздравление нельзя ответить кнопкой')

  const rows = greetingRows(h)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].sender_id, String(READER.id))
  assert.equal(rows[0].recipient_id, String(READER2.id))
  assert.equal(rows[0].content, greetingText)
  assert.equal(rows[0].delivered, 1)
  assert.equal(await h.store.getNewyearSession(String(READER.id)), null, 'сессия закрыта после отправки')

  const confirmation = callsOf(h.telegram, 'sendMessage', READER.id).at(-1)
  assert.equal(confirmation.params.parse_mode, 'HTML')
  assert.match(confirmation.params.text, /Поздравление отправлено/)
  assert.match(confirmation.params.text, /Получатель: Паша \(@pasha\)/)
  assert.match(confirmation.params.text, /Он не узнает, что это от тебя/)
  assert.deepEqual(
    inlineButtons(confirmation).map(button => button.callback_data),
    ['newyear:start', 'menu:home'],
    'после отправки можно поздравить ещё или вернуться в меню',
  )
  // Поздравление — обычное сообщение бота в личке получателя: оно учитывается в окне последних 10 сообщений.
  assert.equal((await h.store.listPrivateMessages(String(READER2.id))).length, 1)
})

test('a reader can greet the admin; the admin sees the greeting anonymously too', async () => {
  const h = makeHarness()
  await seedPeople(h)

  await h.engine.handleUpdate(privateText('/newyear', READER))
  await h.engine.handleUpdate(callbackQuery(READER, `newyear:pick:${ADMIN_ID}`, { id: 'cb-pick-admin' }))
  const before = callsOf(h.telegram, 'sendMessage', ADMIN_ID).length
  await h.engine.handleUpdate(privateText('Андрей, с Новым годом!', READER))
  const greeting = callsOf(h.telegram, 'sendMessage', ADMIN_ID).slice(before).at(-1)
  assert.match(greeting.params.text, /Андрей, кто-то из наших поздравляет тебя:/)
  assert.match(greeting.params.text, /<blockquote>Андрей, с Новым годом!<\/blockquote>/)
  assert.doesNotMatch(greeting.params.text, /Маша|masha|2001/)
})

test('cancelling a greeting clears the draft; commands during the draft do not send it', async () => {
  const h = makeHarness()
  await seedPeople(h)

  await h.engine.handleUpdate(privateText('/newyear', READER))
  await h.engine.handleUpdate(callbackQuery(READER, `newyear:pick:${READER2.id}`, { id: 'cb-pick-1' }))
  await h.engine.handleUpdate(callbackQuery(READER, 'newyear:cancel', { id: 'cb-cancel-1' }))
  assert.equal(await h.store.getNewyearSession(String(READER.id)), null)
  assert.match(callsOf(h.telegram, 'sendMessage', READER.id).at(-1).params.text, /Отменил поздравление/)
  const before = callsOf(h.telegram, 'sendMessage', READER2.id).length
  await h.engine.handleUpdate(privateText('Привет после отмены', READER))
  assert.equal(greetingRows(h).length, 0)
  assert.equal(callsOf(h.telegram, 'sendMessage', READER2.id).length, before, 'после отмены текст никуда не ушёл')

  // /cancel командой.
  await h.engine.handleUpdate(privateText('/newyear', READER))
  await h.engine.handleUpdate(callbackQuery(READER, `newyear:pick:${READER2.id}`, { id: 'cb-pick-2', messageId: 3 }))
  await h.engine.handleUpdate(privateText('/cancel', READER))
  assert.equal(await h.store.getNewyearSession(String(READER.id)), null)
  assert.match(callsOf(h.telegram, 'sendMessage', READER.id).at(-1).params.text, /Отменил поздравление/)
  assert.equal(greetingRows(h).length, 0)

  // Любая другая команда во время черновика не отправляет поздравление и не теряет черновик.
  await h.engine.handleUpdate(privateText('/newyear', READER))
  await h.engine.handleUpdate(callbackQuery(READER, `newyear:pick:${READER2.id}`, { id: 'cb-pick-3', messageId: 4 }))
  const beforeCmd = callsOf(h.telegram, 'sendMessage', READER2.id).length
  await h.engine.handleUpdate(privateText('/start', READER))
  assert.match(callsOf(h.telegram, 'sendMessage', READER.id).at(-1).params.text, /Напиши поздравление/)
  assert.equal((await h.store.getNewyearSession(String(READER.id)))?.recipient_id, String(READER2.id))
  assert.equal(callsOf(h.telegram, 'sendMessage', READER2.id).length, beforeCmd)
  assert.equal(greetingRows(h).length, 0)
})

test('greetings are rate-limited per sender per day and the limit resets the next day', async () => {
  const h = makeHarness({ env: { NEWYEAR_DAILY_LIMIT: '2' } })
  await seedPeople(h)

  async function greet(text, suffix) {
    await h.engine.handleUpdate(privateText('/newyear', READER))
    await h.engine.handleUpdate(callbackQuery(READER, `newyear:pick:${READER2.id}`, { id: `cb-rate-${suffix}` }))
    await h.engine.handleUpdate(privateText(text, READER))
  }

  await greet('Первое', 1)
  await greet('Второе', 2)
  assert.equal(greetingRows(h).length, 2)

  await greet('Третье', 3)
  assert.equal(greetingRows(h).length, 2, 'третье поздравление за день не отправлено')
  assert.match(sentTexts(h.telegram, READER.id).at(-1), /лимит поздравлений исчерпан \(2\)/)
  assert.equal(await h.store.getNewyearSession(String(READER.id)), null)

  h.clock.advance(24 * 60 * 60 * 1000)
  await greet('На следующий день', 4)
  assert.equal(greetingRows(h).length, 3)
  assert.match(sentTexts(h.telegram, READER.id).at(-1), /Поздравление отправлено/)
})

test('outsiders cannot greet anyone; a whitelisted sender cannot greet themselves or an outsider', async () => {
  const h = makeHarness()
  await seedPeople(h)

  // Чужак: ни команда, ни кнопка не дают выбрать получателя.
  await h.engine.handleUpdate(privateText('/newyear', OUTSIDER))
  assert.match(sentPhotoCaptions(h.telegram, OUTSIDER.id).at(-1), /Доступ к архиву пока не открыт/)
  await h.engine.handleUpdate(callbackQuery(OUTSIDER, `newyear:pick:${READER2.id}`, { id: 'cb-outsider-pick' }))
  assert.match(sentPhotoCaptions(h.telegram, OUTSIDER.id).at(-1), /Доступ к архиву пока не открыт/)
  await h.engine.handleUpdate(callbackQuery(OUTSIDER, 'newyear:start', { id: 'cb-outsider-start' }))
  assert.match(sentPhotoCaptions(h.telegram, OUTSIDER.id).at(-1), /Доступ к архиву пока не открыт/)
  assert.equal(await h.store.getNewyearSession(String(OUTSIDER.id)), null)
  assert.equal(callsOf(h.telegram, 'sendMessage', READER2.id).length, 0)

  // Свой выбирает себя в подделанном callback — бот отказывает.
  await h.engine.handleUpdate(callbackQuery(READER, 'newyear:start', { id: 'cb-start' }))
  await h.engine.handleUpdate(callbackQuery(READER, `newyear:pick:${READER.id}`, { id: 'cb-self' }))
  assert.equal(await h.store.getNewyearSession(String(READER.id)), null)
  assert.match(sentTexts(h.telegram, READER.id).at(-1), /больше не в списке/)

  // Свой выбирает чужака или человека без доступа — тоже отказ.
  await h.engine.handleUpdate(callbackQuery(READER, `newyear:pick:${OUTSIDER.id}`, { id: 'cb-outsider-recipient' }))
  assert.equal(await h.store.getNewyearSession(String(READER.id)), null)
  await h.engine.handleUpdate(callbackQuery(READER, 'newyear:pick:5001', { id: 'cb-noaccess-recipient' }))
  assert.equal(await h.store.getNewyearSession(String(READER.id)), null)

  // Без выбора получателя обычный текст — не поздравление.
  await h.engine.handleUpdate(privateText('Просто сообщение', READER))
  assert.equal(greetingRows(h).length, 0)
  assert.equal(callsOf(h.telegram, 'sendMessage', READER2.id).length, 0)
})

test('too-long or non-text greetings keep the draft; a blocked recipient gets an honest failure', async () => {
  const h = makeHarness({ env: { NEWYEAR_MAX_CHARS: '50' } })
  await seedPeople(h)

  await h.engine.handleUpdate(privateText('/newyear', READER))
  await h.engine.handleUpdate(callbackQuery(READER, `newyear:pick:${READER2.id}`, { id: 'cb-pick' }))

  await h.engine.handleUpdate(privateText('а'.repeat(51), READER))
  assert.match(sentTexts(h.telegram, READER.id).at(-1), /максимум 50 символов/)
  assert.equal(greetingRows(h).length, 0)
  assert.ok(await h.store.getNewyearSession(String(READER.id)), 'сессия сохраняется для повторной попытки')

  await h.engine.handleUpdate(privatePhoto(READER, { fileId: 'newyear-photo', caption: 'С Новым годом!' }))
  assert.match(sentTexts(h.telegram, READER.id).at(-1), /Напиши поздравление обычным текстом/)
  assert.equal(greetingRows(h).length, 0)
  assert.ok(await h.store.getNewyearSession(String(READER.id)))

  await h.engine.handleUpdate(privateText('С Новым годом!', READER))
  assert.equal(greetingRows(h).length, 1)
  assert.equal(greetingRows(h)[0].delivered, 1)

  // Получатель заблокировал бота: отправитель узнаёт об этом, запись остаётся с delivered = 0.
  h.telegram.blockedChats.add(String(ADMIN.id))
  await h.engine.handleUpdate(privateText('/newyear', READER))
  await h.engine.handleUpdate(callbackQuery(READER, `newyear:pick:${ADMIN_ID}`, { id: 'cb-pick-admin' }))
  await h.engine.handleUpdate(privateText('Андрей, с праздником!', READER))
  assert.match(sentTexts(h.telegram, READER.id).at(-1), /Не получилось доставить поздравление/)
  const rows = greetingRows(h)
  assert.equal(rows.length, 2)
  assert.equal(rows[1].delivered, 0)
  assert.equal(await h.store.getNewyearSession(String(READER.id)), null)
})

test('a greeting draft expires after the configured time and does not turn later text into a greeting', async () => {
  const h = makeHarness({ env: { NEWYEAR_TTL_MINUTES: '1' } })
  await seedPeople(h)

  await h.engine.handleUpdate(privateText('/newyear', READER))
  await h.engine.handleUpdate(callbackQuery(READER, `newyear:pick:${READER2.id}`, { id: 'cb-pick' }))
  assert.ok(await h.store.getNewyearSession(String(READER.id)))
  h.clock.advance(2 * 60 * 1000)

  await h.engine.handleUpdate(privateText('Привет, это уже не поздравление', READER))
  assert.equal(greetingRows(h).length, 0)
  assert.equal(callsOf(h.telegram, 'sendMessage', READER2.id).length, 0)
  assert.equal(await h.store.getNewyearSession(String(READER.id)), null, 'просроченная сессия удалена')
})

test('long recipient names do not break inline buttons: surrogate pairs stay intact', async () => {
  const h = makeHarness()
  await seedPeople(h)
  const LONG = person(2003, { first_name: 'A'.repeat(56) + '🎄', username: 'long' })
  await seedUser(h.store, LONG.id, { first_name: LONG.first_name, username: LONG.username, allowed: 1 })

  await h.engine.handleUpdate(privateText('/newyear', READER))
  const picker = callsOf(h.telegram, 'sendMessage', READER.id).at(-1)
  const buttons = inlineButtons(picker)
  assert.ok(buttons.some(button => button.callback_data === `newyear:pick:${LONG.id}`))
  for (const button of buttons) {
    assert.equal(typeof button.text, 'string')
    assert.ok(button.text.isWellFormed(), 'подпись кнопки — корректный Unicode без одиночных суррогатов')
    assert.ok(Array.from(button.text).length <= 60, 'подпись не длиннее 60 символов')
  }
})

test('a greeting longer than one Telegram message is split into HTML parts and still delivered anonymously', async () => {
  const h = makeHarness()
  await seedPeople(h)
  // Имя получателя до 80 символов, а кастомная шапка повторяет {name}: итог заведомо больше 4096.
  const LONG = person(2003, { first_name: 'Я'.repeat(80), username: 'long' })
  await seedUser(h.store, LONG.id, { first_name: LONG.first_name, username: LONG.username, allowed: 1 })
  await h.store.setBotSetting('newyear_intro', '<b>{name}</b> '.repeat(70), 1)

  await h.engine.handleUpdate(privateText('/newyear', READER))
  await h.engine.handleUpdate(callbackQuery(READER, `newyear:pick:${LONG.id}`, { id: 'cb-pick-long' }))
  const before = callsOf(h.telegram, 'sendMessage', LONG.id).length
  const text = 'С Новым годом! '.repeat(60) // 900 символов ≤ NEWYEAR_MAX_CHARS
  await h.engine.handleUpdate(privateText(text, READER))

  const sent = callsOf(h.telegram, 'sendMessage', LONG.id).slice(before)
  assert.ok(sent.length >= 2, 'длинное поздравление разбито на несколько сообщений')
  for (const call of sent) {
    assert.equal(call.params.parse_mode, 'HTML')
    assert.ok(call.params.text.length <= 3800, 'каждая часть в пределах лимита')
    assert.match(call.params.text, /<b>Я+<\/b>/, 'каждая часть сохраняет открытый тег шапки')
    assert.doesNotMatch(call.params.text, /Маша|masha|2001/, 'отправитель не раскрыт ни в одной части')
  }
  assert.equal(greetingRows(h).length, 1)
  assert.equal(greetingRows(h)[0].delivered, 1)
  assert.match(sentTexts(h.telegram, READER.id).at(-1), /Поздравление отправлено/, 'это не ошибка доставки')
})

test('a greeting draft is discarded when access is revoked and does not revive after access is granted again', async () => {
  const h = makeHarness()
  await seedPeople(h)

  await h.engine.handleUpdate(privateText('/newyear', READER))
  await h.engine.handleUpdate(callbackQuery(READER, `newyear:pick:${READER2.id}`, { id: 'cb-pick' }))
  assert.ok(await h.store.getNewyearSession(String(READER.id)))

  await h.engine.handleUpdate(privateText(`/deny ${READER.id}`, ADMIN))
  assert.equal(await h.store.getNewyearSession(String(READER.id)), null, 'черновик снят при закрытии доступа')
  await h.engine.handleUpdate(privateText(`/allow ${READER.id}`, ADMIN))
  assert.equal(await h.store.getNewyearSession(String(READER.id)), null, 'черновик не вернулся вместе с доступом')

  const before = callsOf(h.telegram, 'sendMessage', READER2.id).length
  await h.engine.handleUpdate(privateText('Привет, это обычное сообщение', READER))
  assert.equal(greetingRows(h).length, 0)
  assert.equal(callsOf(h.telegram, 'sendMessage', READER2.id).length, before, 'обычный текст не ушёл как поздравление')
})
