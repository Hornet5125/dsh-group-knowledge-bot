import test from 'node:test'
import assert from 'node:assert/strict'

import {
  ADMIN_ID, callbackQuery, callsOf, makeHarness, person, privateText, seedUser, sentTexts,
} from './helpers.mjs'

const ADMIN = person(ADMIN_ID, { first_name: 'Андрей', username: 'andrey' })
const OUTSIDER = person(4001, { first_name: 'Олег', username: 'oleg' })
const READER = person(2001, { first_name: 'Маша', username: 'masha' })
const MENU = ['menu:recent', 'menu:dates', 'menu:files', 'menu:export', 'menu:games', 'menu:newyear', 'menu:help']
const ADMIN_MENU = [...MENU, 'menu:settings']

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
  assert.deepEqual(menuButtons(sent[0]), ADMIN_MENU)

  await h.engine.handleUpdate(privateText('/menu', ADMIN, ADMIN.id, 902))
  sent = callsOf(h.telegram, 'sendMessage', ADMIN_ID)
  assert.equal(sent.length, 2)
  assert.equal(sent[1].params.parse_mode, 'HTML')
  assert.deepEqual(menuButtons(sent[1]), ADMIN_MENU)
  assert.deepEqual(
    callsOf(h.telegram, 'deleteMessage', ADMIN_ID).map(call => call.params.message_id),
    [],
    'меню и команда остаются в чате, пока окно из 10 сообщений не переполнено',
  )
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
  assert.equal(callsOf(h.telegram, 'deleteMessage', ADMIN_ID).length, 0, 'меню и справка остаются до переполнения окна')

  await h.engine.handleUpdate(callbackQuery(ADMIN, 'menu:home', { id: 'cb-home', messageId: 2 }))
  const home = callsOf(h.telegram, 'sendMessage', ADMIN_ID).at(-1)
  assert.equal(home.params.parse_mode, 'HTML')
  assert.deepEqual(menuButtons(home), ADMIN_MENU)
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
    category_path: '3 семестр / История / Зачёт',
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
  assert.match(last.params.text, /Ближайшие даты · 3 семестр/)
  assert.match(last.params.text, /<b>📅 [^<]*15 января 2027, 10:35<\/b>/)
  assert.match(last.params.text, /&lt;по истории&gt; &amp; всё/)
  assert.doesNotMatch(last.params.text, /<по истории>/)
  assert.deepEqual(menuButtons(last), ['menu:home'])

  await h.engine.handleUpdate(callbackQuery(ADMIN, 'menu:files', { id: 'cb-files', messageId: 2 }))
  last = callsOf(h.telegram, 'sendMessage', ADMIN_ID).at(-1)
  const fileButtons = menuButtons(last)
  assert.ok(fileButtons.includes('menu:home'), 'в папке есть возврат в меню')
  assert.ok(fileButtons.some(data => data.startsWith('fold:open:')), 'сначала показываются папки, а не файлы')
})

test('a whitelisted reader sees no contact or settings buttons in the main menu', async () => {
  const h = makeHarness()
  await seedUser(h.store, READER.id, { first_name: READER.first_name, username: READER.username, allowed: 1 })
  await h.engine.handleUpdate(privateText('/start', READER))

  const sent = callsOf(h.telegram, 'sendMessage', READER.id).at(-1)
  assert.deepEqual(menuButtons(sent), MENU)
})

test('menu:contact is closed for whitelisted users; menu:settings opens admin settings with a back button', async () => {
  const h = makeHarness()
  await h.engine.handleUpdate(privateText('/start', ADMIN, ADMIN.id, 931))
  await h.engine.handleUpdate(callbackQuery(ADMIN, 'menu:contact', { id: 'cb-contact', messageId: 1 }))

  assert.equal(await h.store.getContactSession(ADMIN_ID), null, 'режим «Написать нам» не включён')
  assert.equal(callsOf(h.telegram, 'sendPhoto', ADMIN_ID).length, 0, 'картинка для чужаков не отправлена')
  let last = callsOf(h.telegram, 'sendMessage', ADMIN_ID).at(-1)
  assert.equal(last.params.parse_mode, 'HTML')
  assert.match(last.params.text, /только для тех, кто вне белого списка/)
  assert.deepEqual(menuButtons(last), ['menu:home'])
  assert.equal(callsOf(h.telegram, 'deleteMessage', ADMIN_ID).length, 0, 'меню и пояснение остаются до переполнения окна')

  await h.engine.handleUpdate(callbackQuery(ADMIN, 'menu:settings', { id: 'cb-settings', messageId: 2 }))
  last = callsOf(h.telegram, 'sendMessage', ADMIN_ID).at(-1)
  assert.equal(last.params.parse_mode, 'HTML')
  assert.match(last.params.text, /Настройки оформления/)
  assert.match(last.params.text, /<b>title<\/b>/)
  assert.deepEqual(menuButtons(last), ['menu:home'])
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
    category_path: '3 семестр / Тест / <папка>',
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
