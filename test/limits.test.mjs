import test from 'node:test'
import assert from 'node:assert/strict'
import { buildSearchText } from '../src/ai.mjs'
import { ADMIN_ID, makeHarness, person, privateText, seedUser, sentTexts } from './helpers.mjs'

const ADMIN = person(ADMIN_ID, { first_name: 'Андрей', username: 'andrey' })

async function seedDiffusionNote(h) {
  const created = Date.parse('2026-12-30T09:00:00Z')
  const title = 'Лекция по физике: диффузия'
  const summary = 'Что такое диффузия и формула Фика.'
  const content = 'Диффузия — перенос вещества из области большей концентрации в область меньшей. Формула Фика.'
  const categoryPath = '3 семестр / Физика / Лекции / Конспект'
  const tags = ['физика', 'диффузия']
  await h.store.createMaterial({
    title, summary, description: '', content, kind: 'note', url: '', category_id: null, category_path: categoryPath,
    tags, author_id: ADMIN_ID, author_name: 'Андрей',
    search_text: buildSearchText({ title, summary, description: '', content, url: '', tags, categoryPath }),
    ai_status: 'ok', vector_status: 'indexed', created_at: created, updated_at: created,
  }, created)
  if (h.vector) h.vector.items.set('m1', { id: 'm1', values: [0.1], metadata: { material_id: '1' } })
}

test('engine per-user limit: the second AI search uses keyword fallback and does not call the embedding model', async () => {
  const h = makeHarness({ env: { PER_USER_DAILY_LIMIT: '1', GLOBAL_DAILY_LIMIT: '10' } })
  await seedDiffusionNote(h)
  h.vector.queryHandler = () => [{ id: 'm1', score: 0.72 }]

  await h.engine.handleUpdate(privateText('что было про диффузию', ADMIN))
  assert.equal(h.ai.calls.embed.length, 1)
  assert.equal(h.vector.queries.length, 1)
  assert.match(sentTexts(h.telegram, ADMIN_ID)[0], /^Коротко: Что такое диффузия/)

  await h.engine.handleUpdate(privateText('что было про диффузию', ADMIN))
  assert.equal(h.ai.calls.embed.length, 1, 'второй запрос не тратит ИИ-лимит')
  assert.equal(h.vector.queries.length, 1)
  const second = sentTexts(h.telegram, ADMIN_ID)
  assert.match(second.at(-1), /Формула Фика/, 'ответ по-прежнему найден по словам')
  assert.equal(Number(h.sqlite.prepare('SELECT count FROM usage WHERE chat_id = ?').get(ADMIN_ID).count), 1)
  assert.equal(Number(h.sqlite.prepare('SELECT count FROM global_usage').get().count), 1)
})

test('engine global limit: another user falls back to keywords and the denied user-operation is rolled back', async () => {
  const h = makeHarness({ env: { PER_USER_DAILY_LIMIT: '10', GLOBAL_DAILY_LIMIT: '1' } })
  await seedDiffusionNote(h)
  const reader = await seedUser(h.store, 2001, { first_name: 'Маша', username: 'masha', allowed: 1 })
  h.vector.queryHandler = () => [{ id: 'm1', score: 0.72 }]

  await h.engine.handleUpdate(privateText('что было про диффузию', ADMIN))
  assert.equal(h.ai.calls.embed.length, 1)
  await h.engine.handleUpdate(privateText('что было про диффузию', reader))
  assert.equal(h.ai.calls.embed.length, 1, 'общий лимит исчерпан — второй пользователь ищет по словам')
  assert.match(sentTexts(h.telegram, reader.id)[0], /^Коротко: Что такое диффузия/)
  assert.match(sentTexts(h.telegram, reader.id).at(-1), /Формула Фика/)
  assert.equal(Number(h.sqlite.prepare('SELECT count FROM global_usage').get().count), 1)
  const readerRow = h.sqlite.prepare('SELECT count FROM usage WHERE chat_id = ?').get(String(reader.id))
  assert.equal(Number(readerRow?.count || 0), 0)
})

test('default limits: 30 AI operations per user and no global cap; /help says so', async () => {
  const h = makeHarness()
  assert.equal(h.config.limits.perUserPerDay, 30)
  assert.equal(h.config.limits.globalPerDay, 0)
  await h.engine.handleUpdate(privateText('/help', ADMIN))
  const help = sentTexts(h.telegram, ADMIN_ID).at(-1)
  assert.match(help, /до 30 на человека/)
  assert.match(help, /общего лимита нет/)
})

test('global limit 0 means unlimited: several users spend AI quota without a shared cap', async () => {
  const h = makeHarness({ env: { PER_USER_DAILY_LIMIT: '10', GLOBAL_DAILY_LIMIT: '0' } })
  await seedDiffusionNote(h)
  const reader = await seedUser(h.store, 2001, { first_name: 'Маша', username: 'masha', allowed: 1 })
  h.vector.queryHandler = () => [{ id: 'm1', score: 0.72 }]

  await h.engine.handleUpdate(privateText('что было про диффузию', ADMIN))
  await h.engine.handleUpdate(privateText('что было про диффузию', reader))

  assert.equal(h.ai.calls.embed.length, 2, 'общий лимит не мешает второму пользователю')
  assert.equal(Number(h.sqlite.prepare('SELECT count FROM global_usage').get().count), 2)
  assert.equal(Number(h.sqlite.prepare('SELECT count FROM usage WHERE chat_id = ?').get(ADMIN_ID).count), 1)
  assert.equal(Number(h.sqlite.prepare('SELECT count FROM usage WHERE chat_id = ?').get(String(reader.id)).count), 1)
})
