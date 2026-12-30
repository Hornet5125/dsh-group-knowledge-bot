import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ADMIN_ID, DEFAULT_CARD, addFakeFile, callbackQuery, callsOf, groupText, makeHarness, person, privateDocument, privatePhoto,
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

test('/files: an allowed reader browses folders of the active semester and opens a material by button', async () => {
  const h = makeHarness()
  const reader = await seedUser(h.store, 2001, { first_name: 'Маша', username: 'masha', allowed: 1 })
  addFakeFile(h.telegram, 'f1', 'photo bytes 1')
  h.ai.cards.push(examCard(h.clock.current))
  await h.engine.handleUpdate(privatePhoto(ADMIN, { fileId: 'f1', caption: 'БЖЧ: зачёт 15 января 2027 в 10:00, ауд. 305' }))

  h.telegram.calls.length = 0
  await h.engine.handleUpdate(privateText('/files', reader))
  const root = callsOf(h.telegram, 'sendMessage', reader.id).at(-1)
  assert.match(root.params.text, /🗂 <b>Архив группы<\/b>/)
  const rootButtons = root.params.reply_markup.inline_keyboard.flat()
  assert.ok(rootButtons.every(button => button.callback_data !== 'fold:m:1'), 'на верхнем уровне только папки, без материалов')
  assert.equal(rootButtons.filter(button => button.text.includes('семестр')).length, 8, 'в корне все 8 семестров')
  assert.ok(rootButtons.some(button => button.text.includes('Прочее')), 'в корне есть общая папка «Прочее»')
  assert.ok(rootButtons.some(button => button.text.includes('3 семестр · текущий')), 'текущий семестр выделен')
  const current = rootButtons.find(button => button.text.includes('3 семестр'))
  await h.engine.handleUpdate(callbackQuery(reader, current.callback_data, { id: 'cb-files-0', messageId: 10 }))
  let view = callsOf(h.telegram, 'editMessageText', reader.id).at(-1)
  assert.match(view.params.text, /🗂 <b>3 семестр<\/b>/)
  const subject = view.params.reply_markup.inline_keyboard.flat().find(button => button.text.includes('БЖЧ'))
  assert.ok(subject, 'дисциплина показана папкой')
  assert.ok(subject.callback_data.startsWith('fold:open:'))

  await h.engine.handleUpdate(callbackQuery(reader, subject.callback_data, { id: 'cb-files-1', messageId: 10 }))
  view = callsOf(h.telegram, 'editMessageText', reader.id).at(-1)
  assert.match(view.params.text, /3 семестр \/ БЖЧ/)
  const subfolder = view.params.reply_markup.inline_keyboard.flat().find(button => button.text.includes('Зачёт'))
  assert.ok(subfolder, 'внутри дисциплины — папка «Зачёт»')

  await h.engine.handleUpdate(callbackQuery(reader, subfolder.callback_data, { id: 'cb-files-2', messageId: 10 }))
  view = callsOf(h.telegram, 'editMessageText', reader.id).at(-1)
  assert.match(view.params.text, /3 семестр \/ БЖЧ \/ Зачёт/)
  const materialButton = view.params.reply_markup.inline_keyboard.flat().find(button => button.callback_data === 'fold:m:1')
  assert.ok(materialButton)
  assert.match(materialButton.text, /#1.*Зачёт по БЖЧ/)

  await h.engine.handleUpdate(callbackQuery(reader, materialButton.callback_data, { id: 'cb-files-3', messageId: 10 }))
  const photo = callsOf(h.telegram, 'sendPhoto', reader.id).at(-1)
  assert.match(photo.params.caption, /#1 — Зачёт по БЖЧ/)
  assert.match(photo.params.caption, /Полка: 3 семестр \/ БЖЧ \/ Зачёт/)
  assert.match(photo.params.caption, /📅 Зачёт по БЖЧ: 15 января 2027, 10:00 · ауд\. 305/)
  assert.match(photo.params.caption, /Теги: #бжч #зачет/)

  // /list — синоним /files.
  h.telegram.calls.length = 0
  await h.engine.handleUpdate(privateText('/list', reader))
  assert.match(sentTexts(h.telegram, reader.id).join('\n'), /3 семестр/)
  assert.equal(callsOf(h.telegram, 'sendDocument', reader.id).length, 0, 'листинг файлом больше не отправляется')
  assert.equal(callsOf(h.telegram, 'sendPhoto', reader.id).length, 0, 'фото вместе со списком папок не шлём')
})

test('/files: a folder with many materials is paginated instead of dumping every file at once', async () => {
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
      category_path: '3 семестр / Без дисциплины',
    }, Date.parse('2026-12-30T09:00:00Z') + index)
  }
  await h.engine.handleUpdate(privateText('/files', reader))
  const root = callsOf(h.telegram, 'sendMessage', reader.id).at(-1)
  const current = root.params.reply_markup.inline_keyboard.flat().find(button => button.text.includes('3 семестр'))
  await h.engine.handleUpdate(callbackQuery(reader, current.callback_data, { id: 'cb-page-0', messageId: 10 }))
  const semesterView = callsOf(h.telegram, 'editMessageText', reader.id).at(-1)
  const folder = semesterView.params.reply_markup.inline_keyboard.flat().find(button => button.text.includes('Без дисциплины'))
  assert.ok(folder)
  await h.engine.handleUpdate(callbackQuery(reader, folder.callback_data, { id: 'cb-page-1', messageId: 10 }))
  let view = callsOf(h.telegram, 'editMessageText', reader.id).at(-1)
  assert.match(view.params.text, /Страница 1 из 2/)
  let buttons = view.params.reply_markup.inline_keyboard.flat()
  assert.equal(buttons.filter(button => button.callback_data.startsWith('fold:m:')).length, 8)
  const next = buttons.find(button => button.text.includes('Вперёд'))
  assert.ok(next)
  await h.engine.handleUpdate(callbackQuery(reader, next.callback_data, { id: 'cb-page-2', messageId: 10 }))
  view = callsOf(h.telegram, 'editMessageText', reader.id).at(-1)
  assert.match(view.params.text, /Страница 2 из 2/)
  buttons = view.params.reply_markup.inline_keyboard.flat()
  assert.equal(buttons.filter(button => button.callback_data.startsWith('fold:m:')).length, 4)
  const back = buttons.find(button => button.text === '⬆️ На уровень выше')
  assert.ok(back && back.callback_data.startsWith('fold:open:'), 'есть возврат на уровень выше — в семестр')
  assert.equal(callsOf(h.telegram, 'sendDocument', reader.id).length, 0, 'листинг .txt больше не отправляется')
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
  const emptyRoot = callsOf(h.telegram, 'sendMessage', ADMIN_ID).at(-1)
  assert.match(emptyRoot.params.text, /🗂 <b>Архив группы<\/b>/)
  const emptyButtons = emptyRoot.params.reply_markup.inline_keyboard.flat()
  for (let number = 1; number <= 8; number++) {
    assert.ok(emptyButtons.some(button => button.text.includes(`${number} семестр`)), `пустой семестр ${number} всё равно в корне`)
  }
  assert.ok(emptyButtons.some(button => button.text.includes('Прочее')))
  await h.engine.handleUpdate(callbackQuery(ADMIN, emptyButtons.find(button => button.text.includes('3 семестр')).callback_data, { id: 'cb-empty-sem', messageId: 10 }))
  assert.match(callsOf(h.telegram, 'editMessageText', ADMIN_ID).at(-1).params.text, /В этой папке пока пусто/)
  await h.engine.handleUpdate(privateText('/export', ADMIN))
  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /экспортировать нечего/)
  await h.engine.handleUpdate(privateText('/dates', ADMIN))
  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /нет дат зачётов, экзаменов/)

  const small = makeHarness({ env: { EXPORT_MAX_MB: '1' } })
  const created = Date.parse('2026-12-30T09:00:00Z')
  const id = await small.store.createMaterial({
    title: 'Большой файл', summary: 'Файл на 2 МБ.', description: '', content: '', kind: 'files', url: '',
    category_id: null, category_path: '3 семестр / Без дисциплины', tags: [], events: [], author_id: ADMIN_ID, author_name: 'Андрей',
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
  assert.match(dates, /Ближайшие даты · 3 семестр/)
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
