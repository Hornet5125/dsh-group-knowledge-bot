/**
 * Меню команд Telegram (setMyCommands). Один источник для setup.mjs и воркера,
 * чтобы обычные пользователи, свои и администратор видели один и тот же набор.
 */

/** Люди вне белого списка: только старт, донат и помощь. */
export const PUBLIC_PRIVATE_COMMANDS = [
  { command: 'start', description: '🏠 Приветствие' },
  { command: 'donate', description: '💛 Поддержать автора' },
  { command: 'help', description: '❓ Помощь' },
]

/** Белый список бота: читатели, авторы и администратор. */
export const MEMBER_PRIVATE_COMMANDS = [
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
  { command: 'donate', description: '💛 Поддержать автора' },
  { command: 'inbox', description: '📥 Входящие сообщения (только чтение)' },
]

/** Администратор в своём личном чате с ботом. */
export const ADMIN_PRIVATE_COMMANDS = [
  ...MEMBER_PRIVATE_COMMANDS,
  { command: 'message', description: '📨 Прочитать входящее по номеру' },
  { command: 'reply', description: '💬 Ответить на входящее' },
  { command: 'settings', description: '⚙️ Настройки оформления и текстов' },
]

export const GROUP_COMMANDS = [
  { command: 'pull', description: '🔍 Найти и прислать материал' },
  { command: 'recent', description: '📚 Последние материалы' },
  { command: 'dates', description: '📅 Ближайшие зачёты и дедлайны' },
  { command: 'help', description: '❓ Справка по командам в группе' },
]

/** Команды для личного чата: с доступом к архиву — полный набор, без доступа — общий. */
export function privateCommandsFor({ authorized = false, isAdmin = false } = {}) {
  if (!authorized) return PUBLIC_PRIVATE_COMMANDS
  return isAdmin ? ADMIN_PRIVATE_COMMANDS : MEMBER_PRIVATE_COMMANDS
}
