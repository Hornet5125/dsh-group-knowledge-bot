import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ADMIN_ID, DEFAULT_CARD, addFakeFile, callsOf, groupText, makeHarness, person, privateDocument, privatePhoto,
  privateText, readZipEntries, seedUser, sentPhotoCaptions, sentTexts,
} from './helpers.mjs'
import { validateCard } from '../src/ai.mjs'

const ADMIN = person(ADMIN_ID, { first_name: 'Андрей', username: 'andrey' })

function count(h, table) {
  return Number(h.sqlite.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count)
}

function examCard(now) {
  return validateCard({
    title: 'Зачёт по БЖЧ',
    summary: 'Зачёт 15 января 2027 года в 10:00, аудитория 305.',
    category: { semester: '3 семестр', subject: 'БЖЧ', work: '', type: 'Зачёт' },
    tags: ['бжч', 'зачёт'],
    events: [{ kind: 'зачёт', subject: 'БЖЧ', date: '15.01.2027', time: '10:00', place: 'ауд. 305' }],
  }, { now })
}

test('/files: an allowed reader gets the full listing with tags, purpose, dates, events and files', async () => {
  const h = makeHarness()
  const reader = await seedUser(h.store, 2001, { first_name: 'Маша', username: 'masha', allowed: 1 })
  addFakeFile(h.telegram, 'f1', 'photo bytes 1')
  h.ai.cards.push(examCard(h.clock.current))
  await h.engine.handleUpdate(privatePhoto(ADMIN, { fileId: 'f1', caption: 'БЖЧ: зачёт 15 января 2027 в 10:00, ауд. 305' }))

  h.telegram.calls.length = 0
  await h.engine.handleUpdate(privateText('/files', reader))
  const reply = sentTexts(h.telegram, reader.id).join('\n')
  assert.match(reply, /#1 — Зачёт по БЖЧ/)
  assert.match(reply, /Теги: #бжч #зачет/)
  assert.match(reply, /Назначение: Зачёт 15 января 2027/)
  assert.match(reply, /📅 Зачёт по БЖЧ: 15 января 2027, 10:00 · ауд\. 305/)
  assert.match(reply, /photo-f1\.jpg — 13 Б · image\/jpeg/)
  assert.match(reply, /Добавлено: 30\.12\.2026/)
  assert.match(reply, /Материалов: 1 · файлов: 1/)
  assert.equal(callsOf(h.telegram, 'sendDocument', reader.id).length, 0, 'короткий листинг отправляется текстом')
  assert.equal(callsOf(h.telegram, 'sendPhoto', reader.id).length, 0, 'фото вместе с листингом не шлём')

  // /list — синоним /files.
  h.telegram.calls.length = 0
  await h.engine.handleUpdate(privateText('/list', reader))
  assert.match(sentTexts(h.telegram, reader.id).join('\n'), /#1 — Зачёт по БЖЧ/)
})

test('/files: when the listing does not fit into a message it is sent as a .txt document', async () => {
  const h = makeHarness()
  const reader = await seedUser(h.store, 2001, { first_name: 'Маша', username: 'masha', allowed: 1 })
  const summary = 'Подробное описание материала с тегами, датой и назначением. '.repeat(6)
  for (let index = 1; index <= 12; index++) {
    await h.store.createMaterial({
      title: `Материал ${index}`,
      summary,
      description: summary,
      content: '',
      kind: 'note',
      tags: ['тест', `номер${index}`],
      author_id: ADMIN_ID,
      author_name: 'Андрей',
      search_text: summary,
      ai_status: 'ok',
    }, Date.parse('2026-12-30T09:00:00Z') + index)
  }
  await h.engine.handleUpdate(privateText('/files', reader))
  const docs = callsOf(h.telegram, 'sendDocument', reader.id).filter(call => call.multipart)
  assert.equal(docs.length, 1)
  assert.equal(docs[0].file.filename, 'spisok-failov-2026-12-30.txt')
  assert.equal(docs[0].file.mime, 'text/plain')
  assert.match(docs[0].params.caption, /материалов — 12, файлов — 0/)
  const text = new TextDecoder().decode(docs[0].file.bytes)
  assert.match(text, /#1 — Материал 1/)
  assert.match(text, /#12 — Материал 12/)
  assert.match(text, /Теги: #тест #номер1/)
  assert.equal(sentTexts(h.telegram, reader.id).length, 0, 'длинный листинг не дублируется в сообщении')
})

test('/export: an allowed reader downloads a ZIP with listing, manifest and all files; a stranger gets nothing', async () => {
  const h = makeHarness()
  const reader = await seedUser(h.store, 2001, { first_name: 'Маша', username: 'masha', allowed: 1 })
  addFakeFile(h.telegram, 'f1', 'photo bytes 1')
  h.ai.cards.push(examCard(h.clock.current))
  await h.engine.handleUpdate(privatePhoto(ADMIN, { fileId: 'f1', caption: 'БЖЧ: зачёт 15 января 2027 в 10:00, ауд. 305' }))
  addFakeFile(h.telegram, 'doc-1', 'PDF pretend content')
  h.ai.cards.push(DEFAULT_CARD)
  await h.engine.handleUpdate(privateDocument(ADMIN, {
    fileId: 'doc-1', fileName: 'metodichka.pdf', caption: 'Методичка по БЖЧ, лаба 2',
  }))

  h.telegram.calls.length = 0
  await h.engine.handleUpdate(privateText('/export', reader))
  const docs = callsOf(h.telegram, 'sendDocument', reader.id).filter(call => call.multipart)
  assert.equal(docs.length, 1)
  const call = docs[0]
  assert.equal(call.file.filename, 'arhiv-2026-12-30.zip')
  assert.equal(call.file.mime, 'application/zip')
  assert.match(call.params.caption, /материалов — 2, файлов — 2/)
  assert.ok(call.file.bytes.length > 100)

  const entries = readZipEntries(call.file.bytes)
  const names = entries.map(entry => entry.name)
  assert.ok(names.includes('README.txt'))
  assert.ok(names.includes('spisok-failov.md'))
  assert.ok(names.includes('materials.json'))
  assert.ok(names.some(name => name.startsWith('files/1/') && name.endsWith('.jpg')))
  assert.ok(names.some(name => name.startsWith('files/2/') && name.endsWith('metodichka.pdf')))
  const decoder = new TextDecoder()
  const manifest = JSON.parse(decoder.decode(entries.find(entry => entry.name === 'materials.json').data))
  assert.equal(manifest.materials.length, 2)
  assert.equal(manifest.files_count, 2)
  assert.equal(manifest.materials[0].events[0].date, '2027-01-15')
  assert.equal(manifest.materials[0].events[0].time, '10:00')
  const listing = decoder.decode(entries.find(entry => entry.name === 'spisok-failov.md').data)
  assert.match(listing, /#1 — Зачёт по БЖЧ/)
  assert.match(listing, /📅 Зачёт по БЖЧ: 15 января 2027, 10:00 · ауд\. 305/)
  assert.match(listing, /#2 —/)
  assert.match(decoder.decode(entries.find(entry => entry.name.startsWith('files/1/')).data), /photo bytes 1/)
  assert.match(decoder.decode(entries.find(entry => entry.name.startsWith('files/2/')).data), /PDF pretend content/)
  assert.match(decoder.decode(entries.find(entry => entry.name === 'README.txt').data), /spisok-failov\.md/)

  const stranger = person(4001, { first_name: 'Олег', username: 'oleg' })
  await h.engine.handleUpdate(privateText('/export', stranger))
  assert.equal(callsOf(h.telegram, 'sendDocument', stranger.id).length, 0)
  assert.match(sentPhotoCaptions(h.telegram, stranger.id).at(-1), /Доступ к архиву пока не открыт/)
})

test('/export and /files are honest about an empty archive; an archive over the limit is not built', async () => {
  const h = makeHarness()
  await h.engine.handleUpdate(privateText('/files', ADMIN))
  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /листинга нет/)
  await h.engine.handleUpdate(privateText('/export', ADMIN))
  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /экспортировать нечего/)
  await h.engine.handleUpdate(privateText('/dates', ADMIN))
  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /нет дат зачётов, экзаменов/)

  const small = makeHarness({ env: { EXPORT_MAX_MB: '1' } })
  const created = Date.parse('2026-12-30T09:00:00Z')
  const id = await small.store.createMaterial({
    title: 'Большой файл', summary: 'Файл на 2 МБ.', description: '', content: '', kind: 'files', url: '',
    category_id: null, category_path: 'Без категории', tags: [], events: [], author_id: ADMIN_ID, author_name: 'Андрей',
    search_text: 'Большой файл', ai_status: 'ok', vector_status: 'none', created_at: created, updated_at: created,
  }, created)
  await small.store.addMaterialFiles(id, [{
    file_id: 'big', file_unique_id: 'big', file_name: 'big.bin', mime: 'application/octet-stream',
    size: 2 * 1024 * 1024, r2_key: 'files/big', sha256: 'bigsha', kind: 'document',
  }], created)
  await small.engine.handleUpdate(privateText('/export', ADMIN))
  assert.match(sentTexts(small.telegram, ADMIN_ID).at(-1), /больше лимита 1,0 МБ/)
  assert.equal(callsOf(small.telegram, 'sendDocument', ADMIN_ID).length, 0)
})

test('an author can send an exam/credit date as a plain message: it is saved, AI extracts the event, /dates and the card show it', async () => {
  const h = makeHarness()
  h.ai.cards.push(examCard(h.clock.current))
  await h.engine.handleUpdate(privateText('Зачёт по БЖЧ 15 января 2027 в 10:00, ауд. 305', ADMIN))

  assert.equal(count(h, 'materials'), 1, 'объявление с датой сохраняется без команды /add')
  const material = await h.store.getMaterial(1)
  assert.equal(material.kind, 'note')
  assert.deepEqual(material.events, [{ kind: 'зачёт', subject: 'БЖЧ', date: '2027-01-15', time: '10:00', place: 'ауд. 305' }])
  const reply = sentTexts(h.telegram, ADMIN_ID).join('\n')
  assert.match(reply, /#1 — Зачёт по БЖЧ/)
  assert.match(reply, /📅 Зачёт по БЖЧ: 15 января 2027, 10:00 · ауд\. 305/)
  assert.match(reply, /сохранил её как материал/)
  assert.equal(h.ai.calls.embed.length, 1, 'только индексация материала, поискового запроса не было')

  h.telegram.calls.length = 0
  await h.engine.handleUpdate(privateText('/dates', ADMIN))
  const dates = sentTexts(h.telegram, ADMIN_ID).at(-1)
  assert.match(dates, /Ближайшие даты из архива/)
  assert.match(dates, /Зачёт по БЖЧ: 15 января 2027, 10:00 · ауд\. 305/)
  assert.match(dates, /#1 «Зачёт по БЖЧ»/)

  h.telegram.calls.length = 0
  await h.engine.handleUpdate(privateText('/get 1', ADMIN))
  const card = sentTexts(h.telegram, ADMIN_ID).join('\n')
  assert.match(card, /📅 Зачёт по БЖЧ: 15 января 2027, 10:00 · ауд\. 305/)

  // Вопрос и запрос «скинь…» — это поиск, а не добавление. Читатель тоже не добавляет.
  const reader = await seedUser(h.store, 2001, { first_name: 'Маша', username: 'masha', allowed: 1 })
  for (const text of ['Когда зачёт по БЖЧ 15 января 2027?', 'скинь инфу про экзамен 15 января 2027']) {
    await h.engine.handleUpdate(privateText(text, ADMIN))
  }
  await h.engine.handleUpdate(privateText('Зачёт по БЖЧ 15 января 2027 в 10:00, ауд. 305', reader))
  assert.equal(count(h, 'materials'), 1, 'поисковые запросы и сообщения читателей базу не меняют')
})

test('a photo without caption: AI looks at the image, the author is asked to describe it, and only then is the material saved with its event', async () => {
  const h = makeHarness()
  h.ai.attachmentHint = 'скриншот расписания: «Зачёт по БЖЧ — 15 января 2027, 10:00, ауд. 305»'
  addFakeFile(h.telegram, 'photo-exam', 'photo bytes exam')
  await h.engine.handleUpdate(privatePhoto(ADMIN, { fileId: 'photo-exam' }))

  const prompt = sentTexts(h.telegram, ADMIN_ID).at(-1)
  assert.match(prompt, /Файл сохранён\. Пришли одним сообщением короткое описание/)
  assert.match(prompt, /Похоже, на фото: скриншот расписания/)
  assert.match(prompt, /Зачёт по БЖЧ/)
  assert.equal(h.ai.calls.describe.length, 1)
  assert.equal(h.ai.calls.describe[0].mime, 'image/jpeg')
  assert.ok(h.ai.calls.describe[0].bytes.length > 0)
  assert.equal(count(h, 'materials'), 0, 'без описания автора материал не сохраняется')
  assert.equal(h.ai.calls.classify.length, 0)

  h.ai.cards.push(examCard(h.clock.current))
  await h.engine.handleUpdate(privateText('БЖЧ, зачёт 15 января 2027 в 10:00, ауд. 305', ADMIN))
  const material = await h.store.getMaterial(1)
  assert.equal(material.files.length, 1)
  assert.deepEqual(material.events.map(event => event.date), ['2027-01-15'])
  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /📅 Зачёт по БЖЧ/)
})

test('a photo with a caption is added without /add; if AI cannot look at an uncaptioned photo, the plain description prompt still works', async () => {
  const h = makeHarness()
  addFakeFile(h.telegram, 'photo-cap', 'photo bytes cap')
  h.ai.cards.push(examCard(h.clock.current))
  await h.engine.handleUpdate(privatePhoto(ADMIN, { fileId: 'photo-cap', caption: 'Зачёт по БЖЧ 15 января 2027 в 10:00, ауд. 305' }))
  assert.equal(count(h, 'materials'), 1)
  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /#1 — Зачёт по БЖЧ/)
  assert.equal(h.ai.calls.describe.length, 0, 'с подписью подсказка ИИ не нужна')

  h.ai.attachmentHint = new Error('conversion is unavailable')
  addFakeFile(h.telegram, 'photo-blind', 'photo bytes blind')
  await h.engine.handleUpdate(privatePhoto(ADMIN, { fileId: 'photo-blind' }))
  const prompt = sentTexts(h.telegram, ADMIN_ID).at(-1)
  assert.match(prompt, /Файл сохранён\. Пришли одним сообщением короткое описание/)
  assert.doesNotMatch(prompt, /Похоже, на фото/)
  const pending = await h.store.getPending(ADMIN_ID)
  assert.equal(pending.kind, 'files')
  assert.equal(pending.files.length, 1)
})

test('/describe keeps previously extracted events if the new AI card has no events', async () => {
  const h = makeHarness()
  h.ai.cards.push(examCard(h.clock.current))
  await h.engine.handleUpdate(privateText('Зачёт по БЖЧ 15 января 2027 в 10:00, ауд. 305', ADMIN))
  assert.equal((await h.store.getMaterial(1)).events.length, 1)

  h.ai.cards.push({ ...DEFAULT_CARD })
  await h.engine.handleUpdate(privateText('/describe 1 Зачёт по БЖЧ, аудитория 305, 15 января', ADMIN))
  const material = await h.store.getMaterial(1)
  assert.equal(material.events.length, 1, 'дата зачёта не потеряна после обновления описания')
  assert.equal(material.events[0].date, '2027-01-15')
  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /📅 Зачёт по БЖЧ/)
})

test('in the configured group /dates works, while /files and /export ask to write in private', async () => {
  const GROUP = '-100777'
  const h = makeHarness({ env: { GROUP_CHAT_ID: GROUP } })
  h.ai.cards.push(examCard(h.clock.current))
  await h.engine.handleUpdate(privateText('Зачёт по БЖЧ 15 января 2027 в 10:00, ауд. 305', ADMIN))
  const member = person(2001, { first_name: 'Маша', username: 'masha' })
  h.telegram.members.set(`${GROUP}:${member.id}`, 'member')

  await h.engine.handleUpdate(groupText(GROUP, member, '/dates'))
  assert.match(sentTexts(h.telegram, GROUP).at(-1), /Зачёт по БЖЧ: 15 января 2027, 10:00 · ауд\. 305/)
  await h.engine.handleUpdate(groupText(GROUP, member, '/export'))
  assert.match(sentTexts(h.telegram, GROUP).at(-1), /работают в личке/)
  await h.engine.handleUpdate(groupText(GROUP, member, '/files'))
  assert.match(sentTexts(h.telegram, GROUP).at(-1), /работают в личке/)
  assert.equal(callsOf(h.telegram, 'sendDocument', GROUP).length, 0, 'архив в группу не отправляется')
})
