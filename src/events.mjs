/**
 * События из материалов: даты зачётов, экзаменов, консультаций, дедлайнов и т.п.
 * Нейросеть возвращает их в карточке, а здесь мы строго проверяем и приводим к одному виду,
 * чтобы мусорный ответ модели не попал в базу и в /dates.
 */
import { truncateText } from './text.mjs'

const MSK_OFFSET_MS = 3 * 3600 * 1000
const MAX_EVENTS = 5
const MAX_SUBJECT = 60
const MAX_PLACE = 80

const MONTH_BY_PREFIX = {
  янв: 1, фев: 2, мар: 3, апр: 4, май: 5, мая: 5, июн: 6, июл: 7,
  авг: 8, сен: 9, окт: 10, ноя: 11, дек: 12,
}

const KIND_LABELS = {
  'зачёт': 'Зачёт',
  'экзамен': 'Экзамен',
  'консультация': 'Консультация',
  'пересдача': 'Пересдача',
  'дедлайн': 'Дедлайн',
  'контрольная': 'Контрольная',
  'защита': 'Защита',
  'занятие': 'Занятие',
  'тест': 'Тест',
  'другое': 'Событие',
}

const MONTH_GENITIVE = [
  'января', 'февраля', 'марта', 'апреля', 'мая', 'июня',
  'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря',
]

function clean(value, max) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max)
}

function pad2(value) {
  return String(value).padStart(2, '0')
}

export function normalizeEventKind(value) {
  const raw = String(value ?? '').trim().toLowerCase()
  if (!raw) return 'другое'
  if (/экзамен|exam/iu.test(raw)) return 'экзамен'
  if (/зач[её]т|credit/iu.test(raw)) return 'зачёт'
  if (/консультац|consult/iu.test(raw)) return 'консультация'
  if (/пересдач/iu.test(raw)) return 'пересдача'
  if (/дедлайн|deadline|срок\s+сдачи|сдать\s+до/iu.test(raw)) return 'дедлайн'
  if (/контрольн/iu.test(raw)) return 'контрольная'
  if (/защит/iu.test(raw)) return 'защита'
  if (/занят|лекц|семинар/iu.test(raw)) return 'занятие'
  if (/тест|quiz/iu.test(raw)) return 'тест'
  return 'другое'
}

/**
 * Дата события → YYYY-MM-DD. Принимаем ISO, ДД.ММ.ГГГГ и «15 января 2027».
 * Если год не указан — берём ближайшую будущую дату (зачёт в декабре на январь — это следующий год).
 */
export function normalizeEventDate(value, now = new Date()) {
  const raw = String(value ?? '').trim()
  if (!raw) return ''
  let year = 0
  let month = 0
  let day = 0

  let match = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s].*)?$/u.exec(raw)
  if (match) {
    year = Number(match[1]); month = Number(match[2]); day = Number(match[3])
  }
  if (!year) {
    match = /^(\d{1,2})[./-](\d{1,2})(?:[./-](\d{2,4}))?$/u.exec(raw)
    if (match) {
      day = Number(match[1]); month = Number(match[2])
      if (match[3]) year = Number(match[3]) < 100 ? 2000 + Number(match[3]) : Number(match[3])
    }
  }
  if (!year && !month) {
    match = /^(\d{1,2})\s+([А-Яа-яЁё]+)(?:\s+(\d{4}))?$/u.exec(raw)
    if (match) {
      const prefix = match[2].toLowerCase().slice(0, 3)
      const found = MONTH_BY_PREFIX[prefix]
      if (found) {
        day = Number(match[1]); month = found
        if (match[3]) year = Number(match[3])
      }
    }
  }
  if (!month || !day) return ''

  const shift = new Date(now.getTime() + MSK_OFFSET_MS)
  const todayUtc = Date.UTC(shift.getUTCFullYear(), shift.getUTCMonth(), shift.getUTCDate())
  if (!year) {
    year = shift.getUTCFullYear()
    if (Date.UTC(year, month - 1, day) < todayUtc) year += 1
  }
  if (year < 2020 || year > 2100) return ''
  const check = new Date(Date.UTC(year, month - 1, day))
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return ''
  return `${year}-${pad2(month)}-${pad2(day)}`
}

export function normalizeEventTime(value) {
  const raw = String(value ?? '').trim()
  if (!raw) return ''
  const match = /^(\d{1,2})(?:[:.](\d{1,2}))?/u.exec(raw)
  if (!match) return ''
  const hours = Number(match[1])
  const minutes = match[2] === undefined ? 0 : Number(match[2])
  if (!Number.isInteger(hours) || hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return ''
  return `${pad2(hours)}:${pad2(minutes)}`
}

/**
 * Строгая нормализация массива событий из JSON нейросети.
 * Нужна хотя бы дата или время: «Зачёт по истории в 10:35» — валидное событие без даты,
 * а вот пустой объект или «зачёт» без даты и времени не сохраняем.
 */
export function normalizeEvents(input, { now = new Date(), limit = MAX_EVENTS } = {}) {
  let list = input
  if (list && typeof list === 'object' && !Array.isArray(list)) list = [list]
  if (!Array.isArray(list)) return []
  const result = []
  const seen = new Set()
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const date = normalizeEventDate(item.date ?? item.when, now)
    const time = normalizeEventTime(item.time)
    const kind = normalizeEventKind(item.kind ?? item.type)
    if (!date && (!time || kind === 'другое')) continue
    const event = {
      kind,
      subject: clean(item.subject, MAX_SUBJECT),
      date,
      time,
      place: clean(item.place ?? item.room, MAX_PLACE),
    }
    const key = `${event.kind}|${event.date}|${event.time}`
    if (seen.has(key)) continue
    seen.add(key)
    result.push(event)
    if (result.length >= limit) break
  }
  return result
}

/**
 * Защита от выдуманных дат: модель иногда добавляет «сегодняшнюю» дату к событию,
 * где названо только время («зачёт по истории 10:35»). Оставляем дату/время события,
 * только если они действительно встречаются в исходном тексте материала.
 * Дата/время, которых нет в тексте, отбрасываются; событие без них не сохраняется.
 */
export function groundEventsToText(input, text, { now = new Date(), limit = MAX_EVENTS } = {}) {
  const events = normalizeEvents(input, { now, limit })
  const source = String(text ?? '').toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim()
  if (!source) return []
  const shift = new Date(now.getTime() + MSK_OFFSET_MS)
  const todayMs = Date.UTC(shift.getUTCFullYear(), shift.getUTCMonth(), shift.getUTCDate())
  const dayIso = offsetDays => new Date(todayMs + offsetDays * 86400000).toISOString().slice(0, 10)
  const hasWord = word => new RegExp(`(^|[^а-яё])${word}(?![а-яё])`, 'u').test(source)

  const hasDate = iso => {
    const [year, month, day] = iso.split('-').map(Number)
    if (source.includes(iso)) return true
    // «сегодня», «завтра», «послезавтра» — тоже дата, если модель верно перевела её в ISO.
    if ((hasWord('сегодня') && iso === dayIso(0))
      || (hasWord('завтра') && iso === dayIso(1))
      || (hasWord('послезавтра') && iso === dayIso(2))) return true
    const numeric = new RegExp(`(^|[^\\d])0?${day}\\s*[./-]\\s*0?${month}(?:\\s*[./-]\\s*(\\d{2,4}))?(?![\\d])`, 'u')
    const numericMatch = numeric.exec(source)
    if (numericMatch) {
      const found = numericMatch[2]
      if (!found) return true
      const fullYear = found.length === 2 ? 2000 + Number(found) : Number(found)
      if (fullYear === year) return true
    }
    const monthName = MONTH_GENITIVE[month - 1] || ''
    if (monthName) {
      const stem = monthName.slice(0, 3)
      const named = new RegExp(`(^|[^\\d])0?${day}\\s+${stem}[а-яё]*(?:\\s+(\\d{4}))?(?![\\d])`, 'u')
      const namedMatch = named.exec(source)
      if (namedMatch) {
        if (!namedMatch[2] || Number(namedMatch[2]) === year) return true
      }
    }
    return false
  }

  const hasTime = time => {
    const [hours, minutes] = time.split(':').map(Number)
    const colon = new RegExp(`(^|[^\\d])0?${hours}\\s*[:.]\\s*0?${minutes}(?![\\d])`, 'u')
    if (colon.test(source)) return true
    if (minutes === 0) {
      const word = new RegExp(`(^|[^\\d])0?${hours}\\s*(?:час(?:ов|а)?|ч\\.?)(?![а-яё])`, 'u')
      if (word.test(source)) return true
    }
    return false
  }

  const result = []
  const seen = new Set()
  for (const event of events) {
    const date = event.date && hasDate(event.date) ? event.date : ''
    const time = event.time && hasTime(event.time) ? event.time : ''
    if (!date && (!time || event.kind === 'другое')) continue
    const key = `${event.kind}|${date}|${time}`
    if (seen.has(key)) continue
    seen.add(key)
    result.push({ ...event, date, time })
    if (result.length >= limit) break
  }
  return result
}

export function formatDateRu(iso) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(String(iso || ''))
  if (!match) return String(iso || '')
  const month = Number(match[2])
  const name = MONTH_GENITIVE[month - 1] || ''
  return `${Number(match[3])} ${name} ${match[1]}`.replace(/\s+/g, ' ').trim()
}

export function formatDateNumeric(iso) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(String(iso || ''))
  if (!match) return String(iso || '')
  return `${match[3]}.${match[2]}.${match[1]}`
}

export function eventKindLabel(kind) {
  return KIND_LABELS[kind] || KIND_LABELS['другое']
}

/**
 * Дательный падеж для «по предмету»: «по истории», «по физике», «по математическому анализу».
 * Простая эвристика для типичных названий предметов; аббревиатуры (БЖЧ, SQL) не меняем.
 */
function inflectWord(word) {
  if (!word || !/^[А-Яа-яЁё-]+$/u.test(word) || word.length < 3) return word
  if (/^[А-ЯЁA-Z]{2,}$/u.test(word)) return word
  const tail = word.slice(-2).toLowerCase()
  const last = word.slice(-1).toLowerCase()
  if (/(ый|ой)$/u.test(tail)) return `${word.slice(0, -2)}ому`
  if (tail === 'ий') {
    const stem = word.slice(0, -2)
    const final = stem.slice(-1).toLowerCase()
    return `${stem}${'кгхжшчщ'.includes(final) ? 'ому' : 'ему'}`
  }
  if (tail === 'ая') return `${word.slice(0, -2)}ой`
  if (tail === 'яя') return `${word.slice(0, -2)}ей`
  if (tail === 'ое') return `${word.slice(0, -2)}ому`
  if (tail === 'ее') return `${word.slice(0, -2)}ему`
  if (tail === 'ые') return `${word.slice(0, -2)}ым`
  if (tail === 'ия') return `${word.slice(0, -2)}ии`
  if (tail === 'ие') return `${word.slice(0, -2)}ию`
  if (tail === 'ка' || tail === 'га' || tail === 'ха' || tail === 'жа' || tail === 'ша' || tail === 'ча' || tail === 'ща') {
    return `${word.slice(0, -1)}е`
  }
  if (last === 'а') return `${word.slice(0, -1)}е`
  if (last === 'я') return `${word.slice(0, -1)}е`
  if (last === 'о') return `${word.slice(0, -1)}у`
  if (last === 'й') return `${word.slice(0, -1)}ю`
  if (last === 'ь') return `${word.slice(0, -1)}ю`
  if ('бвгджзклмнпрстфхцчшщ'.includes(last)) return `${word}у`
  return word
}

function dativeWord(word) {
  const inflected = inflectWord(word)
  // «История» → «по истории», «Математический анализ» → «по математическому анализу»;
  // аббревиатуры (БЖЧ, SQL) и латиницу не трогаем.
  return /^[А-ЯЁ][а-яё]/.test(word)
    ? `${inflected.charAt(0).toLowerCase()}${inflected.slice(1)}`
    : inflected
}

function subjectDative(subject) {
  const words = String(subject || '').trim().split(/\s+/).filter(Boolean)
  if (!words.length) return ''
  // «Математический анализ» — прилагательное + существительное, склоняем оба слова.
  // «История России» — существительное + зависимое слово, склоняем только первое.
  const adjectival = /(ый|ий|ой|ая|яя|ое|ее|ые|ие)$/iu.test(words[0])
  return words.map((word, index) => (index === 0 || adjectival) ? dativeWord(word) : word).join(' ')
}

/** Строка для карточки, листинга и /dates: «📅 Зачёт по БЖЧ: 15 января 2027, 10:00 · ауд. 305». */
export function formatEventLine(event, { withIcon = true } = {}) {
  if (!event || (!event.date && !event.time)) return ''
  const kind = eventKindLabel(event.kind)
  const subject = event.subject ? ` по ${subjectDative(event.subject)}` : ''
  const when = event.date
    ? `${formatDateRu(event.date)}${event.time ? `, ${event.time}` : ''}`
    : `время ${event.time} (дата не указана)`
  const place = event.place ? ` · ${event.place}` : ''
  return `${withIcon ? '📅 ' : ''}${kind}${subject}: ${when}${place}`
}

/** Текст события для поисковой строки и эмбеддинга (без эмодзи). */
export function eventSearchLine(event) {
  if (!event || (!event.date && !event.time)) return ''
  const kind = eventKindLabel(event.kind)
  const subject = event.subject ? ` по ${subjectDative(event.subject)}` : ''
  const when = event.date
    ? `${formatDateNumeric(event.date)}${event.time ? `, ${event.time}` : ''}`
    : `${event.time} (дата не указана)`
  const place = event.place ? `, ${event.place}` : ''
  return `${kind}${subject}: ${when}${place}`
}

const EVENT_KEYWORD = /(зач[её]т|экзамен|пересдач|консультац|дедлайн|контрольн|защит[аы]|сесси[яи]|расписани[ея]|срок\s+сдачи|сдать\s+до)/iu
// Дата или время: «зачёт по истории 10:35» — тоже информация о событии, даже если дату не назвали.
const EVENT_DATE_HINT = /(\b\d{1,2}[./]\d{1,2}(?:[./]\d{2,4})?\b|\b\d{4}-\d{2}-\d{2}\b|\b\d{1,2}\s+(?:январ|феврал|март|апрел|ма[йя]|июн|июл|август|сентябр|октябр|ноябр|декабр)[а-яё]*|\b\d{1,2}:\d{2}\b)/iu
// \b не работает после кириллицы в JS-регэкспе, поэтому проверяем границу слова явно.
const QUESTION_OR_SEARCH_START = /^(скинь|скиньте|пришли|пришлите|дай|дайте|покажи|покажите|найди|найдите|поищи|поищите|что|когда|где|как|какой|какая|какое|какие|есть\s+ли|расскажи|расскажите|напомни|напомните|подскажи|подскажите|почему|зачем|сколько|кто|куда)(?=\s|$|[,.!?;:])/iu

/**
 * Похоже ли обычное сообщение автора на объявление о событии (зачёт, экзамен, дедлайн), а не на поисковый запрос.
 * Нужно, чтобы «Зачёт по БЖЧ 15 января в 10:00, ауд. 305» и «Зачёт по истории 10:35»
 * сохранялись как материал без команды /add, а «когда зачёт по БЖЧ» оставалось поиском.
 */
export function looksLikeEventNotice(text) {
  const value = String(text ?? '').trim()
  if (value.length < 8 || value.length > 8000) return false
  if (/[?？]/u.test(value)) return false
  if (QUESTION_OR_SEARCH_START.test(value)) return false
  if (!EVENT_KEYWORD.test(value)) return false
  return EVENT_DATE_HINT.test(value)
}

/** Короткая выжимка события для отчётов/логов (не для пользователя). */
export function eventSummary(events) {
  return (Array.isArray(events) ? events : []).map(event => truncateText(eventSearchLine(event), 80)).join('; ')
}
