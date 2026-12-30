import test from 'node:test'
import assert from 'node:assert/strict'

import {
  ADMIN_ID, callbackQuery, callsOf, groupText, makeHarness, person, privateText, sentTexts,
} from './helpers.mjs'

const ADMIN = person(ADMIN_ID, { first_name: 'Андрей', username: 'andrey' })
const OUTSIDER = person(4001, { first_name: 'Олег', username: 'oleg' })

function trackedIds(h, chatId) {
  return h.sqlite.prepare('SELECT message_id FROM private_chat_messages WHERE chat_id = ? ORDER BY rowid')
    .all(String(chatId)).map(row => row.message_id)
}

function deletedIds(h, chatId) {
  return callsOf(h.telegram, 'deleteMessage', chatId).map(call => call.params.message_id)
}

test('the private chat keeps the last 10 messages: five user/bot pairs are kept, older ones are trimmed only on overflow', async () => {
  const h = makeHarness()

  for (let index = 1; index <= 5; index++) {
    await h.engine.handleUpdate(privateText('/start', ADMIN, ADMIN.id, 500 + index))
  }
  // 5 команд пользователя + 5 приветствий бота = ровно 10 сообщений, ничего не удаляем.
  assert.deepEqual(trackedIds(h, ADMIN_ID), [501, 1, 502, 2, 503, 3, 504, 4, 505, 5])
  assert.deepEqual(deletedIds(h, ADMIN_ID), [], 'пока окно не превышено, старые сообщения остаются')

  // Шестая пара даёт 12 сообщений — удаляем только два самых старых (команду и ответ).
  await h.engine.handleUpdate(privateText('/start', ADMIN, ADMIN.id, 506))
  assert.deepEqual(deletedIds(h, ADMIN_ID), [501, 1], 'удалена только самая старая пара')
  assert.deepEqual(trackedIds(h, ADMIN_ID), [502, 2, 503, 3, 504, 4, 505, 5, 506, 6])
  assert.equal(trackedIds(h, ADMIN_ID).length, 10)

  // Следующая пара сдвигает окно ещё на два сообщения; команды больше не удаляются сразу.
  await h.engine.handleUpdate(privateText('/start', ADMIN, ADMIN.id, 507))
  assert.deepEqual(deletedIds(h, ADMIN_ID), [501, 1, 502, 2])
  assert.deepEqual(trackedIds(h, ADMIN_ID), [503, 3, 504, 4, 505, 5, 506, 6, 507, 7])
})

test('multi-part bot replies and ordinary user messages count toward the same window', async () => {
  const h = makeHarness()
  h.ai.router = () => 'chat'

  await h.engine.handleUpdate(privateText('/start', ADMIN, ADMIN.id, 601))
  // /help администратора длиннее одного сообщения и уходит двумя частями.
  await h.engine.handleUpdate(privateText('/help', ADMIN, ADMIN.id, 602))
  // Обычное содержательное сообщение и ответ ИИ.
  await h.engine.handleUpdate(privateText('Спасибо, всё понятно', ADMIN, ADMIN.id, 603))

  // 3 входящих + 4 исходящих (приветствие, две части справки, ответ ИИ) = 7 сообщений.
  assert.deepEqual(trackedIds(h, ADMIN_ID), [601, 1, 602, 2, 3, 603, 4])
  assert.deepEqual(deletedIds(h, ADMIN_ID), [], 'семь сообщений помещаются в окно')
  assert.equal(
    h.sqlite.prepare('SELECT COUNT(*) AS count FROM ai_chat_messages WHERE chat_id = ? AND role = ?').get(ADMIN_ID, 'user').count,
    1,
    'содержательное сообщение осталось в памяти диалога',
  )
})

test('a redelivered update does not move its message to the end of the window', async () => {
  const h = makeHarness()

  await h.engine.handleUpdate(privateText('/start', ADMIN, ADMIN.id, 501))
  await h.engine.handleUpdate(privateText('/start', ADMIN, ADMIN.id, 502))
  assert.deepEqual(trackedIds(h, ADMIN_ID), [501, 1, 502, 2])

  // Telegram повторил то же входящее сообщение 502; бот ответил новым сообщением 3.
  await h.engine.handleUpdate(privateText('/start', ADMIN, ADMIN.id, 502))
  assert.deepEqual(
    trackedIds(h, ADMIN_ID),
    [501, 1, 502, 2, 3],
    'повторная запись 502 остаётся на своём месте, а не переезжает в конец',
  )
})

test('contact screens are kept until the 10-message window overflows instead of replacing each other immediately', async () => {
  const h = makeHarness()

  await h.engine.handleUpdate(privateText('привет', OUTSIDER, OUTSIDER.id, 701))
  assert.deepEqual(trackedIds(h, OUTSIDER.id), [701, 1])

  await h.engine.handleUpdate(callbackQuery(OUTSIDER, 'contact:start', { id: 'cb-start', messageId: 1 }))
  assert.deepEqual(trackedIds(h, OUTSIDER.id), [701, 1, 2])
  assert.deepEqual(deletedIds(h, OUTSIDER.id), [], 'картинка и запрос остаются в переписке')

  await h.engine.handleUpdate(callbackQuery(OUTSIDER, 'contact:cancel', { id: 'cb-cancel', messageId: 2 }))
  assert.deepEqual(trackedIds(h, OUTSIDER.id), [701, 1, 2, 3])
  assert.deepEqual(deletedIds(h, OUTSIDER.id), [], 'подтверждение тоже остаётся, пока окно не переполнено')

  await h.engine.handleUpdate(privateText('/contact', OUTSIDER, OUTSIDER.id, 702))
  assert.deepEqual(trackedIds(h, OUTSIDER.id), [701, 1, 2, 3, 702, 4])
  assert.deepEqual(deletedIds(h, OUTSIDER.id), [], 'команда /contact больше не удаляется сразу')
})

test('temporary delete failures keep tracking records and are retried on the next action', async () => {
  const h = makeHarness()
  for (let index = 1; index <= 5; index++) {
    await h.engine.handleUpdate(privateText('/start', ADMIN, ADMIN.id, 800 + index))
  }
  assert.equal(trackedIds(h, ADMIN_ID).length, 10)

  h.telegram.failMethods.add('deleteMessage')
  await h.engine.handleUpdate(privateText('/start', ADMIN, ADMIN.id, 806))
  assert.equal(trackedIds(h, ADMIN_ID).length, 12, 'неудалённые записи остаются в учёте')
  assert.deepEqual(deletedIds(h, ADMIN_ID), [801, 1], 'попытка удалить две старые записи была, но Telegram её отклонил')
  const before = deletedIds(h, ADMIN_ID).length

  h.telegram.failMethods.delete('deleteMessage')
  await h.engine.handleUpdate(privateText('/start', ADMIN, ADMIN.id, 807))
  assert.equal(trackedIds(h, ADMIN_ID).length, 10, 'после успешной попытки осталось ровно 10 сообщений')
  assert.deepEqual(
    deletedIds(h, ADMIN_ID).slice(before),
    [801, 1, 802, 2],
    'накопленные старые сообщения удалены повторной попыткой',
  )
  assert.deepEqual(trackedIds(h, ADMIN_ID), [803, 3, 804, 4, 805, 5, 806, 6, 807, 7])
})

test('group chats are never tracked or trimmed as private chats', async () => {
  const h = makeHarness()
  const groupId = -100777

  await h.engine.handleUpdate(groupText(groupId, ADMIN, '/help'))
  assert.ok(sentTexts(h.telegram, groupId).length >= 1, 'бот ответил в группе')
  assert.equal(h.sqlite.prepare('SELECT COUNT(*) AS count FROM private_chat_messages').get().count, 0)
  assert.equal(callsOf(h.telegram, 'deleteMessage').length, 0, 'в группе бот ничего не удаляет')
})
