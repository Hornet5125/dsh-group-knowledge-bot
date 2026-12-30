/** Небольшая обёртка над Vectorize: без биндинга возвращает null, движок уходит в FTS/LIKE. */
export function createVector(index) {
  if (!index || typeof index.query !== 'function') return null
  return {
    enabled: true,

    async upsert(items) {
      if (!items?.length) return
      if (typeof index.upsert !== 'function') throw new Error('Vectorize upsert is not available')
      await index.upsert(items)
    },

    async query(values, topK = 12) {
      const result = await index.query(values, { topK, returnMetadata: 'none' })
      return Array.isArray(result?.matches) ? result.matches : []
    },

    async deleteByIds(ids) {
      if (!ids?.length) return
      if (typeof index.deleteByIds !== 'function') throw new Error('Vectorize deleteByIds is not available')
      await index.deleteByIds(ids)
    },
  }
}
