import test from 'node:test'
import assert from 'node:assert/strict'

import {
  ADMIN_ID, callbackQuery, callsOf, groupText, makeHarness, person, privateText, sentTexts,
} from './helpers.mjs'

const ADMIN = person(ADMIN_ID, { first_name: 'Андрей', username: 'andrey' })
const OUTSIDER = person(4001, { first_name: 'Олег', username: 'oleg' })

function trackedIds(h, chatId) {
  return h.sqlite.prepare('SELECT message_id FROM private_bot_messages WHERE chat_id = ? ORDER BY message_id')
    .all(String(chatId)).map(row => row.message_id)
}

function deletedIds(h, chatId) {
  return callsOf(h.telegram, 'deleteMessage', chatId).map(call => call.params.message_id)
}

test('repeated /start replaces the previous greeting and removes the user commands', async () => {
  const h = makeHarness()

  await h.engine.handleUpdate(privateText('/start', ADMIN, ADMIN.id, 501))
  assert.equal(sentTexts(h.telegram, ADMIN_ID).length, 1)
  assert.deepEqual(trackedIds(h, ADMIN_ID), [1], 'приветствие взято на учёт')
  assert.deepEqual(deletedIds(h, ADMIN_ID), [501], 'служебная команда пользователя удалена')

  await h.engine.handleUpdate(privateText('/start', ADMIN, ADMIN.id, 502))
  assert.equal(sentTexts(h.telegram, ADMIN_ID).length, 2, 'новое приветствие отправлено')
  assert.deepEqual(trackedIds(h, ADMIN_ID), [2], 'в учёте только актуальное сообщение')
  assert.deepEqual(
    deletedIds(h, ADMIN_ID),
    [501, 1, 502],
    'перед новым приветствием удалено старое, затем убрана новая команда',
  )
})

test('a new action deletes previous bot replies (even multi-part) but keeps user content messages', async () => {
  const h = makeHarness()
  h.ai.router = () => 'chat'

  await h.engine.handleUpdate(privateText('/start', ADMIN, ADMIN.id, 601))
  assert.deepEqual(trackedIds(h, ADMIN_ID), [1])

  // /help администратора длиннее лимита одного сообщения и уходит двумя частями.
  await h.engine.handleUpdate(privateText('/help', ADMIN, ADMIN.id, 602))
  const helpParts = trackedIds(h, ADMIN_ID)
  assert.equal(helpParts.length, 2, 'обе части справки взяты на учёт')
  assert.deepEqual(deletedIds(h, ADMIN_ID), [601, 1, 602], 'приветствие удалено, команда /help тоже')

  // Обычное содержательное сообщение пользователя: старые ответы бота убираются, само сообщение — нет.
  await h.engine.handleUpdate(privateText('Спасибо, всё понятно', ADMIN, ADMIN.id, 603))
  const afterChat = trackedIds(h, ADMIN_ID)
  assert.equal(afterChat.length, 1, 'остался только новый ответ бота')
  const deleted = deletedIds(h, ADMIN_ID)
  for (const part of helpParts) assert.ok(deleted.includes(part), `часть справки ${part} удалена`)
  assert.ok(!deleted.includes(603), 'сообщение пользователя с благодарностью не удаляется')
  assert.equal(
    h.sqlite.prepare('SELECT COUNT(*) AS count FROM ai_chat_messages WHERE chat_id = ? AND role = ?').get(ADMIN_ID, 'user').count,
    1,
    'содержательное сообщение осталось в памяти диалога',
  )
})

test('contact buttons replace the previous screen instead of stacking menus', async () => {
  const h = makeHarness()

  // Человек вне белого списка пишет боту: получает картинку с кнопкой «Написать нам».
  await h.engine.handleUpdate(privateText('привет', OUTSIDER, OUTSIDER.id, 701))
  assert.deepEqual(trackedIds(h, OUTSIDER.id), [1])
  assert.deepEqual(deletedIds(h, OUTSIDER.id), [], 'сообщение пользователя не удаляется')

  // Нажал «Написать нам»: прошлая картинка с кнопкой исчезает, появляется запрос сообщения с «Отменой».
  await h.engine.handleUpdate(callbackQuery(OUTSIDER, 'contact:start', { id: 'cb-start', messageId: 1 }))
  assert.deepEqual(trackedIds(h, OUTSIDER.id), [2])
  assert.deepEqual(deletedIds(h, OUTSIDER.id), [1], 'меню с кнопкой заменено новым экраном')

  // Нажал «Отмена»: запрос исчезает, остаётся короткое подтверждение.
  await h.engine.handleUpdate(callbackQuery(OUTSIDER, 'contact:cancel', { id: 'cb-cancel', messageId: 2 }))
  assert.deepEqual(trackedIds(h, OUTSIDER.id), [3])
  assert.deepEqual(deletedIds(h, OUTSIDER.id), [1, 2])

  // Новая команда /contact убирает прошлое подтверждение и саму команду.
  await h.engine.handleUpdate(privateText('/contact', OUTSIDER, OUTSIDER.id, 702))
  assert.deepEqual(trackedIds(h, OUTSIDER.id), [4])
  assert.deepEqual(deletedIds(h, OUTSIDER.id), [1, 2, 3, 702])
})

test('temporary delete failures keep tracking records and are retried on the next action', async () => {
  const h = makeHarness()

  await h.engine.handleUpdate(privateText('/start', ADMIN, ADMIN.id, 801))
  assert.deepEqual(trackedIds(h, ADMIN_ID), [1])

  h.telegram.failMethods.add('deleteMessage')
  await h.engine.handleUpdate(privateText('/cancel', ADMIN, ADMIN.id, 802))
  assert.deepEqual(trackedIds(h, ADMIN_ID), [1, 2], 'неудалённые записи остаются в учёте')

  h.telegram.failMethods.delete('deleteMessage')
  const before = deletedIds(h, ADMIN_ID).length
  await h.engine.handleUpdate(privateText('/cancel', ADMIN, ADMIN.id, 803))
  assert.deepEqual(trackedIds(h, ADMIN_ID), [3], 'после успешной попытки остался только новый ответ')
  assert.deepEqual(deletedIds(h, ADMIN_ID).slice(before), [1, 2, 803], 'накопленные сообщения удалены повторной попыткой')
})

test('group chats are never tracked or cleaned as private chats', async () => {
  const h = makeHarness()
  const groupId = -100777

  await h.engine.handleUpdate(groupText(groupId, ADMIN, '/help'))
  assert.ok(sentTexts(h.telegram, groupId).length >= 1, 'бот ответил в группе')
  assert.equal(h.sqlite.prepare('SELECT COUNT(*) AS count FROM private_bot_messages').get().count, 0)
  assert.equal(callsOf(h.telegram, 'deleteMessage').length, 0, 'в группе бот ничего не удаляет')
})
