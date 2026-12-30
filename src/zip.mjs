/**
 * Минимальный ZIP-архиватор без зависимостей: метод «store» (без сжатия).
 * Файлы в базе — уже сжатые JPEG/PDF, поэтому сжатие не даёт выигрыша, а CPU экономит.
 * Поддерживает UTF-8 имена (флаг 0x0800), CRC32 и обычный центральный каталог.
 */

const encoder = new TextEncoder()
let crcTable = null

function makeCrcTable() {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    table[n] = c >>> 0
  }
  return table
}

export function crc32(bytes) {
  if (!crcTable) crcTable = makeCrcTable()
  let crc = 0xffffffff
  for (let i = 0; i < bytes.length; i++) crc = crcTable[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

function dosDateTime(date = new Date()) {
  const year = Math.max(1980, Math.min(2107, date.getFullYear()))
  const dosTime = ((date.getHours() & 0x1f) << 11) | ((date.getMinutes() & 0x3f) << 5) | (Math.floor(date.getSeconds() / 2) & 0x1f)
  const dosDate = (((year - 1980) & 0x7f) << 9) | (((date.getMonth() + 1) & 0x0f) << 5) | (date.getDate() & 0x1f)
  return { dosTime, dosDate }
}

/**
 * @param {Array<{name: string, data: Uint8Array|string}>} entries
 * @returns {Uint8Array} готовый ZIP
 */
export function buildZip(entries, { now = new Date() } = {}) {
  const { dosTime, dosDate } = dosDateTime(now)
  const parts = []
  const central = []
  let offset = 0
  let count = 0
  for (const entry of entries || []) {
    const name = String(entry?.name || '').replace(/\\/gu, '/').replace(/^\/+/u, '')
    if (!name) continue
    const nameBytes = encoder.encode(name)
    if (nameBytes.length > 0xffff) throw new Error('zip entry name is too long')
    const data = entry.data instanceof Uint8Array
      ? entry.data
      : (entry.data instanceof ArrayBuffer ? new Uint8Array(entry.data) : encoder.encode(String(entry.data ?? '')))
    if (data.length > 0xffffffff) throw new Error('zip entry is too large')
    const crc = crc32(data)

    const local = new Uint8Array(30 + nameBytes.length)
    const lv = new DataView(local.buffer)
    lv.setUint32(0, 0x04034b50, true)
    lv.setUint16(4, 20, true)       // version needed to extract
    lv.setUint16(6, 0x0800, true)   // UTF-8 names
    lv.setUint16(8, 0, true)        // method: store
    lv.setUint16(10, dosTime, true)
    lv.setUint16(12, dosDate, true)
    lv.setUint32(14, crc, true)
    lv.setUint32(18, data.length, true)
    lv.setUint32(22, data.length, true)
    lv.setUint16(26, nameBytes.length, true)
    lv.setUint16(28, 0, true)
    local.set(nameBytes, 30)
    parts.push(local, data)

    const cd = new Uint8Array(46 + nameBytes.length)
    const cv = new DataView(cd.buffer)
    cv.setUint32(0, 0x02014b50, true)
    cv.setUint16(4, 20, true)       // version made by
    cv.setUint16(6, 20, true)       // version needed
    cv.setUint16(8, 0x0800, true)
    cv.setUint16(10, 0, true)
    cv.setUint16(12, dosTime, true)
    cv.setUint16(14, dosDate, true)
    cv.setUint32(16, crc, true)
    cv.setUint32(20, data.length, true)
    cv.setUint32(24, data.length, true)
    cv.setUint16(28, nameBytes.length, true)
    cv.setUint32(42, offset, true)
    cd.set(nameBytes, 46)
    central.push(cd)

    offset += local.length + data.length
    count += 1
  }

  const centralSize = central.reduce((sum, part) => sum + part.length, 0)
  const end = new Uint8Array(22)
  const ev = new DataView(end.buffer)
  ev.setUint32(0, 0x06054b50, true)
  ev.setUint16(8, count, true)
  ev.setUint16(10, count, true)
  ev.setUint32(12, centralSize, true)
  ev.setUint32(16, offset, true)

  const all = [...parts, ...central, end]
  const total = all.reduce((sum, part) => sum + part.length, 0)
  const out = new Uint8Array(total)
  let position = 0
  for (const part of all) {
    out.set(part, position)
    position += part.length
  }
  return out
}
