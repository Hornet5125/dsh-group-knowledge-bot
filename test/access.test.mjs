import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ADMIN_ID, groupText, makeHarness, person, privateText, seedUser, sentPhotoCaptions, sentTexts,
} from './helpers.mjs'

const ADMIN = person(ADMIN_ID, { first_name: 'Андрей', username: 'andrey' })
const READER = person(2001, { first_name: 'Маша', username: 'masha' })
const AUTHOR = person(3001, { first_name: 'Петя', username: 'petya' })

test('/start explains the bot to the admin and does not spend AI quota', async () => {
  const h = makeHarness()
  await h.engine.handleUpdate(privateText('/start', ADMIN))
  const texts = sentTexts(h.telegram)
  assert.equal(texts.length, 1)
  assert.match(texts[0], /Архив группы/)
  assert.match(texts[0], /\/recent/)
  assert.match(texts[0], /Ты автор/)
  assert.match(texts[0], /Ты администратор/)
  assert.equal(h.ai.calls.classify.length + h.ai.calls.embed.length, 0)
  const users = h.sqlite.prepare('SELECT COUNT(*) AS count FROM users').get()
  assert.equal(Number(users.count), 1)
})

test('whitelist mode: a stranger is denied even after /start, admin can open access with /allow', async () => {
  const h = makeHarness()
  await seedUser(h.store, READER.id, { first_name: READER.first_name, username: READER.username })

  await h.engine.handleUpdate(privateText('/start', READER))
  assert.match(sentPhotoCaptions(h.telegram, READER.id).at(-1), /Доступ к архиву пока не открыт/)
  assert.match(sentPhotoCaptions(h.telegram, READER.id).at(-1), new RegExp(String(READER.id)))

  await h.engine.handleUpdate(privateText('/allow @masha', ADMIN))
  assert.match(sentTexts(h.telegram, ADMIN.id).at(-1), /доступ к архиву для @masha открыт/)
  assert.equal(Number((await h.store.getUser(String(READER.id))).allowed), 1)

  await h.engine.handleUpdate(privateText('/start', READER))
  assert.match(sentTexts(h.telegram, READER.id).at(-1), /Архив группы/)
  assert.doesNotMatch(sentTexts(h.telegram, READER.id).at(-1), /Ты автор/)
  await h.engine.handleUpdate(privateText('/help', READER))
  assert.match(sentTexts(h.telegram, READER.id).at(-1), /Добавлять материалы могут только авторы/)
})

test('a reader cannot add materials, but an author granted by admin can; /revoke removes only the author role', async () => {
  const h = makeHarness({ env: { PER_USER_DAILY_LIMIT: '40' } })
  await seedUser(h.store, READER.id, { first_name: READER.first_name, username: READER.username, allowed: 1 })
  await seedUser(h.store, AUTHOR.id, { first_name: AUTHOR.first_name, username: AUTHOR.username, allowed: 1 })

  await h.engine.handleUpdate(privateText('/add Заметка читателя', READER))
  assert.match(sentTexts(h.telegram, READER.id).at(-1), /только авторы/)
  assert.equal(Number(h.sqlite.prepare('SELECT COUNT(*) AS count FROM materials').get().count), 0)

  await h.engine.handleUpdate(privateText('/grant @petya', ADMIN))
  assert.match(sentTexts(h.telegram, ADMIN.id).at(-1), /теперь автор/)
  assert.equal((await h.store.getUser(String(AUTHOR.id))).role, 'author')
  assert.equal(Number((await h.store.getUser(String(AUTHOR.id))).allowed), 1)

  await h.engine.handleUpdate(privateText('/add Конспект по матану: пределы и производные', AUTHOR))
  assert.match(sentTexts(h.telegram, AUTHOR.id).at(-1), /Сохранил|#1/)
  assert.equal(Number(h.sqlite.prepare('SELECT COUNT(*) AS count FROM materials').get().count), 1)

  await h.engine.handleUpdate(privateText('/revoke @petya', ADMIN))
  assert.match(sentTexts(h.telegram, ADMIN.id).at(-1), /больше не автор/)
  const after = await h.store.getUser(String(AUTHOR.id))
  assert.equal(after.role, 'reader')
  assert.equal(Number(after.allowed), 1, 'читательский доступ сохраняется')

  await h.engine.handleUpdate(privateText('/add Вторая заметка', AUTHOR))
  assert.match(sentTexts(h.telegram, AUTHOR.id).at(-1), /только авторы/)
})

test('admin commands reject non-admins and unknown @username clearly', async () => {
  const h = makeHarness()
  await seedUser(h.store, READER.id, { first_name: READER.first_name, username: READER.username, allowed: 1 })

  for (const command of ['/grant @masha', '/allow @masha', '/delete 1', '/users']) {
    await h.engine.handleUpdate(privateText(command, READER))
    assert.match(sentTexts(h.telegram, READER.id).at(-1), /только для администратора/)
  }

  await h.engine.handleUpdate(privateText('/grant @nobody', ADMIN))
  assert.match(sentTexts(h.telegram, ADMIN.id).at(-1), /Не нашёл пользователя @nobody/)
  assert.match(sentTexts(h.telegram, ADMIN.id).at(-1), /\/start/)

  await h.engine.handleUpdate(privateText('/grant', ADMIN))
  assert.match(sentTexts(h.telegram, ADMIN.id).at(-1), /\/grant 123456789/)
  await h.engine.handleUpdate(privateText('/revoke ' + ADMIN_ID, ADMIN))
  assert.match(sentTexts(h.telegram, ADMIN.id).at(-1), /владелец и администратор/)
})

test('admin /deny closes whitelist access and removes the author role; /users shows roles and access', async () => {
  const h = makeHarness()
  await seedUser(h.store, AUTHOR.id, { first_name: AUTHOR.first_name, username: AUTHOR.username, role: 'author' })
  await h.engine.handleUpdate(privateText('/users', ADMIN))
  const listing = sentTexts(h.telegram, ADMIN.id).at(-1)
  assert.match(listing, /@petya/)
  assert.match(listing, /автор/)
  assert.match(listing, /доступ: есть/)

  await h.engine.handleUpdate(privateText(`/deny ${AUTHOR.id}`, ADMIN))
  assert.match(sentTexts(h.telegram, ADMIN.id).at(-1), /доступ к архиву для @petya закрыт/)
  const after = await h.store.getUser(String(AUTHOR.id))
  assert.equal(after.role, 'reader')
  assert.equal(Number(after.allowed), 0)

  await h.engine.handleUpdate(privateText('/start', AUTHOR))
  assert.match(sentPhotoCaptions(h.telegram, AUTHOR.id).at(-1), /Доступ к архиву пока не открыт/)
})

test('group mode: private access is checked through getChatMember; authors and admin keep access', async () => {
  const GROUP = '-100777'
  const h = makeHarness({ env: { GROUP_CHAT_ID: GROUP } })
  h.telegram.members.set(`${GROUP}:${READER.id}`, 'member')
  h.telegram.members.set(`${GROUP}:3002`, 'left')
  await seedUser(h.store, AUTHOR.id, { first_name: AUTHOR.first_name, username: AUTHOR.username, role: 'author' })

  await h.engine.handleUpdate(privateText('/start', READER))
  assert.match(sentTexts(h.telegram, READER.id).at(-1), /Архив группы/)
  const check = h.telegram.calls.find(call => call.method === 'getChatMember' && Number(call.params.user_id) === READER.id)
  assert.equal(String(check.params.chat_id), GROUP)

  const outsider = person(3002, { first_name: 'Олег', username: 'oleg' })
  await h.engine.handleUpdate(privateText('/start', outsider))
  assert.match(sentPhotoCaptions(h.telegram, outsider.id).at(-1), /только участникам нашей учебной группы/)

  // Автор из белого списка не обязан быть в группе, чтобы пользоваться личкой.
  await h.engine.handleUpdate(privateText('/start', AUTHOR))
  assert.match(sentTexts(h.telegram, AUTHOR.id).at(-1), /Архив группы/)
  assert.match(sentTexts(h.telegram, AUTHOR.id).at(-1), /Ты автор/)

  // Если Telegram не дал проверить членство, явный белый список всё равно спасает доступ.
  h.telegram.members.set(`${GROUP}:${READER.id}`, 'ERROR')
  await seedUser(h.store, READER.id, { first_name: READER.first_name, username: READER.username, allowed: 1 })
  await h.engine.handleUpdate(privateText('/start', READER))
  assert.match(sentTexts(h.telegram, READER.id).at(-1), /Архив группы/)
})

test('group chat only gets answers to commands in the configured group and stays silent otherwise', async () => {
  const GROUP = '-100777'
  const h = makeHarness({ env: { GROUP_CHAT_ID: GROUP } })
  const member = person(READER.id, { first_name: 'Маша', username: 'masha' })

  const before = h.telegram.calls.length
  await h.engine.handleUpdate(groupText(GROUP, member, 'просто болтаем в чате'))
  await h.engine.handleUpdate(groupText(GROUP, member, 'бот, привет'))
  await h.engine.handleUpdate(groupText('-100888', member, '/help'))
  await h.engine.handleUpdate(groupText(GROUP, member, '/grant @masha'))
  await h.engine.handleUpdate(groupText(GROUP, member, '/pull@otherbot лаба'))
  assert.equal(h.telegram.calls.length, before, 'обычные сообщения, чужая группа и чужие команды игнорируются')

  await h.engine.handleUpdate(groupText(GROUP, member, '/help'))
  const help = sentTexts(h.telegram, GROUP).at(-1)
  assert.match(help, /\/pull/)
  assert.match(help, /\/recent/)
  assert.doesNotMatch(help, /\/grant/)

  await h.engine.handleUpdate(groupText(GROUP, member, '/pull'))
  assert.match(sentTexts(h.telegram, GROUP).at(-1), /Напиши запрос после команды/)
})

test('without GROUP_CHAT_ID the group mode is disabled: no archive data in groups, only a setup hint', async () => {
  const h = makeHarness()
  const member = person(READER.id, { first_name: 'Маша', username: 'masha' })

  await h.engine.handleUpdate(groupText('-100555', member, 'обычное сообщение'))
  assert.equal(h.telegram.calls.length, 0)

  await h.engine.handleUpdate(groupText('-100555', member, '/recent'))
  assert.match(sentTexts(h.telegram, '-100555').at(-1), /GROUP_CHAT_ID/)

  await h.engine.handleUpdate(groupText('-100555', member, '/pull лаба'))
  assert.match(sentTexts(h.telegram, '-100555').at(-1), /GROUP_CHAT_ID/)

  await h.engine.handleUpdate(groupText('-100555', member, '/help'))
  assert.match(sentTexts(h.telegram, '-100555').at(-1), /\/pull/)
})
