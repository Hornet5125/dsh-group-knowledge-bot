import test from 'node:test'
import assert from 'node:assert/strict'

import {
  ADMIN_ID, callsOf, makeHarness, person, privateText, seedUser, sentTexts,
} from './helpers.mjs'
import { validateCard } from '../src/ai.mjs'
import {
  canonicalLinkUrl, fetchLinkPreview, formatLinkPreview, isBareUrlMessage, isFetchablePublicUrl, parseOpenGraph,
  youtubeVideoId,
} from '../src/links.mjs'
import { extractFirstUrl } from '../src/text.mjs'

const ADMIN = person(ADMIN_ID, { first_name: 'Андрей', username: 'andrey' })
const READER = person(2001, { first_name: 'Маша', username: 'masha' })

const VIDEO_URL = 'https://www.youtube.com/watch?v=QcyauLts9S0'
const VIDEO_TITLE = 'Как работает нейросеть: понятное объяснение'
const VIDEO_CHANNEL = 'Нейро-канал'
const VIDEO_DESCRIPTION = 'Разбираем, как устроены нейронные сети, обучение и обратное распространение ошибки.'

function jsonResponse(data) {
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  })
}

function htmlResponse(html) {
  return new Response(html, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })
}

function youtubeFetch(extra = {}) {
  return async (input) => {
    const url = String(input)
    if (extra[url]) return extra[url]()
    if (url.startsWith('https://www.youtube.com/oembed?')) {
      return jsonResponse({ title: VIDEO_TITLE, author_name: VIDEO_CHANNEL })
    }
    if (url.startsWith('https://www.youtube.com/watch?v=')) {
      const payload = JSON.stringify({ shortDescription: VIDEO_DESCRIPTION })
      return htmlResponse(`<html><head><title>YouTube</title></head><body><script>var x = ${payload};</script></body></html>`)
    }
    throw new Error(`unexpected fetch: ${url}`)
  }
}

function videoCard() {
  return validateCard({
    title: VIDEO_TITLE,
    summary: 'Видео о том, как устроены нейронные сети и обучение.',
    category: { semester: '', subject: 'Нейросети', work: '', type: 'Видео' },
    tags: ['нейросети', 'видео'],
    events: [],
  })
}

function count(h, table) {
  return Number(h.sqlite.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count)
}

test('YouTube link forms are recognised; a bare link is a link-only message; internal hosts are not fetched', () => {
  for (const url of [
    VIDEO_URL,
    'https://youtu.be/QcyauLts9S0',
    'https://www.youtube.com/shorts/QcyauLts9S0',
    'https://www.youtube.com/embed/QcyauLts9S0',
    'https://www.youtube.com/live/QcyauLts9S0?si=abc',
    'https://m.youtube.com/watch?v=QcyauLts9S0&t=42s',
    'https://music.youtube.com/watch?v=QcyauLts9S0',
  ]) {
    assert.equal(youtubeVideoId(url), 'QcyauLts9S0', url)
  }
  assert.equal(youtubeVideoId('https://example.com/watch?v=QcyauLts9S0'), '')
  assert.equal(youtubeVideoId('https://www.youtube.com/watch?v=short'), '')

  assert.equal(isBareUrlMessage(VIDEO_URL), true)
  assert.equal(isBareUrlMessage(` ${VIDEO_URL}. `), true)
  assert.equal(isBareUrlMessage('https://example.org/a(b)c'), true)
  assert.equal(extractFirstUrl('https://en.wikipedia.org/wiki/Function_(mathematics)'), 'https://en.wikipedia.org/wiki/Function_(mathematics)')
  assert.equal(extractFirstUrl('Смотри https://example.org/a(b)c, там всё есть'), 'https://example.org/a(b)c')
  assert.equal(isBareUrlMessage(`Вот видос: ${VIDEO_URL}`), false)
  assert.equal(isBareUrlMessage('просто текст'), false)
  assert.equal(isBareUrlMessage(`${VIDEO_URL} https://youtu.be/QcyauLts9S0`), false)

  assert.equal(isFetchablePublicUrl(VIDEO_URL), true)
  assert.equal(isFetchablePublicUrl('https://example.org/article'), true)
  assert.equal(isFetchablePublicUrl('https://example.org:443/article'), true)
  for (const bad of [
    'ftp://example.org/file', 'http://localhost:8080/x', 'http://127.0.0.1/x', 'http://10.0.0.5/x',
    'http://192.168.1.10/x', 'http://172.20.0.1/x', 'http://169.254.169.254/latest', 'http://[::1]/x',
    'http://[::ffff:127.0.0.1]/x', 'http://[::ffff:169.254.169.254]/latest', 'http://[::ffff:10.0.0.1]/x',
    'http://8.8.8.8/x', 'http://example.org:8080/x', 'http://nas.local/x', 'http://router.home.arpa/x',
    'http://user:pass@example.org/', 'javascript:alert(1)',
  ]) {
    assert.equal(isFetchablePublicUrl(bad), false, bad)
  }

  // Все формы одной YouTube-ссылки дают один канонический адрес.
  for (const url of [
    VIDEO_URL, 'https://youtu.be/QcyauLts9S0?si=abc', 'https://www.youtube.com/shorts/QcyauLts9S0',
    'https://www.youtube.com/embed/QcyauLts9S0', 'https://www.youtube.com/live/QcyauLts9S0?feature=share',
    'https://m.youtube.com/watch?v=QcyauLts9S0&t=42s', 'https://music.youtube.com/watch?v=QcyauLts9S0',
  ]) {
    assert.equal(canonicalLinkUrl(url), VIDEO_URL, url)
  }
  assert.equal(canonicalLinkUrl('https://www.example.org/news/?utm_source=tg&id=5#top'), 'https://example.org/news?id=5')
  assert.equal(canonicalLinkUrl('https://example.org/'), 'https://example.org')
})

test('YouTube preview reads title, channel and description; Open Graph handles entities and description', async () => {
  const preview = await fetchLinkPreview(VIDEO_URL, { fetchImpl: youtubeFetch() })
  assert.deepEqual(preview, {
    kind: 'youtube',
    videoId: 'QcyauLts9S0',
    url: VIDEO_URL,
    title: VIDEO_TITLE,
    author: VIDEO_CHANNEL,
    description: VIDEO_DESCRIPTION,
    site: 'YouTube',
  })
  const formatted = formatLinkPreview(preview)
  assert.match(formatted, /🎬 YouTube: Как работает нейросеть/)
  assert.match(formatted, /👤 Автор: Нейро-канал/)
  assert.match(formatted, /обратное распространение/)

  const og = parseOpenGraph(`
    <html><head>
      <title>Запасной заголовок</title>
      <meta property="og:title" content="Лекция &amp; практика: SQL">
      <meta property="og:description" content="Конспект &laquo;в двух словах&raquo; &amp; примеры">
      <meta property="og:site_name" content="Учебный сайт">
    </head></html>
  `)
  assert.equal(og.title, 'Лекция & практика: SQL')
  assert.equal(og.description, 'Конспект «в двух словах» & примеры')
  assert.equal(og.site, 'Учебный сайт')

  // `>` внутри кавычек не обрывает тег, а пустой og:title уступает <title>.
  const tricky = parseOpenGraph('<html><head><title>Запасной</title><meta property="og:title" content="A > B"><meta property="og:title" content=" "><meta name="description" content="Описание > с углом"></head></html>')
  assert.equal(tricky.title, 'A > B')
  assert.equal(tricky.description, 'Описание > с углом')
  const blankOg = parseOpenGraph('<html><head><title>Настоящий заголовок</title><meta property="og:title" content="   "></head></html>')
  assert.equal(blankOg.title, 'Настоящий заголовок')

  const articleFetch = async url => {
    assert.equal(url, 'https://example.org/sql')
    return htmlResponse('<html><head><meta property="og:title" content="SQL за 10 минут"><meta name="description" content="Шпаргалка по JOIN и индексам"></head></html>')
  }
  const article = await fetchLinkPreview('https://example.org/sql', { fetchImpl: articleFetch })
  assert.equal(article.kind, 'link')
  assert.equal(article.title, 'SQL за 10 минут')
  assert.equal(article.description, 'Шпаргалка по JOIN и индексам')
  assert.equal(article.site, 'example.org')

  // Сеть недоступна или страница не отдала метаданные — превью просто отсутствует.
  assert.equal(await fetchLinkPreview(VIDEO_URL, { fetchImpl: async () => { throw new Error('offline') } }), null)
  assert.equal(await fetchLinkPreview('https://example.org/empty', {
    fetchImpl: async () => htmlResponse('<html><head></head><body>нет метаданных</body></html>'),
  }), null)
  assert.equal(await fetchLinkPreview('http://127.0.0.1/private', { fetchImpl: youtubeFetch() }), null)
})

test('redirects are re-validated: a public link cannot redirect to localhost, a normal redirect is followed', async () => {
  const toLocal = async () => new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/secret' } })
  assert.equal(await fetchLinkPreview('https://example.org/go', { fetchImpl: toLocal }), null)

  const calls = []
  const redirects = async (url) => {
    calls.push(String(url))
    if (calls.length === 1) return new Response(null, { status: 301, headers: { location: 'https://example.org/final' } })
    return htmlResponse('<html><head><meta property="og:title" content="Финальная статья"><meta name="description" content="Описание"></head></html>')
  }
  const preview = await fetchLinkPreview('https://example.org/start', { fetchImpl: redirects })
  assert.equal(preview.title, 'Финальная статья')
  assert.deepEqual(calls, ['https://example.org/start', 'https://example.org/final'])
})

test('a hanging response body is aborted by the overall timeout and does not block saving', async () => {
  const hangingFetch = async () => {
    const encoder = new TextEncoder()
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('<html><head><title>Медленный сайт</title>'))
        // Поток никогда не закрывается: проверяем, что таймаут действует и на чтение тела.
      },
    })
    return new Response(body, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })
  }
  const started = Date.now()
  const preview = await fetchLinkPreview('https://example.org/slow', { fetchImpl: hangingFetch, timeoutMs: 80 })
  const elapsed = Date.now() - started
  assert.equal(preview, null)
  assert.ok(elapsed < 1000, `ожидали остановку по таймауту, а не ${elapsed} мс`)
})

test('windows-1251 pages are decoded by the charset from meta or Content-Type', async () => {
  const encoder = new TextEncoder()
  const prefix = encoder.encode('<html><head><meta charset="windows-1251"><title>')
  const suffix = encoder.encode('</title><meta name="description" content=""></head></html>')
  // «Привет» в windows-1251.
  const word = new Uint8Array([0xCF, 0xF0, 0xE8, 0xE2, 0xE5, 0xF2])
  const bytes = new Uint8Array(prefix.length + word.length + suffix.length)
  bytes.set(prefix, 0)
  bytes.set(word, prefix.length)
  bytes.set(suffix, prefix.length + word.length)
  const preview = await fetchLinkPreview('https://example.org/cp1251', {
    fetchImpl: async () => new Response(bytes, { status: 200, headers: { 'content-type': 'text/html' } }),
  })
  assert.equal(preview.title, 'Привет')
})

test('an author sending a bare YouTube link saves it with the video title/channel/description, not as a generic link', async () => {
  const h = makeHarness({ fetchImpl: youtubeFetch() })
  h.ai.cards.push(videoCard())

  await h.engine.handleUpdate(privateText(VIDEO_URL, ADMIN, ADMIN.id, 600))

  assert.equal(count(h, 'materials'), 1, 'ссылка автора сохраняется, а не ищется')
  assert.equal(h.ai.calls.route.length, 0, 'решение о сохранении ссылки не тратит ИИ-маршрутизатор')
  const material = await h.store.getMaterial(1)
  assert.equal(material.kind, 'link')
  assert.equal(material.url, VIDEO_URL)
  assert.equal(material.title, VIDEO_TITLE)
  assert.equal(material.description, VIDEO_TITLE, 'без подписи описанием становится название ролика')
  assert.match(material.content, /🎬 YouTube: Как работает нейросеть/)
  assert.match(material.content, /👤 Автор: Нейро-канал/)
  assert.match(material.content, /обратное распространение/)
  assert.match(material.search_text, /Нейро-канал/)
  assert.match(material.search_text, /нейронные сети/)

  const classifyInput = h.ai.calls.classify[0]
  assert.match(classifyInput, /Описание от автора:\nКак работает нейросеть/)
  assert.match(classifyInput, /🎬 YouTube: Как работает нейросеть/)
  assert.match(classifyInput, /👤 Автор: Нейро-канал/)
  assert.match(classifyInput, /обратное распространение/)
  assert.match(classifyInput, new RegExp(VIDEO_URL.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')))

  const confirmation = sentTexts(h.telegram, ADMIN_ID).at(-1)
  assert.match(confirmation, /#1 — Как работает нейросеть: понятное объяснение/)
  assert.match(confirmation, /Нейросети \/ Видео/)

  // Читатель ищет ролик по смыслу — находит и получает карточку с названием, каналом и описанием.
  const reader = await seedUser(h.store, READER.id, { first_name: READER.first_name, username: READER.username, allowed: 1 })
  h.vector.queryHandler = () => [{ id: 'm1', score: 0.78 }]
  h.telegram.calls.length = 0
  await h.engine.handleUpdate(privateText('скинь видос про нейронные сети', reader))

  const found = sentTexts(h.telegram, reader.id).join('\n')
  assert.match(found, /#1 — Как работает нейросеть/)
  assert.match(found, /🎬 YouTube: Как работает нейросеть/)
  assert.match(found, /👤 Автор: Нейро-канал/)
  assert.match(found, /обратное распространение/)
  assert.equal(count(h, 'materials'), 1)
})

test('an author link with a caption is routed to add and gets preview data; link preview failure still saves the URL', async () => {
  const h = makeHarness({ fetchImpl: youtubeFetch() })
  h.ai.router = () => 'add'
  h.ai.cards.push(videoCard())

  await h.engine.handleUpdate(privateText(`Вот полезное видео: ${VIDEO_URL}`, ADMIN, ADMIN.id, 601))
  assert.equal(count(h, 'materials'), 1)
  const material = await h.store.getMaterial(1)
  assert.equal(material.description, `Вот полезное видео: ${VIDEO_URL}`)
  assert.match(material.content, /🎬 YouTube: Как работает нейросеть/)
  assert.equal(h.ai.calls.route.length, 1)

  // Без сети ссылка всё равно сохраняется, просто без превью.
  const offline = makeHarness()
  offline.ai.cards.push(videoCard())
  await offline.engine.handleUpdate(privateText(VIDEO_URL, ADMIN, ADMIN.id, 602))
  const saved = await offline.store.getMaterial(1)
  assert.equal(saved.kind, 'link')
  assert.equal(saved.description, VIDEO_URL)
  assert.doesNotMatch(saved.content, /🎬 YouTube/)
  assert.equal(saved.title, VIDEO_TITLE, 'карточка собирается из того, что есть')
  assert.doesNotMatch(
    sentTexts(offline.telegram, ADMIN_ID).at(-1),
    /сохранил её как материал/,
    'для ссылки без превью нет пометки «похоже, это новая информация» — и так понятно, что она сохранена',
  )
})

test('a reader cannot add a link: an unknown bare link is reported as not in the archive, a saved one is delivered', async () => {
  const h = makeHarness({ fetchImpl: youtubeFetch() })
  const reader = await seedUser(h.store, READER.id, { first_name: READER.first_name, username: READER.username, allowed: 1 })

  await h.engine.handleUpdate(privateText(VIDEO_URL, reader, reader.id, 603))
  assert.equal(count(h, 'materials'), 0, 'читатель не добавляет ссылку')
  assert.equal(h.ai.calls.route.length, 0)
  assert.equal(h.ai.calls.classify.length, 0)
  assert.match(sentTexts(h.telegram, reader.id).at(-1), /Этой ссылки в архиве пока нет/)

  // Автор добавил ту же ссылку — теперь читатель получает сохранённый материал.
  h.ai.cards.push(videoCard())
  await h.engine.handleUpdate(privateText(VIDEO_URL, ADMIN, ADMIN.id, 604))
  assert.equal(count(h, 'materials'), 1)
  h.telegram.calls.length = 0
  // Та же ссылка в другой форме (youtu.be с трекинг-параметром) всё равно находит материал #1.
  await h.engine.handleUpdate(privateText('https://youtu.be/QcyauLts9S0?si=abc', reader, reader.id, 605))
  const delivered = sentTexts(h.telegram, reader.id).join('\n')
  assert.match(delivered, /#1 — Как работает нейросеть/)
  assert.match(delivered, /🎬 YouTube: Как работает нейросеть/)
  assert.equal(count(h, 'materials'), 1, 'повторная ссылка читателя ничего не добавляет')

  // Автор, повторивший ту же ссылку через shorts/embed/трекинг, получает «уже есть», а не дубль.
  h.telegram.calls.length = 0
  await h.engine.handleUpdate(privateText('https://www.youtube.com/shorts/QcyauLts9S0?feature=share', ADMIN, ADMIN.id, 606))
  assert.equal(count(h, 'materials'), 1, 'разные формы одной YouTube-ссылки не создают дубль')
  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /Эта ссылка уже есть в базе: материал #1/)
})

test('a failed link lookup is an honest search error, not «такой ссылки нет»', async () => {
  const h = makeHarness()
  const reader = await seedUser(h.store, READER.id, { first_name: READER.first_name, username: READER.username, allowed: 1 })
  const original = h.store.findMaterialByUrl
  h.store.findMaterialByUrl = async () => { throw new Error('D1 is unavailable') }
  await h.engine.handleUpdate(privateText(VIDEO_URL, reader, reader.id, 609))
  h.store.findMaterialByUrl = original
  assert.match(sentTexts(h.telegram, reader.id).at(-1), /Не получилось выполнить поиск/)
  assert.doesNotMatch(sentTexts(h.telegram, reader.id).at(-1), /Этой ссылки в архиве пока нет/)
})

test('search results list includes a short summary — more information to choose the right file', async () => {
  const h = makeHarness({ fetchImpl: youtubeFetch() })

  const card = (title, summary, tags) => validateCard({
    title, summary,
    category: { semester: '', subject: 'Нейросети', work: '', type: 'Видео' },
    tags, events: [],
  })
  h.ai.cards.push(card(VIDEO_TITLE, 'Видео о том, как устроены нейронные сети и обучение.', ['нейросети', 'видео']))
  h.ai.cards.push(card('Второй ролик про нейросети', 'Краткий обзор свёрточных сетей и компьютерного зрения.', ['нейросети', 'видео', 'cnn']))

  await h.engine.handleUpdate(privateText(VIDEO_URL, ADMIN, ADMIN.id, 606))
  await h.engine.handleUpdate(privateText('https://youtu.be/2t3LiBMX8Q8', ADMIN, ADMIN.id, 607))

  h.vector.queryHandler = () => [{ id: 'm1', score: 0.74 }, { id: 'm2', score: 0.70 }]
  await h.engine.handleUpdate(privateText('скинь видео про нейросети', ADMIN, ADMIN.id, 608))

  const list = sentTexts(h.telegram, ADMIN_ID).at(-1)
  assert.match(list, /Ещё нашлось:/)
  assert.match(list, /#2 — Второй ролик про нейросети/)
  assert.match(list, /Краткий обзор свёрточных сетей и компьютерного зрения/)
  assert.equal(callsOf(h.telegram, 'deleteMessage').length, 0)
})
