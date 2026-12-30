#!/usr/bin/env node
/**
 * Собирает самодостаточную страницу Mini App из assets/games.html в ES-модуль,
 * который импортирует воркер. Так тесты и Node читают тот же HTML без правил-загрузчиков.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const source = path.join(root, 'assets', 'games.html')
const target = path.join(root, 'src', 'games-page.mjs')

const html = fs.readFileSync(source, 'utf8')
if (!html.includes('<canvas') || !html.includes('class DoodleGame') || !html.includes('class FlappyGame')) {
  throw new Error('assets/games.html looks incomplete: canvas or game classes are missing')
}
const output = [
  '// Сгенерировано scripts/build-games.mjs из assets/games.html. Не редактируйте вручную.',
  `export const GAME_PAGE_HTML = ${JSON.stringify(html)}`,
  '',
].join('\n')
fs.writeFileSync(target, output, 'utf8')
console.log(`games page built: ${Buffer.byteLength(html, 'utf8')} bytes -> ${path.relative(root, target)}`)
