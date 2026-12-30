import test from 'node:test'
import assert from 'node:assert/strict'

import {
  ADMIN_ID, callbackQuery, callsOf, makeHarness, person, privateText, seedUser, sentPhotoCaptions, sentTexts,
} from './helpers.mjs'
import { sanitizeTelegramHtml } from '../src/text.mjs'

const ADMIN = person(ADMIN_ID, { first_name: 'Андрей', username: 'andrey' })
const OUTSIDER = person(4001, { first_name: 'Олег', username: 'oleg' })
const READER = person(2001, { first_name: 'Маша', username: 'masha' })
const MENU_ADMIN = [
  'menu:recent', 'menu:dates', 'menu:files', 'menu:export', 'menu:games', 'menu:newyear', 'menu:help', 'menu:settings',
]
const KEYS = ['title', 'welcome', 'access_denied', 'contact_prompt', 'newyear_intro']

function menuButtons(message) {
  return message.params.reply_markup.inline_keyboard.flat().map(button => button.callback_data)
}

test('sanitizeTelegramHtml keeps Telegram tags, escapes unsafe markup and balances tags', () => {
  assert.equal(sanitizeTelegramHtml('<b>Привет</b>'), '<b>Привет</b>')
  assert.equal(sanitizeTelegramHtml('1 < 2 & 3 > 2'), '1 &lt; 2 &amp; 3 &gt; 2')
  assert.equal(sanitizeTelegramHtml('<script>alert(1)</script>'), '&lt;script&gt;alert(1)&lt;/script&gt;')
  assert.equal(sanitizeTelegramHtml('<b>не закрыт'), '<b>не закрыт</b>')
  assert.equal(sanitizeTelegramHtml('</b> лишний'), '&lt;/b&gt; лишний')
  assert.equal(sanitizeTelegramHtml('<b><i>текст</b>'), '<b><i>текст</i></b>')
  assert.equal(
    sanitizeTelegramHtml('<a href="https://example.com/?a=1&b=2">ссылка</a>'),
    '<a href="https://example.com/?a=1&amp;b=2">ссылка</a>',
  )
  assert.equal(
    sanitizeTelegramHtml('<a href="javascript:alert(1)">зло</a>'),
    '&lt;a href="javascript:alert(1)"&gt;зло&lt;/a&gt;',
  )
  assert.equal(sanitizeTelegramHtml('<b onclick="x">нет</b>'), '&lt;b onclick="x"&gt;нет&lt;/b&gt;')
  assert.equal(sanitizeTelegramHtml('<b>Готово &amp; ок</b>'), '<b>Готово &amp; ок</b>')
  assert.equal(sanitizeTelegramHtml('<tg-spoiler>секрет</tg-spoiler>'), '<tg-spoiler>секрет</tg-spoiler>')
  const once = sanitizeTelegramHtml('<b>Привет < мир &amp; ></b>')
  assert.equal(sanitizeTelegramHtml(once), once, 'повторная очистка ничего не меняет')
  const link = sanitizeTelegramHtml('<a href="https://example.com/?a=1&b=2">ссылка</a>')
  assert.equal(link, '<a href="https://example.com/?a=1&amp;b=2">ссылка</a>')
  assert.equal(sanitizeTelegramHtml(link), link, 'ссылка с & не экранируется дважды')
  assert.equal(sanitizeTelegramHtml('  '), '')
})

test('/settings shows all keys with defaults to the admin and is denied to readers and outsiders', async () => {
  const h = makeHarness()
  await seedUser(h.store, READER.id, { first_name: READER.first_name, username: READER.username, allowed: 1 })

  await h.engine.handleUpdate(privateText('/settings', ADMIN))
  let sent = callsOf(h.telegram, 'sendMessage', ADMIN_ID).at(-1)
  assert.equal(sent.params.parse_mode, 'HTML')
  assert.match(sent.params.text, /Настройки оформления/)
  for (const key of KEYS) assert.match(sent.params.text, new RegExp(`<b>${key}</b>`))
  assert.match(sent.params.text, /сейчас: «Архив группы»/)
  assert.match(sent.params.text, /сейчас: по умолчанию/)
  assert.match(sent.params.text, /\/settings set welcome текст/)
  assert.match(sent.params.text, /\/settings reset all/)
  assert.ok(sent.params.text.length <= 3800, 'экран настроек помещается в одно сообщение')

  // Читатель из белого списка не может менять настройки ни командой, ни кнопкой.
  await h.engine.handleUpdate(privateText('/settings set title Взлом', READER))
  assert.match(sentTexts(h.telegram, READER.id).at(-1), /только для администратора/)
  await h.engine.handleUpdate(callbackQuery(READER, 'menu:settings', { id: 'cb-settings-reader' }))
  assert.match(sentTexts(h.telegram, READER.id).at(-1), /только для администратора/)
  assert.deepEqual(await h.store.getBotSettings(), {})

  // Чужак не видит настроек вообще — только экран доступа.
  await h.engine.handleUpdate(privateText('/settings', OUTSIDER))
  assert.match(sentPhotoCaptions(h.telegram, OUTSIDER.id).at(-1), /Доступ к архиву пока не открыт/)
  assert.deepEqual(await h.store.getBotSettings(), {})
})

test('admin changes title and HTML welcome; placeholders are escaped and the menu stays', async () => {
  const h = makeHarness()

  await h.engine.handleUpdate(privateText('/settings set title Моя <группа>', ADMIN))
  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /Настройка <code>title<\/code> сохранена/)
  assert.deepEqual(await h.store.getBotSettings(), { title: 'Моя <группа>' })

  await h.engine.handleUpdate(privateText('/start', ADMIN, ADMIN.id, 1001))
  let last = callsOf(h.telegram, 'sendMessage', ADMIN_ID).at(-1)
  assert.match(last.params.text, /<b>Моя &lt;группа&gt;<\/b>/)
  assert.doesNotMatch(last.params.text, /<группа>/)
  assert.deepEqual(menuButtons(last), MENU_ADMIN, 'меню остаётся, даже если название своё')

  let before = callsOf(h.telegram, 'sendMessage', ADMIN_ID).length
  await h.engine.handleUpdate(privateText('/help', ADMIN))
  const helpText = callsOf(h.telegram, 'sendMessage', ADMIN_ID).slice(before).map(call => call.params.text).join('\n')
  assert.match(helpText, /<b>Моя &lt;группа&gt; — помощь<\/b>/)

  // Своё приветствие: поддерживаемые теги остаются, опасные — экранируются, незакрытый тег закрывается.
  const welcome = '<b>Привет, {name}!</b> Это архив «{title}». <script>alert(1)</script> <b>не закрыт'
  await h.engine.handleUpdate(privateText(`/settings set welcome ${welcome}`, ADMIN))
  const stored = await h.store.getBotSettings()
  assert.match(stored.welcome, /<b>Привет, {name}!<\/b>/)
  assert.match(stored.welcome, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/)
  assert.match(stored.welcome, /<b>не закрыт<\/b>$/u)
  assert.doesNotMatch(stored.welcome, /<script>/)

  before = callsOf(h.telegram, 'sendMessage', ADMIN_ID).length
  await h.engine.handleUpdate(privateText('/start', ADMIN, ADMIN.id, 1002))
  last = callsOf(h.telegram, 'sendMessage', ADMIN_ID).slice(before).at(-1)
  assert.equal(last.params.parse_mode, 'HTML')
  assert.match(last.params.text, /<b>Привет, Андрей!<\/b>/)
  assert.match(last.params.text, /Это архив «Моя &lt;группа&gt;»/)
  assert.match(last.params.text, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/)
  assert.doesNotMatch(last.params.text, /<script>/)
  assert.deepEqual(menuButtons(last), MENU_ADMIN, 'своё приветствие не отменяет меню')
  assert.doesNotMatch(last.params.text, /Ты администратор/, 'своё приветствие заменяет стандартный текст целиком')

  // Сброс возвращает стандартное приветствие, название остаётся своим.
  await h.engine.handleUpdate(privateText('/settings reset welcome', ADMIN))
  assert.deepEqual(await h.store.getBotSettings(), { title: 'Моя <группа>' })
  await h.engine.handleUpdate(privateText('/start', ADMIN, ADMIN.id, 1003))
  last = callsOf(h.telegram, 'sendMessage', ADMIN_ID).at(-1)
  assert.match(last.params.text, /<b>Моя &lt;группа&gt;<\/b>/)
  assert.match(last.params.text, /Ты администратор/)
  assert.match(last.params.text, /\/newyear/)

  // Полный сброс.
  await h.engine.handleUpdate(privateText('/settings reset all', ADMIN))
  assert.deepEqual(await h.store.getBotSettings(), {})
  await h.engine.handleUpdate(privateText('/start', ADMIN, ADMIN.id, 1004))
  last = callsOf(h.telegram, 'sendMessage', ADMIN_ID).at(-1)
  assert.match(last.params.text, /<b>Архив группы<\/b>/)
})

test('short /settings key value form works; unknown keys, empty and too-long values are rejected', async () => {
  const h = makeHarness()

  await h.engine.handleUpdate(privateText('/settings title Архив 16 группы', ADMIN))
  assert.deepEqual(await h.store.getBotSettings(), { title: 'Архив 16 группы' })

  await h.engine.handleUpdate(privateText('/settings set nope значение', ADMIN))
  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /Неизвестный ключ «nope»/)

  await h.engine.handleUpdate(privateText('/settings set title', ADMIN))
  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /Пустое значение для <code>title<\/code>/)
  assert.deepEqual(await h.store.getBotSettings(), { title: 'Архив 16 группы' })

  await h.engine.handleUpdate(privateText(`/settings set title ${'x'.repeat(81)}`, ADMIN))
  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /максимум 80 символов/)
  assert.deepEqual(await h.store.getBotSettings(), { title: 'Архив 16 группы' })

  await h.engine.handleUpdate(privateText('/settings reset nope', ADMIN))
  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /Неизвестный ключ «nope»/)

  await h.engine.handleUpdate(privateText('/settings reset', ADMIN))
  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /Команды:/)
  assert.deepEqual(await h.store.getBotSettings(), { title: 'Архив 16 группы' })
})

test('custom access_denied, contact_prompt and newyear_intro are applied with placeholders and without leaking HTML', async () => {
  const h = makeHarness({ env: { CONTACT_RETENTION_DAYS: '7' } })
  await seedUser(h.store, READER.id, { first_name: READER.first_name, username: READER.username, allowed: 1 })

  await h.engine.handleUpdate(privateText(
    '/settings set access_denied <b>Здравствуй, {title}!</b> Твой ID: {id}. {name} <script>x</script>',
    ADMIN,
  ))
  await h.engine.handleUpdate(privateText('/start', OUTSIDER))
  let photo = callsOf(h.telegram, 'sendPhoto', OUTSIDER.id).at(-1)
  assert.equal(photo.params.parse_mode, 'HTML')
  assert.equal(
    photo.params.caption,
    `<b>Здравствуй, Архив группы!</b> Твой ID: ${OUTSIDER.id}. {name} &lt;script&gt;x&lt;/script&gt;`,
  )
  assert.ok(photo.params.caption.length <= 1024, 'подпись помещается в лимит Telegram')
  assert.equal(photo.params.reply_markup.inline_keyboard[0][0].callback_data, 'contact:start', 'кнопка «Написать нам» остаётся')
  assert.equal(sentTexts(h.telegram, OUTSIDER.id).length, 0)

  await h.engine.handleUpdate(privateText('/settings set contact_prompt <i>Напиши нам</i>. Храним {days} дней. /cancel', ADMIN))
  await h.engine.handleUpdate(callbackQuery(OUTSIDER, 'contact:start', { id: 'cb-contact-custom' }))
  const prompt = callsOf(h.telegram, 'sendPhoto', OUTSIDER.id).at(-1)
  assert.equal(prompt.params.caption, '<i>Напиши нам</i>. Храним 7 дней. /cancel')
  assert.equal(prompt.params.reply_markup.inline_keyboard[0][0].callback_data, 'contact:cancel')

  await h.engine.handleUpdate(privateText('/settings set newyear_intro 🎉 <b>{name}</b>, тебя поздравляет тайный друг:', ADMIN))
  await h.engine.handleUpdate(privateText('/newyear', READER))
  const picker = callsOf(h.telegram, 'sendMessage', READER.id).at(-1)
  const pick = picker.params.reply_markup.inline_keyboard.flat().find(button => button.callback_data === `newyear:pick:${ADMIN_ID}`)
  assert.ok(pick, 'в списке есть администратор')
  await h.engine.handleUpdate(callbackQuery(READER, pick.callback_data, { id: 'cb-pick-custom' }))
  await h.engine.handleUpdate(privateText('С Новым годом!', READER))
  const greeting = callsOf(h.telegram, 'sendMessage', ADMIN_ID).at(-1)
  assert.equal(greeting.params.parse_mode, 'HTML')
  assert.match(greeting.params.text, /🎉 <b>Андрей<\/b>, тебя поздравляет тайный друг:/)
  assert.match(greeting.params.text, /<blockquote>С Новым годом!<\/blockquote>/)
  assert.doesNotMatch(greeting.params.text, /Маша|masha|2001/, 'отправитель не раскрыт')
})

test('settings stored in D1 bypassing /settings are still sanitized when rendered', async () => {
  const h = makeHarness()
  await h.store.setBotSetting('welcome', '<script>alert(1)</script><b>Привет</b>', 1)
  await h.engine.handleUpdate(privateText('/start', ADMIN, ADMIN.id, 1101))
  const last = callsOf(h.telegram, 'sendMessage', ADMIN_ID).at(-1)
  assert.equal(last.params.parse_mode, 'HTML')
  assert.match(last.params.text, /&lt;script&gt;alert\(1\)&lt;\/script&gt;<b>Привет<\/b>/)
  assert.doesNotMatch(last.params.text, /<script>/)
  assert.deepEqual(menuButtons(last), MENU_ADMIN)
})

test('a custom welcome with a link keeps its query string intact after saving and rendering', async () => {
  const h = makeHarness()
  await h.engine.handleUpdate(privateText(
    '/settings set welcome <b>Привет!</b> Материалы: <a href="https://example.com/list?a=1&b=2">ссылка</a>',
    ADMIN,
  ))
  const stored = await h.store.getBotSettings()
  assert.match(stored.welcome, /href="https:\/\/example\.com\/list\?a=1&amp;b=2"/)
  await h.engine.handleUpdate(privateText('/start', ADMIN, ADMIN.id, 1102))
  const last = callsOf(h.telegram, 'sendMessage', ADMIN_ID).at(-1)
  assert.match(last.params.text, /href="https:\/\/example\.com\/list\?a=1&amp;b=2"/)
  assert.doesNotMatch(last.params.text, /&amp;amp;/, 'после сохранения и отрисовки нет двойного экранирования')
})
