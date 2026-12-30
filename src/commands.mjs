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

/**
 * Белый список бота: читатели, авторы и администратор.
 * Порядок — от самого частого к редкому: сначала навигация по архиву, потом добавление
 * и подписки, затем служебные разделы; «Поддержать» и «Помощь» — в конце.
 */
export const MEMBER_PRIVATE_COMMANDS = [
  { command: 'start', description: '🏠 Приветствие и меню' },
  { command: 'menu', description: '🧭 Открыть меню разделов' },
  { command: 'recent', description: '📚 Последние материалы' },
  { command: 'dates', description: '📅 Зачёты, экзамены и дедлайны' },
  { command: 'files', description: '🗂 Папки и файлы текущего семестра' },
  { command: 'export', description: '🗜 Скачать ZIP текущего семестра' },
  { command: 'games', description: '🎮 Игры и рейтинг (мини-приложение)' },
  { command: 'add', description: '➕ Добавить заметку или ссылку (авторы)' },
  { command: 'newyear', description: '🎄 Анонимно поздравить с Новым годом' },
  { command: 'notify', description: '🔔 Уведомления о новинках: on / off' },
  { command: 'inbox', description: '📥 Входящие сообщения (только чтение)' },
  { command: 'donate', description: '💛 Поддержать автора' },
  { command: 'help', description: '❓ Все команды и права' },
]

/** Администратор в своём личном чате с ботом: служебные команды — после «Входящих». */
export const ADMIN_PRIVATE_COMMANDS = [
  ...MEMBER_PRIVATE_COMMANDS.filter(item => item.command !== 'donate' && item.command !== 'help'),
  { command: 'message', description: '📨 Прочитать входящее по номеру' },
  { command: 'reply', description: '💬 Ответить на входящее' },
  { command: 'settings', description: '⚙️ Настройки оформления и текстов' },
  { command: 'donate', description: '💛 Поддержать автора' },
  { command: 'help', description: '❓ Все команды и права' },
]

export const GROUP_COMMANDS = [
  { command: 'pull', description: '🔍 Найти и прислать материал' },
  { command: 'recent', description: '📚 Последние материалы' },
  { command: 'dates', description: '📅 Ближайшие зачёты и дедлайны' },
  { command: 'help', description: '❓ Справка по командам в группе' },
]

/**
 * Команды для личного чата: с доступом к архиву — набор своих, без доступа — общий.
 * /games показываем только белому списку (админ, авторы, allowed=1): доступ «по группе»
 * открывает архив, но не игры и рейтинг.
 */
export function privateCommandsFor({ authorized = false, isAdmin = false, whitelisted = false } = {}) {
  if (!authorized) return PUBLIC_PRIVATE_COMMANDS
  const commands = isAdmin ? ADMIN_PRIVATE_COMMANDS : MEMBER_PRIVATE_COMMANDS
  if (isAdmin || whitelisted) return commands
  return commands.filter(item => item.command !== 'games')
}
