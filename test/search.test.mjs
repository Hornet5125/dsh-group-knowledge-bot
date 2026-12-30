import test from 'node:test'
import assert from 'node:assert/strict'
import { buildSearchText } from '../src/ai.mjs'
import { dayKey } from '../src/config.mjs'
import {
  ADMIN_ID, addFakeFile, callsOf, groupText, makeHarness, person, privateText,
  seedUser, sentTexts,
} from './helpers.mjs'

const ADMIN = person(ADMIN_ID, { first_name: 'Андрей', username: 'andrey' })

async function seedMaterial(h, data) {
  const created = data.created_at
  const categoryPath = data.categoryPath ?? '3 семестр / БЖЧ / Лаба 4 / Условие'
  const tags = data.tags ?? ['бжч', 'лаба 4', 'условие']
  const description = data.description ?? ''
  const content = data.content ?? ''
  const url = data.url ?? ''
  const kind = data.kind ?? (data.files?.length ? 'files' : 'note')
  const searchText = buildSearchText({ title: data.title, summary: data.summary, description, content, url, tags, categoryPath })
  const id = await h.store.createMaterial({
    title: data.title,
    summary: data.summary,
    description,
    content,
    kind,
    url,
    category_id: null,
    category_path: categoryPath,
    tags,
    author_id: data.author_id ?? ADMIN_ID,
    author_name: data.author_name ?? 'Андрей',
    search_text: searchText,
    ai_status: 'ok',
    vector_status: h.vector ? 'indexed' : 'none',
    created_at: created,
    updated_at: created,
  }, created)
  if (data.files?.length) {
    const files = data.files.map(file => ({
      file_id: file.file_id,
      file_unique_id: file.file_id,
      file_name: file.file_name ?? `${file.file_id}.jpg`,
      mime: file.mime ?? 'image/jpeg',
      size: 10,
      r2_key: file.r2_key ?? `files/${file.sha256}`,
      sha256: file.sha256,
      kind: file.kind ?? 'photo',
    }))
    await h.store.addMaterialFiles(id, files, created)
    for (const file of files) {
      await h.bucket.put(file.r2_key, new TextEncoder().encode(`bytes:${file.sha256}`), file.mime)
    }
  }
  if (h.vector) h.vector.items.set(`m${id}`, { id: `m${id}`, values: [0.1, 0.2, 0.3], metadata: { material_id: String(id) } })
  return id
}

async function seedCatalog(h) {
  const base = Date.parse('2026-12-30T09:00:00Z')
  const material1 = await seedMaterial(h, {
    title: 'Условие лабораторной работы №4 по БЖЧ',
    summary: 'Условие и варианты лабораторной работы №4 по безопасности жизнедеятельности.',
    description: 'БЖЧ, 4 лаба, вариант 4 — условия и ответы.',
    content: 'Условие лабораторной работы №4 по БЖЧ, вариант 4. Ответы и пояснения.',
    kind: 'files',
    created_at: base + 60_000,
    files: [
      { file_id: 'm1-photo-1', file_name: 'uslovie-1.jpg', sha256: 'sha-m1-1', kind: 'photo' },
      { file_id: 'm1-photo-2', file_name: 'uslovie-2.jpg', sha256: 'sha-m1-2', kind: 'photo' },
    ],
  })
  const material2 = await seedMaterial(h, {
    title: 'Конспект по математическому анализу: пределы и производные',
    summary: 'Краткий конспект по матанализу за 3 семестр: пределы, производные, правила дифференцирования.',
    content: 'Предел функции. Производная. Правила дифференцирования. Таблица производных.',
    created_at: base + 120_000,
    categoryPath: '3 семестр / Математический анализ / Лекции / Конспект',
    tags: ['матан', 'конспект', '3 семестр'],
  })
  const material3 = await seedMaterial(h, {
    title: 'Лекция по физике: диффузия и броуновское движение',
    summary: 'Что такое диффузия, формула Фика и примеры в природе и технике.',
    content: 'Диффузия — перенос вещества из области большей концентрации в область меньшей. Формула Фика: J = −D · dC/dx.',
    created_at: base + 180_000,
    categoryPath: '3 семестр / Физика / Лекции / Конспект',
    tags: ['физика', 'диффузия'],
  })
  const material4 = await seedMaterial(h, {
    title: 'Условие лабораторной работы №4 по БЖЧ (версия 2, исправленная)',
    summary: 'Исправленное условие лабы №4 по БЖЧ: версия 2.',
    description: 'БЖЧ, 4 лаба, условие, версия 2.',
    content: 'Исправленное условие лабораторной работы №4 по БЖЧ. Версия 2.',
    created_at: base + 240_000,
    tags: ['бжч', 'лаба 4', 'условие', 'версия 2'],
  })
  const material5 = await seedMaterial(h, {
    title: 'Требования к оформлению отчётов',
    summary: 'Как оформить титульный лист, ссылки и список литературы по ГОСТ.',
    content: 'Титульный лист, нумерация страниц, ссылки, список литературы, шрифт и поля.',
    created_at: base + 300_000,
    categoryPath: '3 семестр / Общее / Оформление / Методичка',
    tags: ['оформление', 'гост', 'отчёт'],
  })
  const material6 = await seedMaterial(h, {
    title: 'Электротехника: цепи переменного тока',
    summary: 'Лекция про цепи переменного тока: сопротивление, ёмкость, индуктивность.',
    content: 'Цепи переменного тока. Активное, индуктивное и ёмкостное сопротивление. Резонанс.',
    created_at: base + 360_000,
    categoryPath: '3 семестр / Электротехника / Лекции / Конспект',
    tags: ['электротехника', 'цепи'],
  })
  return { material1, material2, material3, material4, material5, material6 }
}

test('send intent: semantic + lexical search sends the best files once, lists up to 3 relevant results', async () => {
  const h = makeHarness()
  await seedCatalog(h)
  h.vector.queryHandler = () => [{ id: 'm1', score: 0.74 }, { id: 'm4', score: 0.70 }]

  await h.engine.handleUpdate(privateText('скинь условие 4 лабы по бжч', ADMIN))

  const albums = callsOf(h.telegram, 'sendMediaGroup', ADMIN_ID)
  assert.equal(albums.length, 1)
  assert.equal(albums[0].params.media.length, 2, 'весь альбом лучшего материала уходит одним сообщением')
  assert.match(albums[0].params.media[0].caption, /#1 — Условие лабораторной работы №4 по БЖЧ/)
  assert.match(albums[0].params.media[0].caption, /Полка: 3 семестр \/ БЖЧ \/ Лаба 4 \/ Условие/)
  assert.equal(albums[0].params.media[1].caption, undefined)
  assert.equal(callsOf(h.telegram, 'sendPhoto').length, 0)
  assert.equal(callsOf(h.telegram, 'sendDocument').length, 0)

  const texts = sentTexts(h.telegram, ADMIN_ID)
  assert.equal(texts.length, 1, 'файлы лучшего + один короткий список остальных')
  assert.match(texts[0], /Ещё нашлось:/)
  assert.match(texts[0], /#4 — Условие лабораторной работы №4 по БЖЧ \(версия 2, исправленная\)/)
  assert.doesNotMatch(texts[0], /#1 —/)
  assert.equal(h.ai.calls.embed.length, 1)
  assert.equal(h.vector.queries.length, 1)
  assert.equal(Number(h.sqlite.prepare('SELECT count FROM usage WHERE chat_id = ?').get(ADMIN_ID).count), 1)
})

test('question intent gives a short answer, attaches the source, and does not send files instead of an answer', async () => {
  const h = makeHarness()
  await seedCatalog(h)
  h.vector.queryHandler = () => [{ id: 'm3', score: 0.72 }]

  await h.engine.handleUpdate(privateText('что было про диффузию', ADMIN))
  const texts = sentTexts(h.telegram, ADMIN_ID)
  assert.equal(texts.length, 2)
  assert.match(texts[0], /^Коротко: Что такое диффузия/)
  assert.match(texts[0], /Источник: #3 — «Лекция по физике: диффузия и броуновское движение»/)
  assert.match(texts[1], /#3 — Лекция по физике/)
  assert.match(texts[1], /Диффузия — перенос вещества/)
  assert.equal(callsOf(h.telegram, 'sendMediaGroup').length, 0)
})

test('semantic paraphrase finds a material even when almost no query words match (typo/rewording tolerance)', async () => {
  const h = makeHarness()
  await seedCatalog(h)
  h.vector.queryHandler = () => [{ id: 'm1', score: 0.67 }]

  await h.engine.handleUpdate(privateText('скинь тест про выживание в чрезвычайных ситуациях', ADMIN))
  const albums = callsOf(h.telegram, 'sendMediaGroup', ADMIN_ID)
  assert.equal(albums.length, 1)
  assert.match(albums[0].params.media[0].caption, /#1 — Условие лабораторной работы №4 по БЖЧ/)
  assert.equal(sentTexts(h.telegram, ADMIN_ID).length, 0, 'других совпадений нет — только файлы')
})

test('answer mode can be triggered by a semantic-only match, and attaches the full note as the source', async () => {
  const h = makeHarness()
  await seedCatalog(h)
  h.vector.queryHandler = () => [{ id: 'm5', score: 0.70 }]

  await h.engine.handleUpdate(privateText('как правильно оформить лабораторную работу', ADMIN))
  const texts = sentTexts(h.telegram, ADMIN_ID)
  assert.equal(texts.length, 2)
  assert.match(texts[0], /^Коротко: Как оформить титульный лист/)
  assert.match(texts[0], /Источник: #5 — «Требования к оформлению отчётов»/)
  assert.match(texts[1], /Титульный лист, нумерация страниц/)
  assert.match(texts[1], /Теги: #оформление #гост #отчёт/)
})

test('no exact match: honestly says «В базе пока нет» and shows 2–3 nearest, or says nothing close was found', async () => {
  const h = makeHarness()
  await seedCatalog(h)
  h.vector.queryHandler = () => []

  await h.engine.handleUpdate(privateText('методичка по электротехнике для лабы', ADMIN))
  const withNear = sentTexts(h.telegram, ADMIN_ID).at(-1)
  assert.match(withNear, /В 3 семестре пока нет точного совпадения/)
  assert.match(withNear, /Вот что есть близкого:/)
  assert.match(withNear, /#6 — Электротехника: цепи переменного тока/)
  assert.match(withNear, /\/get <номер>/)
  assert.equal(callsOf(h.telegram, 'sendMediaGroup').length, 0)
  assert.equal(callsOf(h.telegram, 'sendDocument').length, 0)

  await h.engine.handleUpdate(privateText('квантовая хромодинамика и глюоны', ADMIN))
  const withoutNear = sentTexts(h.telegram, ADMIN_ID).at(-1)
  assert.match(withoutNear, /В 3 семестре пока нет точного совпадения/)
  assert.match(withoutNear, /Ничего близкого тоже не нашлось/)
  assert.match(withoutNear, /\/recent/)
  assert.equal(callsOf(h.telegram, 'sendMediaGroup').length, 0)
})

test('Vectorize failure or embedding failure falls back to FTS without breaking search', async () => {
  const h = makeHarness()
  await seedCatalog(h)
  h.vector.failQuery = true

  await h.engine.handleUpdate(privateText('что было про диффузию', ADMIN))
  const texts = sentTexts(h.telegram, ADMIN_ID)
  assert.equal(texts.length, 2)
  assert.match(texts[0], /^Коротко: Что такое диффузия/)
  assert.match(texts[1], /Диффузия — перенос вещества/)
  assert.equal(h.ai.calls.embed.length, 1, 'эмбеддинг запроса был попыткой, но Vectorize упал')
  assert.equal(Number(h.sqlite.prepare('SELECT count FROM usage WHERE chat_id = ?').get(ADMIN_ID).count), 1)
})

test('embedding failure also degrades to keyword search', async () => {
  const h = makeHarness()
  await seedCatalog(h)
  h.ai.failEmbed = true

  await h.engine.handleUpdate(privateText('скинь вариант 4 условия и ответы по бжч', ADMIN))
  const albums = callsOf(h.telegram, 'sendMediaGroup', ADMIN_ID)
  assert.equal(albums.length, 1)
  assert.match(albums[0].params.media[0].caption, /#1 — Условие лабораторной работы №4 по БЖЧ/)
  assert.equal(h.vector.queries.length, 0)
})

test('with no Vectorize binding at all, FTS finds the material and no embedding is attempted', async () => {
  const h = makeHarness({ vector: null })
  await seedCatalog(h)

  await h.engine.handleUpdate(privateText('что было про диффузию', ADMIN))
  const texts = sentTexts(h.telegram, ADMIN_ID)
  assert.equal(texts.length, 2)
  assert.match(texts[0], /^Коротко: Что такое диффузия/)
  assert.match(texts[1], /Формула Фика/)
  assert.equal(h.ai.calls.embed.length, 0)
})

test('if FTS5 query fails, LIKE fallback still finds the material', async () => {
  const h = makeHarness()
  await seedCatalog(h)
  h.sqlite.exec('DROP TABLE materials_fts')
  h.vector.queryHandler = () => []

  await h.engine.handleUpdate(privateText('что было про диффузию', ADMIN))
  const texts = sentTexts(h.telegram, ADMIN_ID)
  assert.equal(texts.length, 2)
  assert.match(texts[0], /^Коротко: Что такое диффузия/)
  assert.match(texts[1], /Диффузия — перенос вещества/)
})

test('when the daily AI quota is spent, search still works by keywords and says so in the no-match reply', async () => {
  const h = makeHarness({ env: { PER_USER_DAILY_LIMIT: '1', GLOBAL_DAILY_LIMIT: '200' } })
  await seedCatalog(h)
  const spent = await h.store.reserveQuota(ADMIN_ID, dayKey(h.clock.current, 3), 1, 200)
  assert.equal(spent.allowed, true)
  h.vector.queryHandler = () => [{ id: 'm3', score: 0.9 }]

  // Точное словесное совпадение всё ещё находится, хотя векторный поиск отключён лимитом.
  await h.engine.handleUpdate(privateText('что было про диффузию', ADMIN))
  const found = sentTexts(h.telegram, ADMIN_ID)
  assert.equal(found.length, 2)
  assert.match(found[0], /^Коротко: Что такое диффузия/)
  assert.equal(h.ai.calls.embed.length, 0)
  assert.equal(h.vector.queries.length, 0)

  await h.engine.handleUpdate(privateText('методичка по электротехнике для лабы', ADMIN))
  const noExact = sentTexts(h.telegram, ADMIN_ID).at(-1)
  assert.match(noExact, /В 3 семестре пока нет точного совпадения/)
  assert.match(noExact, /#6 — Электротехника/)
  assert.match(noExact, /ИИ-лимит на сегодня исчерпан, поэтому искал по словам/)
  assert.equal(h.ai.calls.embed.length, 0)
})

test('per-user and global daily quotas are counted per AI operation, with rollback when the global limit denies the call', async () => {
  const h = makeHarness({ env: { PER_USER_DAILY_LIMIT: '1', GLOBAL_DAILY_LIMIT: '1' } })
  const reader = await seedUser(h.store, 2001, { first_name: 'Маша', username: 'masha', allowed: 1 })
  const day = dayKey(h.clock.current, 3)

  const first = await h.store.reserveQuota(ADMIN_ID, day, 1, 1)
  assert.equal(first.allowed, true)
  const userDenied = await h.store.reserveQuota(ADMIN_ID, day, 1, 1)
  assert.equal(userDenied.allowed, false)
  assert.equal(userDenied.reason, 'user')
  const globalDenied = await h.store.reserveQuota(reader.id, day, 1, 1)
  assert.equal(globalDenied.allowed, false)
  assert.equal(globalDenied.reason, 'global')

  const userRow = h.sqlite.prepare('SELECT count FROM usage WHERE chat_id = ? AND day = ?').get(ADMIN_ID, day)
  const readerRow = h.sqlite.prepare('SELECT count FROM usage WHERE chat_id = ? AND day = ?').get(String(reader.id), day)
  const globalRow = h.sqlite.prepare('SELECT count FROM global_usage WHERE day = ?').get(day)
  assert.equal(Number(userRow.count), 1)
  assert.equal(Number(readerRow?.count || 0), 0, 'неудачная попытка читателя откатывается')
  assert.equal(Number(globalRow.count), 1)
})

test('/recent returns the last 3 materials with full files/text and spends no AI quota', async () => {
  const h = makeHarness({ env: { RECENT_COUNT: '3', PER_USER_DAILY_LIMIT: '18' } })
  const base = Date.parse('2026-12-30T09:00:00Z')
  await seedMaterial(h, { title: 'Старый материал', summary: 'Самая старая заметка.', content: 'Старое содержимое.', created_at: base + 1000 })
  await seedMaterial(h, { title: 'Второй материал', summary: 'Вторая заметка.', content: 'Второе содержимое.', created_at: base + 2000 })
  await seedMaterial(h, {
    title: 'Третий материал со скриншотами', summary: 'Два скриншота.', created_at: base + 3000, kind: 'files',
    files: [
      { file_id: 'recent-p1', file_name: 'recent-1.jpg', sha256: 'sha-recent-1' },
      { file_id: 'recent-p2', file_name: 'recent-2.jpg', sha256: 'sha-recent-2' },
    ],
  })
  await seedMaterial(h, {
    title: 'Четвёртый материал с документом', summary: 'PDF-файл.', created_at: base + 4000, kind: 'files',
    files: [{ file_id: 'recent-doc', file_name: 'recent.pdf', mime: 'application/pdf', sha256: 'sha-recent-doc', kind: 'document' }],
  })

  await h.engine.handleUpdate(privateText('/recent', ADMIN))
  const texts = sentTexts(h.telegram, ADMIN_ID)
  const joined = texts.join('\n')
  assert.match(joined, /Второй материал/)
  assert.match(joined, /Второе содержимое/)
  assert.doesNotMatch(joined, /Старый материал/)
  assert.equal(callsOf(h.telegram, 'sendMediaGroup', ADMIN_ID).length, 1)
  assert.equal(callsOf(h.telegram, 'sendMediaGroup', ADMIN_ID)[0].params.media.length, 2)
  assert.equal(callsOf(h.telegram, 'sendDocument', ADMIN_ID).length, 1)
  assert.equal(callsOf(h.telegram, 'sendDocument', ADMIN_ID)[0].params.document, 'recent-doc')
  assert.equal(h.ai.calls.classify.length + h.ai.calls.embed.length, 0)
  assert.equal(Number(h.sqlite.prepare('SELECT COUNT(*) AS count FROM usage').get().count), 0)

  const empty = makeHarness()
  await empty.engine.handleUpdate(privateText('/recent', ADMIN))
  assert.match(sentTexts(empty.telegram, ADMIN_ID).at(-1), /В архиве пока нет материалов/)
})

test('/get sends a material by id; a stale Telegram file_id falls back to uploading bytes from R2', async () => {
  const h = makeHarness()
  const base = Date.parse('2026-12-30T09:00:00Z')
  await seedMaterial(h, { title: 'Заметка по диффузии', summary: 'Коротко о диффузии.', content: 'Диффузия — перенос вещества.', created_at: base + 1000 })
  await seedMaterial(h, {
    title: 'Два скриншота', summary: 'Два файла.', created_at: base + 2000, kind: 'files',
    files: [
      { file_id: 'stale-photo-1', file_name: 'stale-1.jpg', sha256: 'sha-stale-1' },
      { file_id: 'stale-photo-2', file_name: 'stale-2.jpg', sha256: 'sha-stale-2' },
    ],
  })

  await h.engine.handleUpdate(privateText('/get 1', ADMIN))
  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /Диффузия — перенос вещества/)

  h.telegram.rejectFileIds.add('stale-photo-1')
  h.telegram.rejectFileIds.add('stale-photo-2')
  await h.engine.handleUpdate(privateText('/get 2', ADMIN))
  assert.equal(callsOf(h.telegram, 'sendMediaGroup').length, 1, 'сначала пробуем file_id альбомом')
  const multipart = h.telegram.calls.filter(call => call.multipart)
  assert.equal(multipart.length, 2, 'оба файла запасным путём уходят из R2')
  assert.equal(multipart[0].method, 'sendPhoto')
  assert.match(multipart[0].params.photo, /^multipart:stale-1\.jpg$/)
  assert.match(multipart[1].params.photo, /^multipart:stale-2\.jpg$/)
  assert.match(multipart[0].params.caption, /#2 — Два скриншота/)
  assert.equal(multipart[1].params.caption, undefined)

  await h.engine.handleUpdate(privateText('/get', ADMIN))
  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /Напиши номер материала: \/get 12/)
  await h.engine.handleUpdate(privateText('/get 999', ADMIN))
  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /Материал #999 не найден/)
})

test('group /pull checks membership, supports @bot mention, and picks the newest of several versions', async () => {
  const GROUP = '-100777'
  const h = makeHarness({ env: { GROUP_CHAT_ID: GROUP } })
  const ids = await seedCatalog(h)
  const member = person(2001, { first_name: 'Маша', username: 'masha' })
  const outsider = person(2002, { first_name: 'Олег', username: 'oleg' })
  h.telegram.members.set(`${GROUP}:${member.id}`, 'member')
  // Более старая версия #1 семантически чуть выше, но #4 новее и попадает в окно 0.1.
  h.vector.queryHandler = () => [{ id: `m${ids.material1}`, score: 0.78 }, { id: `m${ids.material4}`, score: 0.74 }]

  await h.engine.handleUpdate(groupText(GROUP, member, '/pull@testbot 4 лаба по БЖЧ'))
  const texts = sentTexts(h.telegram, GROUP)
  assert.equal(texts.length, 1, 'в группу уходит только лучший материал, без списка и без файлов старой версии')
  assert.match(texts[0], /#4 — Условие лабораторной работы №4 по БЖЧ \(версия 2, исправленная\)/)
  assert.match(texts[0], /Версия 2/)
  assert.equal(callsOf(h.telegram, 'sendMediaGroup', GROUP).length, 0)
  assert.equal(callsOf(h.telegram, 'sendPhoto', GROUP).length, 0)
  const checks = h.telegram.calls.filter(call => call.method === 'getChatMember')
  assert.equal(checks.length, 1)
  assert.equal(String(checks[0].params.chat_id), GROUP)
  assert.equal(Number(checks[0].params.user_id), member.id)
  assert.equal(Number(h.sqlite.prepare('SELECT count FROM usage WHERE chat_id = ?').get(String(member.id)).count), 1)

  await h.engine.handleUpdate(groupText(GROUP, outsider, '/pull 4 лаба по БЖЧ'))
  assert.match(sentTexts(h.telegram, GROUP).at(-1), /только участникам этой группы/)
  assert.equal(callsOf(h.telegram, 'sendMediaGroup', GROUP).length, 0)

  h.telegram.members.set(`${GROUP}:${member.id}`, 'ERROR')
  await h.engine.handleUpdate(groupText(GROUP, member, '/pull 4 лаба по БЖЧ'))
  assert.match(sentTexts(h.telegram, GROUP).at(-1), /Не получилось проверить доступ к группе/)
  assert.equal(callsOf(h.telegram, 'sendMediaGroup', GROUP).length, 0)
})

test('group /pull reports no match honestly in the group', async () => {
  const GROUP = '-100777'
  const h = makeHarness({ env: { GROUP_CHAT_ID: GROUP } })
  await seedCatalog(h)
  const member = person(2001, { first_name: 'Маша', username: 'masha' })
  h.telegram.members.set(`${GROUP}:${member.id}`, 'member')
  h.vector.queryHandler = () => []

  await h.engine.handleUpdate(groupText(GROUP, member, '/pull квантовая хромодинамика'))
  const reply = sentTexts(h.telegram, GROUP).at(-1)
  assert.match(reply, /В 3 семестре пока нет точного совпадения/)
  assert.equal(callsOf(h.telegram, 'sendPhoto').length, 0)
  assert.equal(callsOf(h.telegram, 'sendDocument').length, 0)
})

test('group /recent shows the last 3 materials with full files in the configured group', async () => {
  const GROUP = '-100777'
  const h = makeHarness({ env: { GROUP_CHAT_ID: GROUP, RECENT_COUNT: '3' } })
  await seedCatalog(h)
  await seedMaterial(h, {
    title: 'Свежий материал со скриншотами',
    summary: 'Два свежих скриншота.',
    created_at: Date.parse('2026-12-30T09:30:00Z'),
    kind: 'files',
    files: [
      { file_id: 'gr-1', file_name: 'gr-1.jpg', sha256: 'sha-gr-1' },
      { file_id: 'gr-2', file_name: 'gr-2.jpg', sha256: 'sha-gr-2' },
    ],
  })
  const member = person(2001, { first_name: 'Маша', username: 'masha' })
  h.telegram.members.set(`${GROUP}:${member.id}`, 'member')

  await h.engine.handleUpdate(groupText(GROUP, member, '/recent'))
  const albums = callsOf(h.telegram, 'sendMediaGroup', GROUP)
  assert.equal(albums.length, 1)
  assert.equal(albums[0].params.media.length, 2)
  assert.match(albums[0].params.media[0].caption, /Свежий материал со скриншотами/)
  const texts = sentTexts(h.telegram, GROUP).join('\n')
  assert.match(texts, /Электротехника: цепи переменного тока/)
  assert.match(texts, /Требования к оформлению отчётов/)
  assert.doesNotMatch(texts, /Условие лабораторной работы №4 по БЖЧ \(версия 2/)
  assert.equal(h.ai.calls.embed.length, 0)
})

test('notifications are off by default, go only to opted-in subscribers in DM, once per material, and stop after /notify off', async () => {
  const h = makeHarness({ env: { PER_USER_DAILY_LIMIT: '40', GLOBAL_DAILY_LIMIT: '400' } })
  const subscriber = await seedUser(h.store, 2001, { first_name: 'Маша', username: 'masha', allowed: 1 })
  await seedUser(h.store, 2002, { first_name: 'Оля', username: 'olya', allowed: 1 })
  const noteCard = title => ({
    title,
    summary: `Кратко: ${title}.`,
    categoryFields: { semester: '', subject: 'Биология', work: '', type: 'Конспект' },
    categoryPath: 'Биология / Конспект',
    tags: ['биология', 'конспект'],
  })

  await h.engine.handleUpdate(privateText('/notify', subscriber))
  assert.match(sentTexts(h.telegram, subscriber.id).at(-1), /выключены \(по умолчанию\)/)

  // Уведомления по умолчанию выключены: добавление №1 никому в личку не приходит.
  h.ai.cards.push(noteCard('Фотосинтез'))
  await h.engine.handleUpdate(privateText('/add Конспект про фотосинтез: световая и темновая фазы', ADMIN))
  assert.equal(sentTexts(h.telegram, subscriber.id).filter(text => /Новое в базе/.test(text)).length, 0)
  assert.equal(sentTexts(h.telegram, 2002).length, 0)
  assert.equal(sentTexts(h.telegram, ADMIN_ID).filter(text => /Новое в базе/.test(text)).length, 0)

  await h.engine.handleUpdate(privateText('/notify on', subscriber))
  assert.match(sentTexts(h.telegram, subscriber.id).at(-1), /Уведомления включены/)
  h.ai.cards.push(noteCard('Клеточное дыхание'))
  await h.engine.handleUpdate(privateText('/add Конспект про клеточное дыхание и митохондрии', ADMIN))
  const notices = sentTexts(h.telegram, subscriber.id).filter(text => /Новое в базе/.test(text))
  assert.equal(notices.length, 1, 'одно уведомление на материал')
  assert.match(notices[0], /^Новое в базе: #2 · 3 семестр \/ Биология \/ Конспект — «Клеточное дыхание» \(добавил Андрей\)\./)
  assert.match(notices[0], /\/get 2/)
  assert.equal(sentTexts(h.telegram, 2002).filter(text => /Новое в базе/.test(text)).length, 0, 'второй участник не подписан')
  assert.equal(sentTexts(h.telegram, GROUP_TEST_CHAT).filter(text => /Новое в базе/.test(text)).length, 0)
  assert.equal(sentTexts(h.telegram, ADMIN_ID).filter(text => /Новое в базе/.test(text)).length, 0, 'автору о его материале не пишем')
  assert.equal(callsOf(h.telegram, 'sendMessage').filter(call => String(call.params.chat_id) === GROUP_TEST_CHAT).length, 0, 'в группу уведомления не идут')

  await h.engine.handleUpdate(privateText('/notify off', subscriber))
  assert.match(sentTexts(h.telegram, subscriber.id).at(-1), /Уведомления выключены/)
  h.ai.cards.push(noteCard('Третья заметка'))
  await h.engine.handleUpdate(privateText('/add Третья заметка про биологию для проверки отключения', ADMIN))
  assert.equal(sentTexts(h.telegram, subscriber.id).filter(text => /Новое в базе/.test(text)).length, 1)
  assert.match(sentTexts(h.telegram, subscriber.id).at(-1), /Уведомления выключены/)
})

const GROUP_TEST_CHAT = '-100999'

test('a subscriber who left the group stops receiving notifications in group mode', async () => {
  const GROUP = '-100777'
  const h = makeHarness({ env: { GROUP_CHAT_ID: GROUP, PER_USER_DAILY_LIMIT: '40', GLOBAL_DAILY_LIMIT: '400' } })
  const reader = await seedUser(h.store, 2001, { first_name: 'Маша', username: 'masha', allowed: 1 })
  h.telegram.members.set(`${GROUP}:${reader.id}`, 'member')

  await h.engine.handleUpdate(privateText('/notify on', reader))
  assert.match(sentTexts(h.telegram, reader.id).at(-1), /Уведомления включены/)
  const before = sentTexts(h.telegram, reader.id).length
  h.telegram.members.set(`${GROUP}:${reader.id}`, 'left')

  await h.engine.handleUpdate(privateText('/add Заметка после выхода из группы', ADMIN))
  const after = sentTexts(h.telegram, reader.id).length
  assert.equal(after, before, 'подписчику без доступа уведомление не отправляется')
  assert.equal(sentTexts(h.telegram, reader.id).filter(text => /Новое в базе/.test(text)).length, 0)
})
