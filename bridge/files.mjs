import { readdir, realpath, stat, open as openFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, relative } from 'node:path'
import { homedir } from 'node:os'
import { openPath, resolvePlace, EXECUTABLE } from './pc.mjs'

/**
 * The folder blade's back end: list a directory, preview a text file, open a
 * file in its own app. HTTP rather than tools, because the browsing is done by
 * the user — by hand or by mouse — on a blade, and should not cost a model turn
 * per click.
 *
 * Confined to the same roots as /file (home, temp, JARVIS_FILE_ROOTS). Reading
 * a listing is harmless to the machine but not to privacy, so the CORS/origin
 * gate in server.mjs applies, and the one call that does something — open —
 * additionally demands a JSON body from an allowed origin, which a web page
 * cannot forge without a preflight the bridge refuses.
 */

const MAX_ENTRIES = 1500
const MAX_TEXT_BYTES = 200 * 1024

/** Windows clutter nobody means to browse. */
const JUNK = /^(desktop\.ini|thumbs\.db|ntuser\..*|\$recycle\.bin|system volume information)$/i

export const TEXT_EXT = new Set([
  '.txt', '.md', '.markdown', '.log', '.csv', '.tsv', '.json', '.jsonc', '.yaml',
  '.yml', '.xml', '.ini', '.cfg', '.conf', '.toml', '.env', '.js', '.mjs', '.cjs',
  '.ts', '.tsx', '.jsx', '.py', '.java', '.c', '.h', '.cpp', '.cs', '.go', '.rs',
  '.rb', '.php', '.sh', '.ps1', '.bat', '.cmd', '.sql', '.css', '.scss', '.html',
  '.htm', '.srt', '.vtt', '.gitignore',
])

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif'])

function inside(roots, real) {
  return roots.some((root) => {
    const rel = relative(root, real)
    return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
  })
}

async function confine(roots, asked) {
  const target = resolvePlace(asked || '~')
  let real
  try {
    real = await realpath(target)
  } catch {
    const e = new Error(`Não encontrado: ${target}`)
    e.status = 404
    throw e
  }
  if (!inside(roots, real)) {
    const e = new Error('Fora das pastas que o JARVIS pode mostrar.')
    e.status = 403
    throw e
  }
  return real
}

function kindOf(ext, dir) {
  if (dir) return 'folder'
  if (IMAGE_EXT.has(ext)) return 'image'
  if (TEXT_EXT.has(ext)) return 'text'
  if (/^\.(mp4|webm|mkv|mov|avi|wmv)$/.test(ext)) return 'video'
  if (/^\.(mp3|wav|flac|ogg|m4a|aac)$/.test(ext)) return 'audio'
  if (ext === '.pdf') return 'pdf'
  if (/^\.(zip|rar|7z|tar|gz)$/.test(ext)) return 'archive'
  if (/^\.(docx?|xlsx?|pptx?|odt|ods|odp|rtf)$/.test(ext)) return 'document'
  if (EXECUTABLE.has(ext)) return 'program'
  return 'file'
}

async function list(roots, asked, showHidden) {
  const real = await confine(roots, asked)
  const info = await stat(real)
  if (!info.isDirectory()) {
    const e = new Error('Isto não é uma pasta.')
    e.status = 400
    throw e
  }
  const dirents = await readdir(real, { withFileTypes: true })
  const visible = dirents
    .filter((d) => !JUNK.test(d.name) && (showHidden || !d.name.startsWith('.')))
    .slice(0, MAX_ENTRIES)

  const entries = (
    await Promise.all(
      visible.map(async (d) => {
        const full = join(real, d.name)
        try {
          const s = await stat(full)
          const dir = s.isDirectory()
          const ext = dir ? '' : extname(d.name).toLowerCase()
          return { name: d.name, path: full, dir, size: dir ? null : s.size, mtime: s.mtimeMs, kind: kindOf(ext, dir) }
        } catch {
          // Junctions like "Application Data" refuse even a stat. Not browsable.
          return null
        }
      }),
    )
  )
    .filter(Boolean)
    .sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name, 'pt-BR', { sensitivity: 'base' }))

  const up = dirname(real)
  return {
    path: real,
    name: basename(real) || real,
    parent: up !== real && inside(roots, up) ? up : null,
    entries,
    truncated: dirents.length > visible.length && visible.length === MAX_ENTRIES,
  }
}

async function readText(roots, asked) {
  const real = await confine(roots, asked)
  const s = await stat(real)
  if (!s.isFile()) {
    const e = new Error('Isto não é um arquivo.')
    e.status = 400
    throw e
  }
  const fh = await openFile(real, 'r')
  try {
    const size = Math.min(s.size, MAX_TEXT_BYTES)
    const buf = Buffer.alloc(size)
    await fh.read(buf, 0, size, 0)
    // A NUL in the first few KB means it is not text, whatever its extension.
    if (buf.subarray(0, 4096).includes(0)) {
      const e = new Error('Este arquivo não é de texto.')
      e.status = 415
      throw e
    }
    return { path: real, text: buf.toString('utf8'), truncated: s.size > MAX_TEXT_BYTES }
  } finally {
    await fh.close()
  }
}

/** The quick-access list on the left of the blade. */
function places(roots) {
  const home = homedir()
  const named = [
    ['Pasta pessoal', home],
    ['Área de Trabalho', resolvePlace('desktop')],
    ['Documentos', resolvePlace('documentos')],
    ['Downloads', resolvePlace('downloads')],
    ['Imagens', resolvePlace('imagens')],
    ['Músicas', resolvePlace('musicas')],
    ['Vídeos', resolvePlace('videos')],
  ]
  const extra = roots
    .filter((r) => !inside([home], r))
    .map((r) => [r, r])
  return [...named, ...extra]
    .filter(([, p]) => existsSync(p))
    .map(([name, path]) => ({ name, path }))
}

const json = (res, cors, status, body) => {
  res.writeHead(status, { ...cors, 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

async function readJson(req) {
  let body = ''
  for await (const chunk of req) {
    body += chunk
    if (body.length > 16 * 1024) throw Object.assign(new Error('too large'), { status: 413 })
  }
  return JSON.parse(body || '{}')
}

/**
 * Handles /fs/* — returns false for anything else so server.mjs carries on.
 * `originOk` is true only when the request carried an allowed Origin header.
 */
export async function handleFs(req, res, cors, { roots, originOk }) {
  if (!req.url?.startsWith('/fs/')) return false
  const url = new URL(req.url, 'http://x')
  try {
    // The phone's storage, over ADB — same routes, `src=phone`.
    if (url.searchParams.get('src') === 'phone' || url.pathname === '/fs/phone-open') {
      const pf = await import('./phonefs.mjs')
      const p = url.searchParams.get('path')
      if (req.method === 'GET' && url.pathname === '/fs/list') {
        json(res, cors, 200, await pf.phoneList(p, url.searchParams.get('hidden') === '1'))
      } else if (req.method === 'GET' && url.pathname === '/fs/text') {
        json(res, cors, 200, await pf.phoneText(p))
      } else if (req.method === 'GET' && url.pathname === '/fs/places') {
        json(res, cors, 200, { places: pf.phonePlaces() })
      } else if (req.method === 'GET' && url.pathname === '/fs/raw') {
        const { body, type } = await pf.phoneRaw(p, { thumb: url.searchParams.get('thumb') === '1' })
        res.writeHead(200, { ...cors, 'content-type': type, 'cache-control': 'max-age=300', 'x-content-type-options': 'nosniff' })
        res.end(body)
      } else if (req.method === 'POST' && url.pathname === '/fs/phone-open') {
        if (!originOk || !String(req.headers['content-type'] ?? '').includes('application/json')) {
          json(res, cors, 403, { error: 'forbidden' })
        } else {
          const { path, to } = await readJson(req)
          if (to === 'pc') {
            const local = await pf.phoneToPc(path)
            json(res, cors, 200, { ok: true, message: `Copiado para ${local} e aberto no PC.` })
          } else {
            json(res, cors, 200, { ok: true, message: await pf.phoneOpen(path) })
          }
        }
      } else {
        json(res, cors, 404, { error: 'unknown' })
      }
      return true
    }

    if (req.method === 'GET' && url.pathname === '/fs/list') {
      json(res, cors, 200, await list(roots, url.searchParams.get('path'), url.searchParams.get('hidden') === '1'))
      return true
    }
    if (req.method === 'GET' && url.pathname === '/fs/text') {
      json(res, cors, 200, await readText(roots, url.searchParams.get('path')))
      return true
    }
    if (req.method === 'GET' && url.pathname === '/fs/places') {
      json(res, cors, 200, { places: places(roots) })
      return true
    }
    if (req.method === 'POST' && url.pathname === '/fs/send-to-phone') {
      // Effectful like /fs/open: only from the app's own page, only as JSON.
      if (!originOk || !String(req.headers['content-type'] ?? '').includes('application/json')) {
        json(res, cors, 403, { error: 'forbidden' })
        return true
      }
      const { path } = await readJson(req)
      const real = await confine(roots, path)
      const { pcToPhone } = await import('./phonefs.mjs')
      const remote = await pcToPhone(real)
      json(res, cors, 200, { ok: true, message: `Enviado para o celular: ${remote.replace('/sdcard/', '')}` })
      return true
    }
    if (req.method === 'POST' && url.pathname === '/fs/open') {
      // The one effectful call: only from the app's own page, only as JSON.
      if (!originOk || !String(req.headers['content-type'] ?? '').includes('application/json')) {
        json(res, cors, 403, { error: 'forbidden' })
        return true
      }
      const { path } = await readJson(req)
      const real = await confine(roots, path)
      const result = await openPath(real)
      json(res, cors, result.ok ? 200 : 400, result.ok ? { ok: true } : { error: result.error })
      return true
    }
    json(res, cors, 404, { error: 'unknown' })
  } catch (err) {
    json(res, cors, err.status ?? 500, { error: err.message ?? String(err) })
  }
  return true
}

/** For the tool: the same confinement, so the model is told no up front. */
export async function checkFolder(roots, asked) {
  const real = await confine(roots, asked)
  if (!(await stat(real)).isDirectory()) throw new Error(`${real} é um arquivo, não uma pasta.`)
  return real
}
