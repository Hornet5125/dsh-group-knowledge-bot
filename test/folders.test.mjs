import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import {
  ADMIN_ID, DEFAULT_CARD, ROOT, addFakeFile, callbackQuery, callsOf, makeHarness, person, privatePhoto, privateText,
  readZipEntries, seedUser, sentTexts,
} from './helpers.mjs'
import { buildSearchText, createAi, validateCard } from '../src/ai.mjs'
import { parseConfig } from '../src/config.mjs'
import { sha256Hex } from '../src/text.mjs'
import {
  FALLBACK_SUBJECT, OTHER_ROOT, ROOT_KEY, ROOT_TITLE, buildFolderTree, categoryFieldsFromSegments,
  categoryPathFromFields, findFolder, folderKey, folderSegments, folderView, inActiveScope, inCurrentSemester,
  inOtherFolder, materialFolderPath, normalizeCategoryForSave, semesterLabel,
} from '../src/folders.mjs'

const ADMIN = person(ADMIN_ID, { first_name: 'Андрей', username: 'andrey' })
const flatten = markup => (markup?.inline_keyboard || []).flat()
const lastSend = (h, chatId) => callsOf(h.telegram, 'sendMessage', chatId).at(-1)
const lastEdit = (h, chatId) => callsOf(h.telegram, 'editMessageText', chatId).at(-1)

function material(id, title, categoryPath, extra = {}) {
  return {
    id,
    title,
    category_path: categoryPath,
    kind: 'note',
    files: [],
    tags: ['тест'],
    summary: `Про ${title}.`,
    events: extra.events || [],
  }
}

test('semesterLabel normalizes "3", "3 семестр" and "3 сем." to the same active label', () => {
  assert.equal(semesterLabel('3'), '3 семестр')
  assert.equal(semesterLabel('3 семестр'), '3 семестр')
  assert.equal(semesterLabel('3 сем.'), '3 семестр')
  assert.equal(semesterLabel(' 3   семестр '), '3 семестр')
  assert.equal(semesterLabel(''), '')
})

test('normalizeCategoryForSave always writes the active semester and puts type into work when work is empty', () => {
  const fields = normalizeCategoryForSave({ semester: '2 семестр', subject: 'Математика', work: 'Лабы', type: 'Лаба 2' }, '3 семестр')
  assert.deepEqual(fields, { semester: '3 семестр', subject: 'Математика', work: 'Лабы', type: 'Лаба 2' })
  assert.equal(categoryPathFromFields(fields), '3 семестр / Математика / Лабы / Лаба 2')

  const methodichka = normalizeCategoryForSave({ semester: '', subject: 'Математика', work: 'Методичка', type: '' }, '3')
  assert.deepEqual(methodichka, { semester: '3 семестр', subject: 'Математика', work: 'Методичка', type: '' })
  assert.equal(categoryPathFromFields(methodichka), '3 семестр / Математика / Методичка')

  const shifted = normalizeCategoryForSave({ semester: '2 семестр', subject: 'Математика', work: '', type: 'Конспект' }, '3 семестр')
  assert.deepEqual(shifted, { semester: '3 семестр', subject: 'Математика', work: 'Конспект', type: '' })

  const empty = normalizeCategoryForSave({}, '3 семестр')
  assert.deepEqual(empty, { semester: '3 семестр', subject: FALLBACK_SUBJECT, work: '', type: '' })

  const slashes = normalizeCategoryForSave({ subject: 'Математика / Методичка', work: 'Лабы/2', type: 'Ответы' }, '3 семестр')
  assert.deepEqual(slashes, { semester: '3 семестр', subject: 'Математика Методичка', work: 'Лабы 2', type: 'Ответы' })

  const other = normalizeCategoryForSave({ semester: 'Прочее', subject: 'Видео', work: '', type: '' }, '3 семестр')
  assert.deepEqual(other, { semester: OTHER_ROOT, subject: '', work: 'Видео', type: '' }, '«Прочее» остаётся общей папкой, раздел уходит в work')
  assert.equal(categoryPathFromFields(other), 'Прочее / Видео')
  const otherTyped = normalizeCategoryForSave({ semester: 'прочее', subject: '', work: '', type: 'Приколы' }, '3 семестр')
  assert.deepEqual(otherTyped, { semester: OTHER_ROOT, subject: '', work: 'Приколы', type: '' })
  assert.equal(categoryPathFromFields(otherTyped), 'Прочее / Приколы')
})

test('folderSegments shows legacy paths under the active semester, while inCurrentSemester requires an explicit semester segment', () => {
  assert.deepEqual(folderSegments('3 семестр / Математика / Методичка', '3 семестр'), ['3 семестр', 'Математика', 'Методичка'])
  assert.deepEqual(folderSegments('2 семестр / История / Зачёт', '3 семестр'), ['2 семестр', 'История', 'Зачёт'])
  assert.deepEqual(folderSegments('Биология / Конспект', '3 семестр'), ['3 семестр', 'Биология', 'Конспект'])
  assert.deepEqual(folderSegments('Без категории', '3 семестр'), ['3 семестр', FALLBACK_SUBJECT])
  assert.deepEqual(folderSegments('', '3 семестр'), ['3 семестр', FALLBACK_SUBJECT])
  assert.equal(materialFolderPath({ category_path: 'Биология / Конспект' }, '3 семестр'), '3 семестр / Биология / Конспект')

  assert.equal(inCurrentSemester('3 семестр / Математика / Методичка', '3 семестр'), true)
  assert.equal(inCurrentSemester('2 семестр / Математика / Методичка', '3 семестр'), false)
  assert.equal(inCurrentSemester('Биология / Конспект', '3 семестр'), false, 'без явного семестра материал не считается текущим (его переносит миграция 0008)')
  assert.equal(inCurrentSemester('2 Семестр / История / Зачёт', '3 семестр'), false, 'регистр сегмента семестра не важен')
  assert.equal(inCurrentSemester('3 семестр / Математика', '4 семестр'), false)

  assert.deepEqual(folderSegments('Прочее / Видео / Приколы', '3 семестр'), [OTHER_ROOT, 'Видео', 'Приколы'], '«Прочее» — вне семестров')
  assert.deepEqual(folderSegments('Прочее', '3 семестр'), [OTHER_ROOT])
  assert.equal(materialFolderPath({ category_path: 'Прочее / Видео' }, '3 семестр'), 'Прочее / Видео')
  assert.equal(inOtherFolder('Прочее / Видео'), true)
  assert.equal(inOtherFolder('3 семестр / Математика'), false)
  assert.equal(inActiveScope('Прочее / Видео', '3 семестр'), true, '«Прочее» входит в рабочую область')
  assert.equal(inActiveScope('3 семестр / Математика', '3 семестр'), true)
  assert.equal(inActiveScope('2 семестр / Математика', '3 семестр'), false)

  assert.deepEqual(categoryFieldsFromSegments(['Прочее', 'Видео', 'Приколы']), { semester: OTHER_ROOT, subject: '', work: 'Видео', type: 'Приколы' })
  assert.deepEqual(categoryFieldsFromSegments(['3 семестр', 'Математика', 'Лабы', 'Лаба 2']), {
    semester: '3 семестр', subject: 'Математика', work: 'Лабы', type: 'Лаба 2',
  })
  assert.equal(categoryFieldsFromSegments(['']), null)
})

test('buildFolderTree shows all semesters and the shared "Прочее" folder; materials of any semester are included', () => {
  const materials = [
    material(1, 'Методичка', '3 семестр / Математика / Методичка'),
    material(2, 'УМК', '3 семестр / Математика / УМК'),
    material(3, 'Лаба 2', '3 семестр / Математика / Лабы / Лаба 2'),
    material(4, 'Ответы к лабе 2', '3 семестр / Математика / Лабы / Лаба 2'),
    material(5, 'Условие', '3 семестр / Математика / Лабы / Лаба 3'),
    material(6, 'История', '2 семестр / История / Зачёт'),
    material(7, 'Без полки', 'Без категории'),
    material(8, 'Ролик', 'Прочее / Видео'),
  ]
  const root = buildFolderTree(materials, '3 семестр', { totalSemesters: 8 })
  assert.equal(root.key, ROOT_KEY)
  assert.equal(root.path, ROOT_TITLE)
  assert.deepEqual(root.children.map(node => node.name), [
    '3 семестр', '1 семестр', '2 семестр', '4 семестр', '5 семестр', '6 семестр', '7 семестр', '8 семестр', OTHER_ROOT,
  ], 'текущий семестр первым, затем остальные по номеру и «Прочее» последним')
  assert.equal(root.total, 8, 'в дереве материалы всех семестров и «Прочего»')
  const current = root.children.find(node => node.name === '3 семестр')
  assert.equal(current.key, folderKey(['3 семестр']), 'у семестра свой ключ, а не root')
  assert.notEqual(current.key, ROOT_KEY)
  assert.equal(current.total, 6)
  assert.deepEqual(current.children.map(node => node.name), [FALLBACK_SUBJECT, 'Математика'], 'дисциплины по алфавиту')
  const math = current.children.find(node => node.name === 'Математика')
  assert.equal(math.total, 5)
  assert.deepEqual(math.children.map(node => node.name), ['Лабы', 'Методичка', 'УМК'])
  assert.equal(math.children.find(node => node.name === 'Методичка').materials[0].id, 1)
  const labs = math.children.find(node => node.name === 'Лабы')
  assert.deepEqual(labs.children.map(node => node.name), ['Лаба 2', 'Лаба 3'])
  assert.equal(labs.children[0].materials.length, 2)
  assert.equal(labs.children[0].path, '3 семестр / Математика / Лабы / Лаба 2')
  const old = root.children.find(node => node.name === '2 семестр')
  assert.equal(old.total, 1, 'материал 2 семестра виден в своём семестре')
  assert.deepEqual(old.children.map(node => node.name), ['История'])
  assert.equal(old.children[0].children[0].name, 'Зачёт')
  const other = root.children.find(node => node.name === OTHER_ROOT)
  assert.equal(other.total, 1)
  assert.equal(other.children[0].name, 'Видео')
  assert.equal(other.children[0].materials[0].id, 8)
  assert.equal(root.children.find(node => node.name === '5 семестр').total, 0, 'пустой семестр всё равно в дереве')
  assert.equal(findFolder(root, current.key), current)
  assert.equal(findFolder(root, other.key), other)
  assert.equal(findFolder(root, math.key), math)
  assert.equal(findFolder(root, labs.children[0].key), labs.children[0])
  assert.equal(findFolder(root, 'deadbeefdeadbeef'), null)
  assert.equal(findFolder(root, 'root'), root)

  const short = buildFolderTree([], '3 семестр', { totalSemesters: 2 })
  assert.deepEqual(short.children.map(node => node.name), ['3 семестр', '1 семестр', '2 семестр', OTHER_ROOT], 'активный семестр в дереве даже при SEMESTER_COUNT меньше его номера')
})

test('folderView shows folders first, paginates entries and keeps keys short and stable', () => {
  const materials = []
  for (let index = 1; index <= 12; index++) materials.push(material(index, `Работа ${index}`, '3 семестр / Математика'))
  materials.push(material(20, 'Методичка', '3 семестр / Математика / Методичка'))
  const root = buildFolderTree(materials, '3 семестр')
  const rootView = folderView(root, { page: 0, pageSize: 50 })
  assert.equal(rootView.entries.filter(entry => entry.type === 'folder').length, 9, 'в корне 8 семестров + «Прочее»')
  assert.equal(rootView.entries.find(entry => entry.name === '3 семестр').rootName, '3 семестр')
  assert.equal(rootView.entries.find(entry => entry.name === OTHER_ROOT).rootName, OTHER_ROOT)
  assert.equal(rootView.entries.find(entry => entry.name === '5 семестр').total, 0)
  const math = root.children.find(node => node.name === '3 семестр').children.find(node => node.name === 'Математика')
  const view = folderView(math, { page: 0, pageSize: 8 })
  assert.equal(view.entries[0].type, 'folder', 'сначала папки')
  assert.equal(view.entries[0].name, 'Методичка')
  assert.equal(view.entries[0].total, 1)
  assert.equal(view.entries[1].type, 'material')
  assert.equal(view.pages, 2)
  assert.equal(view.page, 0)
  assert.equal(view.total, 13)
  const second = folderView(math, { page: 1, pageSize: 8 })
  assert.equal(second.entries.length, 5)
  assert.equal(second.page, 1)
  assert.equal(folderView(math, { page: 99, pageSize: 8 }).page, 1, 'страница прижимается к последней')
  assert.equal(folderView(math, { page: -3, pageSize: 8 }).page, 0)

  const key = folderKey(['3 семестр', 'Математика', 'Лабы'])
  assert.equal(key, folderKey(['3 семестр', 'Математика', 'Лабы']))
  assert.notEqual(key, folderKey(['3 семестр', 'Математика', 'Методичка']))
  assert.match(key, /^[0-9a-f]{16}$/u)
  assert.ok(`fold:open:${key}:12`.length <= 64)
})

test('migrations 0008/0009 move legacy paths by first segment, merge the fallback category and allow the same file in another semester', () => {
  const dir = path.join(ROOT, 'migrations')
  const files = fs.readdirSync(dir).filter(name => name.endsWith('.sql')).sort()
  const db = new DatabaseSync(':memory:')
  for (const name of files.filter(name => name < '0008')) db.exec(fs.readFileSync(path.join(dir, name), 'utf8'))
  db.exec(`
    INSERT INTO categories (path, semester, subject, work, type, created_at) VALUES
      ('История / Зачёт', '', 'История', 'Зачёт', '', 1),
      ('3 семестр / Математика', '3 семестр', 'Математика', '', '', 1),
      ('2 семестр / Старое', '2 семестр', 'Старое', '', '', 1),
      ('2 Семестр / Верхний', '', 'Верхний', '', '', 1),
      ('История / Экзамен за семестр', '', 'История', 'Экзамен за семестр', '', 1),
      ('3 семестр / Без дисциплины', '3 семестр', 'Без дисциплины', '', '', 1),
      ('Без категории', '', '', '', '', 1);
    INSERT INTO materials (title, category_path, category_id, author_id, created_at, updated_at) VALUES
      ('Старое', 'История / Зачёт', NULL, '1', 1, 1),
      ('Без полки', 'Без категории', (SELECT id FROM categories WHERE path = 'Без категории'), '1', 1, 1),
      ('Новое', '3 семестр / Математика / Методичка', NULL, '1', 1, 1),
      ('Второй семестр', '2 семестр / Старое', NULL, '1', 1, 1),
      ('Верхний семестр', '2 Семестр / Верхний', NULL, '1', 1, 1),
      ('Экзамен за семестр', 'История / Экзамен за семестр', NULL, '1', 1, 1),
      ('Неканон', '3 Семестр / Математика / Лекции', NULL, '1', 1, 1),
      ('Сокращённый', '3 сем. / Физика / Лекции', NULL, '1', 1, 1),
      ('Семинар', '3 семинар / Старое', NULL, '1', 1, 1);
  `)
  db.exec(fs.readFileSync(path.join(dir, '0008_semesters.sql'), 'utf8'))
  const paths = Object.fromEntries(db.prepare('SELECT title, category_path FROM materials').all().map(row => [row.title, row.category_path]))
  assert.equal(paths['Старое'], '3 семестр / История / Зачёт')
  assert.equal(paths['Без полки'], '3 семестр / Без дисциплины')
  assert.equal(paths['Новое'], '3 семестр / Математика / Методичка', 'уже размеченный материал не тронут')
  assert.equal(paths['Второй семестр'], '2 семестр / Старое', 'явный чужой семестр не переписан')
  assert.equal(paths['Верхний семестр'], '2 Семестр / Верхний', 'семестр с заглавной буквы — явный чужой, а не старый путь')
  assert.equal(paths['Экзамен за семестр'], '3 семестр / История / Экзамен за семестр', 'слово «семестр» в середине пути не мешает переносу')
  assert.equal(paths['Неканон'], '3 семестр / Математика / Лекции', '«3 Семестр» приведён к канону')
  assert.equal(paths['Сокращённый'], '3 семестр / Физика / Лекции', '«3 сем.» приведён к канону')
  assert.equal(paths['Семинар'], '3 семестр / 3 семинар / Старое', '«3 семинар» — не семестр, а старая папка')
  const categories = Object.fromEntries(db.prepare('SELECT path, semester FROM categories').all().map(row => [row.path, row.semester]))
  assert.equal(categories['3 семестр / История / Зачёт'], '3 семестр')
  assert.equal(categories['3 семестр / Математика'], '3 семестр')
  assert.equal(categories['2 семестр / Старое'], '2 семестр')
  assert.equal(categories['2 Семестр / Верхний'], '')
  assert.equal(categories['3 семестр / История / Экзамен за семестр'], '3 семестр')
  assert.ok(!('Без категории' in categories), 'старая категория удалена после слияния')
  const fallbackCategory = db.prepare("SELECT id FROM categories WHERE path = '3 семестр / Без дисциплины'").get()
  const fallbackRow = db.prepare("SELECT category_id FROM materials WHERE title = 'Без полки'").get()
  assert.equal(fallbackRow.category_id, fallbackCategory.id, 'материал «Без категории» переведён на целевую категорию')
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM categories WHERE path = '3 семестр / Без дисциплины'").get().n, 1, 'целевая категория не задублирована')

  const oldMaterial = db.prepare("SELECT id FROM materials WHERE title = 'Старое'").get().id
  const newMaterial = db.prepare("SELECT id FROM materials WHERE title = 'Новое'").get().id
  db.prepare(`INSERT INTO material_files
    (material_id, file_id, file_unique_id, file_name, mime, size, r2_key, sha256, kind, ord, created_at)
    VALUES (?, 'f1', 'u1', 'a.jpg', 'image/jpeg', 10, 'files/sha', 'same-sha', 'photo', 0, 1)`).run(oldMaterial)
  db.exec(fs.readFileSync(path.join(dir, '0009_material_files_semesters.sql'), 'utf8'))
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM material_files').get().n, 1, 'существующие файлы сохранены после пересборки таблицы')
  const insertFile = db.prepare(`INSERT INTO material_files
    (material_id, file_id, file_unique_id, file_name, mime, size, r2_key, sha256, kind, ord, created_at)
    VALUES (?, 'f2', 'u2', 'b.jpg', 'image/jpeg', 10, 'files/sha', 'same-sha', 'photo', 0, 1)`)
  insertFile.run(newMaterial)
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM material_files WHERE sha256 = 'same-sha'").get().n, 2, 'один и тот же файл разрешён в материалах разных семестров')
  assert.throws(() => insertFile.run(oldMaterial), /UNIQUE/u, 'дубликат того же файла в одном материале запрещён')

  db.exec(`
    INSERT INTO categories (path, semester, subject, work, type, created_at) VALUES
      ('3 семестр / Видео', '3 семестр', '', '', 'Видео', 1),
      ('3 семестр / Другое', '3 семестр', '', '', 'Другое', 1),
      ('Прочее / Видео', 'Прочее', '', 'Видео', '', 1);
    INSERT INTO materials (title, category_path, category_id, author_id, created_at, updated_at) VALUES
      ('Ролик', '3 семестр / Видео / Приколы', (SELECT id FROM categories WHERE path = '3 семестр / Видео'), '1', 1, 1),
      ('Мем', '3 семестр / Другое', (SELECT id FROM categories WHERE path = '3 семестр / Другое'), '1', 1, 1);
  `)
  db.exec(fs.readFileSync(path.join(dir, '0010_other_folder.sql'), 'utf8'))
  const moved = Object.fromEntries(db.prepare('SELECT title, category_path FROM materials').all().map(row => [row.title, row.category_path]))
  assert.equal(moved['Ролик'], 'Прочее / Видео / Приколы', 'не-учебное видео уходит в общую папку «Прочее»')
  assert.equal(moved['Мем'], 'Прочее / Другое')
  assert.equal(moved['Новое'], '3 семестр / Математика / Методичка', 'учебные материалы семестра не тронуты')
  assert.equal(moved['Второй семестр'], '2 семестр / Старое')
  assert.equal(moved['Старое'], '3 семестр / История / Зачёт')
  const movedCategories = Object.fromEntries(db.prepare('SELECT path, semester, subject, work, type FROM categories').all().map(row => [row.path, row]))
  assert.equal(movedCategories['Прочее / Видео'].semester, 'Прочее')
  assert.equal(movedCategories['Прочее / Видео'].subject, '')
  assert.equal(movedCategories['Прочее / Видео'].work, 'Видео')
  assert.equal(movedCategories['Прочее / Видео'].type, '')
  assert.equal(movedCategories['Прочее / Другое'].work, 'Другое')
  assert.ok(!('3 семестр / Видео' in movedCategories), 'старая категория перенесена, а не задублирована')
  assert.ok(!('3 семестр / Другое' in movedCategories))
  const targetVideo = db.prepare("SELECT id FROM categories WHERE path = 'Прочее / Видео'").get()
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM categories WHERE path = 'Прочее / Видео'").get().n, 1, 'уже существующая целевая категория не задублирована')
  assert.equal(db.prepare("SELECT category_id FROM materials WHERE title = 'Ролик'").get().category_id, targetVideo.id, 'материал переведён на целевую категорию «Прочее / Видео»')
  assert.equal(db.prepare("SELECT category_id FROM materials WHERE title = 'Мем'").get().category_id, db.prepare("SELECT id FROM categories WHERE path = 'Прочее / Другое'").get().id)
  db.close()
})

async function addDirect(h, { title, categoryPath, text = '', events = [], files = [], url = '' }) {
  const timestamp = h.clock.current.getTime()
  const id = await h.store.createMaterial({
    title,
    summary: text || `Про ${title}.`,
    description: text || title,
    content: '',
    kind: files.length ? 'files' : 'note',
    url,
    category_id: null,
    category_path: categoryPath,
    tags: ['тест'],
    events,
    author_id: ADMIN_ID,
    author_name: 'Андрей',
    search_text: buildSearchText({ title, summary: text, description: text, tags: ['тест'], categoryPath, events }),
    ai_status: 'ok',
    vector_status: 'none',
    created_at: timestamp,
    updated_at: timestamp,
  }, timestamp)
  if (files.length) {
    await h.store.addMaterialFiles(id, files, timestamp)
  }
  return id
}

test('saving a new material always puts it into the active semester folder chosen by the classifier', async () => {
  const h = makeHarness()
  h.ai.cards.push({
    title: 'Методичка по математике',
    summary: 'Методические указания по математике.',
    categoryFields: { semester: '2 семестр', subject: 'Математика', work: 'Методичка', type: '' },
    categoryPath: '2 семестр / Математика / Методичка',
    tags: ['математика', 'методичка'],
  })
  await h.engine.handleUpdate(privateText('/add Методичка по математике для практических занятий', ADMIN))
  const saved = await h.store.getMaterial(1)
  assert.equal(saved.category_path, '3 семестр / Математика / Методичка', 'чужой семестр из ответа ИИ перезаписан активным')
  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /Полка: 3 семестр \/ Математика \/ Методичка/)

  const rows = h.sqlite.prepare('SELECT path, semester, subject, work, type FROM categories WHERE path = ?').all('3 семестр / Математика / Методичка')
  assert.equal(rows.length, 1)
  assert.equal(rows[0].semester, '3 семестр')
  assert.equal(rows[0].work, 'Методичка')
  assert.equal(h.ai.calls.classify.length, 1)
})

test('a clearly non-study material is saved into the shared "Прочее" folder outside semesters', async () => {
  const h = makeHarness()
  h.ai.cards.push({
    title: 'Смешное видео',
    summary: 'Развлекательный ролик не по учёбе.',
    categoryFields: { semester: 'Прочее', subject: '', work: 'Видео', type: '' },
    categoryPath: 'Прочее / Видео',
    tags: ['видео', 'разное'],
  })
  await h.engine.handleUpdate(privateText('/add Смешное видео не по учёбе', ADMIN))
  const saved = await h.store.getMaterial(1)
  assert.equal(saved.category_path, 'Прочее / Видео')
  const rows = h.sqlite.prepare('SELECT path, semester, subject, work, type FROM categories WHERE path = ?').all('Прочее / Видео')
  assert.equal(rows.length, 1)
  assert.equal(rows[0].semester, 'Прочее')
  assert.equal(rows[0].subject, '')
  assert.equal(rows[0].work, 'Видео')
  assert.equal(rows[0].type, '')
  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /Полка: Прочее \/ Видео/)
  assert.equal(inCurrentSemester(saved.category_path, '3 семестр'), false, '«Прочее» не считается активным семестром')

  h.ai.cards.push(DEFAULT_CARD)
  await h.engine.handleUpdate(privateText('/add Учебная методичка по математике', ADMIN))
  assert.equal((await h.store.getMaterial(2)).category_path, DEFAULT_CARD.categoryPath, 'учебный материал по-прежнему идёт в активный семестр')
})

test('ai.classify tells the model the active semester in the system prompt', async () => {
  const calls = []
  const AI = {
    async run(model, input) {
      calls.push({ model, input })
      return JSON.stringify({
        title: 'Методичка',
        summary: 'Методичка по математике.',
        category: { semester: '3 семестр', subject: 'Математика', work: 'Методичка', type: '' },
        tags: ['математика', 'методичка'],
      })
    },
  }
  const ai = createAi({ AI, config: parseConfig({ ADMIN_ID: '1', CURRENT_SEMESTER: '3' }) })
  await ai.classify('Методичка по математике', { now: new Date('2026-12-30T10:00:00Z'), semester: '3 семестр' })
  assert.equal(calls.length, 1)
  const system = calls[0].input.messages[0].content
  assert.match(system, /Активный семестр: «3 семестр»/)
  assert.match(system, /category\.semester верни строго «3 семестр»/)
  assert.match(system, /верни «Прочее»/, 'промпт разрешает «Прочее» только для не-учебных материалов')
  assert.match(system, /category\.work: папка внутри дисциплины/)
})

test('a photo caption is filed by discipline and folder; photos with files get the same folder', async () => {
  const h = makeHarness()
  h.ai.cards.push(validateCard({
    title: 'Лабораторная работа №2 по математике',
    summary: 'Условие и вариант 4 лабораторной работы.',
    category: { semester: '3', subject: 'Математика', work: 'Лабы', type: 'Лаба 2' },
    tags: ['математика', 'лаба 2'],
  }, { now: h.clock.current }))
  addFakeFile(h.telegram, 'f1', 'photo bytes')
  await h.engine.handleUpdate(privatePhoto(ADMIN, { fileId: 'f1', caption: 'Математика, лаба 2, вариант 4' }))
  const saved = await h.store.getMaterial(1)
  assert.equal(saved.category_path, '3 семестр / Математика / Лабы / Лаба 2')
  assert.equal(saved.files.length, 1)
})

test('search, /recent, /dates and /export use only the active semester; /get opens a material by number from any folder', async () => {
  const h = makeHarness()
  const reader = await seedUser(h.store, 2001, { first_name: 'Маша', username: 'masha', allowed: 1 })
  const current = await addDirect(h, {
    title: 'Методичка по математике (3 семестр)',
    categoryPath: '3 семестр / Математика / Методичка',
    text: 'Методичка по математике: пределы и производные.',
    events: [{ kind: 'зачёт', subject: 'Математика', date: '2027-01-20', time: '10:00', place: '' }],
  })
  const old = await addDirect(h, {
    title: 'Методичка по математике (2 семестр)',
    categoryPath: '2 семестр / Математика / Методичка',
    text: 'Методичка по математике: пределы и производные.',
    events: [{ kind: 'зачёт', subject: 'Математика', date: '2026-06-20', time: '10:00', place: '' }],
  })
  const other = await addDirect(h, {
    title: 'Видео из прочего',
    categoryPath: 'Прочее / Видео',
    text: 'Методичка по математике: пределы и производные. Развлекательный ролик.',
    events: [{ kind: 'зачёт', subject: 'Математика', date: '2027-02-01', time: '10:00', place: '' }],
  })

  h.telegram.calls.length = 0
  await h.engine.handleUpdate(privateText('скинь методичку по математике', reader))
  const delivered = sentTexts(h.telegram, reader.id).join('\n')
  assert.match(delivered, /Методичка по математике \(3 семестр\)/)
  assert.doesNotMatch(delivered, /Методичка по математике \(2 семестр\)/)
  assert.doesNotMatch(delivered, /Видео из прочего/, '«Прочее» не попадает в учебный поиск')
  assert.equal(h.ai.calls.embed.length, 1, 'семантический поиск тоже участвует')

  h.telegram.calls.length = 0
  await h.engine.handleUpdate(privateText('/get 1', reader))
  assert.match(sentTexts(h.telegram, reader.id).join('\n'), /Методичка по математике \(3 семестр\)/)
  h.telegram.calls.length = 0
  await h.engine.handleUpdate(privateText('/get 2', reader))
  assert.match(sentTexts(h.telegram, reader.id).join('\n'), /Методичка по математике \(2 семестр\)/, '/get открывает материал по номеру из любого семестра')
  h.telegram.calls.length = 0
  await h.engine.handleUpdate(privateText(`/get ${other}`, reader))
  assert.match(sentTexts(h.telegram, reader.id).join('\n'), /Видео из прочего/, '/get открывает материал из «Прочего»')

  h.telegram.calls.length = 0
  await h.engine.handleUpdate(privateText('/recent', reader))
  const recent = sentTexts(h.telegram, reader.id).join('\n')
  assert.match(recent, /Методичка по математике \(3 семестр\)/)
  assert.doesNotMatch(recent, /\(2 семестр\)/)
  assert.doesNotMatch(recent, /Видео из прочего/)

  h.telegram.calls.length = 0
  await h.engine.handleUpdate(privateText('/dates', reader))
  const dates = sentTexts(h.telegram, reader.id).join('\n')
  assert.match(dates, /20 января 2027/)
  assert.doesNotMatch(dates, /20 июня 2026/)
  assert.doesNotMatch(dates, /1 февраля 2027/, 'даты из «Прочего» не попадают в учебные даты')

  h.telegram.calls.length = 0
  await h.engine.handleUpdate(privateText('/export', reader))
  const doc = callsOf(h.telegram, 'sendDocument', reader.id).filter(call => call.multipart).at(-1)
  assert.ok(doc)
  const entries = readZipEntries(doc.file.bytes)
  const manifest = JSON.parse(new TextDecoder().decode(entries.find(entry => entry.name === 'materials.json').data))
  assert.deepEqual(manifest.materials.map(item => item.id), [current], 'в ZIP только активный семестр')
  assert.ok(!manifest.materials.some(item => item.id === old))
  assert.ok(!manifest.materials.some(item => item.id === other), '«Прочее» не попадает в экспорт семестра')
})

test('a bare link from a reader does not deliver a "Прочее" material, while the author still gets a duplicate warning', async () => {
  const h = makeHarness()
  const reader = await seedUser(h.store, 2001, { first_name: 'Маша', username: 'masha', allowed: 1 })
  const url = 'https://example.com/funny-video'
  await addDirect(h, { title: 'Видео из прочего', categoryPath: 'Прочее / Видео', text: 'Развлекательный ролик.', url })
  await addDirect(h, { title: 'Учебная ссылка семестра', categoryPath: '3 семестр / Математика / Ссылки', text: 'Полезная ссылка по математике.', url: 'https://example.com/study' })

  h.telegram.calls.length = 0
  await h.engine.handleUpdate(privateText(url, reader))
  let texts = sentTexts(h.telegram, reader.id).join('\n')
  assert.doesNotMatch(texts, /Видео из прочего/, 'поиск по ссылке не отдаёт материал из «Прочего»')
  assert.match(texts, /Этой ссылки в архиве пока нет/)

  h.telegram.calls.length = 0
  await h.engine.handleUpdate(privateText('https://example.com/study', reader))
  assert.match(sentTexts(h.telegram, reader.id).join('\n'), /Учебная ссылка семестра/, 'ссылка из активного семестра находится')

  h.telegram.calls.length = 0
  await h.engine.handleUpdate(privateText(url, ADMIN))
  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /Эта ссылка уже есть в базе: материал #1/, 'дубликат ссылки из «Прочего» по-прежнему ловится при сохранении')
})

test('folder navigation: root lists all eight semesters and "Прочее", every semester opens its folders and materials, and back works', async () => {
  const h = makeHarness()
  const reader = await seedUser(h.store, 2001, { first_name: 'Маша', username: 'masha', allowed: 1 })
  const current = await addDirect(h, {
    title: 'Лаба 2 по математике',
    categoryPath: '3 семестр / Математика / Лабы / Лаба 2',
    text: 'Условие лабы 2.',
  })
  await addDirect(h, { title: 'Методичка по математике', categoryPath: '3 семестр / Математика / Методичка' })
  const old = await addDirect(h, { title: 'Старое по истории', categoryPath: '2 семестр / История / Зачёт' })
  const other = await addDirect(h, { title: 'Ролик из прочего', categoryPath: 'Прочее / Видео' })
  await addDirect(h, { title: 'Без полки', categoryPath: '3 семестр / Без дисциплины' })

  await h.engine.handleUpdate(privateText('/files', reader))
  const root = lastSend(h, reader.id)
  assert.match(root.params.text, /🗂 <b>Архив группы<\/b>/)
  const rootButtons = flatten(root.params.reply_markup)
  assert.ok(!rootButtons.some(button => button.callback_data.startsWith('fold:m:')), 'на корне нет файлов — только папки')
  for (let number = 1; number <= 8; number++) {
    assert.ok(rootButtons.some(button => button.text.includes(`${number} семестр`)), `семестр ${number} виден в корне`)
  }
  assert.ok(rootButtons.some(button => button.text.includes(OTHER_ROOT) && button.callback_data.startsWith('fold:open:')))
  assert.ok(rootButtons.some(button => button.text.includes('3 семестр · текущий')), 'текущий семестр выделен')
  assert.ok(rootButtons[0].text.includes('3 семестр'), 'текущий семестр первым')
  assert.ok(!rootButtons.some(button => button.text.includes('Математика')), 'на корне только семестры и «Прочее», без дисциплин')
  assert.ok(!rootButtons.some(button => button.text.includes('Вперёд')), 'корень помещается на одну страницу')

  const rootCallback = rootButtons.find(button => button.text.includes('3 семестр')).callback_data
  await h.engine.handleUpdate(callbackQuery(reader, rootCallback, { id: 'cb-current', messageId: 30 }))
  let view = lastEdit(h, reader.id)
  assert.match(view.params.text, /🗂 <b>3 семестр<\/b>/)
  let buttons = flatten(view.params.reply_markup)
  const math = buttons.find(button => button.text.includes('Математика'))
  assert.ok(math, 'внутри 3 семестра — дисциплина Математика')
  assert.ok(buttons.some(button => button.text.includes('Без дисциплины')))
  assert.ok(!buttons.some(button => button.text.includes('История')), 'дисциплины 2 семестра не видны в 3 семестре')

  await h.engine.handleUpdate(callbackQuery(reader, math.callback_data, { id: 'cb-math', messageId: 30 }))
  view = lastEdit(h, reader.id)
  assert.match(view.params.text, /3 семестр \/ Математика/)
  buttons = flatten(view.params.reply_markup)
  assert.ok(buttons.some(button => button.text.includes('Лабы')))
  assert.ok(buttons.some(button => button.text.includes('Методичка')))
  assert.ok(!buttons.some(button => button.text.includes('Лаба 2 по математике')), 'файл внутри подпапки не показан раньше времени')

  const labs = buttons.find(button => button.text.includes('Лабы'))
  await h.engine.handleUpdate(callbackQuery(reader, labs.callback_data, { id: 'cb-labs', messageId: 30 }))
  view = lastEdit(h, reader.id)
  assert.match(view.params.text, /3 семестр \/ Математика \/ Лабы/)
  buttons = flatten(view.params.reply_markup)
  const lab2 = buttons.find(button => button.text.includes('Лаба 2') && button.callback_data.startsWith('fold:open:'))
  assert.ok(lab2, 'подпапка «Лаба 2» показана папкой')
  assert.ok(buttons.some(button => button.text === '⬆️ На уровень выше'))
  const back = buttons.find(button => button.text === '⬆️ На уровень выше')
  assert.match(back.callback_data, /^fold:open:[0-9a-f]{16}:0$/u, 'назад ведёт к дисциплине, а не сразу в корень')

  await h.engine.handleUpdate(callbackQuery(reader, lab2.callback_data, { id: 'cb-lab2', messageId: 30 }))
  view = lastEdit(h, reader.id)
  buttons = flatten(view.params.reply_markup)
  const materialButton = buttons.find(button => button.callback_data === `fold:m:${current}`)
  assert.ok(materialButton)
  assert.match(materialButton.text, /#1/)

  await h.engine.handleUpdate(callbackQuery(reader, materialButton.callback_data, { id: 'cb-material', messageId: 30 }))
  assert.match(sentTexts(h.telegram, reader.id).at(-1), /Лаба 2 по математике/)
  assert.match(sentTexts(h.telegram, reader.id).at(-1), /Полка: 3 семестр \/ Математика \/ Лабы \/ Лаба 2/)

  h.telegram.calls.length = 0
  await h.engine.handleUpdate(callbackQuery(reader, back.callback_data, { id: 'cb-up', messageId: 30 }))
  view = lastEdit(h, reader.id)
  assert.match(view.params.text, /3 семестр \/ Математика<\/b>/, 'вернулись на уровень дисциплины')

  // Второй семестр: корень → 2 семестр → История → Зачёт → материал.
  h.telegram.calls.length = 0
  await h.engine.handleUpdate(callbackQuery(reader, `fold:open:${ROOT_KEY}:0`, { id: 'cb-root-2', messageId: 30 }))
  let rootView = lastEdit(h, reader.id)
  assert.match(rootView.params.text, /Архив группы/)
  const second = flatten(rootView.params.reply_markup).find(button => button.text.includes('2 семестр'))
  await h.engine.handleUpdate(callbackQuery(reader, second.callback_data, { id: 'cb-sem2', messageId: 30 }))
  view = lastEdit(h, reader.id)
  assert.match(view.params.text, /🗂 <b>2 семестр<\/b>/)
  buttons = flatten(view.params.reply_markup)
  const history = buttons.find(button => button.text.includes('История'))
  assert.ok(history, 'внутри 2 семестра — История')
  await h.engine.handleUpdate(callbackQuery(reader, history.callback_data, { id: 'cb-history', messageId: 30 }))
  view = lastEdit(h, reader.id)
  buttons = flatten(view.params.reply_markup)
  const zach = buttons.find(button => button.text.includes('Зачёт'))
  await h.engine.handleUpdate(callbackQuery(reader, zach.callback_data, { id: 'cb-zach', messageId: 30 }))
  view = lastEdit(h, reader.id)
  buttons = flatten(view.params.reply_markup)
  const oldButton = buttons.find(button => button.callback_data === `fold:m:${old}`)
  assert.ok(oldButton, 'материал 2 семестра доступен из папки')
  await h.engine.handleUpdate(callbackQuery(reader, oldButton.callback_data, { id: 'cb-old-material', messageId: 30 }))
  assert.match(sentTexts(h.telegram, reader.id).at(-1), /Старое по истории/)
  assert.match(sentTexts(h.telegram, reader.id).at(-1), /Полка: 2 семестр \/ История \/ Зачёт/)

  // «Прочее»: корень → Прочее → Видео → материал.
  h.telegram.calls.length = 0
  await h.engine.handleUpdate(callbackQuery(reader, `fold:open:${ROOT_KEY}:0`, { id: 'cb-root-3', messageId: 30 }))
  rootView = lastEdit(h, reader.id)
  const otherButton = flatten(rootView.params.reply_markup).find(button => button.text.includes(OTHER_ROOT))
  await h.engine.handleUpdate(callbackQuery(reader, otherButton.callback_data, { id: 'cb-other', messageId: 30 }))
  view = lastEdit(h, reader.id)
  assert.match(view.params.text, /🗂 <b>Прочее<\/b>/)
  buttons = flatten(view.params.reply_markup)
  const video = buttons.find(button => button.text.includes('Видео'))
  assert.ok(video, 'в «Прочем» — раздел Видео')
  await h.engine.handleUpdate(callbackQuery(reader, video.callback_data, { id: 'cb-video', messageId: 30 }))
  view = lastEdit(h, reader.id)
  buttons = flatten(view.params.reply_markup)
  const otherMaterial = buttons.find(button => button.callback_data === `fold:m:${other}`)
  assert.ok(otherMaterial)
  await h.engine.handleUpdate(callbackQuery(reader, otherMaterial.callback_data, { id: 'cb-other-material', messageId: 30 }))
  assert.match(sentTexts(h.telegram, reader.id).at(-1), /Ролик из прочего/)
  assert.match(sentTexts(h.telegram, reader.id).at(-1), /Полка: Прочее \/ Видео/)
})

test('folder callbacks: unauthorized user gets access screen, materials of other semesters and "Прочее" are delivered, unknown folder or material is reported', async () => {
  const h = makeHarness()
  const reader = await seedUser(h.store, 2001, { first_name: 'Маша', username: 'masha', allowed: 1 })
  const stranger = person(4001, { first_name: 'Олег', username: 'oleg' })
  const current = await addDirect(h, { title: 'Текущий материал', categoryPath: '3 семестр / Математика / Методичка' })
  const old = await addDirect(h, { title: 'Старый материал', categoryPath: '2 семестр / История / Зачёт' })
  const other = await addDirect(h, { title: 'Материал из прочего', categoryPath: 'Прочее / Заметки' })

  h.telegram.calls.length = 0
  await h.engine.handleUpdate(callbackQuery(stranger, `fold:open:${ROOT_KEY}:0`, { id: 'cb-stranger', messageId: 5 }))
  assert.equal(lastEdit(h, stranger.id), undefined, 'чужак не может листать папки')
  assert.ok(callsOf(h.telegram, 'sendPhoto', stranger.id).length > 0, 'показан экран доступа')
  assert.equal(callsOf(h.telegram, 'editMessageText', stranger.id).length, 0)

  h.telegram.calls.length = 0
  await h.engine.handleUpdate(callbackQuery(reader, `fold:m:${old}`, { id: 'cb-old', messageId: 5 }))
  assert.match(sentTexts(h.telegram, reader.id).at(-1), /Старый материал/, 'материал 2 семестра открывается по кнопке из папки')
  await h.engine.handleUpdate(callbackQuery(reader, `fold:m:${other}`, { id: 'cb-other', messageId: 5 }))
  assert.match(sentTexts(h.telegram, reader.id).at(-1), /Материал из прочего/, 'материал «Прочего» открывается по кнопке')

  h.telegram.calls.length = 0
  await h.engine.handleUpdate(callbackQuery(reader, 'fold:m:999', { id: 'cb-gone', messageId: 5 }))
  assert.match(sentTexts(h.telegram, reader.id).at(-1), /Материал не найден/)
  assert.equal(callsOf(h.telegram, 'sendMessage', reader.id).length, 1, 'несуществующий материал не отправлен')

  h.telegram.calls.length = 0
  await h.engine.handleUpdate(callbackQuery(reader, 'fold:open:deadbeefdeadbeef:0', { id: 'cb-missing', messageId: 5 }))
  assert.match(lastSend(h, reader.id).params.text, /Папка не найдена/)
  const buttons = flatten(lastSend(h, reader.id).params.reply_markup)
  assert.ok(buttons.some(button => button.callback_data === `fold:open:${ROOT_KEY}:0`), 'можно открыть файлы заново')
  assert.ok(buttons.some(button => button.callback_data === 'menu:home'))

  h.telegram.calls.length = 0
  await h.engine.handleUpdate(callbackQuery(reader, `fold:m:${current}`, { id: 'cb-current', messageId: 5 }))
  assert.match(sentTexts(h.telegram, reader.id).at(-1), /Текущий материал/)
})

test('folder navigation edits the existing message; if edit fails, a new message is sent; "В меню" is available', async () => {
  const h = makeHarness()
  const reader = await seedUser(h.store, 2001, { first_name: 'Маша', username: 'masha', allowed: 1 })
  await addDirect(h, { title: 'Методичка', categoryPath: '3 семестр / Математика / Методичка' })
  await h.engine.handleUpdate(privateText('/files', reader))
  const root = lastSend(h, reader.id)
  const currentButton = flatten(root.params.reply_markup).find(button => button.text.includes('3 семестр'))
  await h.engine.handleUpdate(callbackQuery(reader, currentButton.callback_data, { id: 'cb-sem', messageId: 30 }))
  const math = flatten(lastEdit(h, reader.id).params.reply_markup).find(button => button.text.includes('Математика'))
  await h.engine.handleUpdate(callbackQuery(reader, math.callback_data, { id: 'cb-edit', messageId: 30 }))
  const edit = lastEdit(h, reader.id)
  assert.equal(edit.params.message_id, 30)
  assert.equal(edit.params.chat_id, String(reader.id))
  assert.match(edit.params.text, /3 семестр \/ Математика/)
  assert.ok(flatten(edit.params.reply_markup).some(button => button.callback_data === 'menu:home'))

  h.telegram.failMethods.add('editMessageText')
  h.telegram.calls.length = 0
  await h.engine.handleUpdate(callbackQuery(reader, math.callback_data, { id: 'cb-edit-fail', messageId: 30 }))
  assert.match(lastSend(h, reader.id).params.text, /3 семестр \/ Математика/, 'при сбое редактирования папка приходит новым сообщением')
  h.telegram.failMethods.delete('editMessageText')
})

test('folder page buttons and material buttons stay within Telegram callback_data limits', async () => {
  const h = makeHarness()
  const reader = await seedUser(h.store, 2001, { first_name: 'Маша', username: 'masha', allowed: 1 })
  for (let index = 1; index <= 9; index++) {
    await addDirect(h, { title: `Материал ${index}`, categoryPath: `3 семестр / Очень длинная дисциплина ${index} / Очень длинная папка с названием / Подпапка ${index}` })
  }
  await h.engine.handleUpdate(privateText('/files', reader))
  const buttons = flatten(lastSend(h, reader.id).params.reply_markup)
  for (const button of buttons) {
    assert.ok(button.callback_data.length <= 64, `callback_data длиннее 64 байт: ${button.callback_data}`)
    assert.ok(Buffer.byteLength(button.callback_data, 'utf8') <= 64)
  }
})

test('the same file sha256 can be saved in another semester; a duplicate is blocked only inside the active semester', async () => {
  const h = makeHarness()
  const bytes = new TextEncoder().encode('same file bytes for two semesters')
  const sha = await sha256Hex(bytes)
  const oldId = await addDirect(h, {
    title: 'Файл из второго семестра',
    categoryPath: '2 семестр / История / Методичка',
    files: [{
      file_id: 'old-file', file_unique_id: 'old-file-u', file_name: 'photo.jpg', mime: 'image/jpeg',
      size: bytes.length, r2_key: `files/${sha}`, sha256: sha, kind: 'photo',
    }],
  })
  h.telegram.files.set('dup-photo', { bytes })
  h.ai.cards.push(DEFAULT_CARD)
  await h.engine.handleUpdate(privatePhoto(ADMIN, { fileId: 'dup-photo', caption: 'Та же фотография для третьего семестра' }))
  const current = await h.store.getMaterial(oldId + 1)
  assert.ok(current, 'материал сохранён в активном семестре, а не отклонён как дубликат чужого семестра')
  assert.equal(current.category_path, DEFAULT_CARD.categoryPath)
  assert.equal(current.files.length, 1)
  assert.equal(current.files[0].sha256, sha)
  assert.equal((await h.store.getMaterial(oldId)).files.length, 1, 'старый материал не тронут')

  h.ai.cards.push(DEFAULT_CARD)
  await h.engine.handleUpdate(privatePhoto(ADMIN, { fileId: 'dup-photo', caption: 'Повтор в текущем семестре' }))
  assert.equal(Number(h.sqlite.prepare('SELECT COUNT(*) AS n FROM materials').get().n), 2, 'дубликат в активном семестре не сохранён')
  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /Уже есть в базе: материал #2/)
})

test('a duplicate of a "Прочее" material is not saved again', async () => {
  const h = makeHarness()
  const bytes = new TextEncoder().encode('other folder file bytes')
  const sha = await sha256Hex(bytes)
  await addDirect(h, {
    title: 'Видео в прочем',
    categoryPath: 'Прочее / Видео',
    files: [{
      file_id: 'other-file', file_unique_id: 'other-file-u', file_name: 'video.mp4', mime: 'video/mp4',
      size: bytes.length, r2_key: `files/${sha}`, sha256: sha, kind: 'document',
    }],
  })
  h.telegram.files.set('dup-other', { bytes })
  h.ai.cards.push({
    title: 'То же видео', summary: 'Развлекательный ролик.', categoryFields: { semester: 'Прочее', subject: '', work: 'Видео', type: '' },
    categoryPath: 'Прочее / Видео', tags: ['видео', 'разное'],
  })
  await h.engine.handleUpdate(privatePhoto(ADMIN, { fileId: 'dup-other', caption: 'То же видео для прочего' }))
  assert.equal(Number(h.sqlite.prepare('SELECT COUNT(*) AS n FROM materials').get().n), 1, 'дубликат «Прочего» не сохранён')
  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /Уже есть в базе: материал #1/)
})

test('if writing material files fails, the newly created material is rolled back and no orphan is left', async () => {
  const h = makeHarness()
  const originalAdd = h.store.addMaterialFiles
  h.store.addMaterialFiles = async () => { throw new Error('forced') }
  h.telegram.files.set('photo-fail', { bytes: new TextEncoder().encode('photo for rollback') })
  await h.engine.handleUpdate(privatePhoto(ADMIN, { fileId: 'photo-fail', caption: 'Фото для проверки отката' }))
  h.store.addMaterialFiles = originalAdd
  assert.equal(Number(h.sqlite.prepare('SELECT COUNT(*) AS n FROM materials').get().n), 0, 'материал-сирота удалён')
  assert.equal(Number(h.sqlite.prepare('SELECT COUNT(*) AS n FROM material_files').get().n), 0)
  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /Не получилось сохранить материал/)
})
