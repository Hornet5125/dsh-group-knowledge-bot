/**
 * Ссылки: определяем, что человек прислал именно ссылку, приводим её к каноническому виду
 * и читаем метаданные страницы. Для YouTube берём название и канал через публичный oEmbed
 * (без API-ключа), описание — со страницы ролика. Для остальных сайтов — Open Graph /
 * <title> / description. Любой сбой сети или разборки возвращает null: ссылка всё равно
 * сохранится как текст.
 */
import { extractUrls } from './text.mjs'

/** Короткое описание ссылки: название, автор (канал), описание, сайт. */
export function formatLinkPreview(preview) {
  if (!preview || !preview.title) return ''
  const lines = []
  if (preview.kind === 'youtube') lines.push(`🎬 YouTube: ${preview.title}`)
  else lines.push(`🔗 ${preview.site || 'Ссылка'}: ${preview.title}`)
  if (preview.author) lines.push(`👤 Автор: ${preview.author}`)
  if (preview.description) lines.push('', preview.description)
  return lines.join('\n')
}

/** Сообщение — это только ссылка (возможно, с хвостовой пунктуацией), без другого текста. */
export function isBareUrlMessage(text) {
  const value = String(text ?? '').trim()
  if (!value || value.length > 2048) return false
  const urls = extractUrls(value)
  if (urls.length !== 1) return false
  const rest = value.replace(urls[0], '').replace(/[\s.,;:!?()[\]{}«»"'<>]+/gu, '')
  return rest.length === 0
}

const HTML_HEADERS = {
  'user-agent': 'Mozilla/5.0 (compatible; GroupArchiveBot/1.0)',
  accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',
  'accept-language': 'ru,en;q=0.8',
}
const TRACKING_PARAMS = /^(?:utm_.+|si|fbclid|gclid|yclid|ysclid|mc_cid|mc_eid|igshid|ref_src|ref_url|feature)$/iu
const PRIVATE_SUFFIXES = ['.localhost', '.local', '.internal', '.lan', '.home.arpa', '.arpa']

function clean(value, max) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max)
}

function decodeHtml(value) {
  return String(value ?? '')
    .replace(/&#x([0-9a-f]+);/giu, (_, hex) => {
      try { return String.fromCodePoint(Number.parseInt(hex, 16)) } catch { return '' }
    })
    .replace(/&#(\d+);/gu, (_, dec) => {
      try { return String.fromCodePoint(Number.parseInt(dec, 10)) } catch { return '' }
    })
    .replace(/&(nbsp|amp|lt|gt|quot|apos|#39|laquo|raquo|ldquo|rdquo|lsquo|rsquo|mdash|ndash|hellip|copy|reg|trade);/giu, (_, name) => ({
      nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'",
      laquo: '«', raquo: '»', ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’',
      mdash: '—', ndash: '–', hellip: '…', copy: '©', reg: '®', trade: '™',
    }[name.toLowerCase()] ?? ''))
}

function parseAttributes(tag) {
  const attrs = {}
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gu
  let match
  while ((match = re.exec(tag))) {
    attrs[match[1].toLowerCase()] = match[2] ?? match[3] ?? match[4] ?? ''
  }
  return attrs
}

/** Теги <meta> с учётом кавычек: `>` внутри значения атрибута не обрывает тег. */
function* metaTags(html) {
  const opener = /<meta\b/giu
  let match
  while ((match = opener.exec(html))) {
    let index = match.index + match[0].length
    let quote = ''
    for (; index < html.length; index++) {
      const char = html[index]
      if (quote) {
        if (char === quote) quote = ''
      } else if (char === '"' || char === "'") {
        quote = char
      } else if (char === '>') {
        break
      }
    }
    if (index < html.length) yield html.slice(match.index, index + 1)
  }
}

/** Достать title / description / site_name / автора из Open Graph и обычных meta-тегов. */
export function parseOpenGraph(html) {
  const text = String(html ?? '')
  const meta = new Map()
  for (const tag of metaTags(text)) {
    const attrs = parseAttributes(tag)
    const key = String(attrs.property || attrs.name || attrs.itemprop || '').toLowerCase()
    const content = attrs.content
    if (key && content !== undefined && !meta.has(key)) meta.set(key, content)
  }
  const titleTag = /<title[^>]*>([\s\S]*?)<\/title>/iu.exec(text)?.[1] || ''
  const pick = (max, ...keys) => {
    for (const key of keys) {
      const value = clean(decodeHtml(meta.get(key) || ''), max)
      if (value) return value
    }
    return ''
  }
  return {
    title: pick(200, 'og:title', 'twitter:title') || clean(decodeHtml(titleTag), 200),
    description: pick(700, 'og:description', 'twitter:description', 'description'),
    site: pick(80, 'og:site_name'),
    author: pick(80, 'article:author', 'og:video:director'),
  }
}

/** Номер YouTube-ролика из watch, youtu.be, shorts, embed, live. */
export function youtubeVideoId(raw) {
  let url
  try {
    url = new URL(String(raw ?? '').trim())
  } catch {
    return ''
  }
  const host = url.hostname.toLowerCase().replace(/^www\./u, '').replace(/^m\./u, '')
  if (!['youtube.com', 'youtu.be', 'music.youtube.com', 'youtube-nocookie.com'].includes(host)) return ''
  const valid = value => (/^[A-Za-z0-9_-]{11}$/u.test(String(value || '')) ? String(value) : '')
  if (host === 'youtu.be') return valid(url.pathname.split('/')[1])
  if (url.pathname === '/watch') return valid(url.searchParams.get('v'))
  const match = /^\/(?:shorts|embed|live|v)\/([A-Za-z0-9_-]{11})(?:[/?#]|$)/u.exec(url.pathname)
  return match ? valid(match[1]) : ''
}

/**
 * Канонический вид ссылки для сохранения, дедупликации и поиска.
 * YouTube: все формы (watch, youtu.be, shorts, embed, live, music, с si/t/feature) → один watch-URL.
 * Остальные: без hash, www, хвостового слэша и трекинговых параметров (utm_*, fbclid и т.п.).
 */
export function canonicalLinkUrl(raw) {
  const value = String(raw ?? '').trim()
  if (!value) return ''
  const videoId = youtubeVideoId(value)
  if (videoId) return `https://www.youtube.com/watch?v=${videoId}`
  try {
    const url = new URL(value)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return value.replace(/\/+$/u, '')
    url.hash = ''
    url.hostname = url.hostname.toLowerCase().replace(/^www\./u, '')
    if (url.pathname.length > 1) url.pathname = url.pathname.replace(/\/+$/u, '')
    for (const key of [...url.searchParams.keys()]) {
      if (TRACKING_PARAMS.test(key)) url.searchParams.delete(key)
    }
    return url.toString().replace(/\/$/u, '')
  } catch {
    return value.replace(/\/+$/u, '')
  }
}

/**
 * Ссылка ведёт на публичный http(s)-адрес. IP-литералы (включая IPv4-mapped IPv6),
 * localhost, частные и служебные имена и нестандартные порты отклоняются.
 */
export function isFetchablePublicUrl(raw) {
  let url
  try {
    url = new URL(String(raw ?? '').trim())
  } catch {
    return false
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
  if (url.username || url.password) return false
  if (url.port && url.port !== '80' && url.port !== '443') return false
  const host = url.hostname.toLowerCase().replace(/\.$/u, '')
  if (!host) return false
  if (host === 'localhost' || PRIVATE_SUFFIXES.some(suffix => host.endsWith(suffix))) return false
  if (host.startsWith('[') || host.includes(':')) return false
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/u.test(host) || /^(?:0x[0-9a-f]+|\d+)$/iu.test(host)) return false
  return true
}

function createDeadline(timeoutMs) {
  const controller = new AbortController()
  const limit = Math.max(100, Number(timeoutMs) || 5000)
  const timer = setTimeout(() => { try { controller.abort() } catch { /* уже закрыт */ } }, limit)
  return {
    signal: controller.signal,
    deadline: Date.now() + limit,
    clear: () => clearTimeout(timer),
  }
}

/**
 * GET с ручным следованием редиректам: каждый следующий адрес снова проверяется
 * isFetchablePublicUrl, чтобы публичная ссылка не увела запрос во внутреннюю сеть.
 * Общий AbortSignal и deadline действуют на все запросы и чтение тел.
 */
async function fetchFollowingRedirects(fetchImpl, url, { headers = {}, signal, deadline, maxRedirects = 3 } = {}) {
  let current = url
  for (let attempt = 0; attempt <= maxRedirects; attempt++) {
    if (signal?.aborted || Date.now() > deadline) throw new Error('link preview timeout')
    const response = await fetchImpl(current, { headers, signal, redirect: 'manual' })
    const status = Number(response?.status) || 0
    if ([301, 302, 303, 307, 308].includes(status)) {
      const location = response.headers?.get?.('location')
      if (!location) return response
      if (attempt === maxRedirects) throw new Error('too many redirects')
      let next
      try {
        next = new URL(location, current).toString()
      } catch {
        throw new Error('bad redirect')
      }
      if (!isFetchablePublicUrl(next)) throw new Error('redirect to non-public url')
      current = next
      continue
    }
    return response
  }
  throw new Error('too many redirects')
}

function readWithAbort(reader, signal) {
  if (!signal) return reader.read()
  if (signal.aborted) return Promise.reject(new Error('link preview timeout'))
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new Error('link preview timeout'))
    signal.addEventListener('abort', onAbort, { once: true })
    reader.read().then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value) },
      error => { signal.removeEventListener('abort', onAbort); reject(error) },
    )
  })
}

/** Прочитать не больше maxBytes тела; чтение прерывается по общему signal/deadline. */
async function readCappedBytes(response, maxBytes, { signal, deadline } = {}) {
  if (!response?.body || typeof response.body.getReader !== 'function') {
    const length = Number(response?.headers?.get?.('content-length') || 0)
    if (length && length > maxBytes) throw new Error('response too large')
    if (signal?.aborted || Date.now() > deadline) throw new Error('link preview timeout')
    const text = await response.text()
    return new TextEncoder().encode(String(text ?? '').slice(0, maxBytes))
  }
  const reader = response.body.getReader()
  const chunks = []
  let size = 0
  let completed = false
  try {
    while (size < maxBytes) {
      if (signal?.aborted || Date.now() > deadline) throw new Error('link preview timeout')
      const { done, value } = await readWithAbort(reader, signal)
      if (done) { completed = true; break }
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value)
      const take = chunk.subarray(0, Math.max(0, maxBytes - size))
      chunks.push(take)
      size += take.length
      if (take.length < chunk.length) break
    }
  } finally {
    if (!completed) {
      try { await reader.cancel() } catch { /* поток уже закрыт */ }
    }
  }
  const out = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}

function detectCharset(contentType, bytes) {
  const header = /charset\s*=\s*["']?([\w-]+)/iu.exec(String(contentType || ''))
  if (header) return header[1].toLowerCase()
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, 4096))
  const meta = /<meta[^>]+charset\s*=\s*["']?\s*([\w-]+)/iu.exec(head)
  return meta ? meta[1].toLowerCase() : 'utf-8'
}

function decodeBytes(bytes, contentType) {
  const charset = detectCharset(contentType, bytes)
  try {
    return new TextDecoder(charset).decode(bytes)
  } catch {
    return new TextDecoder('utf-8').decode(bytes)
  }
}

async function readHtml(response, maxBytes, context) {
  const bytes = await readCappedBytes(response, maxBytes, context)
  const contentType = String(response.headers?.get?.('content-type') || '')
  return decodeBytes(bytes, contentType)
}

function extractYouTubeDescription(html) {
  const match = /"shortDescription":"((?:\\.|[^"\\])*)"/u.exec(String(html ?? ''))
  if (!match) return ''
  try {
    return clean(JSON.parse(`"${match[1]}"`), 700)
  } catch {
    return ''
  }
}

function youtubePreview(videoId, { title, author, description, site = 'YouTube' }) {
  const cleanTitle = clean(title, 200)
  if (!cleanTitle) return null
  return {
    kind: 'youtube',
    videoId,
    url: `https://www.youtube.com/watch?v=${videoId}`,
    title: cleanTitle,
    author: clean(author, 80),
    description: clean(description, 700),
    site,
  }
}

async function fetchYouTubePreview(videoId, fetchImpl, context) {
  const watchUrl = `https://www.youtube.com/watch?v=${videoId}`
  let result = null
  try {
    const response = await fetchFollowingRedirects(
      fetchImpl,
      `https://www.youtube.com/oembed?url=${encodeURIComponent(watchUrl)}&format=json`,
      { ...context, headers: { accept: 'application/json' } },
    )
    if (response.ok) {
      const bytes = await readCappedBytes(response, 50_000, context)
      const data = JSON.parse(decodeBytes(bytes, response.headers?.get?.('content-type') || 'application/json'))
      result = youtubePreview(videoId, {
        title: data?.title || '',
        author: data?.author_name || '',
        description: '',
      })
    }
  } catch {
    // oEmbed недоступен — попробуем страницу ниже.
  }
  // Описание (и запасные title/author) есть только на странице ролика. Это необязательный шаг:
  // если YouTube не отдал страницу или время вышло, названия и канала из oEmbed достаточно.
  try {
    if (context.signal?.aborted || Date.now() > context.deadline) return result
    const response = await fetchFollowingRedirects(fetchImpl, watchUrl, { ...context, headers: HTML_HEADERS })
    if (response.ok) {
      // Страница ролика большая (≈1,4 МБ): описание и og:description лежат в её второй половине.
      const html = await readHtml(response, 1_500_000, context)
      if (result) {
        if (!result.description) result.description = extractYouTubeDescription(html)
      } else {
        const meta = parseOpenGraph(html)
        result = youtubePreview(videoId, {
          title: meta.title,
          author: meta.author,
          description: extractYouTubeDescription(html) || meta.description,
        })
      }
    }
  } catch {
    // описание не обязательно
  }
  return result
}

async function fetchPagePreview(url, fetchImpl, context) {
  try {
    const response = await fetchFollowingRedirects(fetchImpl, url, { ...context, headers: HTML_HEADERS })
    if (!response.ok) return null
    const type = String(response.headers?.get?.('content-type') || '').toLowerCase()
    if (type && !type.includes('html') && !type.includes('xml')) return null
    const html = await readHtml(response, 200_000, context)
    const meta = parseOpenGraph(html)
    if (!meta.title && !meta.description) return null
    let host = ''
    try { host = new URL(url).hostname.replace(/^www\./u, '') } catch { host = '' }
    return {
      kind: 'link',
      url,
      title: meta.title || host,
      author: meta.author,
      description: meta.description,
      site: meta.site || host,
    }
  } catch {
    return null
  }
}

/**
 * Прочитать метаданные ссылки. Возвращает null, если страница недоступна или не отдала
 * ни названия, ни описания; вызывающий код в этом случае просто сохраняет ссылку как текст.
 * timeoutMs — общий бюджет на все запросы и чтение тел.
 */
export async function fetchLinkPreview(rawUrl, { fetchImpl, timeoutMs = 5000 } = {}) {
  const url = String(rawUrl ?? '').trim()
  if (!url || typeof fetchImpl !== 'function' || !isFetchablePublicUrl(url)) return null
  const context = createDeadline(timeoutMs)
  try {
    const videoId = youtubeVideoId(url)
    // Для YouTube не проваливаемся в общий парсер: oEmbed и страница уже дали всё, что можно.
    if (videoId) return await fetchYouTubePreview(videoId, fetchImpl, context)
    return await fetchPagePreview(url, fetchImpl, context)
  } finally {
    context.clear()
  }
}
