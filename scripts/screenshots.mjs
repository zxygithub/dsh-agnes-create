#!/usr/bin/env node
/**
 * 把 docs/screenshots/ 里的图片整理成市场用的 screenshots.json。
 *
 * 市场侧（awesome-dsh-plugin 的 probe-screenshots.mjs）读仓库根的
 * screenshots.json，路径相对该文件，1–8 张，必须是仓库内的图片
 * （会被解析成 raw.githubusercontent.com 的地址）。
 *
 * 用法：
 *   node scripts/screenshots.mjs           只报告
 *   node scripts/screenshots.mjs --write   写出 screenshots.json
 */
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')
const DIR = path.join(ROOT, 'docs', 'screenshots')
const OUT = path.join(ROOT, 'screenshots.json')
const MAX_SHOTS = 8
const MAX_BYTES = 4 * 1024 * 1024
const EXT = new Set(['.png', '.jpg', '.jpeg', '.webp'])

const files = fs.existsSync(DIR)
  ? fs.readdirSync(DIR).filter((f) => EXT.has(path.extname(f).toLowerCase())).sort()
  : []

if (files.length === 0) {
  console.log(`docs/screenshots/ 里还没有图片（支持的格式：${[...EXT].join(' ')}）`)
  console.log('放好图后跑 `node scripts/screenshots.mjs --write` 生成 screenshots.json')
  process.exit(0)
}

let bad = 0
for (const f of files) {
  const size = fs.statSync(path.join(DIR, f)).size
  const mb = (size / 1024 / 1024).toFixed(2)
  const ok = size <= MAX_BYTES
  if (!ok) bad++
  console.log(`  ${ok ? 'ok  ' : 'BIG '} ${f}  ${mb} MB`)
}

if (files.length > MAX_SHOTS) {
  console.error(`超过 ${MAX_SHOTS} 张了（市场上限）`)
  process.exit(1)
}
if (bad) {
  console.error(`有 ${bad} 张超过 4 MB，先压缩再提交`)
  process.exit(1)
}

const shots = files.map((f) => `docs/screenshots/${f}`)
const write = process.argv.includes('--write')
if (write) {
  fs.writeFileSync(OUT, JSON.stringify(shots, null, 2) + '\n')
  console.log(`\n已写 ${path.relative(ROOT, OUT)}：\n${shots.map((s) => '  ' + s).join('\n')}`)
} else {
  console.log(`\n${files.length} 张可用，加 --write 生成 screenshots.json`)
}
