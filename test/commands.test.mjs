import test from 'node:test'
import assert from 'node:assert/strict'

import {
  ADMIN_ID, callsOf, makeHarness, person, privateText, seedUser, sentTexts,
} from './helpers.mjs'
import {
  ADMIN_PRIVATE_COMMANDS, GROUP_COMMANDS, MEMBER_PRIVATE_COMMANDS, PUBLIC_PRIVATE_COMMANDS, privateCommandsFor,
} from '../src/commands.mjs'
import { DONATE_LINKS } from '../src/config.mjs'

const ADMIN = person(ADMIN_ID, { first_name: 'Андрей', username: 'andrey' })
const OUTSIDER = person(4001, { first_name: 'Олег', username: 'oleg' })
const READER = person(2001, { first_name: 'Маша', username: 'masha' })

const names = commands => commands.map(item => item.command)

test('public menu is exactly start, donate, help; members get the full set, admin gets extra commands', () => {
  assert.deepEqual(names(PUBLIC_PRIVATE_COMMANDS), ['start', 'donate', 'help'])
  assert.deepEqual(names(MEMBER_PRIVATE_COMMANDS), [
    'start', 'menu', 'recent', 'dates', 'files', 'export', 'games', 'add', 'newyear', 'notify', 'inbox', 'donate', 'help',
  ])
  assert.deepEqual(names(ADMIN_PRIVATE_COMMANDS), [
    'start', 'menu', 'recent', 'dates', 'files', 'export', 'games', 'add', 'newyear', 'notify', 'inbox',
    'message', 'reply', 'settings', 'donate', 'help',
  ])
  assert.equal(names(ADMIN_PRIVATE_COMMANDS).at(-1), 'help', 'справка — последней в любом меню')
  assert.ok(!names(MEMBER_PRIVATE_COMMANDS).includes('contact'), 'чужая команда /contact не показывается своим в меню')
  assert.ok(!names(PUBLIC_PRIVATE_COMMANDS).includes('contact'), 'у чужих в меню только три разрешённые команды')
  assert.deepEqual(names(GROUP_COMMANDS), ['pull', 'recent', 'dates', 'help'])

  assert.equal(privateCommandsFor({}), PUBLIC_PRIVATE_COMMANDS)
  assert.equal(privateCommandsFor({ authorized: true, whitelisted: true }), MEMBER_PRIVATE_COMMANDS)
  assert.equal(privateCommandsFor({ authorized: true, isAdmin: true, whitelisted: true }), ADMIN_PRIVATE_COMMANDS)
  assert.deepEqual(
    names(privateCommandsFor({ authorized: true })),
    names(MEMBER_PRIVATE_COMMANDS).filter(name => name !== 'games'),
    'доступ по группе не показывает команду игр',
  )
  assert.equal(privateCommandsFor({ isAdmin: true }), PUBLIC_PRIVATE_COMMANDS, 'без доступа админ-меню не выдаётся')

  for (const command of [...PUBLIC_PRIVATE_COMMANDS, ...MEMBER_PRIVATE_COMMANDS, ...ADMIN_PRIVATE_COMMANDS]) {
    assert.match(command.command, /^[a-z0-9_]{1,32}$/u)
    assert.ok(command.description.length >= 1 && command.description.length <= 256)
  }
})

test('an outsider gets an explicit public menu on any private interaction, not a full personal set', async () => {
  const h = makeHarness()
  await h.engine.handleUpdate(privateText('/start', OUTSIDER, OUTSIDER.id, 1201))

  const personal = callsOf(h.telegram, 'setMyCommands')
    .filter(call => call.params.scope?.type === 'chat' && call.params.scope?.chat_id === OUTSIDER.id)
  assert.equal(personal.length, 1, 'меню чужака задаётся явно')
  assert.deepEqual(names(personal[0].params.commands), ['start', 'donate', 'help'])
  assert.equal(callsOf(h.telegram, 'deleteMyCommands').length, 0, 'меню не зависит от общего default-scope')

  // Повторное действие снова подтверждает тот же публичный набор и не ставит лишних команд.
  await h.engine.handleUpdate(privateText('/donate', OUTSIDER, OUTSIDER.id, 1209))
  const again = callsOf(h.telegram, 'setMyCommands')
    .filter(call => call.params.scope?.chat_id === OUTSIDER.id).at(-1)
  assert.deepEqual(names(again.params.commands), ['start', 'donate', 'help'])
})

test('a whitelisted reader gets the member menu and the admin gets the admin menu in their own chat', async () => {
  const h = makeHarness()
  await seedUser(h.store, READER.id, { first_name: READER.first_name, username: READER.username, allowed: 1 })

  await h.engine.handleUpdate(privateText('/start', READER, READER.id, 1202))
  const readerMenu = callsOf(h.telegram, 'setMyCommands').at(-1)
  assert.equal(readerMenu.params.scope.type, 'chat')
  assert.equal(readerMenu.params.scope.chat_id, READER.id)
  assert.deepEqual(names(readerMenu.params.commands), names(MEMBER_PRIVATE_COMMANDS))
  assert.deepEqual(names(readerMenu.params.commands), [
    'start', 'menu', 'recent', 'dates', 'files', 'export', 'games', 'add', 'newyear', 'notify', 'inbox', 'donate', 'help',
  ])

  await h.engine.handleUpdate(privateText('/start', ADMIN, ADMIN.id, 1203))
  const adminMenu = callsOf(h.telegram, 'setMyCommands').at(-1)
  assert.equal(adminMenu.params.scope.chat_id, Number(ADMIN_ID))
  assert.deepEqual(names(adminMenu.params.commands), names(ADMIN_PRIVATE_COMMANDS))
})

test('/allow immediately gives the target the full menu; /deny resets it back to start, donate, help', async () => {
  const h = makeHarness()
  await seedUser(h.store, READER.id, { first_name: READER.first_name, username: READER.username, allowed: 0 })

  await h.engine.handleUpdate(privateText(`/allow ${READER.id}`, ADMIN, ADMIN.id, 1204))
  const grants = callsOf(h.telegram, 'setMyCommands')
    .filter(call => call.params.scope?.chat_id === READER.id)
  assert.equal(grants.length, 1)
  assert.deepEqual(names(grants[0].params.commands), names(MEMBER_PRIVATE_COMMANDS))

  await h.engine.handleUpdate(privateText(`/deny ${READER.id}`, ADMIN, ADMIN.id, 1205))
  const targetMenus = callsOf(h.telegram, 'setMyCommands')
    .filter(call => call.params.scope?.chat_id === READER.id)
  assert.equal(targetMenus.length, 2, 'после /deny меню переставлено явно')
  assert.deepEqual(
    names(targetMenus.at(-1).params.commands),
    ['start', 'donate', 'help'],
    'после /deny меню возвращается к публичному набору',
  )
})

test('/grant and /revoke keep the full menu for an allowed reader; only /deny removes access and the menu', async () => {
  const h = makeHarness()
  await seedUser(h.store, READER.id, { first_name: READER.first_name, username: READER.username, allowed: 0 })

  await h.engine.handleUpdate(privateText(`/grant ${READER.id}`, ADMIN, ADMIN.id, 1212))
  let targetMenu = callsOf(h.telegram, 'setMyCommands')
    .filter(call => call.params.scope?.chat_id === READER.id).at(-1)
  assert.deepEqual(names(targetMenu.params.commands), names(MEMBER_PRIVATE_COMMANDS), 'автор видит полный набор')

  await h.engine.handleUpdate(privateText(`/revoke ${READER.id}`, ADMIN, ADMIN.id, 1213))
  targetMenu = callsOf(h.telegram, 'setMyCommands')
    .filter(call => call.params.scope?.chat_id === READER.id).at(-1)
  assert.deepEqual(names(targetMenu.params.commands), names(MEMBER_PRIVATE_COMMANDS), 'после /revoke доступ читателя сохранён')

  await h.engine.handleUpdate(privateText(`/deny ${READER.id}`, ADMIN, ADMIN.id, 1214))
  targetMenu = callsOf(h.telegram, 'setMyCommands')
    .filter(call => call.params.scope?.chat_id === READER.id).at(-1)
  assert.deepEqual(names(targetMenu.params.commands), ['start', 'donate', 'help'], 'после /deny остаётся публичное меню')
})

test('in group mode archive access opens the full menu even without the whitelist; losing both access paths resets it', async () => {
  const GROUP = '-100777'
  const h = makeHarness({ env: { GROUP_CHAT_ID: GROUP } })
  await seedUser(h.store, READER.id, { first_name: READER.first_name, username: READER.username, allowed: 1 })
  h.telegram.members.set(`${GROUP}:${READER.id}`, 'member')

  await h.engine.handleUpdate(privateText('/start', READER, READER.id, 1206))
  let menu = callsOf(h.telegram, 'setMyCommands').filter(call => call.params.scope?.chat_id === READER.id).at(-1)
  assert.deepEqual(names(menu.params.commands), names(MEMBER_PRIVATE_COMMANDS), 'участник группы видит полный набор')

  // /deny убирает белый список, но человек всё ещё в группе — доступ и полное меню сохраняются.
  await h.engine.handleUpdate(privateText(`/deny ${READER.id}`, ADMIN, ADMIN.id, 1207))
  menu = callsOf(h.telegram, 'setMyCommands').filter(call => call.params.scope?.chat_id === READER.id).at(-1)
  assert.deepEqual(
    names(menu.params.commands),
    names(MEMBER_PRIVATE_COMMANDS).filter(name => name !== 'games'),
    'после /deny доступ по группе остаётся, но команда игр скрывается — она только для белого списка',
  )
  assert.equal(callsOf(h.telegram, 'setMyCommands').filter(call => call.params.scope?.chat_id === READER.id).length, 2,
    'пока человек в группе, меню остаётся полным')

  // Вышел из группы — следующее действие возвращает только start, donate, help.
  h.telegram.members.set(`${GROUP}:${READER.id}`, 'left')
  await h.engine.handleUpdate(privateText('/start', READER, READER.id, 1208))
  const after = callsOf(h.telegram, 'setMyCommands')
    .filter(call => call.params.scope?.chat_id === READER.id).at(-1)
  assert.deepEqual(names(after.params.commands), ['start', 'donate', 'help'])
  assert.equal(callsOf(h.telegram, 'deleteMyCommands').length, 0)
})

test('/donate works for a person outside the whitelist and for the admin; both payment services are buttons', async () => {
  const h = makeHarness()

  for (const from of [OUTSIDER, ADMIN]) {
    const before = sentTexts(h.telegram, from.id).length
    await h.engine.handleUpdate(privateText('/donate', from, from.id, from.id === ADMIN.id ? 1210 : 1211))
    const sent = callsOf(h.telegram, 'sendMessage', from.id).at(-1)
    assert.ok(sent, 'ответ на /donate отправлен')
    assert.ok(sentTexts(h.telegram, from.id).length > before)
    assert.equal(sent.params.parse_mode, 'HTML')
    assert.match(sent.params.text, /Поддержать автора/)
    assert.match(sent.params.text, /Tribute/)
    assert.match(sent.params.text, /DonationAlerts/)
    assert.match(sent.params.text, /добровольные/)
    const buttons = sent.params.reply_markup.inline_keyboard.flat()
    assert.deepEqual(
      buttons.map(button => ({ name: button.text, url: button.url })),
      DONATE_LINKS.map(link => ({ name: `💛 ${link.name}`, url: link.url })),
    )
    assert.equal(callsOf(h.telegram, 'sendPhoto', from.id).length, 0, 'чужаку не показывается экран отказа вместо доната')
  }
})
