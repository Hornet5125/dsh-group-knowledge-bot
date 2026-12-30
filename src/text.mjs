/** Текстовые утилиты без зависимостей от Cloudflare. */

export function normalizeText(value) {
  return String(value ?? '').toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim()
}

export function tokenize(value) {
  return String(value ?? '').toLowerCase().replace(/ё/g, 'е').match(/[\p{L}\p{N}]+/gu) || []
}

/** Слова, которые встречаются в просьбах «скинь / найди / что там про» и не несут темы. */
export const QUERY_STOP_WORDS = new Set([
  'скинь', 'скиньте', 'пришли', 'пришлите', 'дай', 'дайте', 'покажи', 'покажите', 'отправь', 'отправьте',
  'поделись', 'найди', 'найдите', 'поищи', 'поищите', 'ищи', 'нужен', 'нужна', 'нужно', 'нужны',
  'пожалуйста', 'мне', 'нам', 'его', 'ее', 'их', 'что', 'там', 'про', 'по', 'за', 'на', 'в', 'во',
  'и', 'а', 'но', 'или', 'для', 'с', 'со', 'у', 'к', 'о', 'об', 'от', 'до', 'из', 'это', 'этот',
  'эта', 'эти', 'эту', 'как', 'какой', 'какая', 'какое', 'какие', 'где', 'когда', 'есть', 'ли',
  'бы', 'же', 'вот', 'то', 'все', 'всё', 'было', 'были', 'был', 'была', 'будет', 'можно', 'надо',
  'ну', 'да', 'нет', 'не', 'ни', 'уже', 'еще', 'ещё', 'такое', 'такой', 'такая', 'такие',
  'расскажи', 'расскажите', 'объясни', 'объясните', 'напомни', 'напомните', 'подскажи', 'подскажите',
  'интересно', 'что-нибудь', 'что-то', 'нибудь', 'какой-то', 'какая-то', 'какие-то', 'файл', 'файлы',
  'материал', 'материалы', 'архив', 'архиве', 'базе', 'база', 'бота', 'боту', 'бот',
  'help', 'please', 'give', 'send', 'find', 'show', 'what', 'about', 'the', 'a', 'an', 'me',
])

const ENDINGS = [
  'иями', 'ями', 'ами', 'ией', 'ием', 'иям', 'его', 'ому', 'ему', 'ыми', 'ими', 'ого', 'ешь', 'ишь',
  'ете', 'ите', 'иях', 'ия', 'ию', 'ии', 'ях', 'ах', 'ов', 'ев', 'ий', 'ый', 'ой', 'ая', 'яя', 'ое',
  'ее', 'ые', 'ие', 'ую', 'юю', 'ым', 'им', 'ых', 'их', 'ем', 'ом', 'ам', 'ям', 'ут', 'ют', 'ат', 'ят',
  'у', 'ю', 'а', 'я', 'о', 'е', 'ы', 'и', 'ь', 'й',
].sort((a, b) => b.length - a.length)

/**
 * Очень грубый стеммер для русских словоформ. Он нужен только для FTS/LIKE-подстраховки:
 * «лабы» → «лаб», «условие» → «услови», «матану» → «матан». Смысловой поиск делает bge-m3.
 */
export function stemRu(word) {
  const value = String(word ?? '').toLowerCase().replace(/ё/g, 'е')
  if (!/^[\p{L}]+$/u.test(value) || value.length < 4) return value
  if (/^[a-z]+$/.test(value)) return value // английские слова не стеммим
  for (const ending of ENDINGS) {
    if (value.length - ending.length >= 3 && value.endsWith(ending)) {
      return value.slice(0, -ending.length)
    }
  }
  return value
}

/** Значимые основы запроса без слов «скинь», «найди», предлогов и т.п. */
export function queryTerms(query) {
  const terms = []
  const seen = new Set()
  for (const word of tokenize(query)) {
    if (QUERY_STOP_WORDS.has(word)) continue
    if (/^\d+$/.test(word)) {
      if (word.length > 4) continue
      if (seen.has(word)) continue
      seen.add(word)
      terms.push(word)
      continue
    }
    const stem = stemRu(word)
    if (stem.length < 2) continue
    if (seen.has(stem)) continue
    seen.add(stem)
    terms.push(stem)
    if (terms.length >= 10) break
  }
  return terms
}

/** Безопасный FTS5-запрос: только буквы/цифры из токенов, OR по основам с префиксом. */
export function buildFtsQuery(terms) {
  return terms.map(term => (term.length === 1 ? `"${term}"` : `${term}*`)).join(' OR ')
}

/** Доля значимых основ запроса, которые встречаются в тексте (по началу слова). */
export function termCoverage(terms, text) {
  if (!terms?.length) return 0
  const words = tokenize(text).map(stemRu)
  let found = 0
  for (const term of terms) {
    if (/^\d+$/.test(term)) {
      if (words.includes(term)) found += 1
    } else {
      if (words.some(word => word.startsWith(term))) found += 1
    }
  }
  return found / terms.length
}

/** Множество значимых основ для сравнения «очень похожих» заметок. */
export function contentStems(text) {
  const set = new Set()
  for (const word of tokenize(text)) {
    if (word.length < 2 || QUERY_STOP_WORDS.has(word)) continue
    set.add(/^\d+$/.test(word) ? word : stemRu(word))
  }
  return set
}

/** Жаккар по основам: 1 — одинаковый набор слов, 0 — общего нет. */
export function textSimilarity(a, b) {
  const left = contentStems(a)
  const right = contentStems(b)
  if (!left.size || !right.size) return 0
  let intersection = 0
  for (const word of left) if (right.has(word)) intersection += 1
  return intersection / (left.size + right.size - intersection)
}

// URL может содержать сбалансированные скобки (например, Function_(mathematics))
// и IPv6-хост в квадратных скобках; хвостовая пунктуация обрезается вызывающим кодом.
const URL_RE = /https?:\/\/(?:[^\s<>"'()\[\]]+|\([^\s<>"'()]*\)|\[[^\s<>"'\[\]]*\])+/giu

export function extractFirstUrl(text) {
  const match = extractUrls(text)[0]
  return match ? match.replace(/[.,;:!?]+$/u, '') : ''
}

/** Все ссылки из текста (в порядке появления), без хвостовой пунктуации. */
export function extractUrls(text) {
  const found = []
  for (const match of String(text ?? '').matchAll(URL_RE)) {
    const url = match[0].replace(/[.,;:!?]+$/u, '')
    if (url) found.push(url)
  }
  return found
}

/** Канонический вид ссылки для дедупликации: без хвостового слэша, с нижним регистром хоста. */
export function normalizeUrl(raw) {
  const value = String(raw ?? '').trim()
  if (!value) return ''
  try {
    const url = new URL(value)
    url.hash = ''
    url.hostname = url.hostname.toLowerCase()
    url.protocol = url.protocol.toLowerCase()
    if (url.pathname.length > 1) url.pathname = url.pathname.replace(/\/+$/u, '')
    return url.toString().replace(/\/$/u, '')
  } catch {
    return value.replace(/\/+$/u, '')
  }
}

export function truncateText(value, max, suffix = '…') {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  if (text.length <= max) return text
  const limit = Math.max(1, max - suffix.length)
  let cut = text.slice(0, limit)
  const lastSpace = cut.lastIndexOf(' ')
  if (lastSpace > limit * 0.6) cut = cut.slice(0, lastSpace)
  return `${cut.trimEnd()}${suffix}`
}

/** Режем длинный текст по абзацам/строкам/пробелам, чтобы каждое сообщение было ≤ 4096. */
export function splitText(value, max = 3800) {
  const source = String(value ?? '').trim()
  if (!source) return ['']
  if (source.length <= max) return [source]
  const parts = []
  let remaining = source
  while (remaining.length > max) {
    let cut = remaining.lastIndexOf('\n\n', max)
    if (cut < max * 0.5) cut = remaining.lastIndexOf('\n', max)
    if (cut < max * 0.5) cut = remaining.lastIndexOf(' ', max)
    if (cut < 1) cut = max
    parts.push(remaining.slice(0, cut).trimEnd())
    remaining = remaining.slice(cut).trimStart()
  }
  if (remaining) parts.push(remaining)
  return parts.filter(Boolean)
}

/** Экранирование текста для parse_mode HTML: пользовательский контент не должен ломать разметку. */
export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
}

const TELEGRAM_HTML_TAGS = new Set([
  'b', 'strong', 'i', 'em', 'u', 'ins', 's', 'strike', 'del', 'tg-spoiler', 'code', 'pre', 'blockquote', 'a',
])

function escapeHtmlText(segment) {
  return segment
    .replace(/&(?!(?:lt|gt|amp|quot|#\d{1,7}|#x[0-9a-fA-F]{1,6});)/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
}

function escapeHtmlAttribute(value) {
  // Уже существующие HTML-сущности не экранируем повторно: sanitize должен быть идемпотентным,
  // иначе ссылка с ?a=1&b=2 после второго прохода превратится в ...&amp;amp;b=2.
  return String(value)
    .replace(/&(?!(?:[a-z][a-z0-9]{1,31}|#\d{1,7}|#x[0-9a-fA-F]{1,6});)/gu, '&amp;')
    .replace(/"/gu, '&quot;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
}

/**
 * Безопасная Telegram HTML-разметка для текстов, которые редактирует администратор.
 * Оставляем только поддерживаемые теги (у ссылки — только http/https/tg), остальное экранируем,
 * незакрытые теги закрываем, лишние закрывающие показываем как обычный текст.
 */
export function sanitizeTelegramHtml(value) {
  const source = String(value ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, '')
  let output = ''
  const stack = []
  const tokenRe = /<[^>]*>/gu
  let lastIndex = 0
  let match
  while ((match = tokenRe.exec(source))) {
    output += escapeHtmlText(source.slice(lastIndex, match.index))
    lastIndex = tokenRe.lastIndex
    const token = match[0]
    const parsed = /^<\s*(\/?)\s*([a-zA-Z][a-zA-Z0-9-]*)([\s\S]*?)>$/u.exec(token)
    if (!parsed) { output += escapeHtmlText(token); continue }
    const closing = parsed[1] === '/'
    const name = parsed[2].toLowerCase()
    const attrs = parsed[3].trim()
    if (!TELEGRAM_HTML_TAGS.has(name)) { output += escapeHtmlText(token); continue }
    if (closing) {
      if (attrs) { output += escapeHtmlText(token); continue }
      const index = stack.map(item => item.name).lastIndexOf(name)
      if (index < 0) { output += escapeHtmlText(token); continue }
      while (stack.length > index) output += `</${stack.pop().name}>`
      continue
    }
    let open = `<${name}>`
    if (name === 'a') {
      const hrefMatch = /^href\s*=\s*(?:"([^"<>]*)"|'([^'<>]*)')$/iu.exec(attrs)
      const href = hrefMatch ? (hrefMatch[1] ?? hrefMatch[2] ?? '') : ''
      if (!hrefMatch || !/^(?:https?:\/\/|tg:\/\/)/iu.test(href)) { output += escapeHtmlText(token); continue }
      open = `<a href="${escapeHtmlAttribute(href)}">`
    } else if (attrs) {
      output += escapeHtmlText(token)
      continue
    }
    stack.push({ name, open })
    output += open
  }
  output += escapeHtmlText(source.slice(lastIndex))
  while (stack.length) output += `</${stack.pop().name}>`
  return output.trim()
}

/** Стек открытых тегов в куске HTML — чтобы при разбиении закрыть их и открыть заново. */
function openHtmlTags(fragment) {
  const stack = []
  const tagRe = /<\/?([a-zA-Z][a-zA-Z0-9-]*)(?:\s[^>]*)?>/gu
  let match
  while ((match = tagRe.exec(fragment))) {
    const full = match[0]
    const name = match[1].toLowerCase()
    if (full.startsWith('</')) {
      const index = stack.map(item => item.name).lastIndexOf(name)
      if (index >= 0) stack.splice(index, 1)
      continue
    }
    if (!full.endsWith('/>')) stack.push({ name, open: full })
  }
  return stack
}

/**
 * Разбиение HTML-сообщения на части ≤ max. В отличие от splitText не разрывает теги:
 * закрывает открытые теги в конце части и заново открывает их в начале следующей.
 * Подходит для простой разметки без пользовательских атрибутов (b, i, u, s, code, pre, blockquote).
 */
export function splitHtml(value, max = 3800) {
  const source = String(value ?? '').trim()
  if (!source) return ['']
  if (source.length <= max) return [source]
  const parts = []
  let remaining = source
  let guard = 0
  while (remaining.length > max && guard++ < 100) {
    let cut = remaining.lastIndexOf('\n\n', max)
    if (cut < max * 0.5) cut = remaining.lastIndexOf('\n', max)
    if (cut < max * 0.5) cut = remaining.lastIndexOf(' ', max)
    if (cut < 1) cut = max
    // Точка разреза не должна попасть внутрь тега.
    const lt = remaining.lastIndexOf('<', cut - 1)
    const gt = remaining.lastIndexOf('>', cut - 1)
    if (lt > gt) cut = lt > 0 ? lt : max
    const head = remaining.slice(0, cut).trimEnd()
    const stack = openHtmlTags(head)
    const closing = stack.slice().reverse().map(tag => `</${tag.name}>`).join('')
    const opening = stack.map(tag => tag.open).join('')
    parts.push(head + closing)
    remaining = (opening + remaining.slice(cut).trimStart()).trimStart()
  }
  if (remaining) parts.push(remaining)
  return parts.filter(Boolean)
}

/** Убирает управляющие символы и опасные для имени файла символы. В R2 ключ всё равно по sha256. */
export function sanitizeFileName(value, fallback = 'file') {
  const name = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .trim()
    .slice(0, 120)
  return name || fallback
}

export function normalizeTag(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/^#+/u, '')
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 30)
}

export function escapeLike(value) {
  return String(value).replace(/[\\%_]/g, match => `\\${match}`)
}

/** sha256 в hex; принимает Uint8Array/ArrayBuffer/строку. */
export async function sha256Hex(input) {
  const bytes = typeof input === 'string'
    ? new TextEncoder().encode(input)
    : (input instanceof Uint8Array ? input : new Uint8Array(input))
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('')
}
