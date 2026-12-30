/** Листинг архива и данные для ZIP-экспорта: человекочитаемый список и машиночитаемый манифест. */
import { formatDateNumeric, formatEventLine } from './events.mjs'
import { sanitizeFileName, truncateText } from './text.mjs'

function pad2(value) {
  return String(value).padStart(2, '0')
}

/** Дата в часовом поясе группы (по умолчанию UTC+3): ДД.ММ.ГГГГ. */
export function formatDate(ms, utcOffsetHours = 3) {
  const date = new Date(Number(ms) + utcOffsetHours * 3600 * 1000)
  if (Number.isNaN(date.getTime())) return '—'
  return `${pad2(date.getUTCDate())}.${pad2(date.getUTCMonth() + 1)}.${date.getUTCFullYear()}`
}

/** Дата и время в часовом поясе группы: ДД.ММ.ГГГГ ЧЧ:ММ. */
export function formatDateTime(ms, utcOffsetHours = 3) {
  const date = new Date(Number(ms) + utcOffsetHours * 3600 * 1000)
  if (Number.isNaN(date.getTime())) return '—'
  return `${formatDate(ms, utcOffsetHours)} ${pad2(date.getUTCHours())}:${pad2(date.getUTCMinutes())}`
}

/** Имя файла для даты: ГГГГ-ММ-ДД. */
export function dateStamp(ms, utcOffsetHours = 3) {
  return formatDate(ms, utcOffsetHours).split('.').reverse().join('-')
}

export function formatBytes(size) {
  const value = Number(size) || 0
  if (value < 1024) return `${value} Б`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1).replace('.', ',')} КБ`
  return `${(value / (1024 * 1024)).toFixed(1).replace('.', ',')} МБ`
}

function totalFileBytes(materials) {
  let total = 0
  for (const material of materials) {
    for (const file of material.files || []) total += Number(file.size) || 0
  }
  return total
}

export function archivePathForFile(materialId, index, fileName) {
  const safe = sanitizeFileName(String(fileName || `file-${index + 1}`), `file-${index + 1}`)
    .replace(/^\.+/u, '') || `file-${index + 1}`
  return `files/${Number(materialId)}/${String(index + 1).padStart(2, '0')}-${safe}`
}

/**
 * Полный листинг базы: каждый материал с полкой, назначением (кратким описанием), тегами,
 * автором, датами добавления/обновления, событиями и списком файлов.
 */
export function buildListing(materials, { generatedAt = Date.now(), utcOffsetHours = 3, title = '📚 Архив группы — листинг файлов' } = {}) {
  const list = Array.isArray(materials) ? materials.slice().sort((a, b) => Number(a.id) - Number(b.id)) : []
  let fileCount = 0
  for (const material of list) fileCount += (material.files || []).length
  const lines = [
    title,
    `Сформирован: ${formatDateTime(generatedAt, utcOffsetHours)} (UTC+${utcOffsetHours})`,
    `Материалов: ${list.length} · файлов: ${fileCount} · общий размер файлов: ${formatBytes(totalFileBytes(list))}`,
  ]
  if (!list.length) {
    lines.push('', 'В базе пока нет материалов.')
    return lines.join('\n')
  }
  for (const material of list) {
    lines.push('')
    lines.push(`#${material.id} — ${material.title || 'Без названия'}`)
    lines.push(`Полка: ${material.category_path || 'Без категории'}`)
    lines.push(`Назначение: ${String(material.summary || '').trim() || 'не указано'}`)
    lines.push(`Теги: ${material.tags?.length ? material.tags.map(tag => `#${tag}`).join(' ') : 'без тегов'}`)
    const author = String(material.author_name || 'неизвестно')
    lines.push(`Автор: ${author} · Добавлено: ${formatDate(material.created_at, utcOffsetHours)} · Обновлено: ${formatDate(material.updated_at, utcOffsetHours)}`)
    for (const event of material.events || []) {
      const line = formatEventLine(event)
      if (line) lines.push(line)
    }
    const files = material.files || []
    if (files.length) {
      lines.push('Файлы:')
      for (const [index, file] of files.entries()) {
        const name = file.file_name || `file-${index + 1}`
        lines.push(`  • ${name} — ${formatBytes(file.size)}${file.mime ? ` · ${file.mime}` : ''}`)
      }
    } else {
      lines.push('Файлы: нет (заметка или ссылка)')
    }
    if (material.url) lines.push(`Ссылка: ${material.url}`)
    const content = String(material.content || '').replace(/\s+/g, ' ').trim()
    if (content && content !== String(material.summary || '').trim()) {
      lines.push(`Текст: ${truncateText(content, 400)}`)
    }
  }
  lines.push('', 'Чтобы получить материал: /get <номер>. Скачать всё архивом: /export.')
  return lines.join('\n')
}

/** Машиночитаемый манифест: без внутренних r2_key/file_id, но со всеми полями для восстановления. */
export function buildManifest(materials, { generatedAt = Date.now(), utcOffsetHours = 3, fileEntries = new Map() } = {}) {
  const list = Array.isArray(materials) ? materials.slice().sort((a, b) => Number(a.id) - Number(b.id)) : []
  let fileCount = 0
  const rows = list.map(material => {
    const files = (material.files || []).map((file, index) => {
      const archivePath = fileEntries.get(`${material.id}:${index}`) || ''
      if (archivePath) fileCount += 1
      return {
        name: file.file_name || `file-${index + 1}`,
        mime: file.mime || 'application/octet-stream',
        size: Number(file.size) || 0,
        archive_path: archivePath || null,
        missing: !archivePath,
      }
    })
    return {
      id: Number(material.id),
      title: material.title || '',
      summary: material.summary || '',
      description: material.description || '',
      content: material.content || '',
      kind: material.kind || 'note',
      url: material.url || '',
      category_path: material.category_path || 'Без категории',
      tags: material.tags || [],
      events: material.events || [],
      author_id: material.author_id || '',
      author_name: material.author_name || '',
      created_at: Number(material.created_at) || 0,
      updated_at: Number(material.updated_at) || 0,
      files,
    }
  })
  return {
    format: 'group-archive-export',
    version: 1,
    generated_at: new Date(generatedAt).toISOString(),
    timezone: `UTC+${utcOffsetHours}`,
    materials_count: rows.length,
    files_count: fileCount,
    materials: rows,
  }
}

export function exportReadme({ generatedAt = Date.now(), utcOffsetHours = 3, materialsCount = 0, filesCount = 0 } = {}) {
  return [
    'Архив группы — выгрузка базы знаний',
    '=====================================',
    '',
    `Сформировано: ${formatDateTime(generatedAt, utcOffsetHours)} (UTC+${utcOffsetHours})`,
    `Материалов: ${materialsCount}, файлов: ${filesCount}`,
    '',
    'Что внутри:',
    '  • spisok-failov.md — листинг: номер, название, полка, назначение, теги, автор, даты, события, файлы.',
    '  • materials.json — те же данные в машиночитаемом виде (тексты заметок, ссылки, события, пути к файлам).',
    '  • files/<номер материала>/<файл> — файлы материалов активного семестра: фото, документы, скриншоты.',
    '  • README.txt — этот файл.',
    '',
    'Как открыть: распакуйте ZIP любым архиватором (Windows: «Извлечь всё», macOS: двойной клик,',
    'Android/iOS: любой файловый менеджер с поддержкой ZIP). Внутри — обычные папки и файлы.',
    '',
    'Что не входит: пользователи, роли, уведомления и входящие сообщения «Написать нам» —',
    'в архив попадает только содержимое базы знаний.',
    '',
    'Папки и материалы также можно открыть в боте командой /files, отдельный материал — командой /get <номер>.',
    '',
  ].join('\n')
}
