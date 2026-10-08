// Renders electron/icon.svg (an arc reactor) into the icons the desktop app
// needs: electron/icon.png (tray, window) and electron/icon.ico (shortcuts).
// Run once: node electron/make-icon.mjs
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import sharp from 'sharp'

const here = dirname(fileURLToPath(import.meta.url))
const svg = readFileSync(join(here, 'icon.svg'))

const png = (size) => sharp(svg, { density: 384 }).resize(size, size).png().toBuffer()

writeFileSync(join(here, 'icon.png'), await png(256))

// An .ico is a directory of images; since Vista each may simply be a PNG.
const sizes = [16, 24, 32, 48, 64, 128, 256]
const images = await Promise.all(sizes.map(png))
const header = Buffer.alloc(6)
header.writeUInt16LE(0, 0) // reserved
header.writeUInt16LE(1, 2) // type: icon
header.writeUInt16LE(sizes.length, 4)
let offset = 6 + 16 * sizes.length
const entries = sizes.map((s, i) => {
  const e = Buffer.alloc(16)
  e.writeUInt8(s >= 256 ? 0 : s, 0) // width (0 = 256)
  e.writeUInt8(s >= 256 ? 0 : s, 1) // height
  e.writeUInt8(0, 2) // palette
  e.writeUInt8(0, 3) // reserved
  e.writeUInt16LE(1, 4) // planes
  e.writeUInt16LE(32, 6) // bits per pixel
  e.writeUInt32LE(images[i].length, 8)
  e.writeUInt32LE(offset, 12)
  offset += images[i].length
  return e
})
writeFileSync(join(here, 'icon.ico'), Buffer.concat([header, ...entries, ...images]))
console.log('icon.png + icon.ico written')
