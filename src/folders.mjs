/**
 * Семестры и папки архива: чистая логика без Cloudflare и D1.
 *
 * Путь материала в дереве — всегда «семестр / дисциплина / папка / подпапка».
 * Семестр хранится первым сегментом category_path; материалы без семестра
 * (старые записи) считаются материалами текущего семестра.
 */

export const FALLBACK_SUBJECT = 'Без дисциплины'
export const ROOT_KEY = 'root'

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

/**
 * Приводит поля карточки к сохраняемому виду:
 * семестр всегда активный, дисциплина никогда не пустая, пустая папка с подпапкой
 * поднимает подпапку на уровень выше (чтобы не было дыр в пути).
 */
export function normalizeCategoryForSave(fields = {}, currentSemester) {
  const semester = semesterLabel(currentSemester)
  const rawSubject = cleanFolderSegment(fields?.subject, 60)
  const subject = rawSubject && !isSemesterSegment(rawSubject) ? rawSubject : FALLBACK_SUBJECT
  let work = cleanFolderSegment(fields?.work, 60)
  let type = cleanFolderSegment(fields?.type, 40)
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

/** Безопасный путь-заглушка для материала, который ещё не классифицирован. */
export function fallbackCategory(currentSemester) {
  const semester = semesterLabel(currentSemester)
  return { semester, subject: FALLBACK_SUBJECT, work: '', type: '' }
}

/**
 * Нормализованный путь материала в дереве: массив сегментов, начиная с семестра.
 * Старые пути без семестра получают активный семестр, «Без категории» — папку «Без дисциплины».
 */
export function folderSegments(categoryPath, currentSemester) {
  const current = semesterLabel(currentSemester)
  const raw = String(categoryPath ?? '')
    .split('/')
    .map(part => cleanFolderSegment(part))
    .filter(part => part && part !== 'Без категории')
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
 * путь обязан начинаться с явного сегмента семестра; старые пути без семестра
 * переносит миграция 0008, поэтому без семестра материал не считается текущим.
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
    key: segments.length <= 1 ? ROOT_KEY : folderKey(segments),
    name: segments[segments.length - 1],
    segments,
    path: segments.join(' / '),
    parent,
    parentKey: parent ? parent.key : null,
    children: [],
    materials: [],
    total: 0,
  }
}

/** Дерево папок активного семестра: узлы отсортированы по имени, материалы — по номеру. */
export function buildFolderTree(materials = [], currentSemester) {
  const current = semesterLabel(currentSemester)
  const root = makeNode([current || 'Семестр'], null)
  root.key = ROOT_KEY
  for (const material of Array.isArray(materials) ? materials : []) {
    const segments = folderSegments(material?.category_path ?? material?.categoryPath, current)
    if (segments[0] !== (current || 'Семестр')) continue
    let node = root
    for (let depth = 1; depth < segments.length; depth++) {
      let child = node.children.find(item => item.name === segments[depth])
      if (!child) {
        child = makeNode(segments.slice(0, depth + 1), node)
        node.children.push(child)
      }
      node = child
    }
    node.materials.push(material)
  }
  const finalize = node => {
    node.children.sort((a, b) => a.name.localeCompare(b.name, 'ru') || a.key.localeCompare(b.key))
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
