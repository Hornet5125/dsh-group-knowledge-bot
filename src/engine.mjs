/** Сценарии бота, не зависящие от Cloudflare. Все внешние сервисы внедряются. */
import { DONATE_LINKS, dayKey, texts } from './config.mjs'
import { privateCommandsFor } from './commands.mjs'
import { buildClassifyInput, buildSearchText, fallbackCard } from './ai.mjs'
import {
  buildFtsQuery, extractFirstUrl, queryTerms, sanitizeFileName,
  escapeHtml, sha256Hex, splitHtml, splitText, termCoverage, tokenize, truncateText,
} from './text.mjs'
import { CONTACT_IMAGE_FILENAME, CONTACT_IMAGE_MIME, contactImageBytes } from './contact-image.mjs'
import { formatEventLine, groundEventsToText, normalizeEvents } from './events.mjs'
import { fastIntent, fallbackIntent } from './intent.mjs'
import { canonicalLinkUrl, fetchLinkPreview, formatLinkPreview, isBareUrlMessage } from './links.mjs'
import { BOT_SETTINGS, BOT_SETTING_KEYS, DEFAULT_BOT_TITLE, normalizeSettingValue } from './settings.mjs'
import {
  archivePathForFile, buildListing, buildManifest, dateStamp, exportReadme, formatBytes, formatDate, formatDateTime,
} from './catalog.mjs'
import { buildZip } from './zip.mjs'
import {
  OTHER_ROOT, ROOT_KEY, buildFolderTree, categoryFieldsFromSegments, categoryPathFromFields, fallbackCategory,
  findFolder, folderSegments, folderView, inActiveScope, inCurrentSemester, materialFolderPath, normalizeCategoryForSave,
} from './folders.mjs'

const SEND_WORDS = new Set([
  'скинь', 'скиньте', 'пришли', 'пришлите', 'дай', 'дайте', 'покажи', 'покажите',
  'отправь', 'отправьте', 'поделись', 'найди', 'найдите', 'поищи', 'поищите',
])
const ASK_WORDS = new Set([
  'что', 'расскажи', 'расскажите', 'объясни', 'объясните', 'напомни', 'напомните',
  'подскажи', 'подскажите', 'как', 'какой', 'какая', 'какое', 'какие', 'почему',
  'зачем', 'где', 'когда', 'сколько', 'куда', 'кто', 'есть', 'ли',
])

const CONTACT_KIND_LABELS = {
  text: 'текст',
  photo: 'фото',
  document: 'документ',
  video: 'видео',
  animation: 'анимация',
  voice: 'голосовое',
  audio: 'аудио',
  video_note: 'кружок',
  sticker: 'стикер',
  location: 'геолокация',
  contact: 'контакт',
  poll: 'опрос',
}

function contactKindLabel(kind) {
  return CONTACT_KIND_LABELS[kind] || 'сообщение'
}

/**
 * Достаёт из сообщения то, что человек хочет передать нам.
 * Медиа не скачиваем и не храним в R2: получатели из белого списка получают копию через copyMessage,
 * а в D1 остаётся подпись/текст для /inbox и /message.
 */
function extractContactContent(message) {
  const caption = typeof message.caption === 'string' ? message.caption.trim() : ''
  if (typeof message.text === 'string' && message.text.trim()) {
    return { kind: 'text', content: message.text.trim() }
  }
  if (Array.isArray(message.photo) && message.photo.length) {
    return { kind: 'photo', content: caption || 'Фото без подписи.' }
  }
  if (message.document) {
    return { kind: 'document', content: caption || `Документ: ${message.document.file_name || 'без названия'}.` }
  }
  if (message.video) return { kind: 'video', content: caption || 'Видео без подписи.' }
  if (message.animation) return { kind: 'animation', content: caption || 'Анимация без подписи.' }
  if (message.voice) return { kind: 'voice', content: 'Голосовое сообщение.' }
  if (message.audio) {
    return { kind: 'audio', content: caption || `Аудио: ${message.audio.title || message.audio.file_name || 'без названия'}.` }
  }
  if (message.video_note) return { kind: 'video_note', content: 'Видеосообщение (кружок).' }
  if (message.sticker) return { kind: 'sticker', content: `Стикер${message.sticker.emoji ? ` ${message.sticker.emoji}` : ''}.` }
  if (message.location) {
    return { kind: 'location', content: `Геолокация: ${message.location.latitude}, ${message.location.longitude}.` }
  }
  if (message.contact) {
    const name = [message.contact.first_name, message.contact.last_name].filter(Boolean).join(' ')
    return { kind: 'contact', content: `Контакт: ${name || 'без имени'}${message.contact.phone_number ? `, ${message.contact.phone_number}` : ''}.` }
  }
  if (message.poll) return { kind: 'poll', content: `Опрос: ${message.poll.question || 'без названия'}.` }
  return null
}

function isAuthorRole(role) {
  return role === 'author' || role === 'admin'
}

function parseCommand(text) {
  if (typeof text !== 'string') return null
  const match = /^\/([A-Za-z0-9_]+)(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/u.exec(text.trim())
  if (!match) return null
  return { name: match[1].toLowerCase(), mention: match[2] || '', args: (match[3] || '').trim() }
}

function extractFile(message) {
  if (Array.isArray(message.photo) && message.photo.length) {
    const photo = message.photo[message.photo.length - 1]
    if (!photo?.file_id) return null
    return {
      file_id: photo.file_id,
      file_unique_id: photo.file_unique_id || '',
      file_name: sanitizeFileName(`photo-${photo.file_unique_id || 'image'}.jpg`, 'photo.jpg'),
      mime: 'image/jpeg',
      size: Number(photo.file_size) || 0,
      kind: 'photo',
    }
  }
  if (message.document?.file_id) {
    const doc = message.document
    return {
      file_id: doc.file_id,
      file_unique_id: doc.file_unique_id || '',
      file_name: sanitizeFileName(doc.file_name || `document-${doc.file_unique_id || 'file'}`, 'document'),
      mime: doc.mime_type || 'application/octet-stream',
      size: Number(doc.file_size) || 0,
      kind: 'document',
    }
  }
  return null
}

function detectIntent(query) {
  const words = tokenize(query)
  if (words.some(word => SEND_WORDS.has(word))) return 'send'
  if (words.some(word => ASK_WORDS.has(word))) return 'answer'
  return 'send'
}

function clipPreserve(text, max) {
  const value = String(text ?? '').trim()
  if (value.length <= max) return value
  return `${value.slice(0, Math.max(1, max - 1)).trimEnd()}…`
}

function tagLine(tags) {
  return (tags || []).map(tag => `#${tag}`).join(' ')
}

export function createEngine({
  ai = null,
  vector = null,
  telegram: telegramClient,
  store,
  config,
  now = () => new Date(),
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  logger = console,
  fetchImpl = null,
  publicUrl = '',
}) {
  if (!telegramClient) throw new Error('telegram is required')
  if (!store) throw new Error('store is required')
  // Тексты пересобираются на каждом обновлении: администратор может менять их через /settings.
  let T = texts(config)
  let currentSettings = {}
  const L = config.limits
  const S = config.search
  const adminId = String(config.adminId || '')
  const botUsername = String(config.botUsername || '').toLowerCase()
  const groupChatId = String(config.groupChatId || '')
  // Публичный HTTPS-адрес воркера для кнопки-мини-приложения «Игры».
  const publicBaseUrl = String(publicUrl || config.publicUrl || '').trim().replace(/\/+$/u, '')
  // Активный семестр: поиск и выдача — только в его пределах, новые материалы — в его папку.
  const activeSemester = config.currentSemester || '3 семестр'
  // Чтение метаданных ссылок (YouTube oEmbed, Open Graph) идёт через fetch;
  // в тестах он подменяется, чтобы не ходить в сеть.
  const fetchFn = typeof fetchImpl === 'function'
    ? fetchImpl
    : (typeof fetch === 'function' ? (input, init) => fetch(input, init) : null)

  const nowMs = () => now().getTime()

  /** Загрузить настройки оформления из D1; при сбое работаем со стандартными текстами. */
  async function refreshTexts() {
    let settings = {}
    if (typeof store.getBotSettings === 'function') {
      try { settings = (await store.getBotSettings()) || {} } catch { settings = {} }
    }
    currentSettings = settings
    T = texts(config, settings)
  }

  function warn(event, meta = {}) {
    try { logger.warn?.(event, meta) } catch { /* логирование не должно ломать бота */ }
  }

  /** В лог — только id, количества и статусы. Ни текстов материалов, ни запросов, ни токенов. */
  function info(event, meta = {}) {
    try { logger.log?.(event, meta) } catch { /* логирование не должно ломать бота */ }
  }

  // ---------- Telegram с учётом исходящих сообщений в личных чатах ----------
  // Каждое сообщение бота в личке запоминается, чтобы при следующем действии пользователя
  // убрать предыдущее меню/ответ и не копить стопку сообщений. Группы не затрагиваются.
  function isPrivateChatId(chatId) {
    return /^\d+$/u.test(String(chatId ?? '')) && Number(chatId) > 0
  }

  async function rememberOutgoing(result, params = {}) {
    if (!isPrivateChatId(params.chat_id)) return
    const items = Array.isArray(result) ? result : [result]
    const ids = items
      .map(item => Number(item?.message_id))
      .filter(id => Number.isInteger(id) && id > 0)
    for (const id of ids) {
      try {
        await store.rememberPrivateMessage(String(params.chat_id), id, nowMs())
      } catch { /* учёт сообщений не должен ломать отправку */ }
    }
  }

  const telegram = {
    async call(method, params = {}) {
      const result = await telegramClient.call(method, params)
      await rememberOutgoing(result, params)
      return result
    },
    async callMultipart(method, params = {}, fileField, file = {}) {
      const result = await telegramClient.callMultipart(method, params, fileField, file)
      await rememberOutgoing(result, params)
      return result
    },
    downloadFile(fileId) {
      return telegramClient.downloadFile(fileId)
    },
  }

  // ---------- Telegram helpers ----------
  async function sendMessage(chatId, text, options = {}) {
    const html = options.parse_mode === 'HTML'
    const parts = html
      ? splitHtml(String(text ?? ''), L.maxReplyChars)
      : splitText(String(text ?? ''), L.maxReplyChars)
    let last = null
    for (let index = 0; index < parts.length; index++) {
      const partOptions = { ...options }
      // Клавиатуру показываем только под последней частью длинного сообщения.
      if (index < parts.length - 1) delete partOptions.reply_markup
      last = await telegram.call('sendMessage', {
        chat_id: chatId,
        text: parts[index],
        link_preview_options: { is_disabled: true },
        ...partOptions,
      })
    }
    return last
  }

  async function sendTyping(chatId) {
    try { await telegram.call('sendChatAction', { chat_id: chatId, action: 'typing' }) } catch { /* не критично */ }
  }

  /**
   * Оставить в личном чате только последние keep сообщений (входящие и ответы бота).
   * Удаляем самое старое сверх окна. Ошибки Telegram не считаются сбоем: сообщения
   * старше 48 часов удалить нельзя, а уже удалённые просто убираются из учёта.
   * Временные ошибки оставляют запись на следующий раз.
   */
  async function trimPrivateChat(chatId, keep = 10) {
    if (typeof store.listPrivateMessages !== 'function' || typeof store.forgetPrivateMessages !== 'function') {
      return { deleted: 0, failed: 0 }
    }
    const limit = Math.max(1, Number(keep) || 10)
    let rows
    try {
      rows = await store.listPrivateMessages(chatId)
    } catch {
      return { deleted: 0, failed: 0 }
    }
    const excess = rows.length - limit
    if (excess <= 0) return { deleted: 0, failed: 0 }
    const toDelete = rows.slice(0, excess)

    const done = []
    let deleted = 0
    for (const row of toDelete) {
      try {
        await telegram.call('deleteMessage', { chat_id: Number(chatId), message_id: row.message_id })
        done.push(row.message_id)
        deleted += 1
      } catch (error) {
        const description = String(error?.message || '')
        // Удалить уже нельзя (старше 48 часов, сообщение исчезло, чат недоступен) — запись не нужна.
        if (/message to delete not found|message can['’]t be deleted|message_id_invalid|message identifier is not specified|chat not found|bot was blocked|user is deactivated/iu.test(description)) {
          done.push(row.message_id)
        }
        // Сетевые и временные ошибки: запись остаётся, попробуем при следующем действии.
      }
    }
    if (done.length) {
      try { await store.forgetPrivateMessages(chatId, done) } catch { /* не критично */ }
    }
    if (deleted > 0) info('private chat trimmed', { chatId, deleted, kept: rows.length - excess })
    return { deleted, failed: toDelete.length - done.length }
  }

  /**
   * Обновить меню команд в личном чате под текущий доступ к архиву.
   * С доступом — полный набор (админу с админскими командами), без доступа — start, donate, help.
   */
  async function syncPrivateCommands(chatId, { authorized = false, isAdmin = false, whitelisted = false } = {}) {
    if (!isPrivateChatId(chatId)) return
    try {
      // Всегда задаём меню явно: для чужака — start, donate, help; для своих — полный набор.
      // Так меню не зависит от того, запускали ли setup.mjs после деплоя и что стоит по умолчанию.
      await telegram.call('setMyCommands', {
        scope: { type: 'chat', chat_id: Number(chatId) },
        commands: privateCommandsFor({ authorized, isAdmin, whitelisted }),
      })
    } catch {
      // Меню команд не критично для ответа: доступ всё равно проверяется в обработчиках.
    }
  }

  function displayName(from = {}) {
    const name = [from.first_name, from.last_name].filter(Boolean).join(' ').trim()
    return (name || (from.username ? `@${from.username}` : `id ${from.id ?? ''}`)).slice(0, 80)
  }

  function roleFor(userId, userRow) {
    if (adminId && String(userId) === adminId) return 'admin'
    return userRow?.role === 'author' ? 'author' : 'reader'
  }

  /** Белый список бота: администратор, явно допущенные читатели и авторы. */
  function isWhitelisted(userId, userRow) {
    if (adminId && String(userId) === adminId) return true
    return userRow?.role === 'author' || Number(userRow?.allowed) === 1
  }

  async function checkGroupMember(groupId, userId) {
    let member
    try {
      member = await telegram.call('getChatMember', { chat_id: Number(groupId) || groupId, user_id: Number(userId) || userId })
    } catch (error) {
      const message = String(error?.message || '')
      if (/user not found|participant_id_invalid|user_not_participant/iu.test(message)) return { ok: true, member: false }
      return { ok: false, member: false }
    }
    const status = member?.status
    if (status === 'creator' || status === 'administrator' || status === 'member') return { ok: true, member: true }
    if (status === 'restricted' && member?.is_member === true) return { ok: true, member: true }
    return { ok: true, member: false }
  }

  async function resolveAccess(userId, userRow) {
    const role = roleFor(userId, userRow)
    if (role === 'admin') return { allowed: true, role }
    if (role === 'author') return { allowed: true, role }
    if (groupChatId) {
      const check = await checkGroupMember(groupChatId, userId)
      if (check.ok) {
        return check.member
          ? { allowed: true, role: 'reader' }
          : { allowed: false, role: 'reader', reason: 'not_member' }
      }
      // Явно внесённые в белый список не теряют доступ при сбое проверки членства.
      if (Number(userRow?.allowed) === 1) return { allowed: true, role: 'reader', fallback: true }
      return { allowed: false, role: 'reader', reason: 'check_failed' }
    }
    return { allowed: Number(userRow?.allowed) === 1, role: 'reader' }
  }

  function mentionMatches(mention) {
    return !mention || !botUsername || mention.toLowerCase() === botUsername
  }

  // ---------- «Написать нам»: люди вне белого списка → все из белого списка ----------
  function accessKeyboard() {
    return { inline_keyboard: [[{ text: '✉️ Написать нам', callback_data: 'contact:start' }]] }
  }

  function contactCancelKeyboard() {
    return { inline_keyboard: [[{ text: 'Отмена', callback_data: 'contact:cancel' }]] }
  }

  /**
   * Главное меню в личке: кнопки-разделы вместо длинного списка команд.
   * «Написать нам» сюда не попадает: этот сервис только для людей вне белого списка.
   */
  function mainMenuKeyboard(role = 'reader', { whitelisted = false } = {}) {
    const rows = [
      [{ text: '📚 Последние', callback_data: 'menu:recent' }, { text: '📅 Даты', callback_data: 'menu:dates' }],
      [{ text: '🗂 Файлы и папки', callback_data: 'menu:files' }, { text: '🗜 Экспорт', callback_data: 'menu:export' }],
    ]
    // Игры — только для белого списка. Людям с доступом «по группе» кнопка не показывается:
    // рейтинг ведётся именно среди администратора, авторов и явно допущенных читателей.
    rows.push(whitelisted
      ? [{ text: '🎮 Игры', callback_data: 'menu:games' }, { text: '🎄 Поздравить', callback_data: 'menu:newyear' }]
      : [{ text: '🎄 Поздравить', callback_data: 'menu:newyear' }])
    const last = [{ text: '❓ Помощь', callback_data: 'menu:help' }]
    if (role === 'admin') last.push({ text: '⚙️ Настройки', callback_data: 'menu:settings' })
    rows.push(last)
    return { inline_keyboard: rows }
  }

  function menuBackKeyboard() {
    return { inline_keyboard: [[{ text: '🏠 В меню', callback_data: 'menu:home' }]] }
  }

  /** Раздел «Игры»: открывает Mini App. Пускаем только текущий белый список. */
  async function handleGames(chatId, whitelisted) {
    if (!whitelisted) {
      await sendMessage(chatId, T.gamesWhitelistOnly, { parse_mode: 'HTML', reply_markup: menuBackKeyboard() })
      return
    }
    if (!/^https:\/\//u.test(publicBaseUrl)) {
      warn('games public url is not configured', {})
      await sendMessage(chatId, T.gamesUnavailable, { parse_mode: 'HTML', reply_markup: menuBackKeyboard() })
      return
    }
    await sendMessage(chatId, T.gamesIntro, {
      parse_mode: 'HTML',
      reply_markup: {
        inline_keyboard: [
          [{ text: T.gamesOpenButton, web_app: { url: `${publicBaseUrl}/games` } }],
          [{ text: '🏠 В меню', callback_data: 'menu:home' }],
        ],
      },
    })
  }

  /**
   * Картинка + подпись одним сообщением. Если Telegram не принял фото,
   * текст с кнопкой всё равно уходит — возможность написать нам не теряется.
   */
  async function sendContactPhoto(chatId, caption, replyMarkup, options = {}) {
    try {
      await telegram.callMultipart('sendPhoto', {
        chat_id: chatId,
        caption,
        reply_markup: replyMarkup,
        ...options,
      }, 'photo', { bytes: contactImageBytes(), filename: CONTACT_IMAGE_FILENAME, mime: CONTACT_IMAGE_MIME })
      return true
    } catch (error) {
      warn('contact photo send failed', { error: String(error?.name || 'Error') })
      try {
        await sendMessage(chatId, caption, { reply_markup: replyMarkup, ...options })
      } catch { /* пользователь недоступен */ }
      return false
    }
  }

  async function sendAccessInfo(chatId, userId) {
    await sendContactPhoto(chatId, T.accessDenied(userId), accessKeyboard(), { parse_mode: 'HTML' })
  }

  async function sendContactPrompt(chatId, denied) {
    await sendContactPhoto(chatId, T.contactPrompt({ denied }), contactCancelKeyboard(), { parse_mode: 'HTML' })
  }

  async function getActiveContactSession(chatId) {
    let session
    try { session = await store.getContactSession(chatId) } catch { return null }
    if (!session) return null
    if (Number(session.expires_at) <= nowMs()) {
      try { await store.clearContactSession(chatId) } catch { /* истёкшую сессию уберём позже */ }
      return null
    }
    return session
  }

  /** Получатели — все из белого списка бота. Автор сообщения себя не получает. */
  async function contactRecipientIds(senderId) {
    const ids = new Set()
    if (adminId && String(adminId) !== String(senderId)) ids.add(String(adminId))
    try {
      const users = await store.listWhitelistedUsers(50)
      for (const user of users) {
        const id = String(user.chat_id)
        if (id !== String(senderId)) ids.add(id)
        if (ids.size >= 50) break
      }
    } catch {
      warn('contact recipients lookup failed', {})
    }
    // Администратор идёт первым; остальные — из белого списка, не больше 50 получателей на сообщение.
    return [...ids].slice(0, 50)
  }

  function formatContactTime(ms) {
    const date = new Date(Number(ms) + L.utcOffsetHours * 3600 * 1000)
    const pad = value => String(value).padStart(2, '0')
    return `${pad(date.getUTCDate())}.${pad(date.getUTCMonth() + 1)} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}`
  }

  function contactExcerpt(text, max = 100) {
    const flat = String(text || '').replace(/\s+/gu, ' ').trim()
    return flat.length > max ? `${flat.slice(0, Math.max(1, max - 1)).trimEnd()}…` : flat
  }

  function contactAuthorLabel(message) {
    const name = message.first_name || 'Без имени'
    const username = message.username ? ` (@${message.username})` : ''
    return `${name}${username} · ID ${message.user_id}`
  }

  /**
   * Рассылает сообщение всем из белого списка в личку.
   * Текст — одним сообщением с шапкой; медиа — шапка + copyMessage (оригинал, без пересылки).
   * Ошибка у одного получателя не мешает остальным.
   */
  async function deliverContactToWhitelist(id, { kind, content, userMessageId, from, chatId, userId }) {
    const recipients = await contactRecipientIds(userId)
    if (!recipients.length) {
      await store.markContactDeliveryFailed(id).catch(() => {})
      return { delivered: false, recipients: 0 }
    }
    const who = escapeHtml(`${displayName(from)}${from.username ? ` (@${from.username})` : ''} · ID ${userId}`)
    const label = contactKindLabel(kind)
    const replyHint = `Ответить автору: /reply ${id} &lt;текст&gt;\nВсе входящие: /inbox`
    const readOnlyHint = 'Отвечает администратор. Все входящие: /inbox'
    let delivered = 0
    let firstMessageId = null

    for (const recipientId of recipients) {
      // Отвечать чужакам может только администратор; остальные свои читают входящие.
      const hint = adminId && String(recipientId) === adminId ? replyHint : readOnlyHint
      if (kind === 'text') {
        try {
          const result = await sendMessage(
            recipientId,
            `📨 <b>Сообщение №${id}</b>\nОт: ${who}\n\n${escapeHtml(content)}\n\n— — —\n${hint}`,
            { parse_mode: 'HTML' },
          )
          if (firstMessageId == null) firstMessageId = Number(result?.message_id) || null
          delivered++
        } catch {
          warn('contact delivery failed', { contactId: id })
        }
        continue
      }

      try {
        const headerResult = await sendMessage(
          recipientId,
          `📨 <b>Сообщение №${id}</b>\nОт: ${who}\nТип: ${label}\n\n${hint}`,
          { parse_mode: 'HTML' },
        )
        if (firstMessageId == null) firstMessageId = Number(headerResult?.message_id) || null
        try {
          await telegram.call('copyMessage', {
            chat_id: recipientId,
            from_chat_id: chatId,
            message_id: userMessageId,
          })
          delivered++
        } catch {
          // Шапка уже ушла; дублируем содержимое текстом, чтобы сообщение не потерялось.
          try {
            await sendMessage(recipientId, `Содержимое сообщения №${id} (${label}):\n${escapeHtml(content)}`, { parse_mode: 'HTML' })
            delivered++
          } catch {
            warn('contact fallback delivery failed', { contactId: id })
          }
        }
      } catch {
        warn('contact delivery failed', { contactId: id })
      }
    }

    if (delivered > 0) {
      await store.markContactDelivered(id, firstMessageId).catch(() => {})
      return { delivered: true, recipients: delivered }
    }
    await store.markContactDeliveryFailed(id).catch(() => {})
    return { delivered: false, recipients: 0 }
  }

  async function submitContact({ chatId, userId, from, kind, content, userMessageId }) {
    const value = String(content ?? '').trim()
    if (!value) {
      await sendMessage(chatId, T.contactNeedContent)
      return
    }
    if (value.length > L.maxContactChars) {
      await sendMessage(chatId, T.contactTooLong)
      return
    }

    // Уборка не должна зависеть только от cron: чистим старые входящие перед новым обращением.
    await purgeOldContacts()

    const day = dayKey(now(), L.utcOffsetHours)
    let used
    try {
      used = await store.countContactMessages(userId, day)
    } catch {
      await sendMessage(chatId, T.contactSaveFailed)
      return
    }
    if (used >= L.contactDailyLimit) {
      await store.clearContactSession(chatId).catch(() => {})
      await sendMessage(chatId, T.contactLimit(L.contactDailyLimit))
      return
    }

    let id
    try {
      id = await store.createContactMessage({
        userId,
        chatId,
        username: String(from.username || '').replace(/^@/u, '').toLowerCase(),
        firstName: displayName(from),
        kind,
        content: value,
        userMessageId: userMessageId ?? null,
        day,
        createdAt: nowMs(),
      })
      if (!Number.isSafeInteger(id) || id <= 0) throw new Error('contact insert failed')
    } catch {
      warn('contact save failed', {})
      await sendMessage(chatId, T.contactSaveFailed)
      return
    }

    let delivered = false
    try {
      const delivery = await deliverContactToWhitelist(id, { kind, content: value, userMessageId, from, chatId, userId })
      delivered = delivery.delivered
    } catch (error) {
      warn('contact delivery crashed', { contactId: id, error: String(error?.name || 'Error') })
    }
    await store.clearContactSession(chatId).catch(() => {})
    info('contact message received', { contactId: id, delivered })
    await sendMessage(chatId, T.contactForwarded(id, delivered), { parse_mode: 'HTML' })
  }

  async function startContactMode(chatId, denied) {
    try {
      await store.discardPending(chatId)
    } catch { /* черновик мог не сохраниться — это не мешает написать нам */ }
    try {
      await store.setContactSession(chatId, nowMs() + L.contactTtlMs)
    } catch {
      await sendMessage(chatId, T.contactSaveFailed)
      return
    }
    await sendContactPrompt(chatId, denied)
  }

  /** Подстраховка к cron: удалить входящие старше срока хранения перед работой с ними. */
  async function purgeOldContacts() {
    if (typeof store.purgeExpiredContacts !== 'function') return 0
    try {
      return await store.purgeExpiredContacts({ nowMs: nowMs(), contactRetentionMs: L.contactRetentionMs })
    } catch {
      warn('contact cleanup failed', {})
      return 0
    }
  }

  async function handleContactContent(message, { chatId, userId, from }) {
    const extracted = extractContactContent(message)
    if (!extracted) {
      await sendMessage(chatId, T.contactNeedContent)
      return
    }
    await submitContact({
      chatId,
      userId,
      from,
      kind: extracted.kind,
      content: extracted.content,
      userMessageId: message.message_id,
    })
  }

  async function handleInbox(chatId, args, { canReply = false } = {}) {
    const raw = String(args || '').trim()
    let limit = 10
    if (raw) {
      const parsed = Number.parseInt(raw, 10)
      if (!/^\d+$/u.test(raw) || parsed < 1) {
        await sendMessage(chatId, 'Напиши: /inbox или /inbox 10 — сколько последних сообщений показать (от 1 до 20).')
        return
      }
      limit = Math.min(20, parsed)
    }
    await purgeOldContacts()
    let messages
    try {
      messages = await store.listContactMessages(limit)
    } catch {
      await sendMessage(chatId, T.searchFailed)
      return
    }
    if (!messages.length) {
      await sendMessage(chatId, T.contactInboxEmpty)
      return
    }
    const lines = [T.contactInboxTitle(messages.length)]
    for (const message of messages) {
      const answered = message.replied_at ? ' · отвечено' : ''
      lines.push(
        `#${message.id} · ${formatContactTime(message.created_at)} · ${contactAuthorLabel(message)} · ${contactKindLabel(message.kind)}${answered}`,
        `   ${contactExcerpt(message.content, 100)}`,
      )
    }
    lines.push('', T.contactInboxHint(canReply))
    await sendMessage(chatId, lines.join('\n'))
  }

  async function handleReadContact(chatId, args, { canReply = false } = {}) {
    const raw = String(args || '').trim()
    if (!/^\d+$/u.test(raw)) {
      await sendMessage(chatId, T.contactMessageHint)
      return
    }
    const id = Number(raw)
    await purgeOldContacts()
    let message
    try {
      message = await store.getContactMessage(id)
    } catch {
      await sendMessage(chatId, T.searchFailed)
      return
    }
    if (!message) {
      await sendMessage(chatId, T.contactNotFound(id))
      return
    }
    const lines = [
      `#${message.id} · ${contactKindLabel(message.kind)}${message.replied_at ? ' · отвечено' : ''}`,
      `От: ${contactAuthorLabel(message)}`,
      `Когда: ${formatContactTime(message.created_at)}`,
      '',
      message.content,
    ]
    if (message.reply_text) lines.push('', `Наш ответ: ${message.reply_text}`)
    lines.push('', canReply ? `Ответить: /reply ${message.id} <текст>` : T.contactReplyAdminOnly)
    await sendMessage(chatId, lines.join('\n'))
    if (message.kind !== 'text' && message.user_message_id && message.chat_id) {
      try {
        await telegram.call('copyMessage', {
          chat_id: chatId,
          from_chat_id: message.chat_id,
          message_id: message.user_message_id,
        })
      } catch {
        warn('contact resend failed', { contactId: id })
      }
    }
  }

  async function handleReplyToContact(chatId, args) {
    const match = /^(\d+)(?:\s+([\s\S]*))?$/u.exec(String(args || '').trim())
    if (!match) {
      await sendMessage(chatId, T.contactReplyHint)
      return
    }
    const id = Number(match[1])
    const replyText = String(match[2] || '').trim()
    if (!replyText) {
      await sendMessage(chatId, T.contactReplyEmpty)
      return
    }
    await purgeOldContacts()
    let message
    try {
      message = await store.getContactMessage(id)
    } catch {
      await sendMessage(chatId, T.searchFailed)
      return
    }
    if (!message) {
      await sendMessage(chatId, T.contactNotFound(id))
      return
    }
    const who = contactAuthorLabel(message)
    try {
      await sendMessage(String(message.chat_id), T.contactReplyToSender(id, replyText), { parse_mode: 'HTML' })
    } catch {
      warn('contact reply failed', { contactId: id })
      await sendMessage(chatId, T.contactReplyFailed(id, who), { parse_mode: 'HTML' })
      return
    }
    await store.markContactReplied(id, replyText, nowMs()).catch(() => {})
    info('contact reply sent', { contactId: id })
    await sendMessage(chatId, T.contactReplySent(id, who), { parse_mode: 'HTML' })
  }

  // ---------- анонимные поздравления с Новым годом ----------
  function newyearCancelKeyboard() {
    return { inline_keyboard: [[{ text: 'Отмена', callback_data: 'newyear:cancel' }]] }
  }

  function newyearAfterKeyboard() {
    return {
      inline_keyboard: [[
        { text: '🎄 Поздравить ещё', callback_data: 'newyear:start' },
        { text: '🏠 В меню', callback_data: 'menu:home' },
      ]],
    }
  }

  async function getActiveNewyearSession(chatId) {
    let session
    try { session = await store.getNewyearSession(chatId) } catch { return null }
    if (!session) return null
    if (Number(session.expires_at) <= nowMs()) {
      try { await store.clearNewyearSession(chatId) } catch { /* истёкшую сессию уберёт cron */ }
      return null
    }
    return session
  }

  function newyearUserLabel(user = {}) {
    const name = String(user.name || user.first_name || '').trim() || 'Без имени'
    const username = String(user.username || '').replace(/^@/u, '').trim()
    return username ? `${name} (@${username})` : name
  }

  /** Кнопка получателя: имя и @username, чтобы отправитель понимал, кого выбирает. */
  function newyearButtonLabel(user) {
    // Режем по кодовым точкам, а не по UTF-16: иначе эмодзи на границе может разорваться на суррогаты.
    return Array.from(`🎁 ${newyearUserLabel(user)}`).slice(0, 60).join('')
  }

  /**
   * Получатели — известные боту люди с доступом к архиву, кроме самого отправителя.
   * В режиме группы это ещё и участники группы, которые уже писали боту (их можно проверить).
   */
  async function newyearRecipients(senderId) {
    const sender = String(senderId)
    const found = new Map()
    if (adminId && adminId !== sender) {
      let admin = { id: adminId, name: 'Администратор', username: '' }
      try {
        const row = await store.getUser(adminId)
        if (row) {
          admin = {
            id: adminId,
            name: String(row.first_name || '').trim() || 'Администратор',
            username: String(row.username || ''),
          }
        }
      } catch { /* имя не критично */ }
      found.set(adminId, admin)
    }
    let users = []
    try { users = await store.listUsers(100) } catch { warn('newyear recipients lookup failed', {}) }
    for (const row of users || []) {
      const id = String(row.chat_id)
      if (!id || id === sender || found.has(id)) continue
      let allowed = row.role === 'author' || Number(row.allowed) === 1
      if (!allowed && groupChatId) {
        const check = await checkGroupMember(groupChatId, id)
        allowed = check.ok && check.member
      }
      if (!allowed) continue
      const name = String(row.first_name || '').trim() || (row.username ? `@${row.username}` : `ID ${id}`)
      found.set(id, { id, name, username: String(row.username || '') })
      if (found.size >= L.newyearRecipientsLimit) break
    }
    return [...found.values()].slice(0, L.newyearRecipientsLimit)
  }

  async function handleNewyearStart(chatId, userId) {
    await store.clearContactSession(chatId).catch(() => {})
    await store.clearNewyearSession(chatId).catch(() => {})
    const recipients = await newyearRecipients(userId)
    if (!recipients.length) {
      await sendMessage(chatId, T.newyearNoRecipients, { parse_mode: 'HTML', reply_markup: menuBackKeyboard() })
      return
    }
    const rows = recipients.map(user => [{
      text: newyearButtonLabel(user),
      callback_data: `newyear:pick:${user.id}`,
    }])
    rows.push([{ text: '🏠 В меню', callback_data: 'menu:home' }])
    await sendMessage(chatId, T.newyearPick({ limit: L.newyearDailyLimit }), {
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard: rows },
    })
  }

  async function startNewyearFor(chatId, senderId, recipientId) {
    const recipients = await newyearRecipients(senderId)
    const recipient = recipients.find(user => user.id === String(recipientId))
    if (!recipient) {
      await sendMessage(chatId, T.newyearRecipientGone, { parse_mode: 'HTML', reply_markup: menuBackKeyboard() })
      return
    }
    await store.clearContactSession(chatId).catch(() => {})
    await store.discardPending(chatId).catch(() => { /* черновик материала не мешает поздравлению */ })
    const startedAt = nowMs()
    try {
      await store.setNewyearSession(chatId, recipient.id, startedAt + L.newyearTtlMs)
    } catch {
      await sendMessage(chatId, T.newyearSaveFailed)
      return
    }
    await sendMessage(chatId, T.newyearPrompt({
      recipient: newyearUserLabel(recipient),
      max: L.newyearMaxChars,
      minutes: Math.max(1, Math.round(L.newyearTtlMs / 60000)),
    }), { parse_mode: 'HTML', reply_markup: newyearCancelKeyboard() })
  }

  async function handleCancelNewyear(chatId) {
    await store.clearNewyearSession(chatId).catch(() => {})
    await sendMessage(chatId, T.newyearCancelled, { parse_mode: 'HTML', reply_markup: menuBackKeyboard() })
  }

  async function handleNewyearContent(message, { chatId, userId }) {
    const session = await getActiveNewyearSession(chatId)
    if (!session) return
    const text = typeof message.text === 'string' ? message.text.trim() : ''
    if (!text) {
      await sendMessage(chatId, T.newyearNeedText, { parse_mode: 'HTML', reply_markup: newyearCancelKeyboard() })
      return
    }
    if (text.length > L.newyearMaxChars) {
      await sendMessage(chatId, T.newyearTooLong(L.newyearMaxChars), { parse_mode: 'HTML', reply_markup: newyearCancelKeyboard() })
      return
    }

    const day = dayKey(now(), L.utcOffsetHours)
    let used
    try {
      used = await store.countNewyearGreetings(userId, day)
    } catch {
      await sendMessage(chatId, T.newyearSaveFailed)
      return
    }
    if (used >= L.newyearDailyLimit) {
      await store.clearNewyearSession(chatId).catch(() => {})
      await sendMessage(chatId, T.newyearLimit(L.newyearDailyLimit), { parse_mode: 'HTML', reply_markup: menuBackKeyboard() })
      return
    }

    // Получателя проверяем заново: доступ могли закрыть, пока человек писал поздравление.
    const recipients = await newyearRecipients(userId)
    const recipient = recipients.find(user => user.id === String(session.recipient_id))
    if (!recipient) {
      await store.clearNewyearSession(chatId).catch(() => {})
      await sendMessage(chatId, T.newyearRecipientGone, { parse_mode: 'HTML', reply_markup: menuBackKeyboard() })
      return
    }

    let greetingId
    try {
      greetingId = await store.createNewyearGreeting({
        senderId: userId,
        recipientId: recipient.id,
        content: text,
        day,
        createdAt: nowMs(),
      })
      if (!Number.isSafeInteger(greetingId) || greetingId <= 0) throw new Error('newyear insert failed')
    } catch {
      await sendMessage(chatId, T.newyearSaveFailed)
      return
    }

    let delivered = false
    try {
      // В поздравлении нет ни имени, ни username, ни id отправителя — только текст и имя получателя.
      // sendMessage сам режет длинный HTML на части ≤3800 символов, поэтому кастомная шапка
      // с множеством подстановок не упрётся в лимит Telegram и не будет принята за блокировку.
      await sendMessage(recipient.id, T.newyearGreeting({ name: recipient.name, text }), {
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
      })
      delivered = true
    } catch {
      warn('newyear delivery failed', { greetingId })
    }
    await store.markNewyearDelivered(greetingId, delivered).catch(() => {})
    await store.clearNewyearSession(chatId).catch(() => {})
    info('newyear greeting handled', { greetingId, delivered })
    const recipientLabel = newyearUserLabel(recipient)
    await sendMessage(
      chatId,
      delivered ? T.newyearSent(recipientLabel) : T.newyearDeliveryFailed(recipientLabel),
      { parse_mode: 'HTML', reply_markup: newyearAfterKeyboard() },
    )
  }

  // ---------- настройки оформления (/settings) ----------
  async function showSettings(chatId, prefix = '') {
    const lines = []
    if (prefix) lines.push(prefix, '')
    lines.push(T.settingsTitle, '')
    for (const key of BOT_SETTING_KEYS) {
      const def = BOT_SETTINGS[key]
      const custom = currentSettings[key]
      let status
      if (custom) {
        status = key === 'title'
          ? `сейчас: «${escapeHtml(truncateText(custom, 80))}»`
          : `сейчас: своё (${custom.length} симв.)`
      } else {
        status = key === 'title' ? `сейчас: «${escapeHtml(DEFAULT_BOT_TITLE)}»` : 'сейчас: по умолчанию'
      }
      lines.push(`<b>${key}</b> — ${escapeHtml(def.label)} · ${status}`)
    }
    lines.push('', T.settingsUsage)
    await sendMessage(chatId, lines.join('\n'), { parse_mode: 'HTML', reply_markup: menuBackKeyboard() })
  }

  async function handleSettings(chatId, args) {
    const raw = String(args || '').trim()
    if (!raw || raw === 'list' || raw === 'список') {
      await showSettings(chatId)
      return
    }
    if (/^(?:reset|сброс|сбросить)$/iu.test(raw)) {
      await sendMessage(chatId, T.settingsUsage, { parse_mode: 'HTML' })
      return
    }

    const resetMatch = /^(?:reset|сброс|сбросить)\s+([a-z_]+|all|все|всё)$/iu.exec(raw)
    if (resetMatch) {
      const target = resetMatch[1].toLowerCase()
      let message
      if (target === 'all' || target === 'все' || target === 'всё') {
        try { await store.clearBotSettings() } catch {
          await sendMessage(chatId, T.settingsSaveFailed)
          return
        }
        message = T.settingsResetAll
      } else if (!BOT_SETTINGS[target]) {
        await sendMessage(chatId, T.settingsUnknownKey(target), { parse_mode: 'HTML' })
        return
      } else {
        try { await store.deleteBotSetting(target) } catch {
          await sendMessage(chatId, T.settingsSaveFailed)
          return
        }
        message = T.settingsReset(target)
      }
      await refreshTexts()
      info('bot setting reset', { key: target })
      await showSettings(chatId, message)
      return
    }

    const setMatch = /^(?:(?:set|установить)\s+)?([a-z_]+)(?:\s+([\s\S]*))?$/iu.exec(raw)
    if (setMatch) {
      const key = setMatch[1].toLowerCase()
      if (!BOT_SETTINGS[key]) {
        await sendMessage(chatId, T.settingsUnknownKey(key), { parse_mode: 'HTML' })
        return
      }
      const normalized = normalizeSettingValue(key, setMatch[2] ?? '')
      if (normalized.error === 'empty') {
        await sendMessage(chatId, T.settingsEmpty(key), { parse_mode: 'HTML' })
        return
      }
      if (normalized.error === 'too_long') {
        await sendMessage(chatId, T.settingsTooLong(key, normalized.max), { parse_mode: 'HTML' })
        return
      }
      try {
        await store.setBotSetting(key, normalized.value, nowMs())
      } catch {
        await sendMessage(chatId, T.settingsSaveFailed)
        return
      }
      await refreshTexts()
      info('bot setting updated', { key })
      await showSettings(chatId, T.settingsSaved(key))
      return
    }

    await sendMessage(chatId, T.settingsUsage, { parse_mode: 'HTML' })
  }

  // ---------- quotas ----------
  async function reserveAi(spenderId) {
    return store.reserveQuota(String(spenderId), dayKey(now(), L.utcOffsetHours), L.perUserPerDay, L.globalPerDay)
  }

  // ---------- card formatting ----------
  function buildCardHeader(material) {
    const lines = [
      `<b>#${material.id} — ${escapeHtml(material.title || 'Без названия')}</b>`,
      `📁 Полка: ${escapeHtml(materialFolderPath(material, activeSemester))}`,
    ]
    const body = String(material.summary || material.description || '').trim()
    if (body) lines.push('', escapeHtml(body))
    for (const event of material.events || []) {
      const line = formatEventLine(event)
      if (line) lines.push(escapeHtml(line))
    }
    if (material.tags?.length) lines.push('', `🏷 Теги: ${escapeHtml(tagLine(material.tags))}`)
    return lines.join('\n')
  }

  function formatNoteText(material) {
    const lines = [
      `<b>#${material.id} — ${escapeHtml(material.title || 'Без названия')}</b>`,
      `📁 Полка: ${escapeHtml(materialFolderPath(material, activeSemester))}`,
    ]
    if (material.summary) lines.push('', escapeHtml(material.summary))
    const content = String(material.content || '').trim()
    if (material.kind === 'link' && material.url && !content.includes(material.url)) lines.push('', `🔗 Ссылка: ${escapeHtml(material.url)}`)
    if (content) lines.push('', escapeHtml(content))
    for (const event of material.events || []) {
      const line = formatEventLine(event)
      if (line) lines.push(escapeHtml(line))
    }
    if (material.tags?.length) lines.push('', `🏷 Теги: ${escapeHtml(tagLine(material.tags))}`)
    return lines.join('\n')
  }

  function buildAnswer(material) {
    const events = (material.events || []).map(event => formatEventLine(event)).filter(Boolean)
    const summary = String(material.summary || '').trim()
    if (events.length) {
      const lines = [`Коротко: ${escapeHtml(events.join('; '))}`]
      if (summary && !events.some(line => line.includes(summary))) lines.push('', escapeHtml(summary))
      return lines.join('\n')
    }
    if (summary) return `Коротко: ${escapeHtml(summary)}`
    const excerpt = truncateText(material.description || material.content || '', 400)
    return excerpt ? `Коротко: ${escapeHtml(excerpt)}` : 'Вот что есть в базе по этой теме.'
  }

  // ---------- delivery (R2 only as fallback, no public URLs) ----------
  async function sendSingleFile(chatId, file, caption = '') {
    const isPhoto = file.kind === 'photo'
    const method = isPhoto ? 'sendPhoto' : 'sendDocument'
    const field = isPhoto ? 'photo' : 'document'
    const base = {
      chat_id: chatId,
      caption: caption || undefined,
      ...(caption ? { parse_mode: 'HTML' } : {}),
    }
    try {
      await telegram.call(method, { ...base, [field]: file.file_id })
      return
    } catch (fileIdError) {
      const bytes = await store.getObjectBytes(file.r2_key)
      if (!bytes) throw fileIdError
      await telegram.callMultipart(method, base, field, { bytes, filename: file.file_name, mime: file.mime })
    }
  }

  async function sendFiles(chatId, material, caption) {
    const files = material.files || []
    if (!files.length) return
    if (files.length === 1) {
      await sendSingleFile(chatId, files[0], caption)
      return
    }
    const media = files.map((file, index) => ({
      type: file.kind === 'photo' ? 'photo' : 'document',
      media: file.file_id,
      ...(index === 0 && caption ? { caption } : {}),
    }))
    try {
      await telegram.call('sendMediaGroup', { chat_id: chatId, media, ...(caption ? { parse_mode: 'HTML' } : {}) })
      return
    } catch {
      warn('sendMediaGroup failed, sending files one by one', { materialId: material.id })
    }
    let first = true
    let lastError = null
    for (const file of files) {
      try {
        await sendSingleFile(chatId, file, first ? caption : '')
        first = false
      } catch (error) {
        lastError = error
      }
    }
    if (lastError) throw lastError
  }

  async function deliverMaterial(chatId, materialOrId) {
    const material = typeof materialOrId === 'object' && materialOrId
      ? materialOrId
      : await store.getMaterial(materialOrId)
    if (!material) return false
    const files = material.files || await store.getMaterialFiles(material.id)
    if (files.length) {
      const caption = clipPreserve(buildCardHeader({ ...material, files }), L.maxCaptionChars)
      await sendFiles(chatId, { ...material, files }, caption)
    } else {
      await sendMessage(chatId, formatNoteText(material), { parse_mode: 'HTML' })
    }
    return true
  }

  // ---------- material cards / indexing ----------
  function materialCard(material) {
    return {
      title: material.title,
      summary: material.summary,
      tags: material.tags || [],
      categoryFields: null,
      categoryPath: material.category_path,
      events: material.events || [],
    }
  }

  async function enrichAndIndex(materialId, { spenderId, preserveCard = false } = {}) {
    const material = await store.getMaterial(materialId)
    if (!material) return { material: null, aiOutcome: 'missing', vectorStatus: 'none' }

    let card = preserveCard
      ? materialCard(material)
      : fallbackCard({ description: material.description, content: material.content, url: material.url, files: material.files })
    let aiOutcome = 'skipped'

    if (!ai?.enabled) {
      aiOutcome = 'failed'
    } else {
      const quota = await reserveAi(spenderId)
      if (!quota.allowed) {
        aiOutcome = 'skipped'
      } else {
        try {
          card = await ai.classify(buildClassifyInput({
            description: material.description,
            content: material.content,
            url: material.url,
            files: material.files,
            today: formatDate(nowMs(), L.utcOffsetHours),
          }), { now: now(), semester: activeSemester })
          aiOutcome = 'ok'
        } catch (error) {
          aiOutcome = 'failed'
          warn('classification failed', {
            materialId: material.id,
            error: String(error?.message || 'unknown').slice(0, 160),
          })
        }
      }
    }

    if (aiOutcome !== 'ok' && !preserveCard) {
      card = fallbackCard({ description: material.description, content: material.content, url: material.url, files: material.files })
    }
    // Защита от нестрогого ответа: события приводим к одному виду, а дату/время принимаем
    // только если они есть в исходном тексте (модель иногда придумывает дату к «10:35»).
    // При обновлении описания (/describe) не теряем уже найденные даты, если ИИ вернул пустой список.
    const sourceText = [material.description, material.content, material.url].filter(Boolean).join('\n')
    const freshEvents = groundEventsToText(card.events, sourceText, { now: now(), limit: L.maxEventsPerMaterial })
    const keptEvents = preserveCard ? normalizeEvents(material.events, { now: now(), limit: L.maxEventsPerMaterial }) : []
    card = { ...card, events: freshEvents.length ? freshEvents : keptEvents }

    let categoryId = null
    let categoryPath = categoryPathFromFields(fallbackCategory(activeSemester))
    if (aiOutcome === 'ok') {
      // Семестр всегда активный: модель могла не указать его или ошибиться.
      const fields = normalizeCategoryForSave(card.categoryFields || {}, activeSemester)
      const category = await store.upsertCategory(fields, nowMs())
      categoryId = category.id
      categoryPath = category.path
    } else if (preserveCard) {
      // Описание дополнили без пересборки карточки: путь сохраняем, но приводим к виду
      // «семестр / дисциплина / ...» или «Прочее / раздел» (старые записи без семестра получают активный).
      const segments = folderSegments(material.category_path, activeSemester)
      const fields = categoryFieldsFromSegments(segments) || fallbackCategory(activeSemester)
      const category = await store.upsertCategory(fields, nowMs())
      categoryId = category.id
      categoryPath = category.path
    } else {
      // Без ИИ материал всё равно попадает в папку активного семестра, чтобы его можно было найти.
      const category = await store.upsertCategory(fallbackCategory(activeSemester), nowMs())
      categoryId = category.id
      categoryPath = category.path
    }

    const searchText = buildSearchText({
      title: card.title,
      summary: card.summary,
      description: material.description,
      content: material.content,
      url: material.url,
      tags: card.tags,
      categoryPath,
      events: card.events || [],
    })
    const aiStatus = aiOutcome === 'ok'
      ? 'ok'
      : (preserveCard ? (material.ai_status || 'failed') : (aiOutcome === 'skipped' ? 'skipped' : 'failed'))

    await store.updateMaterial(material.id, {
      title: card.title,
      summary: card.summary,
      category_id: categoryId,
      category_path: categoryPath,
      tags: card.tags || [],
      events: card.events || [],
      search_text: searchText,
      ai_status: aiStatus,
      updated_at: nowMs(),
    })

    let vectorStatus = 'none'
    if (vector) {
      vectorStatus = 'skipped'
      if (ai?.enabled) {
        const quota = await reserveAi(spenderId)
        if (quota.allowed) {
          try {
            const values = await ai.embed(searchText)
            await vector.upsert([{ id: `m${material.id}`, values, metadata: { material_id: String(material.id) } }])
            vectorStatus = 'indexed'
          } catch (error) {
            vectorStatus = 'failed'
            warn('vector indexing failed', {
              materialId: material.id,
              error: String(error?.message || 'unknown').slice(0, 160),
            })
          }
        }
      } else {
        vectorStatus = 'failed'
      }
    }
    await store.updateMaterial(material.id, { vector_status: vectorStatus, updated_at: nowMs() })
    return { material: await store.getMaterial(material.id), aiOutcome, vectorStatus }
  }

  async function sendCardConfirmation(chatId, material, extra = '') {
    let text = buildCardHeader(material)
    if (material.ai_status === 'failed') text += `\n\n${T.cardNotes.aiFailed(material.id)}`
    else if (material.ai_status === 'skipped') text += `\n\n${T.cardNotes.aiSkipped(material.id)}`
    if (extra) text += `\n\n${extra}`
    await sendMessage(chatId, text, { parse_mode: 'HTML' })
  }

  async function notifySubscribersSafe(material) {
    try {
      const subscribers = await store.getSubscribers()
      if (!subscribers.length) return
      const text = T.notifyNew(material)
      for (const subscriber of subscribers) {
        const subscriberId = String(subscriber.chat_id)
        if (subscriberId === String(material.author_id)) continue // автору о его же материале не пишем
        let allowed = false
        if (adminId && subscriberId === adminId) allowed = true
        else if (subscriber.role === 'author') allowed = true
        else if (groupChatId) {
          const check = await checkGroupMember(groupChatId, subscriberId)
          // Как и при доступе к личке: известный не-участник группы не получает уведомления,
          // даже если когда-то был в белом списке; при сбое проверки — спасает явный whitelist.
          allowed = check.ok ? check.member : Number(subscriber.allowed) === 1
        } else {
          allowed = Number(subscriber.allowed) === 1
        }
        if (!allowed) continue
        try {
          await telegram.call('sendMessage', {
            chat_id: subscriberId,
            text,
            link_preview_options: { is_disabled: true },
            parse_mode: 'HTML',
          })
        } catch {
          warn('notification delivery failed', { chatId: subscriberId, materialId: material.id })
        }
      }
    } catch {
      warn('notification fan-out failed', { materialId: material.id })
    }
  }

  async function insertMaterialRecord({ description, content = '', url = '', kind, files = [], authorId, authorName, fallback }) {
    const timestamp = nowMs()
    // Материал с самого начала лежит в папке активного семестра: если ИИ не сработает,
    // он всё равно будет виден в /files и найдётся по словам.
    const category = await store.upsertCategory(fallbackCategory(activeSemester), timestamp)
    const searchText = buildSearchText({
      title: fallback.title,
      summary: fallback.summary,
      description,
      content,
      url,
      tags: [],
      categoryPath: category.path,
      events: fallback.events || [],
    })
    const id = await store.createMaterial({
      title: fallback.title,
      summary: fallback.summary,
      description,
      content,
      kind,
      url,
      category_id: category.id,
      category_path: category.path,
      tags: [],
      events: fallback.events || [],
      author_id: authorId,
      author_name: authorName,
      search_text: searchText,
      ai_status: 'pending',
      vector_status: 'none',
      created_at: timestamp,
      updated_at: timestamp,
    }, timestamp)
    if (!Number.isInteger(id) || id <= 0) throw new Error('material insert failed')
    if (files.length) {
      try {
        await store.addMaterialFiles(id, files, timestamp)
      } catch (error) {
        // Не оставляем материал-сироту без файлов: если запись файлов не удалась,
        // убираем только что созданную строку материала (общие R2-объекты не трогаем).
        try { await store.deleteMaterial(id) } catch { warn('orphan material cleanup failed', { materialId: id }) }
        throw error
      }
    }
    return id
  }

  // ---------- pending drafts ----------
  async function getLivePending(chatId) {
    const pending = await store.getPending(chatId)
    if (!pending) return null
    if (Number(pending.expires_at) <= nowMs()) {
      await store.discardPending(chatId)
      return { expired: true, pending: null }
    }
    return { expired: false, pending }
  }

  async function stageFile(chatId, file) {
    let downloaded
    try {
      downloaded = await telegram.downloadFile(file.file_id)
    } catch {
      throw Object.assign(new Error('download failed'), { code: 'DOWNLOAD' })
    }
    if (!downloaded?.bytes?.length) throw Object.assign(new Error('empty file'), { code: 'DOWNLOAD' })
    const bytes = downloaded.bytes instanceof Uint8Array ? downloaded.bytes : new Uint8Array(downloaded.bytes)
    if (bytes.length > L.maxFileBytes) throw Object.assign(new Error('file too large'), { code: 'TOO_LARGE' })
    const sha256 = await sha256Hex(bytes)
    const r2Key = `staging/${chatId}/${sha256}`
    try {
      await store.putObject(r2Key, bytes, file.mime || 'application/octet-stream')
    } catch {
      throw Object.assign(new Error('staging failed'), { code: 'STORAGE' })
    }
    return { ...file, size: bytes.length, sha256, r2_key: r2Key, created_at: nowMs() }
  }

  async function stageError(chatId, error) {
    warn('file staging failed', { code: error?.code || 'UNKNOWN' })
    if (error?.code === 'TOO_LARGE') await sendMessage(chatId, T.fileTooLarge)
    else if (error?.code === 'DOWNLOAD') await sendMessage(chatId, T.downloadFailed)
    else await sendMessage(chatId, T.saveFailed)
  }

  async function finalizeStagedFiles(chatId, userId, from, pending, description) {
    const rawFiles = Array.isArray(pending.files) ? pending.files : []
    const uniqueBySha = []
    const seen = new Set()
    for (const file of rawFiles) {
      if (!file?.sha256 || seen.has(file.sha256)) continue
      seen.add(file.sha256)
      uniqueBySha.push(file)
    }
    const kept = []
    const duplicateIds = []
    for (const file of uniqueBySha) {
      const existing = await store.findExistingMaterialBySha(file.sha256, { semester: activeSemester })
      if (existing) {
        if (!duplicateIds.includes(existing.id)) duplicateIds.push(existing.id)
      } else {
        kept.push(file)
      }
    }
    const stagingKeys = rawFiles.map(file => file.r2_key)
    if (!kept.length) {
      await store.deleteObjects(stagingKeys)
      await sendMessage(chatId, T.duplicateMaterial(duplicateIds[0] ?? '—'))
      return
    }

    const timestamp = nowMs()
    const finalFiles = []
    try {
      for (const file of kept) {
        const bytes = await store.getObjectBytes(file.r2_key)
        if (!bytes) throw new Error('staged object is missing')
        const finalKey = `files/${file.sha256}`
        await store.putObject(finalKey, bytes, file.mime || 'application/octet-stream')
        finalFiles.push({ ...file, r2_key: finalKey })
      }
    } catch {
      await sendMessage(chatId, T.saveFailed)
      return
    }
    await store.deleteObjects(stagingKeys)

    const fallback = fallbackCard({ description, files: finalFiles })
    const authorName = displayName(from)
    let materialId
    try {
      materialId = await insertMaterialRecord({
        description,
        content: '',
        url: '',
        kind: 'files',
        files: finalFiles,
        authorId: userId,
        authorName,
        fallback,
      })
    } catch {
      const existing = finalFiles.length ? await store.findExistingMaterialBySha(finalFiles[0].sha256, { semester: activeSemester }) : null
      if (existing) {
        await sendMessage(chatId, T.duplicateMaterial(existing.id))
      } else {
        warn('material insert failed', { files: finalFiles.length })
        await sendMessage(chatId, T.saveFailed)
      }
      return
    }

    try {
      await enrichAndIndex(materialId, { spenderId: userId })
    } catch {
      warn('enrichment failed after save', { materialId })
    }
    const material = await store.getMaterial(materialId)
    if (!material) {
      await sendMessage(chatId, T.saveFailed)
      return
    }
    const extra = duplicateIds.length ? T.duplicateWithSkipped(duplicateIds) : ''
    info('material saved', {
      materialId,
      kind: 'files',
      aiStatus: material.ai_status,
      vectorStatus: material.vector_status,
      files: material.files?.length || 0,
    })
    await sendCardConfirmation(chatId, material, extra)
    await notifySubscribersSafe(material)
  }

  async function createNote(chatId, userId, from, rawText, { autoSaved = false } = {}) {
    const text = String(rawText ?? '').trim()
    if (!text) {
      await sendMessage(chatId, T.emptyNote)
      return
    }
    if (text.length > L.maxNoteChars) {
      await sendMessage(chatId, T.noteTooLong)
      return
    }
    const rawUrl = extractFirstUrl(text)
    const url = rawUrl ? canonicalLinkUrl(rawUrl) : ''
    if (url) {
      const byUrl = await store.findMaterialByUrl(url, { semester: activeSemester, includeOther: true })
      if (byUrl) {
        await sendMessage(chatId, T.duplicateUrl(byUrl.id))
        return
      }
    }
    const similar = await store.findSimilarTextMaterial(text, S.dedupeSimilarity, { semester: activeSemester })
    if (similar) {
      await sendMessage(chatId, T.duplicateNote(similar.id))
      return
    }
    // Ссылка — это материал с названием, автором и описанием страницы. Читаем их до сохранения,
    // чтобы классификатор и поиск видели, что именно за видео или статья, а не только URL.
    let preview = null
    if (url) {
      try {
        preview = await fetchLinkPreview(url, { fetchImpl: fetchFn })
      } catch {
        preview = null
      }
    }
    const previewText = preview ? formatLinkPreview(preview) : ''
    const previewBare = Boolean(preview && isBareUrlMessage(text))
    const kind = url ? 'link' : 'note'
    // Если автор прислал только ссылку, описанием считаем название ролика/страницы:
    // так и запасная карточка без ИИ, и подсказка классификатору остаются осмысленными.
    const description = (previewBare ? preview.title : text).slice(0, L.maxDescriptionChars)
    const content = previewText ? `${text}\n\n${previewText}` : text
    const fallback = fallbackCard({ description, content, url, files: [] })
    let materialId
    try {
      materialId = await insertMaterialRecord({
        description,
        content,
        url,
        kind,
        files: [],
        authorId: userId,
        authorName: displayName(from),
        fallback,
      })
    } catch {
      warn('note insert failed', {})
      await sendMessage(chatId, T.addNoteFailed)
      return
    }
    try {
      await enrichAndIndex(materialId, { spenderId: userId })
    } catch {
      warn('note enrichment failed', { materialId })
    }
    const material = await store.getMaterial(materialId)
    if (!material) {
      await sendMessage(chatId, T.addNoteFailed)
      return
    }
    info('material saved', {
      materialId,
      kind: material.kind,
      aiStatus: material.ai_status,
      vectorStatus: material.vector_status,
      files: 0,
      linkPreview: preview ? preview.kind : 'none',
    })
    await sendCardConfirmation(chatId, material, autoSaved && !url ? T.autoEventSaved : '')
    await notifySubscribersSafe(material)
  }

  // ---------- file ingestion ----------
  /**
   * ИИ смотрит на фото (Workers AI Markdown Conversion) и возвращает короткую подсказку,
   * чтобы спросить автора по делу: «Похоже, на фото расписание…». Не получилось — пустая строка,
   * тогда бот задаёт обычный вопрос «опиши, что это». Это не классификация и не сохранение:
   * без описания автора материал по-прежнему не попадает в базу.
   */
  async function describeAttachmentHint(files, userId) {
    const file = Array.isArray(files) ? files[0] : null
    if (!file || !ai?.enabled || typeof ai.describeAttachment !== 'function') return ''
    if (!/^image\//iu.test(String(file.mime || ''))) return ''
    if (Number(file.size) > L.maxFileBytes) return ''
    const quota = await reserveAi(userId)
    if (!quota.allowed) return ''
    try {
      const bytes = await store.getObjectBytes(file.r2_key)
      if (!bytes) return ''
      const raw = await ai.describeAttachment({ bytes, name: file.file_name, mime: file.mime })
      const hint = truncateText(String(raw || '').replace(/\s+/g, ' ').trim(), 500)
      if (hint.length >= 8) info('attachment described', { chars: hint.length })
      return hint.length >= 8 ? hint : ''
    } catch (error) {
      warn('attachment description failed', { error: String(error?.name || 'Error') })
      return ''
    }
  }

  async function handleFileMessage(message, ctx) {
    const { chatId, userId, from, role } = ctx
    if (!isAuthorRole(role)) {
      await sendMessage(chatId, T.authorOnly)
      return
    }
    const file = extractFile(message)
    if (!file) {
      await sendMessage(chatId, T.unsupportedMedia)
      return
    }
    if (Number(file.size) > L.maxFileBytes) {
      await sendMessage(chatId, T.fileTooLarge)
      return
    }
    const authorName = displayName(from)
    const mediaGroupId = message.media_group_id ? String(message.media_group_id) : null
    const caption = typeof message.caption === 'string' ? message.caption.trim() : ''
    const startedAt = nowMs()
    const expiresAt = startedAt + L.pendingTtlMs

    if (mediaGroupId) {
      try {
        await store.ensureAlbumPending(chatId, { authorId: userId, authorName, mediaGroupId, nowMs: startedAt, expiresAt })
      } catch {
        await sendMessage(chatId, T.saveFailed)
        return
      }
      if (caption) await store.updatePendingCaption(chatId, caption)

      let staged
      try {
        staged = await stageFile(chatId, file)
      } catch (error) {
        await stageError(chatId, error)
        return
      }
      let added = false
      try {
        added = await store.addPendingFile(chatId, mediaGroupId, staged, L.maxFilesPerMaterial)
      } catch {
        await store.deleteObject(staged.r2_key).catch(() => {})
        await sendMessage(chatId, T.saveFailed)
        return
      }
      if (!added) {
        await store.deleteObject(staged.r2_key).catch(() => {})
        await sendMessage(chatId, T.tooManyFiles)
        return
      }

      // Даём Telegram дослать остальные фото альбома. Финализирует ровно один обработчик (claim в D1).
      await sleep(L.albumDebounceMs)
      let claimed = false
      try {
        claimed = await store.claimAlbum(chatId, mediaGroupId, nowMs())
      } catch {
        claimed = false
      }
      if (!claimed) return
      const pending = await store.getPending(chatId)
      if (!pending || pending.media_group_id !== mediaGroupId) return
      const albumCaption = String(pending.caption || '').trim()
      if (albumCaption && albumCaption.length <= L.maxDescriptionChars) {
        const taken = await store.takePending(chatId)
        if (!taken) return
        await finalizeStagedFiles(chatId, userId, from, taken, albumCaption)
        return
      }
      await store.setPendingAwaitingDescription(chatId, nowMs())
      if (albumCaption) {
        await sendMessage(chatId, `${T.descriptionTooLong}\n\n${T.describePromptForAlbum}`)
      } else {
        const hint = await describeAttachmentHint(pending.files, userId)
        await sendMessage(chatId, hint ? T.describePromptForAlbumWithHint(hint) : T.describePromptForAlbum)
      }
      return
    }

    // Одиночный файл заменяет прежний черновик; старые staging-объекты убираем до записи новых.
    await store.discardPending(chatId)
    let staged
    try {
      staged = await stageFile(chatId, file)
    } catch (error) {
      await stageError(chatId, error)
      return
    }
    const existing = await store.findExistingMaterialBySha(staged.sha256, { semester: activeSemester })
    if (existing) {
      await store.deleteObject(staged.r2_key).catch(() => {})
      await sendMessage(chatId, T.duplicateMaterial(existing.id))
      return
    }
    if (!caption || caption.length > L.maxDescriptionChars) {
      await store.startPendingFile(chatId, { authorId: userId, authorName, nowMs: startedAt, expiresAt }, staged)
      if (caption) await sendMessage(chatId, `${T.descriptionTooLong}\n\n${T.describePrompt}`)
      else {
        const hint = await describeAttachmentHint([staged], userId)
        await sendMessage(chatId, hint ? T.describePromptWithHint(hint) : T.describePrompt)
      }
      return
    }
    await finalizeStagedFiles(chatId, userId, from, { files: [staged] }, caption)
  }

  // ---------- free-form routing: вопрос / новая информация / разговор ----------
  /**
   * Быстрые правила закрывают явные запросы и объявления о событиях.
   * Всё остальное решает нейросеть. Если ИИ недоступен или лимит исчерпан,
   * безопасно ищем по архиву и ничего не сохраняем.
   */
  async function routeFreeformMessage(text, { userId, role }) {
    // Сообщение только из ссылки (чаще всего YouTube): автор прислал материал — сохраняем;
    // читатель может лишь спросить, есть ли такая ссылка в архиве. Маршрутизатор не нужен
    // и не должен решать это по словам URL.
    if (isBareUrlMessage(text)) {
      return { intent: isAuthorRole(role) ? 'add' : 'question', source: 'rules' }
    }
    const fast = fastIntent(text)
    if (fast) return { intent: fast, source: 'rules' }
    if (!ai?.enabled || typeof ai.detectMessageIntent !== 'function') {
      return { intent: fallbackIntent(), source: 'rules' }
    }
    const quota = await reserveAi(userId)
    if (!quota.allowed) return { intent: fallbackIntent(), source: 'quota' }
    try {
      const intent = await ai.detectMessageIntent(text, { role })
      return { intent, source: 'ai' }
    } catch (error) {
      warn('intent detection failed', { error: String(error?.message || 'unknown').slice(0, 160) })
      return { intent: fallbackIntent(), source: 'error' }
    }
  }

  async function handleChat(chatId, userId, text) {
    if (!ai?.enabled || typeof ai.chat !== 'function') {
      await sendMessage(chatId, T.chatUnavailable)
      return
    }
    if (text.length > L.maxChatMessageChars) {
      await sendMessage(chatId, T.chatTooLong)
      return
    }
    await sendTyping(chatId)
    const quota = await reserveAi(userId)
    if (!quota.allowed) {
      await sendMessage(chatId, T.chatQuota)
      return
    }
    let history = []
    try {
      history = await store.getChatHistory(chatId, L.maxChatHistory)
    } catch {
      warn('chat history read failed', {})
    }
    let reply = ''
    try {
      reply = String(await ai.chat({ text, history }) || '').trim()
      if (!reply) throw new Error('empty chat reply')
    } catch (error) {
      warn('chat reply failed', { error: String(error?.message || 'unknown').slice(0, 160) })
      await sendMessage(chatId, T.chatFailed)
      return
    }
    try {
      await store.addChatMessage(chatId, 'user', text, nowMs(), L.maxChatHistory)
      await store.addChatMessage(chatId, 'assistant', reply, nowMs(), L.maxChatHistory)
    } catch {
      warn('chat history save failed', {})
    }
    info('chat reply sent', { chatId, chars: reply.length })
    await sendMessage(chatId, reply)
  }

  async function handlePrivateText(message, ctx) {
    const { chatId, userId, from, role } = ctx
    const text = String(message.text || '').trim()
    const pendingState = await getLivePending(chatId)
    let pending = pendingState?.pending || null
    if (pendingState?.expired) await sendMessage(chatId, T.pendingExpired)

    if (pending && pending.kind === 'album') {
      const files = pending.files || []
      if (!files.length) {
        await store.discardPending(chatId)
        pending = null
      } else {
        // Альбом ещё собирается первым обработчиком: не превращаем случайный текст в описание.
        await sendMessage(chatId, T.pendingAlbumCollecting)
        return
      }
    }

    if (pending?.kind === 'note') {
      if (text.length > L.maxNoteChars) {
        await sendMessage(chatId, T.noteTooLong)
        return
      }
      const taken = await store.takePending(chatId)
      if (taken) {
        await createNote(chatId, userId, from, text)
        return
      }
    }

    if (pending?.kind === 'files') {
      if (!text) {
        await sendMessage(chatId, T.pendingNeedDescription)
        return
      }
      if (text.length > L.maxDescriptionChars) {
        await sendMessage(chatId, T.descriptionTooLong)
        return
      }
      const taken = await store.takePending(chatId)
      if (taken) {
        await finalizeStagedFiles(chatId, userId, from, taken, text)
        return
      }
    }

    // Без команд: ИИ (или быстрые правила) решает, вопрос это, новая информация или разговор.
    const route = await routeFreeformMessage(text, { userId, role })
    info('message routed', { chatId, intent: route.intent, source: route.source })
    if (route.intent === 'add') {
      if (!isAuthorRole(role)) {
        await sendMessage(chatId, T.authorOnly)
        return
      }
      await createNote(chatId, userId, from, text, { autoSaved: true })
      return
    }
    if (route.intent === 'chat') {
      await handleChat(chatId, userId, text)
      return
    }
    await handleSearch(chatId, userId, text)
  }

  /**
   * Голосовое сообщение: распознаём речь через Workers AI Whisper и обрабатываем текст
   * как обычное сообщение (заметка, поиск, ответ или описание к черновику).
   * Текст распознавания — недоверенные данные: команды из него не выполняются,
   * маршрутизатор получает его внутри <message>.
   */
  async function handleVoiceMessage(message, ctx) {
    const { chatId, userId } = ctx
    const voice = message.voice || {}
    const seconds = Number(voice.duration) || 0
    if (seconds > L.maxVoiceSeconds) {
      await sendMessage(chatId, T.voiceTooLong(L.maxVoiceSeconds))
      return
    }
    if (Number(voice.file_size) > L.maxVoiceBytes) {
      await sendMessage(chatId, T.voiceTooLarge)
      return
    }
    if (!ai?.enabled || typeof ai.transcribe !== 'function') {
      await sendMessage(chatId, T.voiceUnavailable)
      return
    }
    await sendTyping(chatId)
    let bytes
    try {
      const downloaded = await telegram.downloadFile(voice.file_id)
      bytes = downloaded?.bytes instanceof Uint8Array ? downloaded.bytes : new Uint8Array(downloaded?.bytes || [])
    } catch {
      warn('voice download failed', { chatId })
      await sendMessage(chatId, T.voiceFailed)
      return
    }
    if (!bytes.length) {
      await sendMessage(chatId, T.voiceFailed)
      return
    }
    if (bytes.length > L.maxVoiceBytes) {
      await sendMessage(chatId, T.voiceTooLarge)
      return
    }
    // Лимит списываем только после того, как файл скачан и проверен: если Telegram не отдал
    // голосовое, пользователь не теряет ИИ-операцию.
    const quota = await reserveAi(userId)
    if (!quota.allowed) {
      await sendMessage(chatId, quota.reason === 'global' ? T.voiceQuotaGlobal : T.voiceQuota)
      return
    }
    let transcript = ''
    try {
      transcript = String(await ai.transcribe({
        bytes,
        mime: String(voice.mime_type || 'audio/ogg'),
      }) || '').replace(/\s+/gu, ' ').trim()
    } catch (error) {
      warn('voice transcription failed', { chatId, error: String(error?.message || 'unknown').slice(0, 160) })
      await sendMessage(chatId, T.voiceFailed)
      return
    }
    if (!transcript) {
      await sendMessage(chatId, T.voiceEmpty)
      return
    }
    info('voice transcribed', { chatId, seconds, chars: transcript.length })
    await sendMessage(chatId, T.voiceRecognized(transcript), { parse_mode: 'HTML' })
    await handlePrivateText({ text: transcript }, ctx)
  }

  async function handlePrivateContent(message, ctx) {
    const text = typeof message.text === 'string' ? message.text.trim() : ''
    if (text) {
      await handlePrivateText(message, ctx)
      return
    }

    if (message.voice) {
      await handleVoiceMessage(message, ctx)
      return
    }

    const file = extractFile(message)
    if (file) {
      await handleFileMessage(message, ctx)
      return
    }

    const pendingState = await getLivePending(ctx.chatId)
    if (pendingState?.expired) {
      await sendMessage(ctx.chatId, T.pendingExpired)
      return
    }
    if (pendingState?.pending) {
      const pending = pendingState.pending
      await sendMessage(ctx.chatId, pending.kind === 'note' ? T.pendingNoteNeedText : T.pendingNeedDescription)
      return
    }
    await sendMessage(ctx.chatId, T.unsupportedMedia)
  }

  // ---------- search ----------
  function materialIdFromMatch(match) {
    if (typeof match?.id === 'string' && /^m\d+$/u.test(match.id)) return Number(match.id.slice(1))
    const meta = Number(match?.metadata?.material_id)
    return Number.isInteger(meta) && meta > 0 ? meta : null
  }

  async function performSearch(query, { spenderId, preferNewest = false }) {
    const terms = queryTerms(query)
    let lexical = []
    try {
      lexical = await store.lexicalSearch(terms, buildFtsQuery(terms), S.lexicalLimit, { semester: activeSemester })
    } catch (error) {
      warn('lexical search failed', {})
      throw error
    }

    const semanticScores = new Map()
    let semanticUsed = false
    let semanticError = false
    let aiLimited = false
    if (vector) {
      if (!ai?.enabled) {
        semanticError = true
      } else {
        const quota = await reserveAi(spenderId)
        if (!quota.allowed) {
          aiLimited = true
        } else {
          try {
            const queryVector = await ai.embed(query)
            const matches = await vector.query(queryVector, S.vectorTopK)
            for (const match of matches) {
              const id = materialIdFromMatch(match)
              const score = Number(match?.score)
              if (!id || !Number.isFinite(score)) continue
              semanticScores.set(id, Math.max(semanticScores.get(id) ?? -1, score))
            }
            semanticUsed = true
          } catch {
            semanticError = true
            warn('semantic search failed', {})
          }
        }
      }
    }

    const rowsById = new Map(lexical.map(material => [material.id, material]))
    const missingIds = [...semanticScores.keys()].filter(id => !rowsById.has(id))
    if (missingIds.length) {
      try {
        const extra = await store.getMaterialsByIds(missingIds, { semester: activeSemester })
        for (const material of extra) rowsById.set(material.id, material)
      } catch {
        warn('semantic candidates lookup failed', {})
      }
    }

    // Страховка на случай, если хранилище вернуло материал другого семестра.
    for (const [id, material] of rowsById) {
      if (!inCurrentSemester(material.category_path, activeSemester)) rowsById.delete(id)
    }

    const exact = []
    const nearCandidates = []
    for (const material of rowsById.values()) {
      const coverage = termCoverage(terms, material.search_text || buildSearchText(material))
      const semantic = semanticScores.has(material.id) ? semanticScores.get(material.id) : null
      if (coverage < S.lexicalCloseCoverage && (semantic === null || semantic < S.semanticCloseThreshold)) continue
      const isExact = (semantic !== null && semantic >= S.semanticThreshold) || coverage >= S.lexicalCoverage
      const score = semantic !== null ? semantic * 0.65 + coverage * 0.35 : coverage * 0.6
      const candidate = { material, id: material.id, coverage, semantic, score, isExact }
      if (isExact) exact.push(candidate)
      else nearCandidates.push(candidate)
    }

    const byScore = (a, b) => (b.score - a.score)
      || (b.material.created_at - a.material.created_at)
      || (b.material.id - a.material.id)
    exact.sort(byScore)
    nearCandidates.sort(byScore)

    let ordered = exact
    if (preferNewest && exact.length > 1) {
      // Для /pull: среди близких по релевантности версий берём самую свежую.
      const topScore = exact[0].score
      const versions = exact
        .filter(item => item.score >= topScore - S.groupVersionScoreWindow)
        .sort((a, b) => (b.material.created_at - a.material.created_at) || (b.material.id - a.material.id))
      ordered = [versions[0], ...exact.filter(item => item.id !== versions[0].id)]
    }
    return {
      best: ordered.slice(0, L.resultCount),
      near: nearCandidates.slice(0, 3),
      flags: { semanticUsed, semanticError, aiLimited },
    }
  }

  function fallbackSearchNote(flags) {
    if (flags.aiLimited) return T.quotaFallbackSearch
    if (flags.semanticError) return T.aiFallbackSearch
    return ''
  }

  function exactList(items) {
    return items.map(item => item.material)
  }

  async function handleSearch(chatId, userId, query) {
    let text = String(query || '').trim()
    if (!text) return
    // Если в запросе есть ссылка, сначала проверяем, сохранена ли она, — ищем по самой ссылке,
    // а не по словам «youtube», «watch» и т.п. среди названий файлов.
    const rawUrl = extractFirstUrl(text)
    const linkUrl = rawUrl ? canonicalLinkUrl(rawUrl) : ''
    if (linkUrl) {
      let byUrl = null
      let lookupFailed = false
      try {
        byUrl = await store.findMaterialByUrl(linkUrl, { semester: activeSemester })
      } catch {
        lookupFailed = true
      }
      if (lookupFailed) {
        warn('link lookup failed', {})
        await sendMessage(chatId, T.searchFailed)
        return
      }
      if (byUrl) {
        await sendTyping(chatId)
        try {
          await deliverMaterial(chatId, byUrl.id)
        } catch {
          warn('search delivery failed', { materialId: byUrl.id })
          await sendMessage(chatId, T.deliverFailed)
        }
        return
      }
      if (isBareUrlMessage(text)) {
        await sendMessage(chatId, T.linkNotFound)
        return
      }
      // «Найди вот это https://…» — ссылка уже проверена, ищем по остальному тексту сообщения.
      text = text.replace(rawUrl, ' ').replace(/\s+/gu, ' ').trim()
      if (!text || !queryTerms(text).length) {
        await sendMessage(chatId, T.linkNotFound)
        return
      }
    }
    if (!queryTerms(text).length) {
      await sendMessage(chatId, T.clarifyQuery)
      return
    }
    await sendTyping(chatId)
    let result
    try {
      result = await performSearch(text, { spenderId: userId })
    } catch {
      await sendMessage(chatId, T.searchFailed)
      return
    }
    info('search completed', {
      chatId,
      results: result.best.length,
      near: result.near.length,
      semanticUsed: result.flags.semanticUsed,
      semanticError: result.flags.semanticError,
      aiLimited: result.flags.aiLimited,
    })
    const note = fallbackSearchNote(result.flags)
    if (!result.best.length) {
      await sendMessage(chatId, T.noMatch(text, exactList(result.near), note))
      return
    }

    const intent = detectIntent(text)
    const best = result.best[0].material
    const others = exactList(result.best.slice(1))

    if (intent === 'answer') {
      const lines = [
        buildAnswer(best),
        '',
        `📌 Источник: #${best.id} — «${escapeHtml(best.title)}»`,
        `📁 Полка: ${escapeHtml(materialFolderPath(best, activeSemester))}`,
      ]
      if (others.length) lines.push('', T.otherResults(others))
      await sendMessage(chatId, lines.join('\n'), { parse_mode: 'HTML' })
      try {
        await deliverMaterial(chatId, best)
      } catch {
        warn('source delivery failed', { materialId: best.id })
        await sendMessage(chatId, T.deliverFailed)
      }
      return
    }

    try {
      await deliverMaterial(chatId, best)
    } catch {
      warn('search delivery failed', { materialId: best.id })
      await sendMessage(chatId, T.deliverFailed)
    }
    if (others.length) {
      let otherText = T.otherResults(others)
      if (note) otherText += `\n\n${note}`
      await sendMessage(chatId, otherText, { parse_mode: 'HTML' })
    }
  }

  async function handlePull(message, args) {
    const chatId = String(message.chat.id)
    const query = String(args || '').trim()
    if (!query) {
      await sendMessage(chatId, T.groupPullHint)
      return
    }
    if (!queryTerms(query).length) {
      await sendMessage(chatId, T.groupPullHint)
      return
    }
    const member = await checkGroupMember(groupChatId, message.from.id)
    if (!member.ok) {
      await sendMessage(chatId, T.groupCheckFailed)
      return
    }
    if (!member.member) {
      await sendMessage(chatId, T.groupOnlyMembers)
      return
    }
    await sendTyping(chatId)
    let result
    try {
      result = await performSearch(query, { spenderId: String(message.from.id), preferNewest: true })
    } catch {
      await sendMessage(chatId, T.searchFailed)
      return
    }
    info('pull search completed', {
      chatId,
      results: result.best.length,
      near: result.near.length,
      semanticUsed: result.flags.semanticUsed,
      semanticError: result.flags.semanticError,
      aiLimited: result.flags.aiLimited,
    })
    const note = fallbackSearchNote(result.flags)
    if (!result.best.length) {
      await sendMessage(chatId, T.noMatchGroup(query, exactList(result.near), note))
      return
    }
    try {
      await deliverMaterial(chatId, result.best[0].material)
    } catch {
      warn('pull delivery failed', { materialId: result.best[0].material.id })
      await sendMessage(chatId, T.groupDeliverFailed)
    }
  }

  // ---------- commands ----------
  async function handleRecent(chatId) {
    let materials
    try {
      materials = await store.getRecentMaterials(L.recentCount, { semester: activeSemester })
    } catch {
      await sendMessage(chatId, T.searchFailed)
      return
    }
    if (!materials.length) {
      await sendMessage(chatId, T.emptyArchive)
      return
    }
    for (const item of materials) {
      try {
        const material = await store.getMaterial(item.id)
        if (material) await deliverMaterial(chatId, material)
      } catch {
        warn('recent delivery failed', { materialId: item.id })
        await sendMessage(chatId, T.deliverFailed)
      }
    }
  }

  async function handleGet(chatId, args) {
    const raw = String(args || '').trim()
    if (!/^\d+$/u.test(raw)) {
      await sendMessage(chatId, T.getHint)
      return
    }
    const id = Number(raw)
    if (!Number.isSafeInteger(id) || id <= 0) {
      await sendMessage(chatId, T.getHint)
      return
    }
    let material
    try { material = await store.getMaterial(id) } catch { material = null }
    // /get — прямой доступ по номеру: материал можно открыть из любого семестра или «Прочего».
    if (!material) {
      await sendMessage(chatId, T.notFound(id))
      return
    }
    try {
      await deliverMaterial(chatId, material)
    } catch {
      await sendMessage(chatId, T.deliverFailed)
    }
  }

  async function handleDelete(chatId, args) {
    const raw = String(args || '').trim()
    if (!/^\d+$/u.test(raw)) {
      await sendMessage(chatId, T.deleteHint)
      return
    }
    const id = Number(raw)
    const material = Number.isSafeInteger(id) && id > 0 ? await store.getMaterial(id) : null
    if (!material) {
      await sendMessage(chatId, T.notFound(id))
      return
    }
    let vectorFailed = false
    if (vector) {
      try {
        await vector.deleteByIds([`m${id}`])
      } catch {
        vectorFailed = true
        warn('vector delete failed', { materialId: id })
      }
    }
    let result
    try {
      result = await store.deleteMaterial(id)
    } catch {
      await sendMessage(chatId, T.deleteFailed(id))
      return
    }
    if (!result?.deleted) {
      await sendMessage(chatId, T.notFound(id))
      return
    }
    info('material deleted', { materialId: id, vectorFailed })
    await sendMessage(chatId, vectorFailed ? T.deleteVectorWarning(id) : T.deleted(id))
  }

  // ---------- листинг, важные даты и экспорт архива ----------
  function buildDatesMessage(materials, { includePast = false } = {}) {
    const offset = L.utcOffsetHours
    const today = new Date(nowMs() + offset * 3600 * 1000).toISOString().slice(0, 10)
    const rows = []
    const undated = []
    for (const material of materials) {
      for (const event of material.events || []) {
        if (!event || (!event.date && !event.time)) continue
        if (!event.date) {
          undated.push({ event, material })
          continue
        }
        if (!includePast && event.date < today) continue
        rows.push({ event, material })
      }
    }
    rows.sort((a, b) => a.event.date.localeCompare(b.event.date)
      || String(a.event.time || '').localeCompare(String(b.event.time || ''))
      || a.material.id - b.material.id)
    undated.sort((a, b) => String(a.event.time || '').localeCompare(String(b.event.time || ''))
      || a.material.id - b.material.id)
    if (!rows.length && !undated.length) return { text: T.datesEmpty, count: 0 }
    const shown = rows.slice(0, 40)
    const lines = [includePast ? T.datesAllTitle : T.datesTitle]
    for (const { event, material } of shown) {
      lines.push(`• <b>${escapeHtml(formatEventLine(event))}</b> — #${material.id} «${escapeHtml(material.title || 'Без названия')}»`)
    }
    const undatedShown = undated.slice(0, 20)
    if (undatedShown.length) {
      lines.push('', T.datesUndatedTitle)
      for (const { event, material } of undatedShown) {
        lines.push(`• <b>${escapeHtml(formatEventLine(event))}</b> — #${material.id} «${escapeHtml(material.title || 'Без названия')}»`)
      }
    }
    const hidden = (rows.length - shown.length) + (undated.length - undatedShown.length)
    if (hidden > 0) lines.push('', T.datesMore(hidden))
    lines.push('', T.datesHint)
    return { text: lines.join('\n'), count: rows.length + undated.length }
  }

  async function handleDates(chatId, args, { withMenu = false } = {}) {
    let materials
    try {
      materials = await store.listAllMaterials({ semester: activeSemester })
    } catch {
      await sendMessage(chatId, T.searchFailed)
      return
    }
    const includePast = /^(все|all|прошедшие)$/iu.test(String(args || '').trim())
    const { text } = buildDatesMessage(materials, { includePast })
    await sendMessage(chatId, text, {
      parse_mode: 'HTML',
      ...(withMenu ? { reply_markup: menuBackKeyboard() } : {}),
    })
  }

  function folderKeyboard(node, view) {
    const rows = []
    for (const entry of view.entries) {
      if (entry.type === 'folder') {
        const isRootEntry = Boolean(entry.rootName)
        const icon = entry.rootName === OTHER_ROOT ? '📦' : (isRootEntry ? '📚' : '📁')
        const suffix = entry.rootName === activeSemester ? ' · текущий' : ''
        rows.push([{ text: `${icon} ${truncateText(entry.name, 40)}${suffix} (${entry.total})`, callback_data: `fold:open:${entry.key}:0` }])
      } else {
        rows.push([{ text: `📄 #${entry.id} ${truncateText(entry.title, 40)}`, callback_data: `fold:m:${entry.id}` }])
      }
    }
    const paging = []
    if (view.page > 0) paging.push({ text: T.folderPrev, callback_data: `fold:open:${node.key}:${view.page - 1}` })
    if (view.page < view.pages - 1) paging.push({ text: T.folderNext, callback_data: `fold:open:${node.key}:${view.page + 1}` })
    if (paging.length) rows.push(paging)
    const bottom = []
    if (node.parent) bottom.push({ text: T.folderBack, callback_data: `fold:open:${node.parent.key}:0` })
    bottom.push({ text: T.folderMenu, callback_data: 'menu:home' })
    rows.push(bottom)
    return { inline_keyboard: rows }
  }

  function folderMessage(node, view) {
    const lines = [node.key === ROOT_KEY ? T.folderRootTitle(activeSemester) : T.folderTitle(node.path)]
    if (!view.total) {
      lines.push('', T.folderEmpty)
      return lines.join('\n')
    }
    lines.push(T.folderStats({ folders: view.folderCount, here: view.hereCount, total: node.total }))
    if (view.pages > 1) lines.push(T.folderPage(view.page + 1, view.pages))
    lines.push('', T.folderHint)
    return lines.join('\n')
  }

  /**
   * Показать папку архива. Корень — список всех семестров (текущий первым) и «Прочее»;
   * внутри — подпапки, затем материалы. Переход по кнопке редактирует сообщение на месте;
   * команда /files присылает новое.
   */
  async function showFolder(chatId, { key = ROOT_KEY, page = 0, messageId = null } = {}) {
    let materials
    try {
      // /files показывает весь архив: все семестры и общую папку «Прочее».
      materials = await store.listAllMaterials()
    } catch {
      await sendMessage(chatId, T.filesFailed)
      return
    }
    const root = buildFolderTree(materials, activeSemester, { totalSemesters: config.semesterCount || 8 })
    const node = findFolder(root, key)
    if (!node) {
      await sendMessage(chatId, T.folderNotFound, {
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [
            [{ text: T.folderOpenAgain, callback_data: `fold:open:${ROOT_KEY}:0` }],
            [{ text: T.folderMenu, callback_data: 'menu:home' }],
          ],
        },
      })
      return
    }
    // Корень всегда помещается на одну страницу: все семестры и «Прочее» под рукой.
    const basePageSize = L.folderPageSize || 8
    const pageSize = node.key === ROOT_KEY ? Math.max(basePageSize, node.children.length || 1) : basePageSize
    const view = folderView(node, { page, pageSize })
    const text = folderMessage(node, view)
    const options = { parse_mode: 'HTML', reply_markup: folderKeyboard(node, view) }
    if (messageId) {
      try {
        await telegram.call('editMessageText', { chat_id: chatId, message_id: messageId, text, ...options })
        return
      } catch (error) {
        if (/message is not modified/iu.test(String(error?.message || ''))) return
        warn('folder message edit failed', {})
      }
    }
    await sendMessage(chatId, text, options)
  }

  async function handleFiles(chatId) {
    await showFolder(chatId, { key: ROOT_KEY, page: 0 })
  }

  /** ZIP со всеми файлами, листингом, materials.json и README. Только в личке. */
  async function handleExport(chatId) {
    let materials
    try {
      materials = await store.listAllMaterials({ semester: activeSemester })
    } catch {
      await sendMessage(chatId, T.exportFailed)
      return
    }
    if (!materials.length) {
      await sendMessage(chatId, T.exportEmpty)
      return
    }
    const generatedAt = nowMs()
    const totalBytes = materials.reduce(
      (sum, material) => sum + (material.files || []).reduce((inner, file) => inner + (Number(file.size) || 0), 0),
      0,
    )
    if (totalBytes > L.exportMaxBytes) {
      await sendMessage(chatId, T.exportTooLarge(formatBytes(totalBytes), formatBytes(L.exportMaxBytes)))
      return
    }
    try { await telegram.call('sendChatAction', { chat_id: chatId, action: 'upload_document' }) } catch { /* не критично */ }

    const listing = buildListing(materials, {
      generatedAt,
      utcOffsetHours: L.utcOffsetHours,
      title: `📚 Архив группы — ${activeSemester} — листинг файлов`,
    })
    const entries = []
    const fileEntries = new Map()
    let filesCount = 0
    let missingCount = 0
    for (const material of materials) {
      for (const [index, file] of (material.files || []).entries()) {
        let bytes = null
        try { bytes = await store.getObjectBytes(file.r2_key) } catch { bytes = null }
        if (!bytes) {
          missingCount += 1
          continue
        }
        const path = archivePathForFile(material.id, index, file.file_name)
        fileEntries.set(`${material.id}:${index}`, path)
        entries.push({ name: path, data: bytes })
        filesCount += 1
      }
    }
    const manifest = buildManifest(materials, { generatedAt, utcOffsetHours: L.utcOffsetHours, fileEntries })
    entries.unshift(
      {
        name: 'README.txt',
        data: exportReadme({ generatedAt, utcOffsetHours: L.utcOffsetHours, materialsCount: materials.length, filesCount }),
      },
      { name: 'spisok-failov.md', data: listing },
    )
    entries.push({ name: 'materials.json', data: JSON.stringify(manifest, null, 2) })

    let zip
    try {
      zip = buildZip(entries, { now: now() })
    } catch (error) {
      warn('archive build failed', { error: String(error?.name || 'Error') })
      await sendMessage(chatId, T.exportFailed)
      return
    }
    if (zip.length > L.exportMaxBytes) {
      await sendMessage(chatId, T.exportTooLarge(formatBytes(zip.length), formatBytes(L.exportMaxBytes)))
      return
    }
    const filename = `arhiv-${dateStamp(generatedAt, L.utcOffsetHours)}.zip`
    try {
      await telegram.callMultipart('sendDocument', {
        chat_id: chatId,
        caption: T.exportCaption(materials.length, filesCount, formatBytes(zip.length)),
      }, 'document', { bytes: zip, filename, mime: 'application/zip' })
    } catch (error) {
      warn('archive send failed', { error: String(error?.name || 'Error'), files: filesCount })
      await sendMessage(chatId, T.exportFailed)
      return
    }
    info('archive exported', {
      chatId, materials: materials.length, files: filesCount, missing: missingCount, bytes: zip.length,
    })
  }

  async function handleDescribe(chatId, userId, args) {
    const match = /^(\d+)\s+([\s\S]+)$/u.exec(String(args || '').trim())
    if (!match) {
      await sendMessage(chatId, T.describeHint)
      return
    }
    const id = Number(match[1])
    const description = match[2].trim()
    if (!Number.isSafeInteger(id) || id <= 0) {
      await sendMessage(chatId, T.describeHint)
      return
    }
    if (!description) {
      await sendMessage(chatId, T.describeHint)
      return
    }
    if (description.length > L.maxDescriptionChars) {
      await sendMessage(chatId, T.descriptionTooLong)
      return
    }
    const material = await store.getMaterial(id)
    if (!material || !inActiveScope(material.category_path, activeSemester)) {
      await sendMessage(chatId, T.notFound(id))
      return
    }
    if (userId !== adminId && String(material.author_id) !== String(userId)) {
      await sendMessage(chatId, T.describeNotOwner)
      return
    }
    await store.updateMaterial(id, { description, updated_at: nowMs() })
    let outcome = 'failed'
    try {
      const enriched = await enrichAndIndex(id, { spenderId: userId, preserveCard: true })
      outcome = enriched.aiOutcome
    } catch {
      warn('describe enrichment failed', { materialId: id })
    }
    const updated = await store.getMaterial(id)
    if (!updated) {
      await sendMessage(chatId, T.notFound(id))
      return
    }
    await sendTyping(chatId)
    let note = ''
    if (outcome === 'ok') note = ''
    else if (outcome === 'skipped') note = T.cardNotes.describeQuota
    else if (updated.ai_status === 'ok') note = T.cardNotes.describeAiFailed
    else note = T.cardNotes.describeFallback(id)
    let text = `✅ <b>Описание обновлено.</b>\n\n${buildCardHeader(updated)}`
    if (note) text += `\n\n${note}`
    await sendMessage(chatId, text, { parse_mode: 'HTML' })
  }

  function parseTarget(arg) {
    const value = String(arg || '').trim()
    if (!value) return null
    if (/^\d+$/u.test(value)) return { kind: 'id', value }
    const username = value.replace(/^@/u, '').trim()
    return username ? { kind: 'username', value: username } : null
  }

  async function resolveTarget(target) {
    if (target.kind === 'id') return store.getUser(target.value)
    return store.findUserByUsername(target.value)
  }

  function userLabel(user) {
    if (user.username) return `@${user.username}`
    return String(user.chat_id)
  }

  function targetEcho(target) {
    return target.kind === 'id' ? target.value : `@${target.value}`
  }

  async function handleUsers(chatId) {
    let users
    try { users = await store.listUsers(50) } catch { await sendMessage(chatId, T.searchFailed); return }
    if (!users.length) {
      await sendMessage(chatId, T.noUsers)
      return
    }
    const lines = [T.usersTitle]
    for (const user of users) {
      const id = String(user.chat_id)
      const role = id === adminId ? 'админ' : (user.role === 'author' ? 'автор' : 'читатель')
      let access
      if (id === adminId || user.role === 'author' || Number(user.allowed) === 1) access = 'есть'
      else access = groupChatId ? 'по группе' : 'нет'
      lines.push(`${id} — ${user.username ? `@${user.username}` : 'без username'} — ${user.first_name || '—'} — ${role} — доступ: ${access} — уведомления: ${Number(user.notify) === 1 ? 'вкл' : 'выкл'}`)
    }
    await sendMessage(chatId, lines.join('\n'))
  }

  async function handleNotify(chatId, userId, args) {
    const action = String(args || '').trim().toLowerCase()
    if (!action || action === 'status') {
      await sendMessage(chatId, T.notifyStatus(await store.getNotify(userId)))
      return
    }
    if (action === 'on') {
      await store.setNotify(userId, true, nowMs())
      await sendMessage(chatId, T.notifyOn)
      return
    }
    if (action === 'off') {
      await store.setNotify(userId, false, nowMs())
      await sendMessage(chatId, T.notifyOff)
      return
    }
    await sendMessage(chatId, T.notifyUsage)
  }

  /** Роль или доступ изменились — старые черновики обращений и поздравлений больше не действуют. */
  async function clearDraftSessions(chatId) {
    await store.clearContactSession(chatId).catch(() => {})
    await store.clearNewyearSession(chatId).catch(() => {})
  }

  /** Пересчитать доступ и обновить меню команд пользователя после смены роли или белого списка. */
  async function refreshUserMenu(userId) {
    let row = null
    try { row = await store.getUser(userId) } catch { row = null }
    const access = await resolveAccess(String(userId), row)
    await syncPrivateCommands(userId, {
      authorized: access.allowed,
      isAdmin: Boolean(adminId) && String(userId) === adminId,
      whitelisted: isWhitelisted(userId, row),
    })
  }

  async function handleGrant(chatId, args, grant) {
    const target = parseTarget(args)
    if (!target) {
      await sendMessage(chatId, grant ? T.grantHint : T.revokeHint)
      return
    }
    const user = await resolveTarget(target)
    if (!user) {
      await sendMessage(chatId, T.targetNotFound(targetEcho(target)))
      return
    }
    const who = userLabel(user)
    if (String(user.chat_id) === adminId) {
      if (grant) await sendMessage(chatId, T.granted(who))
      else await sendMessage(chatId, T.cannotRestrictAdmin)
      return
    }
    if (grant) {
      await store.setAuthor(user.chat_id, true)
      await clearDraftSessions(user.chat_id)
      await refreshUserMenu(user.chat_id)
      await sendMessage(chatId, T.granted(who))
    } else {
      if (user.role !== 'author') {
        await sendMessage(chatId, T.notAuthor(who))
        return
      }
      await store.setAuthor(user.chat_id, false)
      await clearDraftSessions(user.chat_id)
      await refreshUserMenu(user.chat_id)
      await sendMessage(chatId, T.revoked(who))
    }
  }

  async function handleAllow(chatId, args, allow) {
    const target = parseTarget(args)
    if (!target) {
      await sendMessage(chatId, allow ? T.allowHint : T.denyHint)
      return
    }
    const user = await resolveTarget(target)
    if (!user) {
      await sendMessage(chatId, T.targetNotFound(targetEcho(target)))
      return
    }
    const who = userLabel(user)
    if (String(user.chat_id) === adminId) {
      await sendMessage(chatId, allow ? T.alreadyAllowed(who) : T.cannotRestrictAdmin)
      return
    }
    if (allow) {
      await store.setAllowed(user.chat_id, true)
      await clearDraftSessions(user.chat_id)
      await refreshUserMenu(user.chat_id)
      await sendMessage(chatId, T.allowed(who))
    } else {
      const hasAnything = Number(user.allowed) === 1 || user.role === 'author'
      if (!hasAnything) {
        await sendMessage(chatId, T.alreadyDenied(who))
        return
      }
      await store.setAllowed(user.chat_id, false)
      await clearDraftSessions(user.chat_id)
      await refreshUserMenu(user.chat_id)
      await sendMessage(chatId, T.denied(who))
    }
  }

  async function cancelPending(chatId) {
    let pending = null
    try { pending = await store.discardPending(chatId) } catch { pending = null }
    await sendMessage(chatId, pending ? T.pendingCancelled : T.nothingToCancel)
  }

  async function handlePrivateCommand(command, message, ctx) {
    const { chatId, userId, from, role, user } = ctx
    const isAdmin = Boolean(adminId) && userId === adminId
    switch (command.name) {
      case 'start':
      case 'menu':
        await sendMessage(chatId, T.welcome(role, { name: String(from.first_name || '').trim(), whitelisted: isWhitelisted(userId, user) }), {
          parse_mode: 'HTML',
          reply_markup: mainMenuKeyboard(role, { whitelisted: isWhitelisted(userId, user) }),
        })
        return
      case 'help':
        await sendMessage(chatId, T.help({ role, group: false }), { parse_mode: 'HTML', reply_markup: menuBackKeyboard() })
        return
      case 'cancel':
        await cancelPending(chatId)
        return
      case 'recent':
        await handleRecent(chatId)
        return
      case 'get':
        await handleGet(chatId, command.args)
        return
      case 'dates':
        await handleDates(chatId, command.args, { withMenu: true })
        return
      case 'files':
      case 'list':
        await handleFiles(chatId)
        return
      case 'export':
        await handleExport(chatId)
        return
      case 'games':
        await handleGames(chatId, isWhitelisted(userId, user))
        return
      case 'newyear':
        await handleNewyearStart(chatId, userId)
        return
      case 'settings':
      case 'customize':
        if (!isAdmin) { await sendMessage(chatId, T.adminOnly); return }
        await handleSettings(chatId, command.args)
        return
      case 'notify':
        await handleNotify(chatId, userId, command.args)
        return
      case 'add': {
        if (!isAuthorRole(role)) {
          await sendMessage(chatId, T.authorOnly)
          return
        }
        if (command.args) {
          await store.discardPending(chatId)
          await createNote(chatId, userId, from, command.args)
        } else {
          const startedAt = nowMs()
          await store.startPendingNote(chatId, {
            authorId: userId,
            authorName: displayName(from),
            nowMs: startedAt,
            expiresAt: startedAt + L.pendingTtlMs,
          })
          await sendMessage(chatId, T.notePrompt)
        }
        return
      }
      case 'describe':
        if (!isAuthorRole(role)) {
          await sendMessage(chatId, T.authorOnly)
          return
        }
        await handleDescribe(chatId, userId, command.args)
        return
      case 'grant':
      case 'revoke':
        if (!isAdmin) { await sendMessage(chatId, T.adminOnly); return }
        await handleGrant(chatId, command.args, command.name === 'grant')
        return
      case 'allow':
      case 'deny':
        if (!isAdmin) { await sendMessage(chatId, T.adminOnly); return }
        await handleAllow(chatId, command.args, command.name === 'allow')
        return
      case 'users':
        if (!isAdmin) { await sendMessage(chatId, T.adminOnly); return }
        await handleUsers(chatId)
        return
      case 'delete':
        if (!isAdmin) { await sendMessage(chatId, T.adminOnly); return }
        await handleDelete(chatId, command.args)
        return
      default:
        await sendMessage(chatId, T.unknownCommand)
    }
  }

  /** Обработка команды в личке: доступ, черновики, «Написать нам», донат и обычные команды. */
  async function handlePrivateCommandMessage(command, message, { chatId, userId, from, user, access, whitelisted, session, newyearSession }) {
    if (command.name === 'donate') {
      // Донат доступен всем, включая людей вне белого списка.
      const links = DONATE_LINKS.filter(link => /^https:\/\//u.test(String(link?.url || '')))
      await sendMessage(chatId, T.donate, {
        parse_mode: 'HTML',
        ...(links.length
          ? { reply_markup: { inline_keyboard: links.map(link => [{ text: `💛 ${link.name}`, url: link.url }]) } }
          : {}),
      })
      return
    }
    if (command.name === 'contact') {
      // «Написать нам» — только для людей вне белого списка. Своим сервис не нужен и не открывается.
      if (whitelisted) {
        await sendMessage(chatId, T.contactWhitelistOnly, { parse_mode: 'HTML' })
        return
      }
      if (command.args) {
        await submitContact({
          chatId, userId, from, kind: 'text', content: command.args, userMessageId: message.message_id,
        })
      } else {
        await startContactMode(chatId, !access.allowed)
      }
      return
    }
    if (command.name === 'cancel') {
      if (session) {
        await store.clearContactSession(chatId).catch(() => {})
        await sendMessage(chatId, T.contactCancelled, { parse_mode: 'HTML' })
        return
      }
      if (newyearSession) {
        await handleCancelNewyear(chatId)
        return
      }
      if (!access.allowed) {
        await sendAccessInfo(chatId, userId)
        return
      }
      await cancelPending(chatId)
      return
    }
    if (session) {
      // Пока ждём сообщение нам, команды не выполняем: иначе черновик «съест» поиск.
      await sendMessage(chatId, T.contactNeedContent)
      return
    }
    if (newyearSession) {
      // Пока ждём текст поздравления, другие команды не выполняем — только /cancel.
      await sendMessage(chatId, T.newyearNeedText, { parse_mode: 'HTML', reply_markup: newyearCancelKeyboard() })
      return
    }
    if (command.name === 'inbox' || command.name === 'message' || command.name === 'reply') {
      // Входящие — только для белого списка бота, независимо от членства в группе:
      // именно белый список получает рассылку и может читать входящие.
      if (!whitelisted) {
        if (!access.allowed) await sendAccessInfo(chatId, userId)
        else await sendMessage(chatId, T.whitelistOnly)
        return
      }
      const canReply = Boolean(adminId) && userId === adminId
      // Чужим можно только читать: отвечает администратор.
      if (command.name === 'reply' && !canReply) {
        await sendMessage(chatId, T.replyAdminOnly)
        return
      }
      if (command.name === 'inbox') await handleInbox(chatId, command.args, { canReply })
      else if (command.name === 'message') await handleReadContact(chatId, command.args, { canReply })
      else await handleReplyToContact(chatId, command.args)
      return
    }
    if (!access.allowed) {
      await sendAccessInfo(chatId, userId)
      return
    }
    const ctx = { chatId, userId, from, role: access.role, user }
    await handlePrivateCommand(command, message, ctx)
  }

  // ---------- update routing ----------
  async function handlePrivate(message) {
    const chatId = String(message.chat.id)
    const userId = String(message.from.id)
    const from = message.from
    // Учитываем входящее сообщение, чтобы окно последних 10 включало и вопросы пользователя.
    try { await store.rememberPrivateMessage(chatId, message.message_id, nowMs()) } catch { /* не критично */ }
    let user
    try {
      user = await store.ensureUser(userId, from, nowMs())
    } catch {
      await sendMessage(chatId, T.searchFailed)
      return
    }
    const access = await resolveAccess(userId, user)
    const whitelisted = isWhitelisted(userId, user)
    await syncPrivateCommands(chatId, {
      authorized: access.allowed,
      isAdmin: Boolean(adminId) && userId === adminId,
      whitelisted,
    })
    const command = parseCommand(message.text)
    let session = await getActiveContactSession(chatId)
    // «Написать нам» — только для тех, кто вне белого списка: у своих устаревшая сессия снимается.
    if (session && whitelisted) {
      await store.clearContactSession(chatId).catch(() => {})
      session = null
    }
    let newyearSession = await getActiveNewyearSession(chatId)
    // Без доступа черновик поздравления не действует и не должен «ожить» после возврата доступа.
    if (newyearSession && !access.allowed) {
      await store.clearNewyearSession(chatId).catch(() => {})
      newyearSession = null
    }

    if (command) {
      if (!mentionMatches(command.mention)) return
      await handlePrivateCommandMessage(command, message, { chatId, userId, from, user, access, whitelisted, session, newyearSession })
      return
    }

    if (session) {
      await handleContactContent(message, { chatId, userId, from })
      return
    }
    if (newyearSession) {
      await handleNewyearContent(message, { chatId, userId })
      return
    }
    if (!access.allowed) {
      // Без /contact обычные сообщения не пересылаем: сначала человек должен явно нажать «Написать нам».
      await sendAccessInfo(chatId, userId)
      return
    }
    const ctx = { chatId, userId, from, role: access.role, user }
    await handlePrivateContent(message, ctx)
  }

  async function handleGroup(message) {
    const chatId = String(message.chat.id)
    const command = parseCommand(message.text)
    if (!command) return // в группе не встреваем в обычную переписку
    if (!mentionMatches(command.mention)) return
    if (!groupChatId) {
      if (command.name === 'help') await sendMessage(chatId, T.help({ group: true }), { parse_mode: 'HTML' })
      else if (command.name === 'pull' || command.name === 'recent') await sendMessage(chatId, T.groupNotConfigured)
      return
    }
    if (chatId !== groupChatId) return // настроен только один доверенный групповой чат
    switch (command.name) {
      case 'help':
        await sendMessage(chatId, T.help({ group: true }), { parse_mode: 'HTML' })
        return
      case 'recent':
        await handleRecent(chatId)
        return
      case 'dates':
        await handleDates(chatId, command.args)
        return
      case 'files':
      case 'list':
      case 'export':
        await sendMessage(chatId, T.exportInPrivate)
        return
      case 'pull':
        await handlePull(message, command.args)
        return
      default:
        return // остальные команды в группе игнорируем
    }
  }

  async function handleCallbackQuery(query) {
    const data = String(query?.data || '')
    const from = query?.from
    const chatId = String(query?.message?.chat?.id ?? '')
    const userId = String(from?.id ?? '')
    // Telegram ждёт ответ на callback, иначе кнопка «крутится». Ошибка ответа не критична.
    try { await telegram.call('answerCallbackQuery', { callback_query_id: query.id }) } catch { /* не критично */ }
    if ((!data.startsWith('contact:') && !data.startsWith('menu:') && !data.startsWith('newyear:') && !data.startsWith('fold:')) || !from || from.is_bot || !chatId) return
    if (query?.message?.chat?.type !== 'private' || chatId !== userId) return

    let user
    try {
      user = await store.ensureUser(userId, from, nowMs())
    } catch {
      return
    }
    const access = await resolveAccess(userId, user)
    const whitelisted = isWhitelisted(userId, user)
    const isAdmin = Boolean(adminId) && userId === adminId
    await syncPrivateCommands(chatId, { authorized: access.allowed, isAdmin, whitelisted })

    if (data.startsWith('contact:')) {
      const action = data.slice('contact:'.length)
      if (action === 'cancel') {
        await store.clearContactSession(chatId).catch(() => {})
        await sendMessage(chatId, T.contactCancelled, {
          parse_mode: 'HTML',
          ...(whitelisted ? { reply_markup: menuBackKeyboard() } : {}),
        })
        return
      }
      // «Написать нам» — только для чужих; у своих даже старая кнопка не откроет этот режим.
      if (whitelisted) {
        await sendMessage(chatId, T.contactWhitelistOnly, { parse_mode: 'HTML', reply_markup: menuBackKeyboard() })
        return
      }
      if (action === 'start') {
        await startContactMode(chatId, !access.allowed)
      }
      return
    }

    if (data.startsWith('newyear:')) {
      if (!access.allowed) {
        await sendAccessInfo(chatId, userId)
        return
      }
      const action = data.slice('newyear:'.length)
      if (action === 'start') {
        await handleNewyearStart(chatId, userId)
        return
      }
      if (action === 'cancel') {
        await handleCancelNewyear(chatId)
        return
      }
      const pick = /^pick:(\d+)$/u.exec(action)
      if (pick) {
        await startNewyearFor(chatId, userId, pick[1])
        return
      }
      await sendMessage(chatId, T.unknownCommand)
      return
    }

    // Главное меню: кнопки открывают разделы, а не перерисовывают меню заново.
    if (!access.allowed) {
      await sendAccessInfo(chatId, userId)
      return
    }
    if (data.startsWith('fold:')) {
      const action = data.slice('fold:'.length)
      const open = /^open:([a-z0-9]+)(?::(\d+))?$/u.exec(action)
      if (open) {
        await showFolder(chatId, {
          key: open[1],
          page: Number(open[2] || 0),
          messageId: query?.message?.message_id ?? null,
        })
        return
      }
      const materialMatch = /^m:(\d+)$/u.exec(action)
      if (materialMatch) {
        const id = Number(materialMatch[1])
        let material = null
        try { material = await store.getMaterial(id) } catch { material = null }
        if (!material) {
          await sendMessage(chatId, T.folderMaterialGone)
          return
        }
        try {
          await deliverMaterial(chatId, material)
        } catch {
          warn('folder material delivery failed', { materialId: id })
          await sendMessage(chatId, T.deliverFailed)
        }
        return
      }
      await sendMessage(chatId, T.folderNotFound)
      return
    }
    const action = data.slice('menu:'.length)
    switch (action) {
      case 'home':
        await sendMessage(chatId, T.welcome(access.role, { name: String(from.first_name || '').trim(), whitelisted }), {
          parse_mode: 'HTML',
          reply_markup: mainMenuKeyboard(access.role, { whitelisted }),
        })
        return
      case 'help':
        await sendMessage(chatId, T.help({ role: access.role, group: false }), { parse_mode: 'HTML', reply_markup: menuBackKeyboard() })
        return
      case 'recent':
        await handleRecent(chatId)
        return
      case 'dates':
        await handleDates(chatId, '', { withMenu: true })
        return
      case 'files':
        await handleFiles(chatId)
        return
      case 'export':
        await handleExport(chatId)
        return
      case 'games':
        await handleGames(chatId, whitelisted)
        return
      case 'newyear':
        await handleNewyearStart(chatId, userId)
        return
      case 'settings':
        if (!isAdmin) { await sendMessage(chatId, T.adminOnly); return }
        await handleSettings(chatId, '')
        return
      case 'contact':
        if (whitelisted) {
          await sendMessage(chatId, T.contactWhitelistOnly, { parse_mode: 'HTML', reply_markup: menuBackKeyboard() })
        } else {
          await startContactMode(chatId, !access.allowed)
        }
        return
      default:
        await sendMessage(chatId, T.unknownCommand)
    }
  }

  async function handleUpdate(update) {
    await refreshTexts()
    if (update?.callback_query) {
      const query = update.callback_query
      try {
        await handleCallbackQuery(query)
      } catch {
        warn('callback handling failed', {})
      } finally {
        const chat = query?.message?.chat
        if (chat?.type === 'private' && chat.id) {
          try { await trimPrivateChat(String(chat.id), L.maxPrivateChatMessages) } catch { /* не критично */ }
        }
      }
      return
    }
    const message = update?.message
    if (!message?.chat || !message.from || message.from.is_bot) return
    try {
      if (message.chat.type === 'private') await handlePrivate(message)
      else if (message.chat.type === 'group' || message.chat.type === 'supergroup') await handleGroup(message)
    } catch {
      // Никогда не логируем текст запроса, описания или токен — только факт сбоя и id чата.
      warn('update handling failed', { chatId: message.chat.id })
      if (message.chat.type === 'private') {
        try { await sendMessage(String(message.chat.id), T.searchFailed) } catch { /* пользователь недоступен */ }
      }
    } finally {
      if (message.chat.type === 'private') {
        try { await trimPrivateChat(String(message.chat.id), L.maxPrivateChatMessages) } catch { /* не критично */ }
      }
    }
  }

  return { handleUpdate }
}
