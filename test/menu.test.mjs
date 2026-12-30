import test from 'node:test'
import assert from 'node:assert/strict'

import {
  ADMIN_ID, callbackQuery, callsOf, makeHarness, person, privateText, sentTexts,
} from './helpers.mjs'

const ADMIN = person(ADMIN_ID, { first_name: 'Андрей', username: 'andrey' })
const OUTSIDER = person(4001, { first_name: 'Олег', username: 'oleg' })
const MENU = ['menu:recent', 'menu:dates', 'menu:files', 'menu:export', 'menu:contact', 'menu:help']

function menuButtons(message) {
  return message.params.reply_markup.inline_keyboard.flat().map(button => button.callback_data)
}

test('/start and /menu show the formatted main menu with section buttons', async () => {
  const h = makeHarness()

  await h.engine.handleUpdate(privateText('/start', ADMIN, ADMIN.id, 901))
  let sent = callsOf(h.telegram, 'sendMessage', ADMIN_ID)
  assert.equal(sent.length, 1, 'приветствие помещается в одно сообщение')
  assert.equal(sent[0].params.parse_mode, 'HTML')
  assert.match(sent[0].params.text, /<b>Архив группы<\/b>/)
  assert.match(sent[0].params.text, /<blockquote>/)
  assert.match(sent[0].params.text, /Ты автор/)
  assert.match(sent[0].params.text, /Ты администратор/)
  assert.deepEqual(menuButtons(sent[0]), MENU)

  await h.engine.handleUpdate(privateText('/menu', ADMIN, ADMIN.id, 902))
  sent = callsOf(h.telegram, 'sendMessage', ADMIN_ID)
  assert.equal(sent.length, 2)
  assert.equal(sent[1].params.parse_mode, 'HTML')
  assert.deepEqual(menuButtons(sent[1]), MENU)
  const deleted = callsOf(h.telegram, 'deleteMessage', ADMIN_ID).map(call => call.params.message_id)
  assert.ok(deleted.includes(902), 'служебная команда /menu удалена')
  assert.ok(deleted.includes(1), 'прошлое меню заменено новым')
})

test('menu:help opens the section instead of reopening the menu, with a back button only on the last part', async () => {
  const h = makeHarness()
  await h.engine.handleUpdate(privateText('/start', ADMIN, ADMIN.id, 911))
  await h.engine.handleUpdate(callbackQuery(ADMIN, 'menu:help', { id: 'cb-help', messageId: 1 }))

  const sent = callsOf(h.telegram, 'sendMessage', ADMIN_ID)
  const helpParts = sent.slice(1)
  assert.ok(helpParts.length >= 1, 'справка отправлена')
  const helpText = helpParts.map(call => call.params.text).join('\n')
  assert.match(helpText, /<b>Архив группы — помощь<\/b>/)
  assert.match(helpText, /<b>📚 Команды<\/b>/)
  assert.match(helpText, /<code>\/recent<\/code>/)
  for (const part of helpParts) assert.equal(part.params.parse_mode, 'HTML')
  for (const part of helpParts.slice(0, -1)) {
    assert.equal(part.params.reply_markup, undefined, 'клавиатура не дублируется на первой части длинной справки')
  }
  assert.deepEqual(menuButtons(helpParts.at(-1)), ['menu:home'])
  assert.ok(
    callsOf(h.telegram, 'deleteMessage', ADMIN_ID).some(call => call.params.message_id === 1),
    'меню заменено справкой',
  )

  await h.engine.handleUpdate(callbackQuery(ADMIN, 'menu:home', { id: 'cb-home', messageId: 2 }))
  const home = callsOf(h.telegram, 'sendMessage', ADMIN_ID).at(-1)
  assert.equal(home.params.parse_mode, 'HTML')
  assert.deepEqual(menuButtons(home), MENU)
})

test('menu:dates and menu:files open content with a back-to-menu button; dates are formatted and escaped', async () => {
  const h = makeHarness()
  await h.store.createMaterial({
    title: 'Зачёт <по истории> & всё',
    summary: 'Кратко о зачёте.',
    description: '',
    content: '',
    kind: 'note',
    url: '',
    category_id: null,
    category_path: 'История / Зачёт',
    tags: ['история'],
    events: [{ kind: 'зачёт', subject: 'История', date: '2027-01-15', time: '10:35', place: '' }],
    author_id: ADMIN_ID,
    author_name: 'Андрей',
    search_text: 'зачёт по истории',
    ai_status: 'ok',
    vector_status: 'none',
    created_at: h.clock.current.getTime(),
    updated_at: h.clock.current.getTime(),
  })
  await h.engine.handleUpdate(privateText('/start', ADMIN, ADMIN.id, 921))
  await h.engine.handleUpdate(callbackQuery(ADMIN, 'menu:dates', { id: 'cb-dates', messageId: 1 }))

  let last = callsOf(h.telegram, 'sendMessage', ADMIN_ID).at(-1)
  assert.equal(last.params.parse_mode, 'HTML')
  assert.match(last.params.text, /Ближайшие даты из архива/)
  assert.match(last.params.text, /<b>📅 [^<]*15 января 2027, 10:35<\/b>/)
  assert.match(last.params.text, /&lt;по истории&gt; &amp; всё/)
  assert.doesNotMatch(last.params.text, /<по истории>/)
  assert.deepEqual(menuButtons(last), ['menu:home'])

  await h.engine.handleUpdate(callbackQuery(ADMIN, 'menu:files', { id: 'cb-files', messageId: 2 }))
  last = callsOf(h.telegram, 'sendMessage', ADMIN_ID).at(-1)
  assert.deepEqual(menuButtons(last), ['menu:home'])
})

test('menu:contact opens the contact prompt; cancelling replaces the screen with a short confirmation', async () => {
  const h = makeHarness()
  await h.engine.handleUpdate(privateText('/start', ADMIN, ADMIN.id, 931))
  await h.engine.handleUpdate(callbackQuery(ADMIN, 'menu:contact', { id: 'cb-contact', messageId: 1 }))

  const photo = callsOf(h.telegram, 'sendPhoto', ADMIN_ID).at(-1)
  assert.equal(photo.params.parse_mode, 'HTML')
  assert.match(photo.params.caption, /Написать нам/)
  assert.equal(photo.params.reply_markup.inline_keyboard[0][0].callback_data, 'contact:cancel')
  assert.ok(await h.store.getContactSession(ADMIN_ID), 'включён режим ожидания сообщения')

  await h.engine.handleUpdate(callbackQuery(ADMIN, 'contact:cancel', { id: 'cb-cancel', messageId: 2 }))
  const last = callsOf(h.telegram, 'sendMessage', ADMIN_ID).at(-1)
  assert.equal(last.params.parse_mode, 'HTML')
  assert.match(last.params.text, /отменил сообщение нам/)
  assert.ok(
    callsOf(h.telegram, 'deleteMessage', ADMIN_ID).some(call => call.params.message_id === 2),
    'картинка с кнопкой удалена',
  )
})

test('a stranger pressing a menu button gets the access screen, not archive sections', async () => {
  const h = makeHarness()
  await h.engine.handleUpdate(callbackQuery(OUTSIDER, 'menu:help', { id: 'cb-outsider', messageId: 10 }))

  const photo = callsOf(h.telegram, 'sendPhoto', OUTSIDER.id).at(-1)
  assert.ok(photo, 'показана картинка с отказом')
  assert.match(photo.params.caption, /Доступ к архиву пока не открыт/)
  assert.equal(sentTexts(h.telegram, OUTSIDER.id).length, 0, 'разделы архива не отправлены')
})

test('user text is escaped in HTML contact notifications', async () => {
  const h = makeHarness()
  await h.engine.handleUpdate(privateText('/contact', OUTSIDER, OUTSIDER.id, 941))
  await h.engine.handleUpdate(privateText('Привет <b>мир</b> & друзья', OUTSIDER, OUTSIDER.id, 942))

  const delivered = callsOf(h.telegram, 'sendMessage', ADMIN_ID).at(-1)
  assert.equal(delivered.params.parse_mode, 'HTML')
  assert.match(delivered.params.text, /Привет &lt;b&gt;мир&lt;\/b&gt; &amp; друзья/)
  assert.doesNotMatch(delivered.params.text, /<b>мир<\/b>/)
})

test('material cards escape user content and are sent with HTML parse mode', async () => {
  const h = makeHarness()
  const id = await h.store.createMaterial({
    title: 'Лаба <2> & тест',
    summary: 'Если x < y & z > 0',
    description: '',
    content: 'Содержимое <b>не формат</b>',
    kind: 'note',
    url: '',
    category_id: null,
    category_path: 'Тест / <папка>',
    tags: ['<тег>'],
    events: [],
    author_id: ADMIN_ID,
    author_name: 'Андрей',
    search_text: 'лаба тест',
    ai_status: 'ok',
    vector_status: 'none',
    created_at: h.clock.current.getTime(),
    updated_at: h.clock.current.getTime(),
  })

  await h.engine.handleUpdate(privateText(`/get ${id}`, ADMIN, ADMIN.id, 951))
  const message = callsOf(h.telegram, 'sendMessage', ADMIN_ID).at(-1)
  assert.equal(message.params.parse_mode, 'HTML')
  assert.match(message.params.text, /Лаба &lt;2&gt; &amp; тест/)
  assert.match(message.params.text, /x &lt; y &amp; z &gt; 0/)
  assert.match(message.params.text, /Содержимое &lt;b&gt;не формат&lt;\/b&gt;/)
  assert.doesNotMatch(message.params.text, /<b>не формат<\/b>/)
  assert.match(message.params.text, /Тест \/ &lt;папка&gt;/)
  assert.match(message.params.text, /#&lt;тег&gt;/)
})
