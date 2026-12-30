/** D1 + R2: пользователи, роли, материалы, черновики, лимиты и приватные файлы. */
import { escapeLike, textSimilarity } from './text.mjs'
import { OTHER_ROOT } from './folders.mjs'

// Telegram Bot API не даёт удалять сообщения старше 48 часов, поэтому записи старше этого
// срока для уборки бесполезны и удаляются cron.
const BOT_MESSAGE_TRACKING_MS = 48 * 60 * 60 * 1000

function parseJsonList(raw) {
  try {
    const value = JSON.parse(String(raw ?? '[]'))
    return Array.isArray(value) ? value.map(String) : []
  } catch {
    return []
  }
}

function parseEvents(raw) {
  try {
    const value = JSON.parse(String(raw ?? '[]'))
    return Array.isArray(value) ? value.filter(item => item && typeof item === 'object') : []
  } catch {
    return []
  }
}

function rowToMaterial(row) {
  if (!row) return null
  return {
    ...row,
    id: Number(row.id),
    category_id: row.category_id === null || row.category_id === undefined ? null : Number(row.category_id),
    tags: parseJsonList(row.tags),
    events: parseEvents(row.events),
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at),
  }
}

function rowToFile(row) {
  return { ...row, id: Number(row.id), material_id: Number(row.material_id), size: Number(row.size), ord: Number(row.ord) }
}

function rowToPendingFile(row) {
  return { ...row, id: Number(row.id), size: Number(row.size) }
}

export function createStore({ db, bucket, kv = null }) {
  if (!db) throw new Error('D1 binding is not configured')
  const kvStorage = kv || null

  const args = values => values.map(value => (value === undefined ? null : value))
  async function all(sql, ...params) {
    const result = await db.prepare(sql).bind(...args(params)).all()
    return Array.isArray(result?.results) ? result.results : []
  }
  async function first(sql, ...params) {
    return (await db.prepare(sql).bind(...args(params)).first()) ?? null
  }
  async function run(sql, ...params) {
    return db.prepare(sql).bind(...args(params)).run()
  }
  function changes(info) {
    return Number(info?.meta?.changes ?? info?.changes ?? 0)
  }

  /**
   * Ограничение выборки активным семестром: путь должен начинаться с «<семестр> / »
   * или быть ровно «<семестр>». Старые записи без семестра переносит миграция 0008,
   * поэтому подстрочные эвристики здесь не нужны.
   */
  function semesterFilter(semester, column = 'category_path', includeOther = false) {
    const label = String(semester || '').trim()
    if (!label) return { sql: '', params: [] }
    if (includeOther) {
      // Рабочая область + общая папка «Прочее»: нужно для проверки дубликатов, чтобы один и тот
      // же файл или ссылка не сохранялись второй раз в «Прочее» или из «Прочего» в семестр.
      return {
        sql: ` AND (${column} = ? OR ${column} LIKE ? OR ${column} = ? OR ${column} LIKE ?)`,
        params: [label, `${label} / %`, OTHER_ROOT, `${OTHER_ROOT} / %`],
      }
    }
    return {
      sql: ` AND (${column} = ? OR ${column} LIKE ?)`,
      params: [label, `${label} / %`],
    }
  }

  // ---------- R2 ----------
  function bytesToArrayBuffer(value) {
    const bytes = value instanceof Uint8Array ? value : new Uint8Array(value)
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
  }

  async function putObject(key, bytes, contentType = 'application/octet-stream') {
    if (bucket) {
      await bucket.put(key, bytes, { httpMetadata: { contentType } })
      return
    }
    // Резервный путь: Cloudflare KV (значение до 25 МиБ, файлы Telegram — до 20 МБ).
    if (kvStorage) {
      const options = { metadata: { contentType } }
      if (String(key).startsWith('staging/')) options.expirationTtl = 24 * 60 * 60
      await kvStorage.put(key, bytesToArrayBuffer(bytes), options)
      return
    }
    throw new Error('Object storage (R2 or KV) is not configured')
  }

  async function getObjectBytes(key) {
    if (bucket) {
      const object = await bucket.get(key)
      if (!object) return null
      const buffer = await object.arrayBuffer()
      return buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer)
    }
    if (kvStorage) {
      const buffer = await kvStorage.get(key, 'arrayBuffer')
      if (!buffer) return null
      return buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer)
    }
    throw new Error('Object storage (R2 or KV) is not configured')
  }

  async function deleteObject(key) {
    if (bucket) {
      await bucket.delete(key)
      return
    }
    if (kvStorage) await kvStorage.delete(key)
  }

  async function deleteObjects(keys) {
    for (const key of new Set((keys || []).filter(Boolean))) {
      try { await deleteObject(key) } catch { console.warn('R2 cleanup failed') }
    }
  }

  async function removeStaging(files) {
    await deleteObjects((files || []).map(file => file.r2_key).filter(key => String(key).startsWith('staging/')))
  }

  // ---------- users / roles / subscriptions ----------
  async function ensureUser(chatId, from = {}, nowMs = Date.now()) {
    const id = String(chatId)
    const firstName = String(from.first_name || '').trim().slice(0, 80)
    const username = String(from.username || '').replace(/^@/, '').trim().toLowerCase().slice(0, 64)
    await run(
      `INSERT INTO users (chat_id, first_name, username, role, allowed, created_at, last_seen)
       VALUES (?, ?, ?, 'reader', 0, ?, ?)
       ON CONFLICT(chat_id) DO UPDATE SET
         first_name = excluded.first_name,
         username = excluded.username,
         last_seen = excluded.last_seen`,
      id, firstName, username, nowMs, nowMs,
    )
    return getUser(id)
  }

  async function getUser(chatId) {
    return first('SELECT * FROM users WHERE chat_id = ?', String(chatId))
  }

  async function findUserByUsername(username) {
    const value = String(username || '').replace(/^@/, '').trim().toLowerCase()
    if (!value) return null
    return first('SELECT * FROM users WHERE username = ? ORDER BY last_seen DESC LIMIT 1', value)
  }

  async function listUsers(limit = 50) {
    return all(
      `SELECT u.chat_id, u.first_name, u.username, u.role, u.allowed, u.last_seen,
              COALESCE(s.enabled, 0) AS notify
       FROM users u LEFT JOIN subscriptions s ON s.chat_id = u.chat_id
       ORDER BY u.last_seen DESC LIMIT ?`,
      limit,
    )
  }

  /** Белый список бота: администратор добавляется в движке, здесь — явно допущенные и авторы. */
  async function listWhitelistedUsers(limit = 100) {
    return all(
      `SELECT chat_id, first_name, username, role, allowed
       FROM users
       WHERE allowed = 1 OR role = 'author'
       ORDER BY last_seen DESC LIMIT ?`,
      Math.max(1, Math.min(200, Number(limit) || 100)),
    )
  }

  async function setAuthor(chatId, enabled) {
    const info = enabled
      ? await run("UPDATE users SET role = 'author', allowed = 1 WHERE chat_id = ?", String(chatId))
      : await run("UPDATE users SET role = 'reader' WHERE chat_id = ?", String(chatId))
    return changes(info)
  }

  async function setAllowed(chatId, allowed) {
    const info = allowed
      ? await run('UPDATE users SET allowed = 1 WHERE chat_id = ?', String(chatId))
      : await run("UPDATE users SET allowed = 0, role = CASE WHEN role = 'admin' THEN 'admin' ELSE 'reader' END WHERE chat_id = ?", String(chatId))
    return changes(info)
  }

  async function getNotify(chatId) {
    const row = await first('SELECT enabled FROM subscriptions WHERE chat_id = ?', String(chatId))
    return Number(row?.enabled) === 1
  }

  async function setNotify(chatId, enabled, nowMs) {
    await run(
      `INSERT INTO subscriptions (chat_id, enabled, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(chat_id) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at`,
      String(chatId), enabled ? 1 : 0, nowMs,
    )
  }

  async function getSubscribers() {
    return all(
      `SELECT u.* FROM subscriptions s
       JOIN users u ON u.chat_id = s.chat_id
       WHERE s.enabled = 1
       ORDER BY u.chat_id`,
    )
  }

  // ---------- categories / materials ----------
  async function upsertCategory(fields = {}, nowMs = Date.now()) {
    const semester = String(fields.semester || '').trim().slice(0, 50)
    const subject = String(fields.subject || '').trim().slice(0, 60)
    const work = String(fields.work || '').trim().slice(0, 60)
    const type = String(fields.type || '').trim().slice(0, 40)
    const parts = [semester, subject, work, type].filter(Boolean)
    if (!parts.length) return { id: null, path: 'Без категории' }
    const path = parts.join(' / ')
    await run(
      `INSERT INTO categories (path, semester, subject, work, type, created_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(path) DO NOTHING`,
      path, semester, subject, work, type, nowMs,
    )
    const row = await first('SELECT id, path FROM categories WHERE path = ?', path)
    return { id: row ? Number(row.id) : null, path }
  }

  async function createMaterial(data = {}, nowMs = Date.now()) {
    const createdAt = data.created_at ?? nowMs
    const result = await db.prepare(
      `INSERT INTO materials
        (title, summary, description, content, kind, url, category_id, category_path, tags, events,
         author_id, author_name, search_text, ai_status, vector_status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        RETURNING id`,
    ).bind(...args([
      String(data.title || ''), String(data.summary || ''), String(data.description || ''),
      String(data.content || ''), String(data.kind || 'note'), String(data.url || ''),
      data.category_id ?? null, String(data.category_path || 'Без категории'), JSON.stringify(data.tags || []),
      JSON.stringify(Array.isArray(data.events) ? data.events : []),
      String(data.author_id || ''), String(data.author_name || ''), String(data.search_text || ''),
      String(data.ai_status || 'pending'), String(data.vector_status || 'none'), createdAt, data.updated_at ?? createdAt,
    ])).all()
    return Number(result?.results?.[0]?.id)
  }

  const MATERIAL_FIELDS = new Set([
    'title', 'summary', 'description', 'content', 'url', 'category_id', 'category_path',
    'tags', 'events', 'search_text', 'ai_status', 'vector_status', 'updated_at',
  ])

  async function updateMaterial(id, patch = {}) {
    const sets = []
    const params = []
    for (const [key, value] of Object.entries(patch)) {
      if (!MATERIAL_FIELDS.has(key)) continue
      sets.push(`${key} = ?`)
      params.push((key === 'tags' || key === 'events') && Array.isArray(value) ? JSON.stringify(value) : value)
    }
    if (!sets.length) return 0
    params.push(Number(id))
    const info = await run(`UPDATE materials SET ${sets.join(', ')} WHERE id = ?`, ...params)
    return changes(info)
  }

  async function addMaterialFiles(materialId, files = [], nowMs = Date.now()) {
    for (const [index, file] of files.entries()) {
      await run(
        `INSERT INTO material_files
          (material_id, file_id, file_unique_id, file_name, mime, size, r2_key, sha256, kind, ord, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        Number(materialId), String(file.file_id), String(file.file_unique_id || ''), String(file.file_name || 'file'),
        String(file.mime || 'application/octet-stream'), Number(file.size) || 0, String(file.r2_key),
        String(file.sha256), String(file.kind || 'document'), index, nowMs,
      )
    }
  }

  async function getMaterialFiles(materialId) {
    const rows = await all('SELECT * FROM material_files WHERE material_id = ? ORDER BY ord, id', Number(materialId))
    return rows.map(rowToFile)
  }

  async function getMaterial(id) {
    const row = await first('SELECT * FROM materials WHERE id = ?', Number(id))
    if (!row) return null
    const material = rowToMaterial(row)
    material.files = await getMaterialFiles(material.id)
    return material
  }

  async function getMaterialsByIds(ids = [], options = {}) {
    const clean = [...new Set(ids.map(Number).filter(Number.isInteger).filter(id => id > 0))]
    if (!clean.length) return []
    const placeholders = clean.map(() => '?').join(', ')
    const scope = semesterFilter(options.semester)
    const rows = await all(`SELECT * FROM materials WHERE id IN (${placeholders})${scope.sql}`, ...clean, ...scope.params)
    return rows.map(rowToMaterial)
  }

  async function getRecentMaterials(limit = 3, options = {}) {
    const scope = semesterFilter(options.semester)
    const rows = await all(`SELECT * FROM materials WHERE 1 = 1${scope.sql} ORDER BY id DESC LIMIT ?`, ...scope.params, Number(limit))
    return rows.map(rowToMaterial)
  }

  /** Все материалы с файлами — для листинга (/files) и экспорта (/export). Сортировка по номеру. */
  async function listAllMaterials(options = {}) {
    const scope = semesterFilter(options.semester)
    const rows = await all(`SELECT * FROM materials WHERE 1 = 1${scope.sql} ORDER BY id`, ...scope.params)
    const materials = rows.map(rowToMaterial)
    const byId = new Map(materials.map(material => [material.id, material]))
    for (const material of materials) material.files = []
    const files = await all('SELECT * FROM material_files ORDER BY material_id, ord, id')
    for (const row of files) {
      const material = byId.get(Number(row.material_id))
      if (material) material.files.push(rowToFile(row))
    }
    return materials
  }

  async function findExistingMaterialBySha(sha256, options = {}) {
    const scope = semesterFilter(options.semester, 'm.category_path', true)
    const row = await first(
      `SELECT m.id, m.title FROM material_files f
       JOIN materials m ON m.id = f.material_id
       WHERE f.sha256 = ?${scope.sql} ORDER BY m.id LIMIT 1`,
      String(sha256), ...scope.params,
    )
    return row ? { id: Number(row.id), title: row.title } : null
  }

  async function findMaterialByUrl(url, options = {}) {
    const value = String(url || '').trim()
    if (!value) return null
    // По умолчанию — только активный семестр (поиск по ссылке); «Прочее» добавляется
    // лишь для проверки дубликатов при сохранении (includeOther: true).
    const scope = semesterFilter(options.semester, 'category_path', Boolean(options.includeOther))
    const row = await first(`SELECT id, title, url FROM materials WHERE url = ?${scope.sql} ORDER BY id LIMIT 1`, value, ...scope.params)
    return row ? { id: Number(row.id), title: row.title, url: row.url } : null
  }

  /** Ищем почти дословный повтор среди заметок и ссылок (Jaccard по основам ≥ порога). */
  async function findSimilarTextMaterial(text, threshold = 0.88, options = {}) {
    const scope = semesterFilter(options.semester, 'category_path', true)
    const rows = await all(
      `SELECT id, title, description, content, kind FROM materials WHERE kind IN ('note', 'link')${scope.sql} ORDER BY id DESC LIMIT 500`,
      ...scope.params,
    )
    let best = null
    for (const row of rows) {
      const existing = `${row.description || ''}\n${row.content || ''}`.trim() || row.title || ''
      const score = textSimilarity(text, existing)
      if (score >= threshold && (!best || score > best.similarity)) {
        best = { id: Number(row.id), title: row.title, similarity: score }
      }
    }
    return best
  }

  async function deleteMaterial(id) {
    const materialId = Number(id)
    const files = await all('SELECT r2_key FROM material_files WHERE material_id = ?', materialId)
    await run('DELETE FROM material_files WHERE material_id = ?', materialId)
    const info = await run('DELETE FROM materials WHERE id = ?', materialId)
    if (!changes(info)) return { deleted: false, keys: [] }
    const keys = [...new Set(files.map(file => file.r2_key))]
    for (const key of keys) {
      const shared = await first('SELECT 1 AS present FROM material_files WHERE r2_key = ? LIMIT 1', key)
      if (!shared) {
        try { await deleteObject(key) } catch { console.warn('R2 delete failed') }
      }
    }
    return { deleted: true, keys }
  }

  /** FTS5 с подстраховкой LIKE. Ошибка FTS не роняет поиск. */
  async function lexicalSearch(terms, ftsQuery, limit = 24, options = {}) {
    const safeTerms = (terms || []).filter(Boolean)
    if (!safeTerms.length) return []
    const ftsScope = semesterFilter(options.semester, 'm.category_path')
    const likeScope = semesterFilter(options.semester)
    let rows = []
    if (ftsQuery) {
      try {
        rows = await all(
          `SELECT m.* FROM materials_fts
           JOIN materials m ON m.id = materials_fts.rowid
           WHERE materials_fts MATCH ?${ftsScope.sql}
           ORDER BY bm25(materials_fts) LIMIT ?`,
          ftsQuery, ...ftsScope.params, Number(limit),
        )
      } catch {
        console.warn('FTS query failed, switching to LIKE')
        rows = []
      }
    }
    if (!rows.length) {
      const conditions = safeTerms.map(() => "search_text LIKE ? ESCAPE '\\'").join(' OR ')
      const patterns = safeTerms.map(term => `%${escapeLike(term)}%`)
      rows = await all(
        `SELECT * FROM materials WHERE (${conditions})${likeScope.sql} ORDER BY created_at DESC, id DESC LIMIT ?`,
        ...patterns, ...likeScope.params, Number(limit),
      )
    }
    return rows.map(rowToMaterial)
  }

  // ---------- pending drafts (D1, переживают перезапуск воркера) ----------
  async function getPending(chatId) {
    const row = await first('SELECT * FROM pending_uploads WHERE chat_id = ?', String(chatId))
    if (!row) return null
    const files = await all('SELECT * FROM pending_files WHERE chat_id = ? ORDER BY id', String(chatId))
    return { ...row, files: files.map(rowToPendingFile) }
  }

  /** Атомарно забираем черновик: DELETE ... RETURNING выбирает ровно один обработчик. */
  async function takePending(chatId) {
    const result = await db.prepare('DELETE FROM pending_uploads WHERE chat_id = ? RETURNING *').bind(String(chatId)).all()
    const row = result?.results?.[0]
    if (!row) return null
    const files = await all('SELECT * FROM pending_files WHERE chat_id = ? ORDER BY id', String(chatId))
    await run('DELETE FROM pending_files WHERE chat_id = ?', String(chatId))
    return { ...row, files: files.map(rowToPendingFile) }
  }

  /** Отменить/заменить черновик и убрать временные объекты R2. */
  async function discardPending(chatId) {
    const pending = await takePending(chatId)
    if (pending) await removeStaging(pending.files)
    return pending
  }

  async function startPendingNote(chatId, { authorId, authorName = '', nowMs, expiresAt }) {
    await discardPending(chatId)
    await run(
      `INSERT INTO pending_uploads (chat_id, author_id, author_name, media_group_id, kind, caption, claimed_at, created_at, expires_at)
       VALUES (?, ?, ?, NULL, 'note', '', ?, ?, ?)
       ON CONFLICT(chat_id) DO UPDATE SET
         author_id = excluded.author_id, author_name = excluded.author_name, media_group_id = NULL,
         kind = 'note', caption = '', claimed_at = excluded.claimed_at,
         created_at = excluded.created_at, expires_at = excluded.expires_at`,
      String(chatId), String(authorId), String(authorName), nowMs, nowMs, expiresAt,
    )
  }

  /** Вставить ожидание описания для одного файла. Старый черновик вызывает discardPending до скачивания. */
  async function startPendingFile(chatId, { authorId, authorName = '', nowMs, expiresAt }, file) {
    await run(
      `INSERT INTO pending_uploads (chat_id, author_id, author_name, media_group_id, kind, caption, claimed_at, created_at, expires_at)
       VALUES (?, ?, ?, NULL, 'files', '', ?, ?, ?)
       ON CONFLICT(chat_id) DO UPDATE SET
         author_id = excluded.author_id, author_name = excluded.author_name, media_group_id = NULL,
         kind = 'files', caption = '', claimed_at = excluded.claimed_at,
         created_at = excluded.created_at, expires_at = excluded.expires_at`,
      String(chatId), String(authorId), String(authorName), nowMs, nowMs, expiresAt,
    )
    await run('DELETE FROM pending_files WHERE chat_id = ?', String(chatId))
    await insertPendingFile(chatId, null, file)
  }

  async function insertPendingFile(chatId, mediaGroupId, file) {
    await run(
      `INSERT INTO pending_files
        (chat_id, media_group_id, file_id, file_unique_id, file_name, mime, size, kind, sha256, r2_key, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      String(chatId), mediaGroupId || null, String(file.file_id), String(file.file_unique_id || ''),
      String(file.file_name || 'file'), String(file.mime || 'application/octet-stream'), Number(file.size) || 0,
      String(file.kind || 'document'), String(file.sha256), String(file.r2_key), file.created_at || Date.now(),
    )
  }

  /** Начать/продолжить сбор альбома. Чужой активный черновик отменяется вместе со staging. */
  async function ensureAlbumPending(chatId, { authorId, authorName = '', mediaGroupId, nowMs, expiresAt }) {
    if (!mediaGroupId) throw new Error('mediaGroupId is required')
    let current = await getPending(chatId)
    if (current && current.media_group_id === String(mediaGroupId)) return current
    if (current) {
      await discardPending(chatId)
      current = null
    }
    await run(
      `INSERT INTO pending_uploads (chat_id, author_id, author_name, media_group_id, kind, caption, claimed_at, created_at, expires_at)
       VALUES (?, ?, ?, ?, 'album', '', NULL, ?, ?)
       ON CONFLICT(chat_id) DO NOTHING`,
      String(chatId), String(authorId), String(authorName), String(mediaGroupId), nowMs, expiresAt,
    )
    current = await getPending(chatId)
    if (!current) throw new Error('pending album was not created')
    return current
  }

  async function addPendingFile(chatId, mediaGroupId, file, maxFiles = 10) {
    const row = await first('SELECT COUNT(*) AS count FROM pending_files WHERE chat_id = ?', String(chatId))
    if (Number(row?.count || 0) >= maxFiles) return false
    await insertPendingFile(chatId, mediaGroupId, file)
    return true
  }

  async function updatePendingCaption(chatId, caption) {
    const value = String(caption || '').trim()
    if (!value) return
    await run('UPDATE pending_uploads SET caption = ? WHERE chat_id = ?', value, String(chatId))
  }

  async function claimAlbum(chatId, mediaGroupId, nowMs) {
    const info = await run(
      "UPDATE pending_uploads SET claimed_at = ? WHERE chat_id = ? AND media_group_id = ? AND kind = 'album' AND claimed_at IS NULL",
      nowMs, String(chatId), String(mediaGroupId),
    )
    return changes(info) === 1
  }

  async function setPendingAwaitingDescription(chatId, nowMs) {
    const info = await run(
      "UPDATE pending_uploads SET kind = 'files', claimed_at = COALESCE(claimed_at, ?) WHERE chat_id = ?",
      nowMs, String(chatId),
    )
    return changes(info) === 1
  }

  // ---------- quotas ----------
  /** Атомарно списываем одну ИИ-операцию; при отказе по общему лимиту возвращаем пользовательскую. */
  async function reserveQuota(chatId, day, perUserLimit, globalLimit) {
    const user = String(chatId)
    let info
    if (perUserLimit > 0) {
      info = await run(
        `INSERT INTO usage (chat_id, day, count) VALUES (?, ?, 1)
         ON CONFLICT(chat_id, day) DO UPDATE SET count = usage.count + 1 WHERE usage.count < ?`,
        user, day, perUserLimit,
      )
      if (!changes(info)) return { allowed: false, reason: 'user', limit: perUserLimit }
    } else {
      await run(
        `INSERT INTO usage (chat_id, day, count) VALUES (?, ?, 1)
         ON CONFLICT(chat_id, day) DO UPDATE SET count = usage.count + 1`,
        user, day,
      )
    }

    if (globalLimit > 0) {
      const global = await run(
        `INSERT INTO global_usage (day, count) VALUES (?, 1)
         ON CONFLICT(day) DO UPDATE SET count = global_usage.count + 1 WHERE global_usage.count < ?`,
        day, globalLimit,
      )
      if (!changes(global)) {
        await run('UPDATE usage SET count = usage.count - 1 WHERE chat_id = ? AND day = ? AND usage.count > 0', user, day)
        return { allowed: false, reason: 'global', limit: globalLimit }
      }
    } else {
      await run(
        `INSERT INTO global_usage (day, count) VALUES (?, 1)
         ON CONFLICT(day) DO UPDATE SET count = global_usage.count + 1`,
        day,
      )
    }
    return { allowed: true }
  }

  // ---------- contact admin ----------
  function rowToContact(row) {
    if (!row) return null
    return {
      ...row,
      id: Number(row.id),
      user_message_id: row.user_message_id == null ? null : Number(row.user_message_id),
      first_message_id: row.first_message_id == null ? null : Number(row.first_message_id),
      delivered: Number(row.delivered) || 0,
      replied_at: row.replied_at == null ? null : Number(row.replied_at),
      created_at: Number(row.created_at),
    }
  }

  async function setContactSession(chatId, expiresAt) {
    await run(
      `INSERT INTO contact_sessions (chat_id, expires_at) VALUES (?, ?)
       ON CONFLICT(chat_id) DO UPDATE SET expires_at = excluded.expires_at`,
      String(chatId), Number(expiresAt),
    )
  }

  async function getContactSession(chatId) {
    return first('SELECT chat_id, expires_at FROM contact_sessions WHERE chat_id = ?', String(chatId))
  }

  async function clearContactSession(chatId) {
    await run('DELETE FROM contact_sessions WHERE chat_id = ?', String(chatId))
  }

  async function countContactMessages(userId, day) {
    const row = await first(
      'SELECT COUNT(*) AS count FROM contact_messages WHERE user_id = ? AND day = ?',
      String(userId), String(day),
    )
    return Number(row?.count || 0)
  }

  async function createContactMessage(data = {}) {
    const createdAt = Number(data.createdAt ?? data.created_at ?? Date.now())
    const result = await db.prepare(
      `INSERT INTO contact_messages
        (user_id, chat_id, username, first_name, kind, content, user_message_id, day, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       RETURNING id`,
    ).bind(...args([
      String(data.userId ?? data.user_id ?? ''),
      String(data.chatId ?? data.chat_id ?? data.userId ?? ''),
      String(data.username || ''),
      String(data.firstName ?? data.first_name ?? ''),
      String(data.kind || 'text'),
      String(data.content || ''),
      data.userMessageId ?? data.user_message_id ?? null,
      String(data.day || ''),
      createdAt,
    ])).all()
    return Number(result?.results?.[0]?.id)
  }

  async function getContactMessage(id) {
    return rowToContact(await first('SELECT * FROM contact_messages WHERE id = ?', Number(id)))
  }

  async function listContactMessages(limit = 10) {
    const rows = await all(
      'SELECT * FROM contact_messages ORDER BY created_at DESC, id DESC LIMIT ?',
      Math.max(1, Math.min(50, Number(limit) || 10)),
    )
    return rows.map(rowToContact)
  }

  async function markContactDelivered(id, firstMessageId) {
    await run(
      'UPDATE contact_messages SET delivered = 1, first_message_id = ? WHERE id = ?',
      firstMessageId ?? null, Number(id),
    )
  }

  async function markContactDeliveryFailed(id) {
    await run('UPDATE contact_messages SET delivered = 0, first_message_id = NULL WHERE id = ?', Number(id))
  }

  async function markContactReplied(id, replyText, nowMs) {
    await run(
      'UPDATE contact_messages SET replied_at = ?, reply_text = ? WHERE id = ?',
      nowMs, String(replyText || ''), Number(id),
    )
  }

  // ---------- настройки оформления (/settings) ----------
  async function getBotSettings() {
    const rows = await all('SELECT key, value FROM bot_settings ORDER BY key')
    const result = {}
    for (const row of rows || []) {
      if (typeof row?.key === 'string' && row.key) result[row.key] = String(row.value ?? '')
    }
    return result
  }

  async function setBotSetting(key, value, nowMs = Date.now()) {
    await run(
      `INSERT INTO bot_settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      String(key), String(value), Number(nowMs),
    )
  }

  async function deleteBotSetting(key) {
    const info = await run('DELETE FROM bot_settings WHERE key = ?', String(key))
    return changes(info)
  }

  async function clearBotSettings() {
    const info = await run('DELETE FROM bot_settings')
    return changes(info)
  }

  // ---------- анонимные поздравления с Новым годом ----------
  async function setNewyearSession(chatId, recipientId, expiresAt) {
    await run(
      `INSERT INTO newyear_sessions (chat_id, recipient_id, expires_at) VALUES (?, ?, ?)
       ON CONFLICT(chat_id) DO UPDATE SET recipient_id = excluded.recipient_id, expires_at = excluded.expires_at`,
      String(chatId), String(recipientId), Number(expiresAt),
    )
  }

  async function getNewyearSession(chatId) {
    return first('SELECT chat_id, recipient_id, expires_at FROM newyear_sessions WHERE chat_id = ?', String(chatId))
  }

  async function clearNewyearSession(chatId) {
    const info = await run('DELETE FROM newyear_sessions WHERE chat_id = ?', String(chatId))
    return changes(info)
  }

  async function countNewyearGreetings(senderId, day) {
    const row = await first(
      'SELECT COUNT(*) AS count FROM newyear_greetings WHERE sender_id = ? AND day = ?',
      String(senderId), String(day),
    )
    return Number(row?.count || 0)
  }

  async function createNewyearGreeting(data = {}) {
    const result = await db.prepare(
      `INSERT INTO newyear_greetings (sender_id, recipient_id, content, delivered, day, created_at)
       VALUES (?, ?, ?, ?, ?, ?)
       RETURNING id`,
    ).bind(...args([
      String(data.senderId ?? data.sender_id ?? ''),
      String(data.recipientId ?? data.recipient_id ?? ''),
      String(data.content || ''),
      Number(data.delivered) === 1 ? 1 : 0,
      String(data.day || ''),
      Number(data.createdAt ?? data.created_at ?? Date.now()),
    ])).all()
    return Number(result?.results?.[0]?.id)
  }

  async function markNewyearDelivered(id, delivered) {
    await run('UPDATE newyear_greetings SET delivered = ? WHERE id = ?', delivered ? 1 : 0, Number(id))
  }

  // ---------- короткая память обычного разговора (режим «чат») ----------
  /**
   * Добавить сообщение диалога и оставить только последние keep сообщений.
   * Жёсткий предел — 10 сообщений на чат, чтобы память диалога не разрасталась.
   */
  async function addChatMessage(chatId, role, content, createdAt = Date.now(), keep = 10) {
    const value = String(content ?? '').trim().slice(0, 4000)
    if (!value) return false
    if (role !== 'user' && role !== 'assistant') return false
    await run(
      'INSERT INTO ai_chat_messages (chat_id, role, content, created_at) VALUES (?, ?, ?, ?)',
      String(chatId), role, value, Number(createdAt) || Date.now(),
    )
    await run(
      `DELETE FROM ai_chat_messages
       WHERE chat_id = ? AND id NOT IN (
         SELECT id FROM ai_chat_messages WHERE chat_id = ? ORDER BY id DESC LIMIT ?
       )`,
      String(chatId), String(chatId), Math.max(2, Math.min(10, Number(keep) || 10)),
    )
    return true
  }

  /** Последние сообщения диалога в хронологическом порядке (старые → новые), не больше 10. */
  async function getChatHistory(chatId, limit = 10) {
    const rows = await all(
      'SELECT role, content, created_at FROM ai_chat_messages WHERE chat_id = ? ORDER BY id DESC LIMIT ?',
      String(chatId), Math.max(1, Math.min(10, Number(limit) || 10)),
    )
    return rows.reverse().map(row => ({
      role: row.role,
      content: String(row.content || ''),
      created_at: Number(row.created_at),
    }))
  }

  async function clearChatHistory(chatId) {
    await run('DELETE FROM ai_chat_messages WHERE chat_id = ?', String(chatId))
  }

  // ---------- окно последних сообщений в личных чатах ----------
  /** Запомнить сообщение (входящее или исходящее) в личном чате, чтобы потом убрать самое старое. */
  async function rememberPrivateMessage(chatId, messageId, createdAt = Date.now()) {
    const id = Number(messageId)
    if (!chatId || !Number.isInteger(id) || id <= 0) return false
    await run(
      // Повторная доставка того же сообщения не должна переставлять его в конец окна.
      'INSERT OR IGNORE INTO private_chat_messages (chat_id, message_id, created_at) VALUES (?, ?, ?)',
      String(chatId), id, Number(createdAt) || Date.now(),
    )
    return true
  }

  /** Записанные сообщения этого личного чата в порядке отправки (старые → новые). */
  async function listPrivateMessages(chatId, limit = 200) {
    const rows = await all(
      'SELECT message_id, created_at FROM private_chat_messages WHERE chat_id = ? ORDER BY rowid LIMIT ?',
      String(chatId), Math.max(1, Math.min(200, Number(limit) || 200)),
    )
    return rows.map(row => ({ message_id: Number(row.message_id), created_at: Number(row.created_at) }))
  }

  /** Убрать из учёта уже удалённые или окончательно неудаляемые сообщения. */
  async function forgetPrivateMessages(chatId, messageIds = []) {
    const ids = messageIds.map(Number).filter(id => Number.isInteger(id) && id > 0)
    if (!ids.length) return 0
    const placeholders = ids.map(() => '?').join(', ')
    const result = await run(
      `DELETE FROM private_chat_messages WHERE chat_id = ? AND message_id IN (${placeholders})`,
      String(chatId), ...ids,
    )
    return changes(result)
  }

  /** Удалить входящие «Написать нам» старше срока хранения; возвращает число удалённых. */
  async function purgeExpiredContacts({ nowMs = Date.now(), contactRetentionMs = 10 * 24 * 60 * 60 * 1000 } = {}) {
    const now = Number(nowMs) || Date.now()
    const retention = Math.max(0, Number(contactRetentionMs) || 0)
    const result = await run('DELETE FROM contact_messages WHERE created_at <= ?', now - retention)
    return changes(result)
  }

  // ---------- игры Mini App ----------
  // Одноразовый пропуск попытки: выдаётся на /start, гасится при первой попытке
  // отправить результат. Так один и тот же результат нельзя засчитать дважды.
  async function createGameRun({ id, chatId, game, startedAt, expiresAt }) {
    await run(
      'INSERT INTO game_runs (id, chat_id, game, started_at, expires_at, used) VALUES (?, ?, ?, ?, ?, 0)',
      String(id), String(chatId), String(game), Number(startedAt), Number(expiresAt),
    )
    return { id: String(id), chatId: String(chatId), game: String(game), startedAt: Number(startedAt), expiresAt: Number(expiresAt) }
  }

  async function consumeGameRun({ id, chatId, game, nowMs = Date.now() } = {}) {
    const runId = String(id || '')
    if (!runId) return { ok: false, reason: 'missing' }
    const row = await first('SELECT * FROM game_runs WHERE id = ?', runId)
    if (!row) return { ok: false, reason: 'missing' }
    if (String(row.chat_id) !== String(chatId) || String(row.game) !== String(game)) {
      return { ok: false, reason: 'mismatch' }
    }
    if (Number(row.used) === 1) return { ok: false, reason: 'used' }
    if (Number(row.expires_at) <= Number(nowMs)) return { ok: false, reason: 'expired' }
    const info = await run('UPDATE game_runs SET used = 1 WHERE id = ? AND used = 0', runId)
    if (!changes(info)) return { ok: false, reason: 'used' }
    return {
      ok: true,
      run: {
        id: String(row.id),
        chatId: String(row.chat_id),
        game: String(row.game),
        startedAt: Number(row.started_at),
        expiresAt: Number(row.expires_at),
      },
    }
  }

  /**
   * Вернуть попытку, если после её погашения не удалось записать счёт.
   * Такой сбой не должен превращать повтор в «run_used» и терять честный результат.
   */
  async function releaseGameRun({ id, chatId, game } = {}) {
    const runId = String(id || '')
    if (!runId) return false
    const info = await run(
      'UPDATE game_runs SET used = 0 WHERE id = ? AND chat_id = ? AND game = ? AND used = 1',
      runId, String(chatId), String(game),
    )
    return changes(info) > 0
  }

  /** Личный рекорд только растёт; каждая попытка увеличивает счётчик игр. */
  async function saveGameScore({ chatId, game, score, nowMs = Date.now() } = {}) {
    const id = String(chatId)
    const key = String(game)
    const points = Math.max(0, Math.trunc(Number(score) || 0))
    const at = Number(nowMs) || Date.now()
    // Один атомарный UPSERT с RETURNING: при одновременных отправках не читаем устаревшее
    // previous и получаем итоговые best/plays именно этой записи.
    const row = await first(
      `INSERT INTO game_scores (chat_id, game, best_score, best_at, last_score, plays, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, ?)
       ON CONFLICT(chat_id, game) DO UPDATE SET
         best_score = MAX(game_scores.best_score, excluded.best_score),
         best_at = CASE WHEN excluded.best_score > game_scores.best_score THEN excluded.best_at ELSE game_scores.best_at END,
         last_score = excluded.last_score,
         plays = game_scores.plays + 1,
         updated_at = excluded.updated_at
       RETURNING best_score, best_at, last_score, plays`,
      id, key, points, at, points, at,
    )
    if (!row) throw new Error('game score was not saved')
    const best = Number(row.best_score)
    const bestAt = Number(row.best_at)
    // Нулевая попытка — не рекорд. При новом рекорде best_at становится временем этой записи;
    // при равенстве рекорда дата остаётся прежней.
    const improved = points > 0 && best === points && bestAt === at
    return {
      score: points,
      best,
      bestAt,
      improved,
      plays: Number(row.plays),
      lastScore: points,
    }
  }

  /**
   * Рейтинг игры среди текущего белого списка: администратор (по id), авторы и allowed=1.
   * Записи людей вне белого списка не показываются и не участвуют в подсчёте мест.
   */
  async function getGameLeaderboard({ game, viewerId = '', adminId = '', limit = 20 } = {}) {
    const key = String(game)
    const admin = String(adminId || '')
    const viewer = String(viewerId || '')
    const safeLimit = Math.max(1, Math.min(50, Number(limit) || 20))
    const rows = await all(
      `SELECT s.chat_id, s.best_score, s.best_at, s.last_score, s.plays,
              COALESCE(u.first_name, '') AS first_name, COALESCE(u.username, '') AS username
       FROM game_scores s
       LEFT JOIN users u ON u.chat_id = s.chat_id
       WHERE s.game = ? AND s.best_score > 0
         AND (s.chat_id = ? OR u.allowed = 1 OR u.role = 'author')
       ORDER BY s.best_score DESC, s.best_at ASC, s.chat_id ASC
       LIMIT ?`,
      key, admin, safeLimit,
    )
    const entries = rows.map((row, index) => {
      const username = String(row.username || '')
      return {
        rank: index + 1,
        name: String(row.first_name || '').trim() || (username ? `@${username}` : 'Игрок'),
        username,
        best: Number(row.best_score),
        bestAt: Number(row.best_at),
        isMe: Boolean(viewer) && String(row.chat_id) === viewer,
      }
    })

    let me = null
    if (viewer) {
      const mine = await first(
        `SELECT s.best_score, s.best_at, s.last_score, s.plays
         FROM game_scores s
         LEFT JOIN users u ON u.chat_id = s.chat_id
         WHERE s.chat_id = ? AND s.game = ?
           AND (s.chat_id = ? OR u.allowed = 1 OR u.role = 'author')`,
        viewer, key, admin,
      )
      if (mine) {
        let rank = null
        const best = Number(mine.best_score)
        if (best > 0) {
          const ahead = await first(
            `SELECT COUNT(*) AS n
             FROM game_scores s
             LEFT JOIN users u ON u.chat_id = s.chat_id
             WHERE s.game = ? AND s.best_score > 0
               AND (s.chat_id = ? OR u.allowed = 1 OR u.role = 'author')
               AND (
                 s.best_score > ?
                 OR (s.best_score = ? AND s.best_at < ?)
                 OR (s.best_score = ? AND s.best_at = ? AND s.chat_id < ?)
               )`,
            key, admin, best, best, Number(mine.best_at), best, Number(mine.best_at), viewer,
          )
          rank = Number(ahead?.n || 0) + 1
        }
        me = { best, rank, plays: Number(mine.plays), lastScore: Number(mine.last_score) }
      }
    }
    return { entries, me }
  }

  /**
   * Плановая уборка служебных данных:
   * - входящие «Написать нам» старше срока хранения (по умолчанию 10 дней);
   * - истёкшие сессии ожидания сообщения;
   * - лишние сообщения истории чата сверх лимита (на случай старых данных).
   * Возвращает количество удалённых строк по каждой таблице.
   */
  async function cleanupExpiredData({ nowMs = Date.now(), contactRetentionMs = 10 * 24 * 60 * 60 * 1000, chatKeep = 10 } = {}) {
    const now = Number(nowMs) || Date.now()
    const keep = Math.max(2, Math.min(10, Number(chatKeep) || 10))
    const contactMessagesDeleted = await purgeExpiredContacts({ nowMs: now, contactRetentionMs })
    const sessions = await run('DELETE FROM contact_sessions WHERE expires_at <= ?', now)
    const newyearSessions = await run('DELETE FROM newyear_sessions WHERE expires_at <= ?', now)
    let privateMessagesDeleted = 0
    try {
      const privateMessages = await run(
        'DELETE FROM private_chat_messages WHERE created_at <= ?',
        now - BOT_MESSAGE_TRACKING_MS,
      )
      privateMessagesDeleted = changes(privateMessages)
    } catch {
      // Таблицы ещё нет (деплой до миграции 0007) — не мешаем остальной уборке.
      privateMessagesDeleted = 0
    }
    const chat = await run(
      `DELETE FROM ai_chat_messages
       WHERE id IN (
         SELECT id FROM (
           SELECT id, ROW_NUMBER() OVER (PARTITION BY chat_id ORDER BY id DESC) AS rn
           FROM ai_chat_messages
         ) WHERE rn > ?
       )`,
      keep,
    )
    let gameRunsDeleted = 0
    try {
      const gameRuns = await run('DELETE FROM game_runs WHERE expires_at <= ?', now)
      gameRunsDeleted = changes(gameRuns)
    } catch {
      // Таблицы ещё нет (деплой до миграции 0011) — не мешаем остальной уборке.
      gameRunsDeleted = 0
    }
    return {
      contactMessagesDeleted,
      contactSessionsDeleted: changes(sessions),
      newyearSessionsDeleted: changes(newyearSessions),
      chatMessagesDeleted: changes(chat),
      privateMessagesDeleted,
      gameRunsDeleted,
    }
  }

  return {
    // R2
    putObject, getObjectBytes, deleteObject, deleteObjects,
    // users
    ensureUser, getUser, findUserByUsername, listUsers, listWhitelistedUsers, setAuthor, setAllowed,
    getNotify, setNotify, getSubscribers,
    // categories/materials
    upsertCategory, createMaterial, updateMaterial, addMaterialFiles,
    getMaterial, getMaterialFiles, getMaterialsByIds, getRecentMaterials, listAllMaterials,
    findExistingMaterialBySha, findMaterialByUrl, findSimilarTextMaterial,
    deleteMaterial, lexicalSearch,
    // pending
    getPending, takePending, discardPending, startPendingNote, startPendingFile,
    ensureAlbumPending, addPendingFile, updatePendingCaption, claimAlbum, setPendingAwaitingDescription,
    // quotas
    reserveQuota,
    // contact admin
    setContactSession, getContactSession, clearContactSession,
    countContactMessages, createContactMessage, getContactMessage,
    listContactMessages, markContactDelivered, markContactDeliveryFailed, markContactReplied,
    // настройки оформления
    getBotSettings, setBotSetting, deleteBotSetting, clearBotSettings,
    // анонимные поздравления с Новым годом
    setNewyearSession, getNewyearSession, clearNewyearSession,
    countNewyearGreetings, createNewyearGreeting, markNewyearDelivered,
    // short chat memory
    addChatMessage, getChatHistory, clearChatHistory,
    // сообщения бота в личных чатах
    rememberPrivateMessage, listPrivateMessages, forgetPrivateMessages,
    // contact retention (lazy + scheduled cleanup)
    purgeExpiredContacts,
    // игры Mini App
    createGameRun, consumeGameRun, releaseGameRun, saveGameScore, getGameLeaderboard,
    // scheduled cleanup
    cleanupExpiredData,
  }
}
