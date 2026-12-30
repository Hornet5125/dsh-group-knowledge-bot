import test from 'node:test'
import assert from 'node:assert/strict'

import {
  ADMIN_ID, callbackQuery, callsOf, makeHarness, person, privateText, seedUser, sentTexts,
} from './helpers.mjs'

const ADMIN = person(ADMIN_ID, { first_name: 'Андрей', username: 'andrey' })
const READER = person(2001, { first_name: 'Маша', username: 'masha' })
const OUTSIDER = person(4001, { first_name: 'Олег', username: 'oleg' })

function menuButtons(message) {
  return message.params.reply_markup.inline_keyboard.flat()
}

function hasGamesMenu(message) {
  return menuButtons(message).some(button => button.callback_data === 'menu:games')
}

test('the main menu shows «Игры» to a whitelisted reader and opens a Mini App button for both games', async () => {
  const h = makeHarness()
  const reader = await seedUser(h.store, READER.id, { first_name: READER.first_name, username: READER.username, allowed: 1 })
  await h.engine.handleUpdate(privateText('/start', reader, reader.id, 1501))
  const menu = callsOf(h.telegram, 'sendMessage', reader.id).at(-1)
  const games = menuButtons(menu).find(button => button.callback_data === 'menu:games')
  assert.ok(games, 'кнопка «Игры» есть в главном меню')
  assert.match(games.text, /Игры/)
  assert.match(menu.params.text, /🎮 Игры «Дудл Джамп»/)
  assert.match(menu.params.text, /\/games/u)

  await h.engine.handleUpdate(callbackQuery(reader, 'menu:games', { id: 'cb-games', messageId: 1 }))
  const section = callsOf(h.telegram, 'sendMessage', reader.id).at(-1)
  assert.equal(section.params.parse_mode, 'HTML')
  assert.match(section.params.text, /<b>Игры<\/b>/)
  assert.match(section.params.text, /Дудл Джамп/)
  assert.match(section.params.text, /Флеппи Бёрд/)
  assert.match(section.params.text, /рейтинг.*белого списка/isu)
  const buttons = menuButtons(section)
  const open = buttons.find(button => button.web_app)
  assert.ok(open, 'кнопка открытия Mini App')
  assert.equal(open.text, '🎮 Открыть игры')
  assert.equal(open.web_app.url, 'https://bot.test/games')
  assert.ok(buttons.some(button => button.callback_data === 'menu:home'), 'в разделе есть возврат в меню')
  assert.equal(callsOf(h.telegram, 'answerCallbackQuery').at(-1).params.callback_query_id, 'cb-games')
})

test('the /games command and a whitelisted author get the same Mini App section, and the help mentions games', async () => {
  const h = makeHarness()
  const author = await seedUser(h.store, READER.id, { first_name: READER.first_name, username: READER.username, role: 'author' })
  await h.engine.handleUpdate(privateText('/games', author, author.id, 1511))
  const section = callsOf(h.telegram, 'sendMessage', author.id).at(-1)
  assert.match(section.params.text, /<b>Игры<\/b>/)
  assert.equal(menuButtons(section).find(button => button.web_app).web_app.url, 'https://bot.test/games')

  await h.engine.handleUpdate(privateText('/help', author, author.id, 1512))
  const helpText = sentTexts(h.telegram, author.id).join('\n')
  assert.match(helpText, /<code>\/games<\/code>/)
  assert.match(helpText, /<b>🎮 Игры и рейтинг<\/b>/)
  assert.match(helpText, /только участники белого списка/)
})

test('an outsider and a group-only reader do not see games and cannot open them by callback', async () => {
  const GROUP = '-100777'
  const h = makeHarness({ env: { GROUP_CHAT_ID: GROUP } })
  const groupReader = await seedUser(h.store, READER.id, { first_name: READER.first_name, username: READER.username, allowed: 0 })
  h.telegram.members.set(`${GROUP}:${READER.id}`, 'member')

  await h.engine.handleUpdate(privateText('/start', groupReader, groupReader.id, 1521))
  const menu = callsOf(h.telegram, 'sendMessage', groupReader.id).at(-1)
  assert.equal(hasGamesMenu(menu), false, 'доступ по группе не показывает «Игры»')
  assert.match(menu.params.text, /Архив группы/)
  assert.doesNotMatch(menu.params.text, /Игры «Дудл Джамп»|\/games/u, 'приветствие не рекламирует недоступные игры')

  await h.engine.handleUpdate(callbackQuery(groupReader, 'menu:games', { id: 'cb-group-games', messageId: 2 }))
  let reply = callsOf(h.telegram, 'sendMessage', groupReader.id).at(-1)
  assert.match(reply.params.text, /Игры доступны только участникам из белого списка/)
  assert.equal(reply.params.reply_markup.inline_keyboard.flat().some(button => button.web_app), false)
  assert.deepEqual(reply.params.reply_markup.inline_keyboard.flat().map(button => button.callback_data), ['menu:home'])

  h.telegram.calls.length = 0
  await h.engine.handleUpdate(callbackQuery(OUTSIDER, 'menu:games', { id: 'cb-outsider-games', messageId: 3 }))
  assert.ok(callsOf(h.telegram, 'sendPhoto', OUTSIDER.id).length >= 1, 'чужак получает экран доступа')
  assert.equal(sentTexts(h.telegram, OUTSIDER.id).length, 0)
  assert.doesNotMatch(JSON.stringify(h.telegram.calls), /web_app/u)
})

test('without a public HTTPS URL the games section explains the problem instead of sending a broken button', async () => {
  const h = makeHarness({ env: { PUBLIC_URL: '' } })
  await h.engine.handleUpdate(privateText('/start', ADMIN, ADMIN.id, 1531))
  await h.engine.handleUpdate(callbackQuery(ADMIN, 'menu:games', { id: 'cb-no-url', messageId: 4 }))
  const reply = callsOf(h.telegram, 'sendMessage', ADMIN_ID).at(-1)
  assert.match(reply.params.text, /Не удалось собрать ссылку на игры/)
  assert.equal(reply.params.reply_markup.inline_keyboard.flat().some(button => button.web_app), false)
})

test('a reader removed from the whitelist loses the games button on the next menu refresh even with group access', async () => {
  const GROUP = '-100777'
  const h = makeHarness({ env: { GROUP_CHAT_ID: GROUP } })
  const reader = await seedUser(h.store, READER.id, { first_name: READER.first_name, username: READER.username, allowed: 1 })
  h.telegram.members.set(`${GROUP}:${READER.id}`, 'member')
  await h.engine.handleUpdate(privateText('/start', reader, reader.id, 1541))
  assert.equal(hasGamesMenu(callsOf(h.telegram, 'sendMessage', reader.id).at(-1)), true)
  await h.engine.handleUpdate(privateText(`/deny ${READER.id}`, ADMIN, ADMIN.id, 1542))
  await h.engine.handleUpdate(callbackQuery(READER, 'menu:home', { id: 'cb-home-after-deny', messageId: 5 }))
  // Доступ по группе остался, поэтому меню открывается, но без раздела игр.
  const menu = callsOf(h.telegram, 'sendMessage', reader.id).at(-1)
  assert.match(menu.params.text, /Архив группы/)
  assert.equal(hasGamesMenu(menu), false)
})
