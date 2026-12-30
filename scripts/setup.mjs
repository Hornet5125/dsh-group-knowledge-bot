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
import {
  ADMIN_PRIVATE_COMMANDS,
  GROUP_COMMANDS,
  PUBLIC_PRIVATE_COMMANDS,
} from '../src/commands.mjs'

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

// Общее меню для всех, кто не в белом списке: только start, donate и help.
await call('setMyCommands', { commands: PUBLIC_PRIVATE_COMMANDS })
// Своим людям воркер ставит персональное меню (setMyCommands в scope chat) при первом же действии
// и сразу после /allow или /grant. Администратору ставим его здесь, чтобы меню было полным сразу.
if (vars.ADMIN_ID && /^\d+$/u.test(String(vars.ADMIN_ID).trim())) {
  try {
    await call('setMyCommands', {
      scope: { type: 'chat', chat_id: Number(String(vars.ADMIN_ID).trim()) },
      commands: ADMIN_PRIVATE_COMMANDS,
    })
  } catch (error) {
    // Если администратор ещё не открывал чат с ботом, персональное меню не поставить — не критично.
    console.warn(`Команды администратора не установлены: ${error?.message || error}`)
  }
}
// Если среди своих есть не-администраторы, их персональные меню (полный набор MEMBER_PRIVATE_COMMANDS)
// обновятся при следующем действии в боте; общее меню для остальных уже ограничено тремя командами.
await call('setMyCommands', {
  scope: { type: 'all_group_chats' },
  commands: GROUP_COMMANDS,
})
// Краткое и полное описание показываются в профиле бота до нажатия «Start».
await call('setMyDescription', {
  description: [
    'Архив группы — общая база знаний в Telegram: конспекты, условия лабораторных, файлы и даты зачётов и экзаменов.',
    '',
    'Просто напиши вопрос словами — бот найдёт нужный материал или ответит по нему. Авторы могут добавлять новое.',
    '',
    '🎄 Анонимные поздравления с Новым годом, входящие и настройки — в меню бота.',
    '🎮 «Дудл Джамп» и «Флеппи Бёрд» с рейтингом среди своих — раздел «Игры» или /games.',
    '',
    'Открой /start — там короткое меню разделов.',
  ].join('\n'),
})
await call('setMyShortDescription', {
  short_description: 'Архив группы: материалы, даты, ответы на вопросы и игры — в одном месте.',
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
