import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ADMIN_ID, DEFAULT_CARD, addAlbum, addFakeFile, makeHarness, person, privateDocument,
  privatePhoto, privateText, seedUser, sentTexts,
} from './helpers.mjs'

const ADMIN = person(ADMIN_ID, { first_name: 'Андрей', username: 'andrey' })

function count(h, table) {
  return Number(h.sqlite.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count)
}

function stagingKeys(h) {
  return [...h.bucket.objects.keys()].filter(key => key.startsWith('staging/'))
}

test('photo with caption is saved in R2+D1, classified once, indexed, and never sent to AI as an image', async () => {
  const h = makeHarness({ env: { PER_USER_DAILY_LIMIT: '40', GLOBAL_DAILY_LIMIT: '400' } })
  addFakeFile(h.telegram, 'photo-1', 'photo bytes 1')
  await h.engine.handleUpdate(privatePhoto(ADMIN, { fileId: 'photo-1', caption: 'БЖЧ, лаба 2 — условие и вариант 4' }))

  const reply = sentTexts(h.telegram, ADMIN_ID).at(-1)
  assert.match(reply, /#1 — Условие лабораторной работы/)
  assert.match(reply, /Полка: 3 семестр \/ БЖЧ \/ Лаба 2 \/ Условие/)
  assert.match(reply, /#бжч/)

  const material = await h.store.getMaterial(1)
  assert.equal(material.kind, 'files')
  assert.equal(material.description, 'БЖЧ, лаба 2 — условие и вариант 4')
  assert.equal(material.ai_status, 'ok')
  assert.equal(material.vector_status, 'indexed')
  assert.equal(material.category_path, DEFAULT_CARD.categoryPath)
  assert.deepEqual(material.tags, DEFAULT_CARD.tags)
  assert.equal(material.files.length, 1)
  assert.equal(material.files[0].kind, 'photo')
  assert.equal(material.files[0].r2_key, `files/${material.files[0].sha256}`)
  assert.equal(material.files[0].mime, 'image/jpeg')
  assert.ok(h.bucket.objects.has(material.files[0].r2_key))
  assert.deepEqual(stagingKeys(h), [])

  assert.equal(h.ai.calls.classify.length, 1, 'одна классификация на материал')
  assert.match(h.ai.calls.classify[0], /БЖЧ, лаба 2/)
  assert.doesNotMatch(h.ai.calls.classify[0], /photo bytes 1/, 'байты изображения не уходят в нейросеть')
  assert.equal(h.ai.calls.embed.length, 1)
  assert.equal(h.vector.upserts.length, 1)
  assert.equal(h.vector.upserts[0].id, 'm1')
  assert.ok(h.vector.upserts[0].values.length > 0)

  const category = h.sqlite.prepare('SELECT path FROM categories').get()
  assert.equal(category.path, DEFAULT_CARD.categoryPath)
  assert.equal(
    Number(h.sqlite.prepare("SELECT COUNT(*) AS count FROM usage WHERE chat_id = ? AND count = 2").get(ADMIN_ID).count),
    1,
    'классификация и эмбеддинг — две ИИ-операции',
  )
})

test('photo without caption waits for one text description; AI is not called until the description arrives', async () => {
  const h = makeHarness()
  addFakeFile(h.telegram, 'photo-pending', 'photo pending bytes')
  await h.engine.handleUpdate(privatePhoto(ADMIN, { fileId: 'photo-pending' }))

  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /Файл сохранён\. Пришли одним сообщением короткое описание/)
  assert.equal(count(h, 'materials'), 0)
  assert.equal(h.ai.calls.classify.length + h.ai.calls.embed.length, 0)
  const pending = await h.store.getPending(ADMIN_ID)
  assert.equal(pending.kind, 'files')
  assert.equal(pending.files.length, 1)
  assert.ok(pending.files[0].r2_key.startsWith('staging/'))
  assert.ok(h.bucket.objects.has(pending.files[0].r2_key))

  await h.engine.handleUpdate(privateText('Условие лабы 2 по БЖЧ, вариант 4', ADMIN))
  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /#1 —/)
  assert.equal(count(h, 'materials'), 1)
  assert.equal(await h.store.getPending(ADMIN_ID), null)
  assert.deepEqual(stagingKeys(h), [])
  assert.equal(h.ai.calls.classify.length, 1)
  assert.match(h.ai.calls.classify[0], /Условие лабы 2 по БЖЧ, вариант 4/)
})

test('album without caption becomes ONE material with ONE prompt and ONE common description', async () => {
  const h = makeHarness()
  const fileIds = addAlbum(h.telegram, 3, 'alb1')
  const updates = fileIds.map((fileId, index) => privatePhoto(ADMIN, {
    fileId,
    fileUniqueId: `alb-u-${index}`,
    mediaGroupId: 'album-group-1',
  }))

  await Promise.all(updates.map(update => h.engine.handleUpdate(update)))
  const prompts = sentTexts(h.telegram, ADMIN_ID).filter(text => /Альбом сохранён/.test(text))
  assert.equal(prompts.length, 1, 'одно приглашение на весь альбом, а не пять')
  assert.equal(count(h, 'materials'), 0)
  assert.equal(h.ai.calls.classify.length, 0)
  const pending = await h.store.getPending(ADMIN_ID)
  assert.equal(pending.kind, 'files')
  assert.equal(pending.media_group_id, 'album-group-1')
  assert.equal(pending.files.length, 3)

  await h.engine.handleUpdate(privateText('Общее описание альбома: лаба 3 по БЖЧ, скриншоты условия', ADMIN))
  const material = await h.store.getMaterial(1)
  assert.equal(material.files.length, 3)
  assert.equal(material.kind, 'files')
  assert.equal(count(h, 'materials'), 1)
  assert.equal(count(h, 'material_files'), 3)
  assert.equal(h.ai.calls.classify.length, 1)
  assert.equal(h.vector.upserts.length, 1)
  assert.equal((await h.store.getPending(ADMIN_ID)), null)
  assert.deepEqual(stagingKeys(h), [])
  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /#1 —/)
  assert.match(h.ai.calls.classify[0], /Общее описание альбома/)
})

test('album with a caption is saved immediately as one material, without asking for a description', async () => {
  const h = makeHarness()
  const fileIds = addAlbum(h.telegram, 2, 'alb2')
  const updates = fileIds.map((fileId, index) => privatePhoto(ADMIN, {
    fileId,
    fileUniqueId: `alb2-u-${index}`,
    mediaGroupId: 'album-group-2',
    caption: 'Лаба 3 по БЖЧ: скриншоты условия и варианта 2',
  }))
  await Promise.all(updates.map(update => h.engine.handleUpdate(update)))

  assert.equal(count(h, 'materials'), 1)
  const material = await h.store.getMaterial(1)
  assert.equal(material.files.length, 2)
  assert.equal(material.description, 'Лаба 3 по БЖЧ: скриншоты условия и варианта 2')
  assert.equal(sentTexts(h.telegram, ADMIN_ID).filter(text => /Альбом сохранён/.test(text)).length, 0)
  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /#1 —/)
  assert.equal(h.ai.calls.classify.length, 1)
})

test('album is capped at 10 files; the extra file is rejected without losing the material', async () => {
  const h = makeHarness()
  const fileIds = addAlbum(h.telegram, 11, 'bigalbum')
  const updates = fileIds.map((fileId, index) => privatePhoto(ADMIN, {
    fileId,
    fileUniqueId: `big-u-${index}`,
    mediaGroupId: 'album-group-big',
    caption: 'Большой альбом по БЖЧ, лаба 4',
  }))
  await Promise.all(updates.map(update => h.engine.handleUpdate(update)))

  assert.ok(sentTexts(h.telegram, ADMIN_ID).some(text => /не больше 10 файлов/.test(text)))
  assert.equal(count(h, 'materials'), 1)
  assert.equal((await h.store.getMaterial(1)).files.length, 10)
  assert.equal(count(h, 'material_files'), 10)
  assert.equal(h.ai.calls.classify.length, 1)
})

test('duplicates: the same file by sha256, a nearly identical note and the same normalized link are not saved twice', async () => {
  const h = makeHarness({ env: { PER_USER_DAILY_LIMIT: '40', GLOBAL_DAILY_LIMIT: '400' } })
  addFakeFile(h.telegram, 'dup-photo', 'same photo bytes')
  await h.engine.handleUpdate(privatePhoto(ADMIN, { fileId: 'dup-photo', caption: 'Условие лабы 2 по БЖЧ' }))
  assert.equal(count(h, 'materials'), 1)

  await h.engine.handleUpdate(privatePhoto(ADMIN, { fileId: 'dup-photo', caption: 'Другая подпись, но тот же файл' }))
  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /Уже есть в базе: материал #1/)
  assert.equal(count(h, 'materials'), 1)
  assert.equal(h.ai.calls.classify.length, 1)

  await h.engine.handleUpdate(privateText('/add Конспект по матану за 3 семестр: пределы и производные', ADMIN))
  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /#2 —/)
  await h.engine.handleUpdate(privateText('/add Конспект по матану за 3 семестр: пределы и производные!', ADMIN))
  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /Похоже, это уже есть в базе: материал #2/)
  assert.equal(count(h, 'materials'), 2)

  await h.engine.handleUpdate(privateText('/add Полезная ссылка https://example.com/lab/2/', ADMIN))
  const link = await h.store.getMaterial(3)
  assert.equal(link.kind, 'link')
  assert.equal(link.url, 'https://example.com/lab/2')
  await h.engine.handleUpdate(privateText('/add Та же ссылка: https://example.com/lab/2', ADMIN))
  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /Эта ссылка уже есть в базе: материал #3/)
  assert.equal(count(h, 'materials'), 3)
})

test('document is saved as a file; its name and caption are searchable, content is not parsed in MVP', async () => {
  const h = makeHarness()
  h.telegram.files.set('doc-1', { bytes: new TextEncoder().encode('PDF-BINARY-CONTENT') })
  await h.engine.handleUpdate(privateDocument(ADMIN, {
    fileId: 'doc-1',
    fileName: 'Условие_лабы_2.pdf',
    mime: 'application/pdf',
    caption: 'Методичка по БЖЧ, лаба 2',
  }))
  const material = await h.store.getMaterial(1)
  assert.equal(material.files.length, 1)
  assert.equal(material.files[0].kind, 'document')
  assert.equal(material.files[0].file_name, 'Условие_лабы_2.pdf')
  assert.equal(material.files[0].mime, 'application/pdf')
  assert.match(h.ai.calls.classify[0], /Условие_лабы_2\.pdf/)
  assert.match(h.ai.calls.classify[0], /Методичка по БЖЧ/)
  assert.doesNotMatch(h.ai.calls.classify[0], /PDF-BINARY-CONTENT/)
  assert.equal(material.search_text.includes('PDF-BINARY-CONTENT'), false)
  assert.deepEqual(stagingKeys(h), [])
})

test('text note and link are stored with full content; description is not required', async () => {
  const h = makeHarness()
  const noteText = 'Диффузия — это перенос вещества из области большей концентрации в область меньшей.\n\nФормула Фика: J = −D · dC/dx.'
  await h.engine.handleUpdate(privateText(`/add ${noteText}`, ADMIN))
  let material = await h.store.getMaterial(1)
  assert.equal(material.kind, 'note')
  assert.equal(material.content, noteText)
  assert.equal(material.files.length, 0)
  assert.equal(material.description.startsWith('Диффузия — это перенос вещества'), true)
  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /#1 —/)
  assert.equal(count(h, 'material_files'), 0)

  const linkText = 'Конспект по диффузии: https://example.org/physics/diffusion'
  await h.engine.handleUpdate(privateText(`/add ${linkText}`, ADMIN))
  material = await h.store.getMaterial(2)
  assert.equal(material.kind, 'link')
  assert.equal(material.url, 'https://example.org/physics/diffusion')
  assert.equal(material.content, linkText)
  assert.match(h.ai.calls.classify[1], /https:\/\/example\.org\/physics\/diffusion/)
})

test('classification failure still saves files into «3 семестр / Без дисциплины» with empty tags; /describe can fix the card', async () => {
  const h = makeHarness()
  h.ai.failClassify = true
  h.telegram.files.set('fail-photo', { bytes: new TextEncoder().encode('important screenshot') })
  await h.engine.handleUpdate(privatePhoto(ADMIN, { fileId: 'fail-photo', caption: 'Скриншот условия лабы 2 по БЖЧ' }))

  let material = await h.store.getMaterial(1)
  assert.ok(material, 'материал не потерян при сбое классификации')
  assert.equal(material.ai_status, 'failed')
  assert.equal(material.category_path, '3 семестр / Без дисциплины')
  assert.deepEqual(material.tags, [])
  assert.equal(material.ai_status === 'ok', false)
  assert.equal(material.files.length, 1)
  assert.ok(h.bucket.objects.has(material.files[0].r2_key))
  const reply = sentTexts(h.telegram, ADMIN_ID).at(-1)
  assert.match(reply, /Полка: 3 семестр \/ Без дисциплины/)
  assert.match(reply, /\/describe 1/)
  assert.equal(h.ai.calls.classify.length, 1)

  const otherAuthor = await seedUser(h.store, 3001, { first_name: 'Петя', username: 'petya', role: 'author' })
  await h.engine.handleUpdate(privateText('/describe 1 Чужое описание', otherAuthor))
  assert.match(sentTexts(h.telegram, otherAuthor.id).at(-1), /только автор материала или администратор/)
  assert.equal((await h.store.getMaterial(1)).description, 'Скриншот условия лабы 2 по БЖЧ')

  h.ai.failClassify = false
  await h.engine.handleUpdate(privateText('/describe 1 БЖЧ, лаба 2 — условие и вариант 4', ADMIN))
  material = await h.store.getMaterial(1)
  assert.equal(material.description, 'БЖЧ, лаба 2 — условие и вариант 4')
  assert.equal(material.title, DEFAULT_CARD.title)
  assert.equal(material.category_path, DEFAULT_CARD.categoryPath)
  assert.deepEqual(material.tags, DEFAULT_CARD.tags)
  assert.equal(material.ai_status, 'ok')
  assert.ok(material.vector_status === 'indexed')
  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /Описание обновлено/)
  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /Полка: 3 семестр \/ БЖЧ \/ Лаба 2 \/ Условие/)
})

test('when the AI quota is exhausted, materials are still saved and keyword search keeps working', async () => {
  const h = makeHarness({ env: { PER_USER_DAILY_LIMIT: '1', GLOBAL_DAILY_LIMIT: '200' } })
  await h.engine.handleUpdate(privateText('/add Конспект по матану: пределы и производные', ADMIN))
  let first = await h.store.getMaterial(1)
  assert.equal(first.ai_status, 'ok')
  assert.equal(first.vector_status, 'skipped', 'на эмбеддинг лимита уже не хватило')
  assert.equal(h.ai.calls.classify.length, 1)
  assert.equal(h.ai.calls.embed.length, 0)

  await h.engine.handleUpdate(privateText('/add Лекция по физике: законы Ньютона и инерция', ADMIN))
  const second = await h.store.getMaterial(2)
  assert.equal(second.ai_status, 'skipped')
  assert.equal(second.category_path, '3 семестр / Без дисциплины')
  assert.deepEqual(second.tags, [])
  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /ИИ-лимит/)
  assert.equal(second.vector_status, 'skipped')
  assert.equal(h.ai.calls.classify.length, 1, 'второй вызов LLM не делается')

  await h.engine.handleUpdate(privateText('скинь законы Ньютона', ADMIN))
  const searchReply = sentTexts(h.telegram, ADMIN_ID).at(-1)
  assert.match(searchReply, /Лекция по физике: законы Ньютона и инерция/)
  assert.match(searchReply, /#2 —/)
  assert.equal(h.ai.calls.classify.length, 1)
  assert.equal(h.ai.calls.embed.length, 0)
})

test('/delete removes the material, its R2 files, FTS rows and vector; only admin can do it', async () => {
  const h = makeHarness({ env: { PER_USER_DAILY_LIMIT: '40', GLOBAL_DAILY_LIMIT: '400' } })
  addFakeFile(h.telegram, 'del-photo', 'to be deleted')
  await h.engine.handleUpdate(privatePhoto(ADMIN, { fileId: 'del-photo', caption: 'Условие лабы 2 по БЖЧ' }))
  await h.engine.handleUpdate(privateText('/add Заметка, которая останется', ADMIN))
  const material = await h.store.getMaterial(1)
  const key = material.files[0].r2_key
  assert.ok(h.bucket.objects.has(key))
  assert.ok(h.vector.items.has('m1'))

  await h.engine.handleUpdate(privateText('/delete 1', ADMIN))
  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /Материал #1 удалён из базы/)
  assert.equal(await h.store.getMaterial(1), null)
  assert.equal(Number(h.sqlite.prepare('SELECT COUNT(*) AS count FROM material_files WHERE material_id = 1').get().count), 0)
  assert.equal(h.bucket.objects.has(key), false, 'файл удалён из R2')
  assert.equal(h.vector.items.has('m1'), false, 'вектор удалён')
  assert.deepEqual(h.vector.deletes, ['m1'])
  assert.ok(await h.store.getMaterial(2), 'соседний материал не тронут')
  const ftsLeft = Number(h.sqlite.prepare('SELECT COUNT(*) AS count FROM materials_fts WHERE rowid = 1').get().count)
  const ftsKept = Number(h.sqlite.prepare('SELECT COUNT(*) AS count FROM materials_fts WHERE rowid = 2').get().count)
  assert.equal(ftsLeft, 0, 'FTS-строка удалённого материала убрана триггером')
  assert.equal(ftsKept, 1)

  await h.engine.handleUpdate(privateText('/delete 999', ADMIN))
  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /Материал #999 не найден/)
})

test('/delete reports a vector-index failure but still removes DB and R2 rows', async () => {
  const h = makeHarness()
  addFakeFile(h.telegram, 'del-vector', 'vector delete failure')
  await h.engine.handleUpdate(privatePhoto(ADMIN, { fileId: 'del-vector', caption: 'Условие лабы 2 по БЖЧ' }))
  const key = (await h.store.getMaterial(1)).files[0].r2_key
  h.vector.failDelete = true

  await h.engine.handleUpdate(privateText('/delete 1', ADMIN))
  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /векторный индекс сейчас недоступен/)
  assert.equal(await h.store.getMaterial(1), null)
  assert.equal(h.bucket.objects.has(key), false)
})

test('oversized files are rejected before download; /cancel and TTL discard drafts and staging files', async () => {
  const h = makeHarness()
  await h.engine.handleUpdate(privateDocument(ADMIN, {
    fileId: 'huge-doc', fileName: 'huge.pdf', size: 20 * 1024 * 1024 + 1, caption: 'Слишком большой файл',
  }))
  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /Файл больше 20 МБ/)
  assert.equal(h.telegram.downloadCalls.length, 0)
  assert.equal(count(h, 'materials'), 0)

  addFakeFile(h.telegram, 'cancel-photo', 'cancel me')
  await h.engine.handleUpdate(privatePhoto(ADMIN, { fileId: 'cancel-photo' }))
  assert.ok(stagingKeys(h).length > 0)
  await h.engine.handleUpdate(privateText('/cancel', ADMIN))
  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /отменил добавление/)
  assert.equal(await h.store.getPending(ADMIN_ID), null)
  assert.deepEqual(stagingKeys(h), [])
  assert.equal(count(h, 'materials'), 0)

  addFakeFile(h.telegram, 'ttl-photo', 'expire me')
  await h.engine.handleUpdate(privatePhoto(ADMIN, { fileId: 'ttl-photo' }))
  assert.ok(await h.store.getPending(ADMIN_ID))
  h.clock.advance(h.config.limits.pendingTtlMs + 1000)
  await h.engine.handleUpdate(privateText('описание, которое уже опоздало', ADMIN))
  const texts = sentTexts(h.telegram, ADMIN_ID)
  assert.ok(texts.some(text => /Черновик устарел/.test(text)))
  assert.equal(count(h, 'materials'), 0)
  assert.equal(await h.store.getPending(ADMIN_ID), null)
  assert.deepEqual(stagingKeys(h), [])
})

test('a valid long description over 1000 characters is rejected and the draft stays waiting', async () => {
  const h = makeHarness()
  addFakeFile(h.telegram, 'long-photo', 'long description test')
  await h.engine.handleUpdate(privatePhoto(ADMIN, { fileId: 'long-photo' }))
  await h.engine.handleUpdate(privateText('а'.repeat(1001), ADMIN))
  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /Описание слишком длинное/)
  assert.ok(await h.store.getPending(ADMIN_ID), 'черновик остаётся, можно прислать описание короче')
  assert.equal(count(h, 'materials'), 0)
  await h.engine.handleUpdate(privateText('Короткое описание', ADMIN))
  assert.equal(count(h, 'materials'), 1)
  assert.equal((await h.store.getMaterial(1)).description, 'Короткое описание')
})

test('unsupported media (sticker) is rejected politely and not saved', async () => {
  const h = makeHarness()
  const update = {
    update_id: 77,
    message: {
      message_id: 77,
      from: ADMIN,
      chat: { id: Number(ADMIN_ID), type: 'private' },
      sticker: { file_id: 'sticker-1', file_unique_id: 'sticker-unique', emoji: '🙂' },
    },
  }
  await h.engine.handleUpdate(update)
  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /Пока принимаю текст, фото, документы и голосовые/)
  assert.equal(count(h, 'materials'), 0)
  assert.equal(h.ai.calls.classify.length, 0)
})

test('/add without arguments waits for one text message and stores it as a note, not as a search query', async () => {
  const h = makeHarness()
  await h.engine.handleUpdate(privateText('/add', ADMIN))
  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /Пришли текст заметки или ссылку одним сообщением/)
  const pending = await h.store.getPending(ADMIN_ID)
  assert.equal(pending.kind, 'note')
  assert.equal(count(h, 'materials'), 0)

  const noteText = 'Лекция по физике: законы Ньютона и инерция. Тело сохраняет состояние покоя или равномерного прямолинейного движения.'
  await h.engine.handleUpdate(privateText(noteText, ADMIN))
  const material = await h.store.getMaterial(1)
  assert.ok(material)
  assert.equal(material.kind, 'note')
  assert.equal(material.content, noteText)
  assert.equal(await h.store.getPending(ADMIN_ID), null)
  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /#1 —/)
  assert.equal(h.ai.calls.classify.length, 1)
  assert.match(h.ai.calls.classify[0], /законы Ньютона и инерция/)
})
