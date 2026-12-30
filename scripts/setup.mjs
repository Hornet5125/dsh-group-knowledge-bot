#!/usr/bin/env node
/**
 * Настраивает бота после деплоя: меню команд и webhook на адрес воркера.
 *
 * Запуск:
 *   node scripts/setup.mjs https://<worker>.<subdomain>.workers.dev
 *
 * Токен и WEBHOOK_SECRET берутся из .dev.vars или переменных окружения.
 * Скрипт не печатает секреты.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function readDevVars() {
  const file = path.join(root, '.dev.vars')
  if (!fs.existsSync(file)) return {}
  const result = {}
  for (const rawLine of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const index = line.indexOf('=')
    if (index === -1) continue
    result[line.slice(0, index).trim()] = line.slice(index + 1).trim().replace(/^['"]|['"]$/g, '')
  }
  return result
}

const vars = { ...readDevVars(), ...process.env }
const token = vars.TELEGRAM_BOT_TOKEN
const secret = vars.WEBHOOK_SECRET
const workerUrl = String(process.argv[2] || vars.PUBLIC_BOT_URL || '').replace(/\/+$/u, '')

if (!token || !secret || !workerUrl) {
  console.error('Использование: TELEGRAM_BOT_TOKEN=... WEBHOOK_SECRET=... node scripts/setup.mjs https://<worker>.workers.dev')
  process.exit(1)
}
if (!/^https:\/\//u.test(workerUrl)) {
  console.error('Нужен HTTPS-адрес воркера.')
  process.exit(1)
}

async function call(method, params = {}) {
  const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(params),
  })
  const data = await response.json().catch(() => ({}))
  if (!response.ok || data.ok === false) {
    throw new Error(`${method}: ${data.description || `HTTP ${response.status}`}`)
  }
  return data.result
}

const me = await call('getMe')

const privateCommands = [
  { command: 'start', description: '🏠 Приветствие и меню' },
  { command: 'menu', description: '🧭 Открыть меню разделов' },
  { command: 'help', description: '❓ Все команды и права' },
  { command: 'recent', description: '📚 Последние материалы' },
  { command: 'dates', description: '📅 Зачёты, экзамены и дедлайны' },
  { command: 'files', description: '🗂 Листинг всех файлов' },
  { command: 'export', description: '🗜 Скачать архив ZIP' },
  { command: 'newyear', description: '🎄 Анонимно поздравить с Новым годом' },
  { command: 'add', description: '➕ Добавить заметку или ссылку (авторы)' },
  { command: 'notify', description: '🔔 Уведомления о новинках: on / off' },
  // «Написать нам» нужно людям вне белого списка; своим бот пояснит, что сервис только для чужих.
  { command: 'contact', description: '✉️ Написать нам (для тех, кто вне белого списка)' },
  { command: 'inbox', description: '📥 Входящие сообщения (только чтение)' },
]
await call('setMyCommands', { commands: privateCommands })
// Администратору в его личном чате с ботом показываем ещё команды ответа и настроек.
if (vars.ADMIN_ID && /^\d+$/u.test(String(vars.ADMIN_ID).trim())) {
  try {
    await call('setMyCommands', {
      scope: { type: 'chat', chat_id: Number(String(vars.ADMIN_ID).trim()) },
      commands: [
        ...privateCommands,
        { command: 'message', description: '📨 Прочитать входящее по номеру' },
        { command: 'reply', description: '💬 Ответить на входящее' },
        { command: 'settings', description: '⚙️ Настройки оформления и текстов' },
      ],
    })
  } catch (error) {
    // Если администратор ещё не открывал чат с ботом, персональное меню не поставить — не критично.
    console.warn(`Команды администратора не установлены: ${error?.message || error}`)
  }
}
await call('setMyCommands', {
  scope: { type: 'all_group_chats' },
  commands: [
    { command: 'pull', description: '🔍 Найти и прислать материал' },
    { command: 'recent', description: '📚 Последние материалы' },
    { command: 'dates', description: '📅 Ближайшие зачёты и дедлайны' },
    { command: 'help', description: '❓ Справка по командам в группе' },
  ],
})
// Краткое и полное описание показываются в профиле бота до нажатия «Start».
await call('setMyDescription', {
  description: [
    'Архив группы — общая база знаний в Telegram: конспекты, условия лабораторных, файлы и даты зачётов и экзаменов.',
    '',
    'Просто напиши вопрос словами — бот найдёт нужный материал или ответит по нему. Авторы могут добавлять новое.',
    '',
    '🎄 Анонимные поздравления с Новым годом, входящие и настройки — в меню бота.',
    '',
    'Открой /start — там короткое меню разделов.',
  ].join('\n'),
})
await call('setMyShortDescription', {
  short_description: 'Архив группы: материалы, даты и ответы на вопросы — в одном месте.',
})
await call('setWebhook', {
  url: `${workerUrl}/telegram/webhook`,
  secret_token: secret,
  allowed_updates: ['message', 'callback_query'],
  // false: если пользователь нажал /start до установки webhook, это сообщение не потеряется.
  drop_pending_updates: false,
})
const info = await call('getWebhookInfo')
console.log(JSON.stringify({
  bot: `@${me.username}`,
  name: me.first_name,
  webhook: info.url,
  pendingUpdates: info.pending_update_count,
  allowedUpdates: info.allowed_updates || [],
  lastError: info.last_error_message || '',
}, null, 2))
