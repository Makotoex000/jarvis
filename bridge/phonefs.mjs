import { existsSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, posix } from 'node:path'
import { statSync } from 'node:fs'
import { basename } from 'node:path'
import { phoneExecOut, phonePull, phonePush, phoneShell, shQuote as q } from './phone.mjs'
import { openPath } from './pc.mjs'

/**
 * The phone's storage, for the folder blade — the same browser as the PC's,
 * reading over ADB instead of the local disk.
 *
 * Confined to user storage (/sdcard and /storage — internal memory and any SD
 * card). The system partitions are out of reach for the shell user anyway;
 * keeping the browser out of them is about not presenting what cannot be used.
 */

const ROOTS = ['/sdcard', '/storage']
const MAX_ENTRIES = 1500
const MAX_TEXT = 200 * 1024
const MAX_RAW = 40 * 1024 * 1024

const IMAGE = /\.(png|jpe?g|webp|gif|heic|bmp)$/i
const VIDEO = /\.(mp4|mkv|webm|mov|3gp|avi)$/i
const AUDIO = /\.(mp3|m4a|aac|ogg|opus|wav|flac|amr)$/i
const TEXT = /\.(txt|md|log|csv|json|xml|ya?ml|ini|conf|srt|vtt|html?|css|js|ts|py|sh)$/i

const MIME = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', heic: 'image/heic',
  mp4: 'video/mp4', mkv: 'video/x-matroska', webm: 'video/webm', mov: 'video/quicktime', '3gp': 'video/3gpp',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg', opus: 'audio/ogg', wav: 'audio/wav', flac: 'audio/flac',
  pdf: 'application/pdf', txt: 'text/plain', apk: 'application/vnd.android.package-archive',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  zip: 'application/zip',
}
const ext = (name) => (name.match(/\.([^.]+)$/)?.[1] ?? '').toLowerCase()

function kindOf(name, dir) {
  if (dir) return 'folder'
  if (IMAGE.test(name)) return 'image'
  if (VIDEO.test(name)) return 'video'
  if (AUDIO.test(name)) return 'audio'
  if (TEXT.test(name)) return 'text'
  if (/\.pdf$/i.test(name)) return 'pdf'
  if (/\.(zip|rar|7z|tar|gz)$/i.test(name)) return 'archive'
  if (/\.(docx?|xlsx?|pptx?|odt|rtf)$/i.test(name)) return 'document'
  if (/\.apk$/i.test(name)) return 'program'
  return 'file'
}

/** Normalise and confine a phone path. */
function confine(asked) {
  let p = posix.normalize(String(asked || '/sdcard').replace(/\\/g, '/'))
  if (!p.startsWith('/')) p = `/sdcard/${p}`
  p = p.replace(/\/+$/, '') || '/'
  if (p === '/storage/emulated/0' || p.startsWith('/storage/emulated/0/')) p = p.replace('/storage/emulated/0', '/sdcard')
  if (!ROOTS.some((r) => p === r || p.startsWith(`${r}/`))) {
    const e = new Error('Fora do armazenamento do celular.')
    e.status = 403
    throw e
  }
  return p
}

export async function phoneList(asked, showHidden = false) {
  const dir = confine(asked)
  const glob = showHidden ? '* .[!.]*' : '*'
  const out = await phoneShell(
    `cd ${q(dir)} 2>/dev/null || { echo NOPE; exit 0; }; stat -c '%F|%s|%Y|%n' ${glob} 2>/dev/null`,
    { timeout: 20_000 },
  )
  if (out.trim() === 'NOPE') {
    const e = new Error(`Pasta não encontrada no celular: ${dir}`)
    e.status = 404
    throw e
  }
  const entries = []
  for (const line of out.split(/\r?\n/)) {
    const m = /^(.*?)\|(\d+)\|(\d+)\|(.+)$/.exec(line)
    if (!m) continue
    const name = m[4]
    if (name === '*' || name === '.[!.]*') continue
    const isDir = m[1].includes('directory')
    entries.push({
      name,
      path: `${dir === '/' ? '' : dir}/${name}`,
      dir: isDir,
      size: isDir ? null : Number(m[2]),
      mtime: Number(m[3]) * 1000,
      kind: kindOf(name, isDir),
    })
    if (entries.length >= MAX_ENTRIES) break
  }
  entries.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name, 'pt-BR', { sensitivity: 'base' }))
  const parent = posix.dirname(dir)
  return {
    path: dir,
    name: dir === '/sdcard' ? 'Armazenamento interno' : posix.basename(dir),
    parent: !ROOTS.includes(dir) && ROOTS.some((r) => parent === r || parent.startsWith(`${r}/`)) ? parent : null,
    entries,
    truncated: entries.length >= MAX_ENTRIES,
  }
}

export async function phoneText(asked) {
  const file = confine(asked)
  const buf = await phoneExecOut(['head', '-c', String(MAX_TEXT), file], { timeout: 20_000 })
  if (buf.subarray(0, 4096).includes(0)) {
    const e = new Error('Este arquivo não é de texto.')
    e.status = 415
    throw e
  }
  return { path: file, text: buf.toString('utf8'), truncated: buf.length >= MAX_TEXT }
}

/** File bytes, for image thumbnails and previews. Images are shrunk, and kept a while. */
const thumbCache = new Map()

/**
 * MediaStore ids for the photos and videos in a folder, so thumbnails can come
 * from Android's own thumbnail store: 40 KB each instead of a 4 MB photo over
 * Wi-Fi, so many can load at once — and videos get a picture too. One query
 * per folder (Android's `content` tool takes ~1.5 s to start), cached.
 */
const idCache = new Map()

function mediaIds(dir) {
  // The promise is cached, not the result: a folder of photos asks for a
  // dozen thumbnails at once, and they must share one slow query.
  const hit = idCache.get(dir)
  if (hit && Date.now() - hit.at < 120_000) return hit.map
  const pending = queryMediaIds(dir)
  idCache.set(dir, { at: Date.now(), map: pending })
  pending.catch(() => idCache.delete(dir))
  return pending
}

async function queryMediaIds(dir) {
  const real = dir.replace(/^\/sdcard/, '/storage/emulated/0')
  // Double-quoted for the phone's shell, single-quoted inside for SQL.
  const like = `${real}/%`.replace(/'/g, "''").replace(/(["$`\\])/g, '\\$1')
  const map = new Map()
  for (const kind of ['images', 'video']) {
    const out = await phoneShell(
      `content query --uri content://media/external/${kind}/media --projection _id:_data --where "_data LIKE '${like}'"`,
      { timeout: 20_000 },
    ).catch(() => '')
    for (const m of out.matchAll(/_id=(\d+), _data=(.*)$/gm)) {
      map.set(m[2].trim().replace(/^\/storage\/emulated\/0/, '/sdcard'), { id: m[1], kind })
    }
  }
  return map
}

async function systemThumb(file) {
  const entry = (await mediaIds(posix.dirname(file))).get(file)
  if (!entry) return null
  const jpg = await phoneExecOut(
    ['content', 'read', '--uri', `content://media/external/${entry.kind}/media/${entry.id}/thumbnail`],
    { timeout: 20_000 },
  )
  return jpg.length > 500 ? jpg : null
}

export async function phoneRaw(asked, { thumb = false } = {}) {
  const file = confine(asked)
  const key = `${file}|${thumb}`
  const hit = thumbCache.get(key)
  if (hit) return hit
  if (thumb && (IMAGE.test(file) || VIDEO.test(file))) {
    const jpg = await systemThumb(file).catch(() => null)
    if (jpg) {
      let body = jpg
      try {
        const sharp = (await import('sharp')).default
        body = await sharp(jpg).resize(240, 240, { fit: 'cover' }).jpeg({ quality: 72 }).toBuffer()
      } catch {
        /* use as is */
      }
      const out = { body, type: 'image/jpeg' }
      thumbCache.set(key, out)
      if (thumbCache.size > 400) thumbCache.delete(thumbCache.keys().next().value)
      return out
    }
    if (VIDEO.test(file)) {
      const e = new Error('Sem miniatura.')
      e.status = 404
      throw e
    }
  }
  const size = Number((await phoneShell(`stat -c %s ${q(file)}`)).trim())
  if (!(size > 0) || size > MAX_RAW) {
    const e = new Error('Arquivo grande demais para mostrar aqui.')
    e.status = 413
    throw e
  }
  let body = await phoneExecOut(['cat', file], { timeout: 60_000 })
  let type = MIME[ext(file)] ?? 'application/octet-stream'
  if (IMAGE.test(file)) {
    // Phone photos are 3-12 MB: shrink them. Thumbnails small, previews screen-sized.
    try {
      const sharp = (await import('sharp')).default
      body = await sharp(body).rotate().resize(thumb ? 240 : 1600, thumb ? 240 : 1600, { fit: thumb ? 'cover' : 'inside', withoutEnlargement: true })
        .jpeg({ quality: thumb ? 70 : 82 })
        .toBuffer()
      type = 'image/jpeg'
    } catch {
      /* not decodable here (e.g. HEIC) — send as is */
    }
  }
  const out = { body, type }
  if (body.length < 400 * 1024) {
    thumbCache.set(key, out)
    if (thumbCache.size > 400) thumbCache.delete(thumbCache.keys().next().value)
  }
  return out
}

/** Copy a file from the phone into Downloads\Celular on the PC, and open it there. */
export async function phoneToPc(asked, { open = true } = {}) {
  const file = confine(asked)
  const dest = join(homedir(), 'Downloads', 'Celular')
  if (!existsSync(dest)) mkdirSync(dest, { recursive: true })
  await phonePull(file, dest)
  const local = join(dest, posix.basename(file))
  if (open) await openPath(local)
  return local
}

/** Biggest file sent to the phone in one go — a sanity limit, not a technical one. */
const MAX_SEND = 4 * 1024 ** 3

/**
 * Copy a file (or a whole folder) from the PC to the phone, into
 * Download/JARVIS by default, and tell Android's media index about it so
 * photos and videos show up in the gallery straight away.
 */
export async function pcToPhone(localPath, destDir = '/sdcard/Download/JARVIS') {
  const info = statSync(localPath)
  if (info.isFile() && info.size > MAX_SEND) throw new Error('Arquivo grande demais (mais de 4 GB).')
  const dir = confine(destDir)
  await phoneShell(`mkdir -p ${q(dir)}`)
  await phonePush(localPath, `${dir}/`)
  const remote = `${dir}/${basename(localPath)}`
  // Ask the media scanner to index it; harmless for non-media files.
  await phoneShell(
    `am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d ${q(`file://${remote.replace('/sdcard', '/storage/emulated/0')}`)}`,
  ).catch(() => {})
  return remote
}

/** Open a file on the phone itself, in whatever app handles its type. */
export async function phoneOpen(asked) {
  const file = confine(asked)
  const mime = MIME[ext(file)] ?? '*/*'
  const out = await phoneShell(
    `am start -a android.intent.action.VIEW -d ${q(`file://${file.replace('/sdcard', '/storage/emulated/0')}`)} -t ${q(mime)} --grant-read-uri-permission`,
  )
  if (/Error|Exception/i.test(out)) {
    // Newer Android refuses file:// links; at least put the user in the folder.
    await phoneShell(
      `am start -a android.intent.action.VIEW -d ${q('content://com.android.externalstorage.documents/document/primary%3A' + encodeURIComponent(posix.dirname(file).replace(/^\/sdcard\/?/, '')))} -t vnd.android.document/directory`,
    ).catch(() => {})
    return 'Abri a pasta no celular — o Android não deixa abrir o arquivo direto por aqui.'
  }
  return 'Aberto no celular.'
}

export function phonePlaces() {
  return [
    ['Armazenamento interno', '/sdcard'],
    ['Câmera', '/sdcard/DCIM/Camera'],
    ['Downloads', '/sdcard/Download'],
    ['Imagens', '/sdcard/Pictures'],
    ['Capturas de tela', '/sdcard/DCIM/Screenshots'],
    ['Documentos', '/sdcard/Documents'],
    ['WhatsApp', '/sdcard/Android/media/com.whatsapp/WhatsApp/Media'],
    ['Música', '/sdcard/Music'],
    ['Vídeos', '/sdcard/Movies'],
  ].map(([name, path]) => ({ name, path }))
}

export function checkPhoneFolder(asked) {
  return confine(asked)
}
