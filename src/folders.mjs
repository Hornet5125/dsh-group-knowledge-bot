/**
 * Семестры и папки архива: чистая логика без Cloudflare и D1.
 *
 * Дерево архива: корень «Архив группы» → семестры («1 семестр» … «8 семестр») и общая
 * папка «Прочее» вне семестров. Внутри семестра — «дисциплина / папка / подпапка»,
 * внутри «Прочее» — «раздел / подпапка». Рабочий (активный) семестр — CURRENT_SEMESTER:
 * новые учебные материалы сохраняются в него; «Прочее» — для не-учебных материалов,
 * не привязанных ни к одному семестру.
 */

export const FALLBACK_SUBJECT = 'Без дисциплины'
export const OTHER_ROOT = 'Прочее'
export const ROOT_KEY = 'root'
export const ROOT_TITLE = 'Архив группы'

const MAX_SEMESTER_CHARS = 40
const SEMESTER_SEGMENT_RE = /^\d+\s*сем(?:естр)?\.?$/iu
const SEMESTER_VALUE_RE = /^(\d+)\s*(?:сем(?:естр)?\.?)?$/iu

/** «3», «3 семестр», «3 сем.» → «3 семестр»; нераспознанное значение возвращаем как есть. */
export function semesterLabel(value) {
  const text = String(value ?? '').replace(/\s+/gu, ' ').trim().slice(0, MAX_SEMESTER_CHARS)
  if (!text) return ''
  const match = SEMESTER_VALUE_RE.exec(text)
  if (match) return `${match[1]} семестр`
  return text
}

/** Похож ли сегмент на семестр: «3 семестр», «3 сем», «2». */
export function isSemesterSegment(value) {
  return SEMESTER_SEGMENT_RE.test(String(value ?? '').trim())
}

/** Имя папки/дисциплины: без слэшей и управляющих символов, с ограничением длины. */
export function cleanFolderSegment(value, max = 60) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]+/gu, ' ')
    .replace(/[\\/]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, max)
    .trim()
}

/** Общая папка «Прочее» (без учёта регистра и лишних пробелов). */
export function isOtherRoot(value) {
  const text = cleanFolderSegment(value)
  return text.toLocaleLowerCase('ru') === OTHER_ROOT.toLocaleLowerCase('ru')
}

/**
 * Приводит поля карточки к сохраняемому виду.
 * Обычный материал: семестр всегда активный, дисциплина никогда не пустая, пустая папка
 * с подпапкой поднимает подпапку на уровень выше. Материал, который классификатор отнёс
 * к «Прочее», остаётся в общей папке: semester = «Прочее», subject пустой, раздел — work.
 */
export function normalizeCategoryForSave(fields = {}, currentSemester) {
  const semester = semesterLabel(currentSemester)
  const rawSubject = cleanFolderSegment(fields?.subject, 60)
  let work = cleanFolderSegment(fields?.work, 60)
  let type = cleanFolderSegment(fields?.type, 40)

  if (isOtherRoot(fields?.semester)) {
    const section = rawSubject && !isSemesterSegment(rawSubject) && !isOtherRoot(rawSubject) ? rawSubject : ''
    if (!work) work = section
    if (isSemesterSegment(work)) work = ''
    if (isSemesterSegment(type)) type = ''
    if (!work && type) {
      work = type
      type = ''
    }
    return { semester: OTHER_ROOT, subject: '', work, type }
  }

  const subject = rawSubject && !isSemesterSegment(rawSubject) && !isOtherRoot(rawSubject) ? rawSubject : FALLBACK_SUBJECT
  if (isSemesterSegment(work)) work = ''
  if (isSemesterSegment(type)) type = ''
  if (!work && type) {
    work = type
    type = ''
  }
  return { semester, subject, work, type }
}

export function categoryPathFromFields(fields = {}) {
  return [fields.semester, fields.subject, fields.work, fields.type]
    .map(part => String(part ?? '').trim())
    .filter(Boolean)
    .join(' / ')
}

/** Поля категории по сегментам пути — для /describe, когда карточка сохраняется как есть. */
export function categoryFieldsFromSegments(segments = []) {
  const list = (Array.isArray(segments) ? segments : []).map(part => cleanFolderSegment(part)).filter(Boolean)
  if (!list.length) return null
  if (isOtherRoot(list[0])) {
    return { semester: OTHER_ROOT, subject: '', work: list[1] || '', type: list.slice(2).join(' / ') }
  }
  if (isSemesterSegment(list[0])) {
    return {
      semester: semesterLabel(list[0]),
      subject: list[1] || FALLBACK_SUBJECT,
      work: list[2] || '',
      type: list.slice(3).join(' / '),
    }
  }
  return null
}

/** Безопасный путь-заглушка для материала, который ещё не классифицирован. */
export function fallbackCategory(currentSemester) {
  const semester = semesterLabel(currentSemester)
  return { semester, subject: FALLBACK_SUBJECT, work: '', type: '' }
}

/**
 * Нормализованный путь материала в дереве: массив сегментов.
 * «Прочее / ...» — общая папка вне семестров; остальные пути начинаются с семестра.
 * Старые пути без семестра получают активный семестр, «Без категории» — «Без дисциплины».
 */
export function folderSegments(categoryPath, currentSemester) {
  const current = semesterLabel(currentSemester)
  const raw = String(categoryPath ?? '')
    .split('/')
    .map(part => cleanFolderSegment(part))
    .filter(part => part && part !== 'Без категории')
  if (raw.length && isOtherRoot(raw[0])) return [OTHER_ROOT, ...raw.slice(1)]
  let segments
  if (raw.length && isSemesterSegment(raw[0])) {
    segments = [semesterLabel(raw[0]), ...raw.slice(1)]
  } else {
    segments = [current, ...raw]
  }
  if (!segments[0]) segments[0] = current
  if (segments.length < 2) segments.push(FALLBACK_SUBJECT)
  return segments
}

/**
 * Относится ли материал к активному семестру. Правило то же, что и в SQL-фильтре:
 * путь обязан начинаться с явного сегмента семестра; «Прочее» и старые пути без семестра
 * сюда не относятся.
 */
export function inCurrentSemester(categoryPath, currentSemester) {
  const current = semesterLabel(currentSemester)
  const raw = String(categoryPath ?? '')
    .split('/')
    .map(part => cleanFolderSegment(part))
    .filter(part => part && part !== 'Без категории')
  if (raw.length && isSemesterSegment(raw[0])) return semesterLabel(raw[0]) === current
  return false
}

/** Материал лежит в общей папке «Прочее». */
export function inOtherFolder(categoryPath) {
  const raw = String(categoryPath ?? '')
    .split('/')
    .map(part => cleanFolderSegment(part))
    .filter(part => part && part !== 'Без категории')
  return raw.length > 0 && isOtherRoot(raw[0])
}

/** Рабочая область для чтения и /describe: активный семестр или общая папка «Прочее». */
export function inActiveScope(categoryPath, currentSemester) {
  return inCurrentSemester(categoryPath, currentSemester) || inOtherFolder(categoryPath)
}

export function materialFolderPath(material, currentSemester) {
  return folderSegments(material?.category_path ?? material?.categoryPath, currentSemester).join(' / ')
}

function fnv1a(text, seed) {
  let hash = seed >>> 0
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 16777619) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

/** Короткий стабильный ключ папки для callback_data (≤ 64 байт). */
export function folderKey(segments) {
  const text = (segments || []).join('\u0001')
  const reversed = [...text].reverse().join('')
  return `${fnv1a(text, 0x811c9dc5)}${fnv1a(reversed, 0x9e3779b9)}`
}

function makeNode(segments, parent) {
  return {
    key: parent ? folderKey(segments) : ROOT_KEY,
    name: segments.length ? segments[segments.length - 1] : ROOT_TITLE,
    segments,
    path: segments.length ? segments.join(' / ') : ROOT_TITLE,
    parent,
    parentKey: parent ? parent.key : null,
    children: [],
    materials: [],
    total: 0,
  }
}

function rootRank(segment, current) {
  if (segment && segment === current) return 0
  if (isSemesterSegment(segment)) return 1
  if (isOtherRoot(segment)) return 2
  return 3
}

/** Порядок в корне: текущий семестр, остальные семестры по номеру, «Прочее», затем прочее. */
function compareNodes(a, b, current) {
  const aRoot = a.segments[0] || ''
  const bRoot = b.segments[0] || ''
  const rankDiff = rootRank(aRoot, current) - rootRank(bRoot, current)
  if (rankDiff) return rankDiff
  if (isSemesterSegment(aRoot) && isSemesterSegment(bRoot)) {
    const aNumber = Number(/^(\d+)/u.exec(aRoot)?.[1] ?? Number.MAX_SAFE_INTEGER)
    const bNumber = Number(/^(\d+)/u.exec(bRoot)?.[1] ?? Number.MAX_SAFE_INTEGER)
    if (aNumber !== bNumber) return aNumber - bNumber
  }
  return a.name.localeCompare(b.name, 'ru') || a.key.localeCompare(b.key)
}

/**
 * Дерево всего архива. В корне всегда есть семестры 1…totalSemesters и общая папка
 * «Прочее» (даже пустые). Материалы любого семестра попадают в свои папки; материалы
 * «Прочее» — в общую папку; старые пути без семестра — в активный семестр.
 */
export function buildFolderTree(materials = [], currentSemester, { totalSemesters = 8 } = {}) {
  const current = semesterLabel(currentSemester)
  const root = makeNode([], null)
  const ensure = segments => {
    let node = root
    for (let depth = 0; depth < segments.length; depth++) {
      let child = node.children.find(item => item.name === segments[depth])
      if (!child) {
        child = makeNode(segments.slice(0, depth + 1), node)
        node.children.push(child)
      }
      node = child
    }
    return node
  }
  const count = Math.max(0, Math.min(30, Math.trunc(Number(totalSemesters) || 0)))
  for (let number = 1; number <= count; number++) ensure([semesterLabel(number)])
  ensure([OTHER_ROOT])
  if (current) ensure([current])
  for (const material of Array.isArray(materials) ? materials : []) {
    const segments = folderSegments(material?.category_path ?? material?.categoryPath, current)
    ensure(segments).materials.push(material)
  }
  const finalize = node => {
    node.children.sort((a, b) => compareNodes(a, b, current))
    node.materials.sort((a, b) => Number(a.id) - Number(b.id))
    node.total = node.materials.length + node.children.reduce((sum, child) => sum + finalize(child), 0)
    return node.total
  }
  finalize(root)
  return root
}

export function findFolder(root, key) {
  if (!root || !key) return null
  if (root.key === key) return root
  for (const child of root.children) {
    const found = findFolder(child, key)
    if (found) return found
  }
  return null
}

/** Страница папки: сначала подпапки, затем материалы, которые лежат прямо в ней. */
export function folderView(node, { page = 0, pageSize = 8 } = {}) {
  const entries = [
    ...node.children.map(child => ({
      type: 'folder',
      key: child.key,
      name: child.name,
      total: child.total,
      folderCount: child.children.length,
      rootName: child.segments.length === 1 ? child.segments[0] : '',
    })),
    ...node.materials.map(material => ({
      type: 'material',
      id: Number(material.id),
      title: String(material.title || 'Без названия'),
      files: Array.isArray(material.files) ? material.files.length : 0,
      kind: material.kind || 'note',
    })),
  ]
  const size = Math.max(1, Number(pageSize) || 8)
  const pages = Math.max(1, Math.ceil(entries.length / size))
  const wanted = Number.isFinite(Number(page)) ? Math.trunc(Number(page)) : 0
  const current = Math.min(Math.max(wanted, 0), pages - 1)
  return {
    entries: entries.slice(current * size, (current + 1) * size),
    page: current,
    pages,
    total: entries.length,
    folderCount: node.children.length,
    hereCount: node.materials.length,
    foldersOnPage: entries.slice(current * size, (current + 1) * size).filter(entry => entry.type === 'folder').length,
  }
}
