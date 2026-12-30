/**
 * Настройки оформления, которые администратор меняет прямо из бота (/settings).
 * Значения хранятся в D1 (bot_settings), а здесь — список ключей, подписи и проверка.
 * HTML-тексты проходят через белый список тегов Telegram: сломать разметку нельзя.
 */
import { sanitizeTelegramHtml } from './text.mjs'

export const DEFAULT_BOT_TITLE = 'Архив группы'

export const BOT_SETTINGS = {
  title: {
    label: 'Название архива',
    max: 80,
    html: false,
    hint: 'Одна строка: показывается в приветствии и справке.',
  },
  welcome: {
    label: 'Приветствие на /start и /menu',
    max: 3400,
    html: true,
    hint: 'Заменяет стандартное приветствие целиком. Подстановки: {name}, {title}.',
  },
  access_denied: {
    label: 'Экран для чужаков',
    max: 800,
    html: true,
    hint: 'Показывается на картинке тем, кто вне белого списка. Подстановки: {id}, {title}.',
  },
  contact_prompt: {
    label: 'Экран «Написать нам»',
    max: 800,
    html: true,
    hint: 'Запрос сообщения для чужаков. Подстановка: {days}.',
  },
  newyear_intro: {
    label: 'Шапка анонимного поздравления',
    max: 1000,
    html: true,
    hint: 'Текст над поздравлением, получатель видит его без имени отправителя. Подстановки: {name}, {title}.',
  },
}

export const BOT_SETTING_KEYS = Object.keys(BOT_SETTINGS)

/**
 * Проверить и нормализовать значение настройки.
 * Возвращает { value } или { error: 'empty' | 'too_long' | 'unknown_key', max? }.
 */
export function normalizeSettingValue(key, raw) {
  const def = BOT_SETTINGS[key]
  if (!def) return { error: 'unknown_key' }
  let value = String(raw ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, '')
  value = def.html ? sanitizeTelegramHtml(value) : value.replace(/\s+/gu, ' ').trim()
  if (!value) return { error: 'empty' }
  if (value.length > def.max) return { error: 'too_long', max: def.max }
  return { value }
}
