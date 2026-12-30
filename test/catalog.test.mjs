import test from 'node:test'
import assert from 'node:assert/strict'
import { validateCard, buildSearchText } from '../src/ai.mjs'
import {
  eventSearchLine, formatEventLine, looksLikeEventNotice, normalizeEventDate, normalizeEventTime,
  normalizeEvents,
} from '../src/events.mjs'
import {
  archivePathForFile, buildListing, buildManifest, exportReadme, formatBytes, formatDate, formatDateTime,
} from '../src/catalog.mjs'
import { buildZip, crc32 } from '../src/zip.mjs'

const NOW = new Date('2026-12-30T10:00:00Z')

/** Простой разбор ZIP методом store: проверяем, что архив читается и данные совпадают. */
function readZip(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let eocd = -1
  for (let i = bytes.length - 22; i >= 0; i--) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break }
  }
  assert.ok(eocd >= 0, 'end of central directory found')
  const count = view.getUint16(eocd + 10, true)
  const centralOffset = view.getUint32(eocd + 16, true)
  const decoder = new TextDecoder()
  const entries = []
  let p = centralOffset
  for (let i = 0; i < count; i++) {
    assert.equal(view.getUint32(p, true), 0x02014b50)
    const method = view.getUint16(p + 10, true)
    const crc = view.getUint32(p + 16, true)
    const size = view.getUint32(p + 24, true)
    const nameLength = view.getUint16(p + 28, true)
    const extraLength = view.getUint16(p + 30, true)
    const commentLength = view.getUint16(p + 32, true)
    const localOffset = view.getUint32(p + 42, true)
    const name = decoder.decode(bytes.subarray(p + 46, p + 46 + nameLength))
    assert.equal(view.getUint32(localOffset, true), 0x04034b50)
    const localNameLength = view.getUint16(localOffset + 26, true)
    const localExtraLength = view.getUint16(localOffset + 28, true)
    const dataStart = localOffset + 30 + localNameLength + localExtraLength
    const data = bytes.subarray(dataStart, dataStart + size)
    entries.push({ name, method, crc, data })
    p += 46 + nameLength + extraLength + commentLength
  }
  return entries
}

function sampleMaterial(overrides = {}) {
  return {
    id: 7,
    title: 'Условие лабы 2',
    summary: 'Условие и варианты лабораторной работы.',
    description: 'БЖЧ, лаба 2',
    content: '',
    kind: 'files',
    url: '',
    category_path: '3 семестр / БЖЧ / Лаба 2 / Условие',
    tags: ['бжч', 'лаба 2'],
    events: [{ kind: 'зачёт', subject: 'БЖЧ', date: '2027-01-15', time: '10:00', place: 'ауд. 305' }],
    author_id: '1',
    author_name: 'Андрей',
    created_at: Date.parse('2026-12-30T09:00:00Z'),
    updated_at: Date.parse('2026-12-30T09:00:00Z'),
    files: [{ file_name: 'photo-abc.jpg', mime: 'image/jpeg', size: 2048, r2_key: 'files/abc', sha256: 'abc', kind: 'photo' }],
    ...overrides,
  }
}

test('normalizeEvents: formats dates, infers the next year, dedupes and drops invalid events', () => {
  const events = normalizeEvents([
    { kind: 'зачёт', subject: 'БЖЧ', date: '15.01.2027', time: '10:00', place: 'ауд. 305' },
    { kind: 'экзамен', subject: 'Математический анализ', date: '2027-01-20' },
    { kind: 'зачет', subject: 'Физика', date: '15 января', time: '9' },
    { kind: 'экзамен', subject: 'Ошибка', date: '32.01.2027' },
    { kind: 'зачёт', subject: 'Дубль', date: '15.01.2027', time: '10:00' },
    { kind: 'дедлайн', subject: 'Курсовая', date: '01.02.2027', time: '23:59', place: 'онлайн' },
    { kind: 'консультация', subject: 'БЖЧ', date: '14.01.2027', time: '12.30' },
  ], { now: NOW })

  assert.equal(events.length, 5, 'не больше пяти событий на материал')
  assert.deepEqual(events[0], { kind: 'зачёт', subject: 'БЖЧ', date: '2027-01-15', time: '10:00', place: 'ауд. 305' })
  assert.equal(events[1].kind, 'экзамен')
  assert.equal(events[1].date, '2027-01-20')
  assert.equal(events[1].time, '')
  assert.equal(events[2].date, '2027-01-15', '«15 января» в декабре — это следующий год')
  assert.equal(events[2].time, '09:00')
  assert.equal(events[3].kind, 'дедлайн')
  assert.equal(events[4].time, '12:30')

  assert.equal(normalizeEventDate('15 января', new Date('2027-01-10T10:00:00Z')), '2027-01-15')
  assert.equal(normalizeEventDate('15 января', new Date('2027-02-10T10:00:00Z')), '2028-01-15')
  assert.equal(normalizeEventDate('31.02.2027', NOW), '')
  assert.equal(normalizeEventTime('25:00'), '')
  assert.equal(formatEventLine(events[0]), '📅 Зачёт по БЖЧ: 15 января 2027, 10:00 · ауд. 305')
  assert.equal(eventSearchLine(events[0]), 'Зачёт по БЖЧ: 15.01.2027, 10:00, ауд. 305')
})

test('validateCard accepts optional events but does not invent them; search text includes event dates', () => {
  const raw = {
    title: 'Дата зачёта по БЖЧ',
    summary: 'Зачёт 15 января 2027 года в 10:00, аудитория 305.',
    category: { semester: '3 семестр', subject: 'БЖЧ', work: '', type: 'Зачёт' },
    tags: ['бжч', 'зачёт'],
    events: [{ kind: 'зачёт', subject: 'БЖЧ', date: '15.01.2027', time: '10:00', place: 'ауд. 305' }],
  }
  const card = validateCard(raw, { now: NOW })
  assert.equal(card.events.length, 1)
  assert.equal(card.events[0].date, '2027-01-15')
  const without = validateCard({ ...raw, events: undefined }, { now: NOW })
  assert.deepEqual(without.events, [])
  const search = buildSearchText({ title: card.title, summary: card.summary, tags: card.tags, categoryPath: card.categoryPath, events: card.events })
  assert.match(search, /15\.01\.2027/)
  assert.match(search, /Зачёт по БЖЧ/)
})

test('looksLikeEventNotice catches exam/credit announcements with dates but leaves search queries alone', () => {
  assert.equal(looksLikeEventNotice('Зачёт по БЖЧ 15 января 2027 в 10:00, ауд. 305'), true)
  assert.equal(looksLikeEventNotice('Экзамен по матану 20.01.2027 в 9:00, 412 кабинет'), true)
  assert.equal(looksLikeEventNotice('Консультация перед экзаменом 14 января, онлайн'), true)
  assert.equal(looksLikeEventNotice('Дедлайн по курсовой 01.02.2027'), true)

  assert.equal(looksLikeEventNotice('когда зачёт по БЖЧ 15 января 2027?'), false)
  assert.equal(looksLikeEventNotice('скинь инфу про экзамен 15 января 2027'), false)
  assert.equal(looksLikeEventNotice('найди расписание экзаменов 20.01.2027'), false)
  assert.equal(looksLikeEventNotice('Зачёт будет в январе, точной даты пока нет'), false)
  assert.equal(looksLikeEventNotice('Привет, как дела?'), false)
})

test('buildListing lists every material with tags, purpose, dates, events and files', () => {
  const materials = [
    sampleMaterial(),
    sampleMaterial({
      id: 9, title: 'Конспект по диффузии', kind: 'note', url: '', files: [], tags: ['физика', 'диффузия'],
      category_path: '3 семестр / Физика / Лекции / Конспект', summary: 'Что такое диффузия и формула Фика.',
      content: 'Диффузия — перенос вещества из области большей концентрации в область меньшей.',
      events: [], created_at: Date.parse('2026-12-29T08:15:00Z'), updated_at: Date.parse('2026-12-29T08:15:00Z'),
    }),
  ]
  const listing = buildListing(materials, { generatedAt: NOW.getTime(), utcOffsetHours: 3 })
  for (const part of [
    '#7 — Условие лабы 2', 'Полка: 3 семестр / БЖЧ / Лаба 2 / Условие', 'Назначение: Условие и варианты лабораторной работы.',
    'Теги: #бжч #лаба 2', 'Автор: Андрей', 'Добавлено: 30.12.2026', '📅 Зачёт по БЖЧ: 15 января 2027, 10:00 · ауд. 305',
    'photo-abc.jpg — 2,0 КБ · image/jpeg', '#9 — Конспект по диффузии', 'Файлы: нет (заметка или ссылка)',
    'Текст: Диффузия — перенос вещества', 'Материалов: 2 · файлов: 1',
  ]) {
    assert.ok(listing.includes(part), `в листинге должно быть: ${part}`)
  }
  assert.match(buildListing([], { generatedAt: NOW.getTime() }), /В базе пока нет материалов/)
  assert.equal(formatDate(NOW.getTime(), 3), '30.12.2026')
  assert.equal(formatDateTime(NOW.getTime(), 3), '30.12.2026 13:00')
  assert.equal(formatBytes(1536), '1,5 КБ')
  assert.equal(formatBytes(3 * 1024 * 1024), '3,0 МБ')
})

test('buildManifest and archive paths describe files without internal storage keys', () => {
  const material = sampleMaterial()
  const path = archivePathForFile(material.id, 0, material.files[0].file_name)
  assert.equal(path, 'files/7/01-photo-abc.jpg')
  assert.equal(archivePathForFile(7, 0, '../../etc/passwd'), 'files/7/01-_.._etc_passwd')
  const manifest = buildManifest([material], {
    generatedAt: NOW.getTime(), utcOffsetHours: 3, fileEntries: new Map([['7:0', path]]),
  })
  assert.equal(manifest.materials_count, 1)
  assert.equal(manifest.files_count, 1)
  assert.equal(manifest.materials[0].files[0].archive_path, path)
  assert.equal(manifest.materials[0].files[0].missing, false)
  assert.equal(JSON.stringify(manifest).includes('r2_key'), false)
  assert.equal(JSON.stringify(manifest).includes('file_id'), false)
  assert.match(exportReadme({ generatedAt: NOW.getTime(), materialsCount: 1, filesCount: 1 }), /spisok-failov\.md/)
  assert.match(exportReadme({ generatedAt: NOW.getTime(), materialsCount: 1, filesCount: 1 }), /materials\.json/)
})

test('buildZip creates a readable ZIP with CRC32, UTF-8 names and stored data', () => {
  assert.equal(crc32(new TextEncoder().encode('hello')), 0x3610a686)
  const photo = new Uint8Array([0xff, 0xd8, 0xff, 0x00, 0x01, 0x02])
  const zip = buildZip([
    { name: 'README.txt', data: 'Привет, архив!' },
    { name: 'files/1/01-photo.jpg', data: photo },
    { name: 'materials.json', data: JSON.stringify({ ok: true }) },
  ], { now: NOW })
  assert.equal(zip[0], 0x50)
  assert.equal(zip[1], 0x4b)
  const entries = readZip(zip)
  assert.deepEqual(entries.map(entry => entry.name), ['README.txt', 'files/1/01-photo.jpg', 'materials.json'])
  assert.equal(new TextDecoder().decode(entries[0].data), 'Привет, архив!')
  assert.deepEqual([...entries[1].data], [...photo])
  for (const entry of entries) {
    assert.equal(entry.method, 0)
    assert.equal(entry.crc, crc32(entry.data))
  }
  const empty = buildZip([], { now: NOW })
  assert.deepEqual(readZip(empty), [])
})
