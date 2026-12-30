import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ADMIN_ID, addFakeFile, callsOf, makeHarness, person, privatePhoto, privateText, sentTexts,
} from './helpers.mjs'

const ADMIN = person(ADMIN_ID, { first_name: 'Андрей', username: 'andrey' })

test('KV storage fallback keeps the full file flow: save, deliver from KV when file_id is stale, delete', async () => {
  const h = makeHarness({ storage: 'kv' })
  assert.equal(h.bucket, null)
  addFakeFile(h.telegram, 'kv-photo', 'screenshot bytes for KV')
  await h.engine.handleUpdate(privatePhoto(ADMIN, { fileId: 'kv-photo', caption: 'Скриншот условия лабы 2 по БЖЧ' }))

  const material = await h.store.getMaterial(1)
  assert.ok(material)
  assert.equal(material.files.length, 1)
  const finalKey = material.files[0].r2_key
  assert.ok(finalKey.startsWith('files/'))
  assert.ok(h.kv.objects.has(finalKey), 'финал лежит в KV')
  assert.equal([...h.kv.objects.keys()].filter(key => key.startsWith('staging/')).length, 0, 'staging убран')
  assert.equal(h.kv.objects.get(finalKey).expirationTtl, undefined, 'финальные файлы не истекают')
  assert.match(sentTexts(h.telegram, ADMIN_ID).at(-1), /#1 —/)

  h.telegram.rejectFileIds.add('kv-photo')
  await h.engine.handleUpdate(privateText('/get 1', ADMIN))
  const multipart = h.telegram.calls.filter(call => call.multipart)
  assert.equal(multipart.length, 1)
  assert.equal(multipart[0].method, 'sendPhoto')
  assert.match(multipart[0].params.photo, /^multipart:/)

  await h.engine.handleUpdate(privateText('/delete 1', ADMIN))
  assert.equal(await h.store.getMaterial(1), null)
  assert.equal(h.kv.objects.has(finalKey), false, 'файл удалён из KV')
  assert.equal(h.vector.items.has('m1'), false)
})

test('KV staging keys expire automatically; missing objects and missing storage produce clear errors', async () => {
  const h = makeHarness({ storage: 'kv' })
  const bytes = new TextEncoder().encode('some bytes')
  await h.store.putObject('staging/100/abc', bytes, 'image/jpeg')
  await h.store.putObject('files/final', bytes, 'image/jpeg')
  assert.equal(h.kv.objects.get('staging/100/abc').expirationTtl, 86400)
  assert.equal(h.kv.objects.get('files/final').expirationTtl, undefined)
  assert.deepEqual(await h.store.getObjectBytes('files/final'), bytes)
  assert.equal(await h.store.getObjectBytes('files/missing'), null)
  await h.store.deleteObject('files/final')
  assert.equal(await h.store.getObjectBytes('files/final'), null)

  const bare = makeHarness({ storage: 'none' })
  await assert.rejects(() => bare.store.putObject('files/x', bytes), /Object storage/)
})
