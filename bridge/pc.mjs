import { execFile } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { extname, resolve } from 'node:path'
import { homedir } from 'node:os'
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'

/**
 * `pc_*` — the everyday things you ask a desktop assistant for, on Windows.
 *
 * Opening an app, a site or a folder, and turning the volume down, should not
 * need the full shell: with JARVIS_ALLOW_WRITES off, Bash is withheld (rightly
 * — a misheard sentence there can delete things), and that used to leave
 * "open Spotify" with nothing to run. These tools can only do what their names
 * say. None of them takes a command line, none can delete or overwrite
 * anything, and executables are refused by the file opener — an app is opened
 * by name, from the Start menu, or not at all. So they are allowed in
 * read-only mode too (see decideTool).
 */

const ok = (text) => ({ content: [{ type: 'text', text }] })
const refuse = (text) => ({ isError: true, content: [{ type: 'text', text }] })

function run(file, args, timeout = 15000) {
  return new Promise((done, fail) => {
    execFile(file, args, { timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      // explorer.exe exits 1 even when it opened the thing; the caller decides.
      if (err && file !== 'explorer.exe') fail(err)
      else done(String(stdout ?? ''))
    })
  })
}

const powershell = (script) =>
  run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script])

/** Lowercase, no accents, no punctuation — "Configurações" matches "configuracoes". */
const fold = (s) =>
  String(s)
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()

// ---------------------------------------------------------------------------
// Apps — everything in the Start menu, desktop programs and Store apps alike.
// ---------------------------------------------------------------------------

let apps = null
let appsAt = 0

async function startApps() {
  // Installing something mid-session should not need a restart to be found.
  if (apps && Date.now() - appsAt < 10 * 60 * 1000) return apps
  const raw = await powershell(
    '[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-StartApps | Select-Object Name,AppID | ConvertTo-Json -Compress',
  )
  const list = JSON.parse(raw || '[]')
  apps = (Array.isArray(list) ? list : [list])
    .filter((a) => a?.Name && a?.AppID)
    .map((a) => ({ name: a.Name, id: a.AppID, key: fold(a.Name) }))
  appsAt = Date.now()
  return apps
}

/** Uninstallers and help files live in the Start menu too, and are never meant. */
const NOISE = /\b(uninstall|desinstalar|readme|help|ajuda|documentation|website|license)\b/

function rank(query) {
  const q = fold(query)
  const words = q.split(' ').filter(Boolean)
  return (app) => {
    const k = app.key
    if (NOISE.test(k)) return 0
    if (k === q) return 100
    if (k.startsWith(q)) return 80
    if (k.split(' ').includes(q)) return 70
    if (k.includes(q)) return 60
    if (words.length && words.every((w) => k.includes(w))) return 50
    return 0
  }
}

async function findApps(query, limit = 8) {
  const score = rank(query)
  return (await startApps())
    .map((a) => ({ ...a, score: score(a) }))
    .filter((a) => a.score > 0)
    .sort((a, b) => b.score - a.score || a.name.length - b.name.length)
    .slice(0, limit)
}

// ---------------------------------------------------------------------------
// Files and folders
// ---------------------------------------------------------------------------

/** Opening one of these runs it. That is what the shell is for, not this. */
export const EXECUTABLE = new Set([
  '.exe', '.bat', '.cmd', '.com', '.ps1', '.psm1', '.vbs', '.vbe', '.js', '.jse',
  '.wsf', '.wsh', '.msi', '.msp', '.scr', '.pif', '.lnk', '.url', '.reg', '.hta',
  '.cpl', '.jar', '.appref-ms', '.application', '.msc', '.inf', '.dll', '.sys',
])

/** Words people say instead of paths. */
const PLACES = {
  desktop: 'Desktop', 'area de trabalho': 'Desktop',
  documents: 'Documents', documentos: 'Documents',
  downloads: 'Downloads',
  pictures: 'Pictures', imagens: 'Pictures', fotos: 'Pictures',
  music: 'Music', musicas: 'Music', musica: 'Music',
  videos: 'Videos', video: 'Videos',
  home: '', 'pasta pessoal': '',
}

export function resolvePlace(input) {
  const raw = String(input ?? '').trim().replace(/^"|"$/g, '')
  const named = PLACES[fold(raw)]
  if (named !== undefined) {
    // OneDrive moves the shell folders; prefer the one that exists.
    const onedrive = resolve(homedir(), 'OneDrive', named)
    const local = resolve(homedir(), named)
    return named && existsSync(onedrive) && !existsSync(local) ? onedrive : local
  }
  const expanded = raw.replace(/^~(?=$|[\\/])/, homedir()).replace(/%([^%]+)%/g, (_, v) => process.env[v] ?? `%${v}%`)
  return resolve(expanded)
}

/**
 * Open a folder in Explorer or a file in its default app. Programs and scripts
 * are refused: opening one of those runs it.
 */
export async function openPath(target) {
  if (!existsSync(target)) return { ok: false, error: `Não existe nada em ${target}.` }
  let isDir = false
  try {
    isDir = statSync(target).isDirectory()
  } catch {
    /* treat as a file */
  }
  if (!isDir && EXECUTABLE.has(extname(target).toLowerCase())) {
    return { ok: false, error: `${target} é um programa ou script, e isto não executa programas.` }
  }
  await run('explorer.exe', [target])
  return { ok: true }
}

// ---------------------------------------------------------------------------
// Media and volume — the multimedia keys, pressed virtually.
// ---------------------------------------------------------------------------

const MEDIA_KEYS = {
  volume_up: 0xaf,
  volume_down: 0xae,
  mute: 0xad,
  play_pause: 0xb3,
  next: 0xb0,
  previous: 0xb1,
  stop: 0xb2,
}

async function pressKey(vk, times) {
  // Native SendInput via koffi when available — instant. The PowerShell route
  // below compiles a type on every call (about a second).
  try {
    const { pressVk } = await import('./desktop.mjs')
    return await pressVk(vk, times)
  } catch {
    /* fall through */
  }
  const script =
    'Add-Type -Name K -Namespace W -MemberDefinition \'[DllImport("user32.dll")] public static extern void keybd_event(byte k, byte s, uint f, UIntPtr e);\'; ' +
    `1..${times} | ForEach-Object { [W.K]::keybd_event(${vk},0,0,[UIntPtr]::Zero); [W.K]::keybd_event(${vk},0,2,[UIntPtr]::Zero); Start-Sleep -Milliseconds 15 }`
  await powershell(script)
}

/** Open an http(s) address in the default browser. */
export async function openUrlInBrowser(href) {
  const u = new URL(href)
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('Only http(s).')
  await run('rundll32.exe', ['url.dll,FileProtocolHandler', u.href])
}

/** For reflexes: a media/volume key on the PC. Volume steps 5 at a time (≈10%). */
export async function pcMedia(action) {
  const vk = MEDIA_KEYS[action]
  if (!vk) throw new Error(`unknown media action ${action}`)
  await pressKey(vk, action.startsWith('volume') ? 5 : 1)
}

/**
 * For reflexes: open an app only on a confident match (exact or prefix), so a
 * reflex never opens the wrong program. Anything vaguer returns null and the
 * request goes to the model, which can ask or search.
 */
export async function pcOpenAppStrict(name) {
  const hits = await findApps(name, 3)
  const best = hits[0]
  if (!best || best.score < 80) return null
  await run('explorer.exe', [`shell:AppsFolder\\${best.id}`])
  return best.name
}

// ---------------------------------------------------------------------------

/**
 * @param {(path: string) => Promise<string>} [showFolder] - opens a folder
 *   blade on the interface; resolves to the real path, throws if refused.
 */
export function pcServer(showFolder) {
  return createSdkMcpServer({
    name: 'jarvis_pc',
    version: '1.0.0',
    instructions:
      "Control of the user's Windows PC for everyday requests: open apps, " +
      'websites, files and folders, and set the volume or control music. Use ' +
      'these instead of a shell for anything they cover.',
    alwaysLoad: true,
    tools: [
      tool(
        'pc_open_app',
        `Open an application on the user's PC by name — anything in the Windows Start menu, desktop programs and Store apps alike ("Spotify", "Calculadora", "Bloco de Notas", "Discord", "Configurações"). Matching is forgiving about case and accents, and app names are in the PC's language (Portuguese). If it says nothing matched, call pc_find_apps with a shorter or different word and try again with an exact name from the list — do not give up after one miss.`,
        {
          name: z.string().describe('The app name, as the user said it or as listed by pc_find_apps.'),
          background: z
            .union([z.boolean(), z.string()])
            .optional()
            .catch(undefined)
            .describe('true = start it minimised and keep the current window in front (use while a game or fullscreen app is in front).'),
        },
        async ({ name, background }) => {
          try {
            const hits = await findApps(name, 5)
            if (!hits.length) return refuse(`No app matching "${name}" in the Start menu.`)
            const best = hits[0]
            if (background === true || background === 'true') {
              const { launchInBackground } = await import('./desktop.mjs')
              await launchInBackground(`shell:AppsFolder\\${best.id}`)
              return ok(`Started "${best.name}" in the background; the window in front kept the focus.`)
            }
            await run('explorer.exe', [`shell:AppsFolder\\${best.id}`])
            const others = hits.slice(1).map((h) => h.name)
            return ok(
              `Opened "${best.name}".` +
                (others.length ? ` Other close matches: ${others.join(', ')}.` : ''),
            )
          } catch (err) {
            return refuse(`Could not open the app: ${err.message}`)
          }
        },
      ),

      tool(
        'pc_find_apps',
        'Search the apps installed on the PC (the Start menu). Use when pc_open_app found nothing, or to answer "do I have X installed".',
        { query: z.string().describe('A word from the app name. Empty lists everything.').optional() },
        async ({ query }) => {
          try {
            const list = query ? await findApps(query, 25) : (await startApps()).slice(0, 200)
            if (!list.length) return ok(`Nothing installed matches "${query}".`)
            return ok(list.map((a) => a.name).join('\n'))
          } catch (err) {
            return refuse(`Could not read the app list: ${err.message}`)
          }
        },
      ),

      tool(
        'pc_open_url',
        "Open a website in the user's default browser, on their desktop (not on the JARVIS display). For a search, pass a search URL such as https://www.google.com/search?q=... or https://www.youtube.com/results?search_query=...",
        { url: z.string().describe('A full http(s) URL.') },
        async ({ url }) => {
          let u
          try {
            u = new URL(/^https?:\/\//i.test(url) ? url : `https://${url}`)
          } catch {
            return refuse(`Not a valid address: ${url}`)
          }
          if (u.protocol !== 'http:' && u.protocol !== 'https:') {
            return refuse('Only http and https addresses can be opened.')
          }
          try {
            await run('rundll32.exe', ['url.dll,FileProtocolHandler', u.href])
            return ok(`Opened ${u.href}`)
          } catch (err) {
            return refuse(`Could not open the browser: ${err.message}`)
          }
        },
      ),

      tool(
        'pc_open_path',
        'Open a folder in File Explorer, or a document/photo/video in its default app. Accepts a full path, ~ for the home folder, or a place name: Desktop / Área de Trabalho, Documentos, Downloads, Imagens, Músicas, Vídeos. Programs and scripts are refused — open apps with pc_open_app.',
        { path: z.string() },
        async ({ path }) => {
          const target = resolvePlace(path)
          const result = await openPath(target)
          return result.ok ? ok(`Opened ${target}`) : refuse(result.error)
        },
      ),

      tool(
        'pc_show_folder',
        'Show a folder ON THE JARVIS INTERFACE, as a file browser the user navigates themselves — by mouse or by hand gestures: open subfolders, go up, preview images and text files, open a file in its app. This is the default when the user asks to see, show, browse or open a folder ("mostra minha pasta de Downloads", "abre a pasta Documentos aqui"). Use pc_open_path only when they explicitly want Windows Explorer, or to open one specific file in its app. Accepts a full path, ~, or a place name (Downloads, Documentos, Área de Trabalho, Imagens, Músicas, Vídeos). Limited to the user\'s own folders.',
        { path: z.string().optional().describe('Folder to show. Omit for the home folder.') },
        async ({ path }) => {
          if (!showFolder) return refuse('The folder browser is not available.')
          try {
            const real = await showFolder(path ?? '~')
            return ok(`Showing ${real} on the interface. The user can browse it from there; you do not need to list its contents aloud unless asked.`)
          } catch (err) {
            return refuse(String(err?.message ?? err))
          }
        },
      ),

      tool(
        'pc_media',
        'Volume and music control, as if pressing the keyboard media keys: volume_up, volume_down, mute (toggles), play_pause, next, previous, stop. Each volume step is 2%; use `times` for bigger changes (10 steps ≈ 20%).',
        {
          action: z.enum(['volume_up', 'volume_down', 'mute', 'play_pause', 'next', 'previous', 'stop']),
          times: z.union([z.number(), z.string()]).optional().catch(undefined),
        },
        async ({ action, times }) => {
          const n = Math.min(50, Math.max(1, Math.round(Number(times) || 1)))
          try {
            await pressKey(MEDIA_KEYS[action], action.startsWith('volume') ? n : 1)
            return ok(`Done: ${action}${n > 1 ? ` ×${n}` : ''}.`)
          } catch (err) {
            return refuse(`Could not press the key: ${err.message}`)
          }
        },
      ),
    ],
  })
}
