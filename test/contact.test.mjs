import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ADMIN_ID, callbackQuery, callsOf, makeHarness, person, privatePhoto, privateText,
  seedUser, sentPhotoCaptions, sentTexts,
} from './helpers.mjs'
import { contactImageBytes } from '../src/contact-image.mjs'

const ADMIN = person(ADMIN_ID, { first_name: 'Андрей', username: 'andrey' })
const OUTSIDER = person(4001, { first_name: 'Олег', username: 'oleg' })
const READER = person(2001, { first_name: 'Маша', username: 'masha' })
const AUTHOR = person(3001, { first_name: 'Петя', username: 'petya' })

function contactRows(h) {
  return h.sqlite.prepare('SELECT * FROM contact_messages ORDER BY id').all()
}

test('a stranger sees the contact picture with "Написать нам" and a button; plain messages without /contact are not stored', async () => {
  const h = makeHarness()
  await h.engine.handleUpdate(privateText('/start', OUTSIDER))

  const photos = callsOf(h.telegram, 'sendPhoto', OUTSIDER.id)
  assert.equal(photos.length, 1)
  assert.equal(photos[0].multipart, true)
  assert.equal(photos[0].params.photo, 'multipart:contact.jpg')
  const caption = photos[0].params.caption
  assert.match(caption, /Доступ к архиву пока не открыт/)
  assert.match(caption, /Написать нам/)
  assert.match(caption, /\/contact/)
  assert.match(caption, new RegExp(String(OUTSIDER.id)))
  assert.ok(caption.length <= 1024, 'подпись к фото должна помещаться в лимит Telegram')
  const button = photos[0].params.reply_markup.inline_keyboard[0][0]
  assert.equal(button.text, '✉️ Написать нам')
  assert.equal(button.callback_data, 'contact:start')
  assert.ok(contactImageBytes().length > 20_000, 'картинка реально вшита в бандл')
  assert.equal(contactRows(h).length, 0)

  await h.engine.handleUpdate(privateText('Просто сообщение без команды', OUTSIDER))
  assert.equal(contactRows(h).length, 0, 'без /contact или кнопки сообщение не пересылается')
  assert.match(sentPhotoCaptions(h.telegram, OUTSIDER.id).at(-1), /Написать нам/)
  assert.equal(callsOf(h.telegram, 'copyMessage').length, 0)
  assert.equal(h.ai.calls.classify.length + h.ai.calls.embed.length, 0)
})

test('the button starts contact mode; a stranger message reaches every whitelisted user in DM, not only the admin and not the group chat', async () => {
  const GROUP = '-100777'
  const h = makeHarness({ env: { GROUP_CHAT_ID: GROUP } })
  await seedUser(h.store, READER.id, { first_name: READER.first_name, username: READER.username, allowed: 1 })
  await seedUser(h.store, AUTHOR.id, { first_name: AUTHOR.first_name, username: AUTHOR.username, role: 'author' })

  await h.engine.handleUpdate(callbackQuery(OUTSIDER, 'contact:start', { id: 'cb-contact-start' }))
  assert.equal(callsOf(h.telegram, 'answerCallbackQuery').length, 1)
  const promptCall = callsOf(h.telegram, 'sendPhoto', OUTSIDER.id).at(-1)
  assert.match(promptCall.params.caption, /Написать нам/)
  assert.match(promptCall.params.caption, /белом списке бота/)
  assert.equal(promptCall.params.reply_markup.inline_keyboard[0][0].callback_data, 'contact:cancel')
  const session = await h.store.getContactSession(String(OUTSIDER.id))
  assert.ok(session && session.expires_at > h.clock.current.getTime())

  const message = 'Привет! Передайте, пожалуйста, что в 4-й лабе опечатка в варианте 2.'
  await h.engine.handleUpdate(privateText(message, OUTSIDER))

  const rows = contactRows(h)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].content, message)
  assert.equal(rows[0].delivered, 1)
  assert.equal(rows[0].username, 'oleg')

  for (const recipient of [ADMIN, READER, AUTHOR]) {
    const texts = sentTexts(h.telegram, recipient.id).join('\n')
    assert.match(texts, /Сообщение №1/)
    assert.match(texts, /Олег/)
    assert.match(texts, /@oleg/)
    assert.match(texts, new RegExp(String(OUTSIDER.id)))
    assert.ok(texts.includes(message), 'текст сообщения доходит без искажений')
    assert.match(texts, /\/inbox/)
  }
  assert.match(sentTexts(h.telegram, ADMIN.id).join('\n'), /\/reply 1/, 'отвечать чужаку может администратор')
  assert.doesNotMatch(sentTexts(h.telegram, READER.id).join('\n'), /\/reply/, 'свои читают входящие, но не отвечают чужакам')
  assert.doesNotMatch(sentTexts(h.telegram, AUTHOR.id).join('\n'), /\/reply/, 'автор без прав администратора тоже только читает')

  assert.equal(callsOf(h.telegram, 'sendMessage', GROUP).length, 0, 'в общий чат сообщение не дублируется')
  assert.equal(callsOf(h.telegram, 'copyMessage', GROUP).length, 0)
  assert.match(sentTexts(h.telegram, OUTSIDER.id).at(-1), /передано всем в белом списке/)
  assert.match(sentTexts(h.telegram, OUTSIDER.id).at(-1), /№1/)
  assert.equal(await h.store.getContactSession(String(OUTSIDER.id)), null)
  assert.equal(h.ai.calls.classify.length + h.ai.calls.embed.length, 0)
})

test('media is copied to every whitelist recipient; a whitelisted non-admin reads the inbox but cannot reply — only the admin replies', async () => {
  const h = makeHarness()
  await seedUser(h.store, READER.id, { first_name: READER.first_name, username: READER.username, allowed: 1 })
  await seedUser(h.store, AUTHOR.id, { first_name: AUTHOR.first_name, username: AUTHOR.username, role: 'author' })

  await h.engine.handleUpdate(privateText('/contact', OUTSIDER))
  const photoUpdate = privatePhoto(OUTSIDER, { fileId: 'outsider-photo', caption: 'Фото с опечаткой в лабе' })
  await h.engine.handleUpdate(photoUpdate)

  const copies = callsOf(h.telegram, 'copyMessage')
  assert.deepEqual(copies.map(call => String(call.params.chat_id)).sort(), [String(ADMIN.id), String(READER.id), String(AUTHOR.id)].sort())
  for (const call of copies) {
    assert.equal(String(call.params.from_chat_id), String(OUTSIDER.id))
    assert.equal(call.params.message_id, photoUpdate.message.message_id)
  }
  const header = sentTexts(h.telegram, READER.id).join('\n')
  assert.match(header, /Тип: фото/)
  const row = await h.store.getContactMessage(1)
  assert.equal(row.kind, 'photo')
  assert.equal(row.content, 'Фото с опечаткой в лабе')
  assert.equal(row.delivered, 1)

  await h.engine.handleUpdate(privateText('/inbox', READER))
  const inbox = sentTexts(h.telegram, READER.id).at(-1)
  assert.match(inbox, /Сообщения через «Написать нам»/)
  assert.match(inbox, /#1/)
  assert.match(inbox, /Олег/)
  assert.match(inbox, /фото/)
  assert.match(inbox, /Фото с опечаткой в лабе/)
  assert.match(inbox, /\/message <номер>/)
  assert.match(inbox, /Отвечает на входящие администратор/)
  assert.doesNotMatch(inbox, /\/reply/, 'читателю не предлагают отвечать')

  const copiesBefore = callsOf(h.telegram, 'copyMessage', READER.id).length
  await h.engine.handleUpdate(privateText('/message 1', READER))
  const messageText = sentTexts(h.telegram, READER.id).at(-1)
  assert.match(messageText, /#1 · фото/)
  assert.match(messageText, /Фото с опечаткой в лабе/)
  assert.match(messageText, /Ответить на сообщение может администратор/)
  assert.doesNotMatch(messageText, /\/reply 1/, 'читатель не может отвечать автору обращения')
  assert.equal(callsOf(h.telegram, 'copyMessage', READER.id).length, copiesBefore + 1, '/message повторно присылает медиа')

  // Читатель из белого списка пробует ответить: бот отказывает, чужак ничего не получает.
  await h.engine.handleUpdate(privateText('/reply 1 Спасибо, передадим в группу!', READER))
  assert.match(sentTexts(h.telegram, READER.id).at(-1), /Отвечать на входящие может только администратор/)
  assert.doesNotMatch(sentTexts(h.telegram, OUTSIDER.id).join('\n'), /Ответ на ваше сообщение #1/)
  assert.equal((await h.store.getContactMessage(1)).replied_at, null, 'ответ читателя не сохранился')
  await h.engine.handleUpdate(privateText('/message 1', ADMIN))
  assert.match(sentTexts(h.telegram, ADMIN.id).at(-1), /Ответить: \/reply 1/, 'администратору отвечать можно')

  await h.engine.handleUpdate(privateText('/reply 1 Спасибо, передадим в группу!', ADMIN))
  const replyText = sentTexts(h.telegram, OUTSIDER.id).at(-1)
  assert.match(replyText, /Ответ на ваше сообщение #1/)
  assert.match(replyText, /Спасибо, передадим в группу!/)
  assert.match(sentTexts(h.telegram, ADMIN.id).at(-1), /Ответ на сообщение #1 отправлен автору/)
  let replied = await h.store.getContactMessage(1)
  assert.equal(replied.reply_text, 'Спасибо, передадим в группу!')
  assert.ok(replied.replied_at > 0)

  // Теперь и читатель видит в /message, что ответ уже отправлен администратором.
  await h.engine.handleUpdate(privateText('/message 1', READER))
  assert.match(sentTexts(h.telegram, READER.id).at(-1), /Наш ответ: Спасибо, передадим в группу!/)
})

test('people outside the whitelist cannot read the inbox or reply; group membership alone does not grant the bot inbox', async () => {
  const h = makeHarness()
  await h.store.createContactMessage({
    userId: String(OUTSIDER.id),
    chatId: String(OUTSIDER.id),
    username: 'oleg',
    firstName: 'Олег',
    kind: 'text',
    content: 'Секретное сообщение для белого списка',
    userMessageId: 5,
    day: '2026-12-30',
    createdAt: h.clock.current.getTime(),
  })

  await h.engine.handleUpdate(privateText('/inbox', OUTSIDER))
  assert.match(sentPhotoCaptions(h.telegram, OUTSIDER.id).at(-1), /Доступ к архиву пока не открыт/)
  assert.doesNotMatch(sentTexts(h.telegram, OUTSIDER.id).join('\n'), /Секретное сообщение/)

  await h.engine.handleUpdate(privateText('/message 1', OUTSIDER))
  assert.doesNotMatch(sentTexts(h.telegram, OUTSIDER.id).join('\n'), /Секретное сообщение/)
  await h.engine.handleUpdate(privateText('/reply 1 Взлом', OUTSIDER))
  assert.doesNotMatch(sentTexts(h.telegram, OUTSIDER.id).join('\n'), /Ответ на ваше сообщение/)
  const row = await h.store.getContactMessage(1)
  assert.equal(row.replied_at, null)
  await h.engine.handleUpdate(privateText('/contact', OUTSIDER))
  assert.match(sentPhotoCaptions(h.telegram, OUTSIDER.id).at(-1), /Написать нам/)

  const GROUP = '-100777'
  const member = person(5001, { first_name: 'Кирилл', username: 'kirill' })
  const g = makeHarness({ env: { GROUP_CHAT_ID: GROUP } })
  g.telegram.members.set(`${GROUP}:${member.id}`, 'member')
  await g.engine.handleUpdate(privateText('/inbox', member))
  assert.match(sentTexts(g.telegram, member.id).at(-1), /только тем, кто в белом списке бота/)

  // А явно внесённый в белый список читатель входящие видит, даже если в группу не вступил.
  const whitelisted = await seedUser(g.store, 5002, { first_name: 'Маша', username: 'masha', allowed: 1 })
  await g.store.createContactMessage({
    userId: String(OUTSIDER.id), chatId: String(OUTSIDER.id), username: 'oleg', firstName: 'Олег',
    kind: 'text', content: 'Сообщение для белого списка', userMessageId: 6, day: '2026-12-30',
    createdAt: g.clock.current.getTime(),
  })
  await g.engine.handleUpdate(privateText('/inbox', whitelisted))
  assert.match(sentTexts(g.telegram, whitelisted.id).at(-1), /Сообщение для белого списка/)
})

test('contact messages are rate-limited per user per day, and the limit resets the next day', async () => {
  const h = makeHarness({ env: { CONTACT_DAILY_LIMIT: '2' } })
  await h.engine.handleUpdate(privateText('/contact Первое сообщение', OUTSIDER))
  await h.engine.handleUpdate(privateText('/contact Второе сообщение', OUTSIDER))
  assert.equal(contactRows(h).length, 2)

  await h.engine.handleUpdate(privateText('/contact Третье сообщение', OUTSIDER))
  assert.match(sentTexts(h.telegram, OUTSIDER.id).at(-1), /лимит сообщений нам исчерпан \(2\)/)
  assert.equal(contactRows(h).length, 2)

  h.clock.advance(24 * 60 * 60 * 1000)
  await h.engine.handleUpdate(privateText('/contact Сообщение на следующий день', OUTSIDER))
  assert.equal(contactRows(h).length, 3)
  assert.match(sentTexts(h.telegram, OUTSIDER.id).at(-1), /передано всем в белом списке/)
})

test('if no whitelist recipient got the notification, the message is kept for /inbox and the sender is told so honestly', async () => {
  const h = makeHarness()
  h.telegram.blockedChats.add(String(ADMIN.id))
  await h.engine.handleUpdate(privateText('/contact Важное сообщение, которое должно сохраниться', OUTSIDER))

  const row = await h.store.getContactMessage(1)
  assert.equal(row.delivered, 0)
  assert.match(sentTexts(h.telegram, OUTSIDER.id).at(-1), /сохранено/)
  assert.match(sentTexts(h.telegram, OUTSIDER.id).at(-1), /\/inbox/)

  h.telegram.blockedChats.delete(String(ADMIN.id))
  h.telegram.calls.length = 0
  await h.engine.handleUpdate(privateText('/inbox', ADMIN))
  assert.match(sentTexts(h.telegram, ADMIN.id).at(-1), /Важное сообщение/)
})

test('the cancel button ends contact mode; the next plain message is not forwarded', async () => {
  const h = makeHarness()
  await h.engine.handleUpdate(callbackQuery(OUTSIDER, 'contact:start'))
  await h.engine.handleUpdate(callbackQuery(OUTSIDER, 'contact:cancel', { id: 'cb-cancel' }))

  assert.match(sentTexts(h.telegram, OUTSIDER.id).at(-1), /отменил сообщение нам/)
  assert.equal(await h.store.getContactSession(String(OUTSIDER.id)), null)
  await h.engine.handleUpdate(privateText('Привет после отмены', OUTSIDER))
  assert.equal(contactRows(h).length, 0)
  assert.match(sentPhotoCaptions(h.telegram, OUTSIDER.id).at(-1), /Доступ к архиву пока не открыт/)
})

test('if Telegram rejects the picture, the contact info still arrives as text with the button', async () => {
  const h = makeHarness()
  h.telegram.failMethods.add('sendPhoto')
  await h.engine.handleUpdate(privateText('/start', OUTSIDER))

  const texts = sentTexts(h.telegram, OUTSIDER.id)
  assert.equal(texts.length, 1)
  assert.match(texts[0], /Написать нам/)
  const call = callsOf(h.telegram, 'sendMessage', OUTSIDER.id).at(-1)
  assert.equal(call.params.reply_markup.inline_keyboard[0][0].callback_data, 'contact:start')
})

test('«Написать нам» only works for outsiders: whitelisted readers and the admin cannot create contact messages or sessions', async () => {
  const h = makeHarness()
  await seedUser(h.store, READER.id, { first_name: READER.first_name, username: READER.username, allowed: 1 })

  // Текст после /contact не должен уйти администрации.
  await h.engine.handleUpdate(privateText('/contact Привет от Маши для своих', READER))
  assert.equal(contactRows(h).length, 0, 'сообщение своего не сохраняется как обращение')
  assert.doesNotMatch(sentTexts(h.telegram, ADMIN.id).join('\n'), /Привет от Маши для своих/)
  assert.match(sentTexts(h.telegram, READER.id).at(-1), /только для тех, кто вне белого списка/)

  // /contact без текста не включает режим ожидания.
  await h.engine.handleUpdate(privateText('/contact', READER))
  assert.equal(await h.store.getContactSession(String(READER.id)), null)
  assert.match(sentTexts(h.telegram, READER.id).at(-1), /только для тех, кто вне белого списка/)

  // Старая кнопка «Написать нам» у своего тоже не открывает режим.
  await h.engine.handleUpdate(callbackQuery(READER, 'contact:start', { id: 'cb-reader-contact', messageId: 5 }))
  assert.equal(await h.store.getContactSession(String(READER.id)), null)
  assert.match(sentTexts(h.telegram, READER.id).at(-1), /только для тех, кто вне белого списка/)

  // Даже если сессия осталась с прежних версий, после получения доступа она не срабатывает.
  await h.store.setContactSession(String(READER.id), h.clock.current.getTime() + 60_000)
  await h.engine.handleUpdate(privateText('Привет, я уже свой', READER))
  assert.equal(await h.store.getContactSession(String(READER.id)), null, 'устаревшая сессия снята')
  assert.equal(contactRows(h).length, 0, 'текст своего не ушёл как обращение')

  // Администратору сервис тоже не нужен — он сам отвечает на входящие.
  await h.engine.handleUpdate(privateText('/contact Своё сообщение', ADMIN))
  assert.equal(contactRows(h).length, 0)
  assert.match(sentTexts(h.telegram, ADMIN.id).at(-1), /только для тех, кто вне белого списка/)
})

test('in group mode «Написать нам» is gated by the whitelist, not by group access; an allowed member outside the group stays in the whitelist', async () => {
  const GROUP = '-100777'
  const h = makeHarness({ env: { GROUP_CHAT_ID: GROUP } })
  await seedUser(h.store, READER.id, { first_name: READER.first_name, username: READER.username, allowed: 1 })
  h.telegram.members.set(`${GROUP}:${READER.id}`, 'left')

  // Явно допущенный читатель вне группы: доступа к архиву сейчас нет, но он в белом списке.
  await h.engine.handleUpdate(privateText('/contact Привет от Маши', READER))
  assert.equal(contactRows(h).length, 0, 'свой из белого списка не создаёт обращение')
  assert.match(sentTexts(h.telegram, READER.id).at(-1), /только для тех, кто вне белого списка/)
  await h.engine.handleUpdate(privateText('/contact', READER))
  assert.equal(await h.store.getContactSession(String(READER.id)), null)
  await h.engine.handleUpdate(callbackQuery(READER, 'contact:start', { id: 'cb-left-contact', messageId: 5 }))
  assert.equal(await h.store.getContactSession(String(READER.id)), null, 'старая кнопка не включает режим')
  assert.match(sentTexts(h.telegram, READER.id).at(-1), /только для тех, кто вне белого списка/)

  await h.store.setContactSession(String(READER.id), h.clock.current.getTime() + 60_000)
  await h.engine.handleUpdate(privateText('Привет, я в белом списке', READER))
  assert.equal(await h.store.getContactSession(String(READER.id)), null, 'устаревшая сессия снята')
  assert.equal(contactRows(h).length, 0)

  // Читать входящие явно допущенный человек может, даже не состоя в группе; отвечать — нет.
  await h.store.createContactMessage({
    userId: String(OUTSIDER.id), chatId: String(OUTSIDER.id), username: 'oleg', firstName: 'Олег',
    kind: 'text', content: 'Сообщение для Маши', userMessageId: 9, day: '2026-12-30',
    createdAt: h.clock.current.getTime(),
  })
  await h.engine.handleUpdate(privateText('/inbox', READER))
  assert.match(sentTexts(h.telegram, READER.id).at(-1), /Сообщение для Маши/)
  assert.doesNotMatch(sentTexts(h.telegram, READER.id).at(-1), /\/reply/)

  // А участник группы, которого нет в белом списке, — «чужак» для связи с нами: писать нам может.
  const MEMBER = person(5001, { first_name: 'Кирилл', username: 'kirill' })
  h.telegram.members.set(`${GROUP}:${MEMBER.id}`, 'member')
  await h.engine.handleUpdate(privateText('/contact', MEMBER))
  const prompt = callsOf(h.telegram, 'sendPhoto', MEMBER.id).at(-1)
  assert.match(prompt.params.caption, /Написать нам/)
  assert.doesNotMatch(prompt.params.caption, /Доступа к архиву пока нет/, 'доступ к архиву у него есть, но в белом списке его нет')
  assert.ok(await h.store.getContactSession(String(MEMBER.id)), 'режим ожидания включён')
  await h.engine.handleUpdate(privateText('Сообщение от участника группы', MEMBER))
  const rows = contactRows(h)
  assert.equal(rows.length, 2)
  assert.equal(rows[1].content, 'Сообщение от участника группы')
  assert.equal(rows[1].delivered, 1)
  assert.match(sentTexts(h.telegram, ADMIN.id).join('\n'), /Сообщение от участника группы/)
})
