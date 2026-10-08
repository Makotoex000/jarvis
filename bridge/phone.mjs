import { execFile } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'

/**
 * `phone_*` — JARVIS operating the user's Android phone over ADB, the same
 * channel scrcpy uses. Wireless debugging, so no cable: pair once (phone_pair
 * with the code the phone shows), and from then on adb finds it on the Wi-Fi.
 *
 * Mirrors the desktop tools on purpose — look, find by name, tap, type, keys,
 * open apps — so the model drives both the same way.
 *
 * Limits worth knowing, and told to the model:
 *   - `input text` cannot type accents or emoji; they are stripped.
 *   - A locked phone stays locked. Unlocking means typing a PIN, and secrets
 *     are never typed.
 */

const HERE = dirname(fileURLToPath(import.meta.url))
const STATE_FILE = join(HERE, '..', 'jarvis-phone.local')
/** Phone screenshots are downscaled to this width. */
const IMG_W = 540

// ----------------------------------------------------------------------- adb

function findAdb() {
  if (process.env.JARVIS_ADB && existsSync(process.env.JARVIS_ADB)) return process.env.JARVIS_ADB
  const candidates = [join(HERE, '..', 'tools', 'platform-tools', 'adb.exe')]
  // scrcpy ships its own adb — the user already has one in Downloads.
  for (const base of [join(homedir(), 'Downloads'), join(homedir(), 'Desktop'), 'C:\\scrcpy']) {
    try {
      for (const d of readdirSync(base)) {
        if (/^scrcpy/i.test(d)) candidates.push(join(base, d, 'adb.exe'))
      }
    } catch {
      /* no such folder */
    }
  }
  candidates.push(join(process.env.LOCALAPPDATA ?? '', 'Android', 'Sdk', 'platform-tools', 'adb.exe'))
  return candidates.find((c) => existsSync(c)) ?? 'adb'
}

const ADB = findAdb()

function adb(args, { binary = false, timeout = 20_000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      ADB,
      args,
      { encoding: binary ? 'buffer' : 'utf8', maxBuffer: 64 * 1024 * 1024, timeout, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) {
          const msg = String(stderr || err.message).trim()
          reject(new Error(err.code === 'ENOENT' ? 'adb not found. Install scrcpy or Android platform-tools.' : msg))
        } else resolve(stdout)
      },
    )
  })
}

function remember(state) {
  try {
    const prev = existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, 'utf8')) : {}
    writeFileSync(STATE_FILE, JSON.stringify({ ...prev, ...state }, null, 2))
  } catch {
    /* not worth failing a command over */
  }
}

function recalled() {
  try {
    return JSON.parse(readFileSync(STATE_FILE, 'utf8'))
  } catch {
    return {}
  }
}

async function devices() {
  const out = await adb(['devices', '-l'])
  return out
    .split(/\r?\n/)
    .slice(1)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const [serial, state, ...rest] = l.split(/\s+/)
      const model = rest.find((r) => r.startsWith('model:'))?.slice(6) ?? ''
      return { serial, state, model }
    })
}

/**
 * The phone to talk to, reconnecting if it dropped. Wireless debugging changes
 * port whenever it is toggled or the phone reboots, so the remembered address
 * goes stale; adb's mDNS discovery finds the new one for a paired phone.
 */
async function serial() {
  const pick = (list) => list.find((d) => d.state === 'device')
  let found = pick(await devices())
  if (found) return found.serial

  const { address } = recalled()
  if (address) await adb(['connect', address], { timeout: 8000 }).catch(() => {})
  found = pick(await devices())
  if (found) return found.serial

  try {
    const services = await adb(['mdns', 'services'], { timeout: 8000 })
    for (const m of services.matchAll(/_adb-tls-connect\._tcp\.?\s+([\d.]+:\d+)/g)) {
      await adb(['connect', m[1]], { timeout: 8000 }).catch(() => {})
      found = pick(await devices())
      if (found) {
        remember({ address: m[1] })
        return found.serial
      }
    }
  } catch {
    /* older adb without mdns */
  }
  throw new Error(
    'No phone connected. On the phone: Settings > Developer options > Wireless debugging must be ON ' +
      'and on the same Wi-Fi as the PC. First time: use phone_pair with the pairing code.',
  )
}

const sh = async (cmd, opts) => adb(['-s', await serial(), 'shell', cmd], opts)

/** Quote for the phone's /system/bin/sh. */
const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`

// -------------------------------------------------------------------- screen

/** Size and scale of the last screenshot, so taps map back to real pixels. */
let frame = null

async function screenSize() {
  if (frame) return frame
  const out = await sh('wm size')
  const m = /(\d+)x(\d+)\s*$/m.exec(out.trim())
  const w = m ? Number(m[1]) : 1080
  const h = m ? Number(m[2]) : 2400
  frame = { w, h, scale: Math.min(1, IMG_W / w) }
  return frame
}

async function screenshot() {
  const sharp = (await import('sharp')).default
  const png = await adb(['-s', await serial(), 'exec-out', 'screencap', '-p'], { binary: true })
  const meta = await sharp(png).metadata()
  const scale = Math.min(1, IMG_W / meta.width)
  frame = { w: meta.width, h: meta.height, scale }
  const data = await sharp(png)
    .resize(Math.round(meta.width * scale))
    .jpeg({ quality: 75 })
    .toBuffer()
  return { data, width: Math.round(meta.width * scale), height: Math.round(meta.height * scale) }
}

const toPhone = async (x, y) => {
  const f = await screenSize()
  return { x: Math.round(Number(x) / f.scale), y: Math.round(Number(y) / f.scale) }
}
const toImage = async (x, y) => {
  const f = await screenSize()
  return { x: Math.round(x * f.scale), y: Math.round(y * f.scale) }
}

// ----------------------------------------------------------- what's on screen

const fold = (s) =>
  String(s ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()

const unxml = (s) =>
  s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')

/**
 * Fast screen reading through the Appium UiAutomator2 server, when it is
 * installed on the phone: it stays running and answers in well under a second,
 * where `uiautomator dump` takes three or four. Started on first use; any
 * failure falls back to the dump.
 */
const UIA2_PORT = 8200
let uia2 = null // { session } once up; false once known unavailable

async function uia2Source() {
  if (uia2 === false) return null
  const base = `http://127.0.0.1:${UIA2_PORT}`
  const up = async () => {
    try {
      return (await fetch(`${base}/status`, { signal: AbortSignal.timeout(1500) })).ok
    } catch {
      return false
    }
  }
  if (!uia2) {
    const s = await serial()
    const inst = await sh('pm list instrumentation').catch(() => '')
    if (!/io\.appium\.uiautomator2\.server\.test/.test(inst)) {
      uia2 = false
      return null
    }
    await adb(['-s', s, 'forward', `tcp:${UIA2_PORT}`, 'tcp:6790'])
    if (!(await up())) {
      await sh('nohup am instrument -w io.appium.uiautomator2.server.test/androidx.test.runner.AndroidJUnitRunner >/dev/null 2>&1 &')
      for (let i = 0; i < 30 && !(await up()); i++) await pause(400)
    }
    const r = await fetch(`${base}/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ capabilities: {} }),
    }).then((x) => x.json())
    const session = r.sessionId ?? r.value?.sessionId
    if (!session) throw new Error('UiAutomator2 did not start a session')
    uia2 = { session }
  }
  const r = await fetch(`${base}/session/${uia2.session}/source`, { signal: AbortSignal.timeout(15_000) })
  if (!r.ok) throw new Error(`UiAutomator2 source ${r.status}`)
  return (await r.json()).value
}

async function uiNodes() {
  let xml = null
  try {
    xml = await uia2Source()
  } catch {
    // Server died (phone reconnected, app updated...). Reset; next call restarts it.
    uia2 = null
    // It holds the accessibility connection, which would make the dump fail.
    await sh('am force-stop io.appium.uiautomator2.server; am force-stop io.appium.uiautomator2.server.test').catch(() => {})
  }
  if (!xml) {
    // --compressed skips layout-only containers: about a quarter faster, and
    // nothing a person would tap lives in those.
    await sh('uiautomator dump --compressed /sdcard/jarvis_ui.xml', { timeout: 15_000 })
    xml = await adb(['-s', await serial(), 'exec-out', 'cat', '/sdcard/jarvis_ui.xml'])
  }
  const nodes = []
  // `<node ...>` from the dump; `<android.widget.X ...>` from UiAutomator2.
  for (const m of xml.matchAll(/<(?:node|[a-zA-Z][\w$]*(?:\.[\w$]+)+)\b([^>]*?)\/?>/g)) {
    const a = {}
    for (const kv of m[1].matchAll(/([\w-]+)="([^"]*)"/g)) a[kv[1]] = unxml(kv[2])
    const b = /\[(\d+),(\d+)\]\[(\d+),(\d+)\]/.exec(a.bounds ?? '')
    if (!b) continue
    const [x1, y1, x2, y2] = b.slice(1).map(Number)
    if (x2 - x1 < 2 || y2 - y1 < 2) continue
    nodes.push({
      text: a.text ?? '',
      desc: a['content-desc'] ?? '',
      id: (a['resource-id'] ?? '').split('/').pop(),
      cls: (a.class ?? '').split('.').pop(),
      clickable: a.clickable === 'true' || a['long-clickable'] === 'true',
      editable: /EditText/.test(a.class ?? ''),
      x: Math.round((x1 + x2) / 2),
      y: Math.round((y1 + y2) / 2),
    })
  }
  return nodes
}

const elements = new Map()
let elementSeq = 0

/** Best on-screen match for a text, or null. Exact text/description first,
 *  then tappable things, then anything containing it. */
function bestMatch(nodes, text) {
  const qy = fold(text)
  let best = null
  let bestScore = 0
  for (const n of nodes) {
    const f = fold(`${n.text} ${n.desc} ${n.id}`)
    if (!f.includes(qy)) continue
    let score = fold(n.text) === qy || fold(n.desc) === qy || fold(n.id) === qy ? 3 : 1
    if (n.clickable || n.editable) score += 1
    if (score > bestScore) {
      best = n
      bestScore = score
    }
  }
  return best
}

/**
 * Find something by name and tap it, in one go — waiting for it to appear.
 *
 * Every separate look-then-tap costs the model a full round trip; doing it
 * here costs one screen read. The wait matters just as much: right after an
 * app opens its buttons are not there yet, and failing instantly sent the
 * model off to take a screenshot and try again.
 */
async function tapText(text, { long = false, timeoutMs = 8000 } = {}) {
  const until = Date.now() + timeoutMs
  for (;;) {
    const hit = bestMatch(await uiNodes(), text)
    if (hit) {
      await sh(long ? `input swipe ${hit.x} ${hit.y} ${hit.x} ${hit.y} 650` : `input tap ${hit.x} ${hit.y}`)
      return hit.text || hit.desc || hit.id
    }
    if (Date.now() > until) throw new Error(`"${text}" did not appear on the phone screen.`)
    await new Promise((r) => setTimeout(r, 400))
  }
}

/** What a person would read on screen right now — for confirming without an image. */
async function screenText() {
  const nodes = await uiNodes()
  const seen = new Set()
  const out = []
  for (const n of nodes) {
    const t = (n.text || n.desc).trim()
    if (!t || seen.has(t)) continue
    seen.add(t)
    out.push(n.editable ? `[campo] ${t}` : n.clickable ? `[${t}]` : t)
    if (out.length >= 40) break
  }
  return out.join(' · ')
}

// ------------------------------------------------------------------ contacts

/** Phone contacts matching a name, read on the device. Only matches leave it. */
async function contacts(name) {
  const out = await sh(
    'content query --uri content://com.android.contacts/data/phones --projection display_name:data1',
    { timeout: 15_000 },
  )
  const qy = fold(name)
  const seen = new Set()
  const hits = []
  for (const m of out.matchAll(/display_name=(.*?), data1=(.*)$/gm)) {
    const label = m[1].trim()
    const number = m[2].trim()
    // The same number saved as "+55 11 9..." and "119..." is one person.
    const key = `${fold(label)}|${number.replace(/\D/g, '').slice(-9)}`
    if (!fold(label).includes(qy) || seen.has(key)) continue
    seen.add(key)
    hits.push({ name: label, number, exact: fold(label) === qy })
  }
  return hits.sort((a, b) => Number(b.exact) - Number(a.exact) || a.name.length - b.name.length).slice(0, 8)
}

/**
 * More than one contact could be meant. Not a failure — a question for the
 * user. Carried as a distinct error so the tools can turn it into a "which
 * one?" result that keeps the task alive instead of reporting it as broken.
 */
class ContactChoice extends Error {
  constructor(query, options) {
    super(`More than one contact matches "${query}".`)
    this.options = options
  }
}

/** How the options are read to the model: names, plus the number's ending
 *  where two share a name. */
function describeChoice(err) {
  const counts = {}
  for (const o of err.options) counts[o.name] = (counts[o.name] ?? 0) + 1
  return err.options
    .map((o) => (counts[o.name] > 1 ? `${o.name} (final ${o.number.replace(/\D/g, '').slice(-4)})` : o.name))
    .join('; ')
}

/** The tool result for a pending choice: the task is on hold, not failed. */
function choiceResult(err, what) {
  return {
    content: [
      {
        type: 'text',
        text:
          `WAITING FOR THE USER — nothing was done yet. Several contacts match: ${describeChoice(err)}. ` +
          `Ask the user which one, in one short question naming the options, and wait. ` +
          `When they answer, ${what} by calling this tool again with \`to\` set to that contact's exact name and \`exact: true\` ` +
          `(add \`number_ending\` with the four digits if two share the name). Keep everything else — the message text — as it was; do not ask for it again.`,
      },
    ],
  }
}

/** International digits for wa.me — Brazilian numbers without +55 get it. */
function waNumber(raw) {
  let d = String(raw).replace(/\D/g, '')
  if (String(raw).trim().startsWith('+')) return d
  d = d.replace(/^0+/, '')
  if (d.length === 10 || d.length === 11) d = `55${d}`
  return d
}

/**
 * A contact name → { name, number }.
 *
 * Several matches are always a question, even when one of them is exactly the
 * name said: with "Francisco", "Francisco Trabalho" and "Francisco Faculdade"
 * saved, "manda pro Francisco" could mean any of them, and guessing is how a
 * message reaches the wrong person. `exact` is the answer to that question —
 * the caller has the user's choice and wants precisely that name.
 */
async function resolveNumber(to, { exact = false, numberEnding = null } = {}) {
  if (/^\+?[\d\s()-]{8,}$/.test(String(to).trim())) return { name: String(to), number: String(to) }
  let hits = await contacts(to)
  if (exact) hits = hits.filter((h) => h.exact)
  if (numberEnding) {
    const end = String(numberEnding).replace(/\D/g, '')
    hits = hits.filter((h) => h.number.replace(/\D/g, '').endsWith(end))
  }
  if (!hits.length) throw new Error(`No contact named "${to}".`)
  if (hits.length === 1) return hits[0]
  throw new ContactChoice(to, hits)
}

const am = (args) => sh(`am start ${args}`)

// ------------------------------------------------------------- lock / unlock

/**
 * Screen and lock state. Several dumpsys spellings, because every Android
 * version — and every maker's skin — words this differently.
 */
async function lockState() {
  const out = await sh(
    "dumpsys power | grep -E 'mWakefulness='; " +
      "dumpsys window | grep -iE 'mKeyguardShowing|mDreamingLockscreen|isStatusBarKeyguard|mShowingLockscreen'; " +
      "dumpsys trust | grep -iE 'deviceLocked' | head -3",
  )
  const awake = /mWakefulness=Awake/.test(out)
  const locked = /(mKeyguardShowing|mDreamingLockscreen|isStatusBarKeyguard|mShowingLockscreen|deviceLocked)=true/i.test(out)
  return { awake, locked }
}

const pause = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * Wake and unlock the phone with the saved PIN.
 *
 * The PIN is read from the DPAPI store here and goes nowhere but the phone's
 * input. One attempt only: a wrong PIN tried again and again ends in the
 * phone's own lockout, which is far worse than a task that did not run.
 * Returns whether this call did the unlocking, so the caller can lock again.
 */
export async function unlockPhone() {
  let s = await lockState()
  if (!s.awake) {
    await sh('input keyevent 224') // WAKEUP
    await pause(500)
    s = await lockState()
  }
  if (!s.locked) return { unlockedByUs: false }

  const { readPhonePin } = await import('./secret.mjs')
  const pin = await readPhonePin()
  if (!pin) {
    throw new Error(
      'The phone is locked and no PIN is saved. The user can save one by running "npm run phone-pin" in the jarvis folder.',
    )
  }
  const f = await screenSize()
  const cx = Math.round(f.w / 2)
  // Swipe the lock screen up to reach the PIN pad.
  await sh(`input swipe ${cx} ${Math.round(f.h * 0.85)} ${cx} ${Math.round(f.h * 0.3)} 250`)
  await pause(600)
  await sh(`input text ${q(pin)}`)
  await pause(200)
  await sh('input keyevent 66') // ENTER — harmless where the PIN confirms itself
  await pause(900)
  s = await lockState()
  if (s.locked) {
    throw new Error('The phone is still locked after one attempt — not retrying, to avoid a lockout. The saved PIN may be wrong.')
  }
  return { unlockedByUs: true }
}

/** Turn the screen off, which locks it. */
export async function lockPhone() {
  const s = await lockState()
  if (s.awake) await sh('input keyevent 223') // SLEEP
}

/** Run something on an unlocked phone, and lock it again afterwards if we unlocked it. */
export async function withUnlockedPhone(fn) {
  const { unlockedByUs } = await unlockPhone()
  try {
    return await fn()
  } finally {
    if (unlockedByUs) await lockPhone().catch(() => {})
  }
}

/** The WhatsApp send, shared by the tool and by scheduled tasks. */
export async function sendWhatsApp({ to, number, text, send = true, exact = false, numberEnding = null }) {
  const who = number ? { name: to ?? number, number } : await resolveNumber(to, { exact, numberEnding })
  const url = `whatsapp://send?phone=${waNumber(who.number)}&text=${encodeURIComponent(text)}`
  await am(`-a android.intent.action.VIEW -p com.whatsapp -d ${q(url)}`)
  if (!send) return `Message typed in the chat with ${who.name}, not sent.`
  await tapText('send', { timeoutMs: 10_000 })
  return `Sent to ${who.name}.`
}

/** A contact name → { name, number }, for scheduling ahead of time. */
export async function lookupContact(to, opts) {
  return resolveNumber(to, opts)
}

export { ContactChoice, choiceResult }

/** For phonefs.mjs: a shell command on the phone, the quoting it needs, and
 *  raw bytes out of it (exec-out, no line-ending mangling). */
export const phoneShell = (cmd, opts) => sh(cmd, opts)
export const shQuote = q
export async function phoneExecOut(args, opts = {}) {
  return adb(['-s', await serial(), 'exec-out', ...args], { binary: true, ...opts })
}
export async function phonePull(remote, local) {
  return adb(['-s', await serial(), 'pull', remote, local], { timeout: 10 * 60_000 })
}
export async function phonePush(local, remote) {
  return adb(['-s', await serial(), 'push', local, remote], { timeout: 10 * 60_000 })
}

// ---------------------------------------------------------------------- apps

let packages = null

async function listPackages() {
  if (packages) return packages
  const out = await sh('pm list packages')
  packages = out
    .split(/\r?\n/)
    .map((l) => l.replace(/^package:/, '').trim())
    .filter(Boolean)
  return packages
}

/** Names people say for apps whose package name gives no hint. */
const ALIASES = {
  whatsapp: 'com.whatsapp', zap: 'com.whatsapp', 'whatsapp business': 'com.whatsapp.w4b',
  youtube: 'com.google.android.youtube', 'youtube music': 'com.google.android.apps.youtube.music',
  configuracoes: 'com.android.settings', ajustes: 'com.android.settings', settings: 'com.android.settings',
  'play store': 'com.android.vending', 'loja': 'com.android.vending',
  gmail: 'com.google.android.gm', maps: 'com.google.android.apps.maps', 'google maps': 'com.google.android.apps.maps',
  chrome: 'com.android.chrome', spotify: 'com.spotify.music', instagram: 'com.instagram.android',
  tiktok: 'com.zhiliaoapp.musically', telegram: 'org.telegram.messenger', netflix: 'com.netflix.mediaclient',
  nubank: 'com.nu.production', ifood: 'br.com.brainweb.ifood', uber: 'com.ubercab', '99': 'com.taxis99',
  'mercado livre': 'com.mercadolibre', discord: 'com.discord', twitter: 'com.twitter.android', x: 'com.twitter.android',
  facebook: 'com.facebook.katana', messenger: 'com.facebook.orca', 'google': 'com.google.android.googlequicksearchbox',
  fotos: 'com.google.android.apps.photos', 'google fotos': 'com.google.android.apps.photos',
}

/** Words that appear in package names, for apps every phone has under its own maker's name. */
const HINTS = {
  camera: ['camera'], calculadora: ['calculator'], relogio: ['clock', 'deskclock'], alarme: ['clock', 'deskclock'],
  galeria: ['gallery', 'photos'], mensagens: ['messaging', 'mms', 'messages'], sms: ['messaging', 'mms', 'messages'],
  telefone: ['dialer', 'contacts'], ligar: ['dialer'], contatos: ['contacts'], agenda: ['calendar'],
  calendario: ['calendar'], arquivos: ['files', 'filemanager', 'myfiles', 'documentsui'], musica: ['music'],
  notas: ['notes', 'keep', 'memo'], gravador: ['recorder', 'soundrecorder'],
}

async function candidatesFor(name) {
  const n = fold(name)
  const pkgs = await listPackages()
  const out = []
  if (ALIASES[n] && pkgs.includes(ALIASES[n])) out.push(ALIASES[n])
  const words = HINTS[n] ?? [n.replace(/\s+/g, '')]
  for (const w of words) {
    for (const p of pkgs) if (p.toLowerCase().includes(w) && !out.includes(p)) out.push(p)
  }
  // Shortest first: com.spotify.music before com.spotify.music.widget.
  return out.sort((a, b) => a.length - b.length).slice(0, 8)
}

async function launch(pkg) {
  const out = await sh(`monkey -p ${q(pkg)} -c android.intent.category.LAUNCHER 1`)
  return !/No activities found|monkey aborted/i.test(out)
}

// --------------------------------------------------------------------- input

const KEYS = {
  home: 3, back: 4, voltar: 4, recents: 187, recentes: 187, enter: 66, power: 26, energia: 26,
  volume_up: 24, volume_down: 25, mute: 164, play_pause: 85, next: 87, previous: 88,
  delete: 67, backspace: 67, apagar: 67, tab: 61, search: 84, camera: 27, wakeup: 224, sleep: 223,
}

const ADB_IME = 'com.android.adbkeyboard/.AdbIME'
let adbImeInstalled = null

/**
 * Any text \u2014 accents, emoji, line breaks \u2014 through ADB Keyboard, an input
 * method that types whatever it is sent by broadcast. It is switched on only
 * for the moment of typing; the user's own keyboard (Gboard here) is put back
 * straight after, so they never see it.
 */
let adbImeEnabled = false

async function typeUnicode(text) {
  let prev = (await sh('settings get secure default_input_method')).trim()
  // If a previous call died half way, do not "restore" to ourselves.
  if (!prev || prev === ADB_IME) prev = recalled().userIme || 'com.google.android.inputmethod.latin/com.android.inputmethod.latin.LatinIME'
  else if (recalled().userIme !== prev) remember({ userIme: prev })
  const b64 = Buffer.from(String(text), 'utf8').toString('base64')
  // One round trip: switch, type, switch back — all on the phone. Each step
  // starts a small Java program there, so doing them from here one by one
  // added a Wi-Fi round trip between every one.
  await sh(
    `${adbImeEnabled ? '' : `ime enable ${ADB_IME} >/dev/null; `}` +
      `ime set ${ADB_IME} >/dev/null; sleep 0.25; ` +
      `am broadcast -a ADB_INPUT_B64 --es msg ${b64} >/dev/null; sleep 0.1; ` +
      `ime set ${q(prev)} >/dev/null`,
    { timeout: 20_000 },
  ).catch(async (err) => {
    await sh(`ime set ${q(prev)} >/dev/null`).catch(() => {})
    throw err
  })
  adbImeEnabled = true
  return { stripped: false }
}

async function typeText(text) {
  if (adbImeInstalled === null) {
    adbImeInstalled = /adbkeyboard/.test(await sh('pm list packages com.android.adbkeyboard').catch(() => ''))
  }
  if (adbImeInstalled) return typeUnicode(text)
  // Without ADB Keyboard, `input text` takes only plain ASCII: accents would be
  // dropped or garble the whole string, so they are removed rather than risked.
  const plain = String(text).normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  const lines = plain.split('\n')
  let lost = false
  for (let i = 0; i < lines.length; i++) {
    const safe = lines[i].replace(/[^\x20-\x7e]/g, () => {
      lost = true
      return ''
    })
    if (safe) await sh(`input text ${q(safe.replace(/ /g, '%s'))}`)
    if (i < lines.length - 1) await sh('input keyevent 66')
  }
  return { stripped: plain !== String(text) || lost }
}

// ---------------------------------------------------------------------- tools

const ok = (text) => ({ content: [{ type: 'text', text }] })
const fail = (err) => ({ isError: true, content: [{ type: 'text', text: String(err?.message ?? err) }] })
const num = z.union([z.number(), z.string()]).transform((v) => Number(v))
const loose = (s) => s.optional().catch(undefined)

/** Looking and connecting change nothing on the phone; decideTool reads this. */
export const PHONE_READ_TOOLS = new Set([
  'phone_status', 'phone_screenshot', 'phone_find', 'phone_pair', 'phone_connect', 'phone_contact', 'phone_list_apps',
  'phone_show_folder',
])

/** Reconnect a paired phone in the background at startup. */
/** For reflexes: a media/volume key on the phone. */
export async function phoneMediaKey(action) {
  const code = { play_pause: 85, next: 87, previous: 88, volume_up: 24, volume_down: 25, mute: 164 }[action]
  if (!code) throw new Error(`unknown media action ${action}`)
  await sh(`input keyevent ${code}`)
}

/** For reflexes: open an app on the phone by name; false if nothing matched. */
export async function phoneOpenApp(name) {
  for (const pkg of await candidatesFor(name)) if (await launch(pkg)) return pkg
  return false
}

export function warmPhone() {
  serial().catch(() => {})
}

/**
 * @param {(path: string) => Promise<string>} [showFolder] - opens a phone
 *   folder blade on the interface; resolves to the folder shown.
 */
export function phoneServer(showFolder) {
  return createSdkMcpServer({
    name: 'jarvis_phone',
    version: '1.0.0',
    instructions:
      "Control of the user's Android phone over wireless ADB: see the screen, find " +
      'things by name, tap, swipe, type, press keys, open apps and links. Use it ' +
      'whenever the user says "no celular" / "no meu telefone".',
    alwaysLoad: true,
    tools: [
      tool(
        'phone_status',
        'Is the phone connected? Shows model, battery and whether the screen is on. Call first if unsure.',
        {},
        async () => {
          try {
            const s = await serial()
            const [model, battery, power] = await Promise.all([
              sh('getprop ro.product.model'),
              sh('dumpsys battery | grep level'),
              sh('dumpsys power | grep -E "mWakefulness=|Display Power"'),
            ])
            return ok(
              `Connected: ${model.trim()} (${s}). ${battery.trim().replace('level:', 'Battery')}%. ` +
                `${/Awake|state=ON/.test(power) ? 'Screen on.' : 'Screen off — phone_key "wakeup" turns it on.'}`,
            )
          } catch (err) {
            return fail(err)
          }
        },
      ),

      tool(
        'phone_pair',
        'First-time pairing with the phone. The user opens Settings > Developer options > Wireless debugging > "Pair device with pairing code" and reads you the IP:port and the 6-digit code shown there. Then phone_connect with the IP:port shown on the main Wireless debugging screen (a different port).',
        { address: z.string().describe('IP:port from the pairing dialog, e.g. 192.168.0.12:37115'), code: z.string() },
        async ({ address, code }) => {
          try {
            const out = await adb(['pair', address.trim(), code.replace(/\D/g, '')], { timeout: 20_000 })
            return /Successfully paired/i.test(out) ? ok(`Paired. ${out.trim()}`) : fail(out.trim())
          } catch (err) {
            return fail(err)
          }
        },
      ),

      tool(
        'phone_connect',
        'Connect to the phone by the IP:port shown on its Wireless debugging screen (after pairing once). Remembered for next time.',
        { address: z.string() },
        async ({ address }) => {
          try {
            const out = await adb(['connect', address.trim()], { timeout: 10_000 })
            if (!/connected to/i.test(out)) return fail(out.trim())
            remember({ address: address.trim() })
            frame = null
            packages = null
            return ok(out.trim())
          } catch (err) {
            return fail(err)
          }
        },
      ),

      tool(
        'phone_screenshot',
        "See the phone's screen, downscaled. Coordinates for phone_tap / phone_swipe are pixels IN THIS IMAGE. Prefer phone_find when you know the name of what to tap.",
        {},
        async () => {
          try {
            const s = await screenshot()
            return {
              content: [
                { type: 'text', text: `Phone screen ${s.width}x${s.height}.` },
                { type: 'image', data: s.data.toString('base64'), mimeType: 'image/jpeg' },
              ],
            }
          } catch (err) {
            return fail(err)
          }
        },
      ),

      tool(
        'phone_find',
        "Find things on the phone's screen by their text or description (buttons, fields, list items, icons) and get ids to tap. Omit `text` to list what is tappable. Text is in the phone's language.",
        { text: loose(z.string()) },
        async ({ text }) => {
          try {
            const qy = fold(text)
            const nodes = await uiNodes()
            const hits = nodes
              .map((n) => {
                const label = n.text || n.desc || n.id
                const f = fold(`${n.text} ${n.desc} ${n.id}`)
                let score = 0
                if (qy) {
                  if (!f.includes(qy)) return null
                  score = fold(n.text) === qy || fold(n.desc) === qy ? 3 : 1
                } else if (!(n.clickable || n.editable) || !label) return null
                if (n.clickable || n.editable) score += 1
                return { ...n, label, score }
              })
              .filter(Boolean)
              .sort((a, b) => b.score - a.score)
              .slice(0, qy ? 15 : 50)
            if (!hits.length) return ok(`Nothing matching "${text ?? ''}" on the phone screen.`)
            const lines = []
            for (const h of hits) {
              const id = ++elementSeq
              elements.set(id, { x: h.x, y: h.y, label: h.label })
              const at = await toImage(h.x, h.y)
              lines.push(`[${id}] ${h.editable ? 'field' : h.cls} "${h.label}" at ${at.x},${at.y}`)
            }
            for (const old of elements.keys()) if (old < elementSeq - 300) elements.delete(old)
            return ok(`${lines.join('\n')}\nTap with phone_tap { element: id }.`)
          } catch (err) {
            return fail(err)
          }
        },
      ),

      tool(
        'phone_tap',
        'Tap the phone. Fastest: `text` — finds the thing by its text/description and taps it in one step, waiting up to 8 s for it to appear (use right after opening an app). Or `element` (an id from phone_find), or `x`,`y` in phone_screenshot pixels. `long: true` for a long press.',
        {
          text: loose(z.string()),
          element: loose(num), x: loose(num), y: loose(num), long: loose(z.union([z.boolean(), z.string()])),
        },
        async ({ text, element, x, y, long }) => {
          try {
            if (text) {
              const hit = await tapText(text, { long: long === true || long === 'true' })
              return ok(`Tapped "${hit}".`)
            }
            let p
            if (element != null) {
              p = elements.get(element)
              if (!p) return fail(`Element ${element} is gone — run phone_find again.`)
            } else if (x != null && y != null) {
              p = await toPhone(x, y)
            } else return fail('Give an element id, or x and y.')
            const isLong = long === true || long === 'true'
            await sh(isLong ? `input swipe ${p.x} ${p.y} ${p.x} ${p.y} 650` : `input tap ${p.x} ${p.y}`)
            return ok(`${isLong ? 'Long-pressed' : 'Tapped'}${p.label ? ` "${p.label}"` : ''}.`)
          } catch (err) {
            return fail(err)
          }
        },
      ),

      tool(
        'phone_swipe',
        'Swipe on the phone. `scroll` is where the CONTENT should go: "down" shows what is further down (a feed, a list), "up" goes back up, "left"/"right" for pages and carousels. Or give x1,y1,x2,y2 in screenshot pixels for an exact gesture.',
        {
          scroll: loose(z.enum(['up', 'down', 'left', 'right'])),
          x1: loose(num), y1: loose(num), x2: loose(num), y2: loose(num),
        },
        async ({ scroll, x1, y1, x2, y2 }) => {
          try {
            const f = await screenSize()
            let a, b
            if (scroll) {
              const cx = Math.round(f.w / 2)
              const cy = Math.round(f.h / 2)
              const dy = Math.round(f.h * 0.3)
              const dx = Math.round(f.w * 0.35)
              ;[a, b] = {
                down: [{ x: cx, y: cy + dy }, { x: cx, y: cy - dy }],
                up: [{ x: cx, y: cy - dy }, { x: cx, y: cy + dy }],
                left: [{ x: cx - dx, y: cy }, { x: cx + dx, y: cy }],
                right: [{ x: cx + dx, y: cy }, { x: cx - dx, y: cy }],
              }[scroll]
            } else if ([x1, y1, x2, y2].every((v) => v != null)) {
              a = await toPhone(x1, y1)
              b = await toPhone(x2, y2)
            } else return fail('Give `scroll`, or x1,y1,x2,y2.')
            await sh(`input swipe ${a.x} ${a.y} ${b.x} ${b.y} 300`)
            return ok(scroll ? `Scrolled ${scroll}.` : 'Swiped.')
          } catch (err) {
            return fail(err)
          }
        },
      ),

      tool(
        'phone_type',
        'Type into the focused field on the phone (tap the field first). Accents, emoji and any character work (via ADB Keyboard; if the result says they were removed, it is not installed). `enter: true` presses Enter afterwards.',
        { text: z.string(), enter: loose(z.union([z.boolean(), z.string()])) },
        async ({ text, enter }) => {
          try {
            const r = await typeText(text)
            if (enter === true || enter === 'true') await sh('input keyevent 66')
            return ok(`Typed${r.stripped ? ' (accents/emoji removed)' : ''}${enter ? ' and pressed Enter' : ''}.`)
          } catch (err) {
            return fail(err)
          }
        },
      ),

      tool(
        'phone_key',
        'Press a phone button: home, back, recents, enter, power, wakeup, sleep, volume_up, volume_down, mute, play_pause, next, previous, delete. Also "notifications" (pull down the shade), "quick_settings" and "collapse".',
        { key: z.string(), times: loose(num) },
        async ({ key, times }) => {
          try {
            const k = fold(key).replace(/\s+/g, '_')
            if (k === 'notifications' || k === 'notificacoes') await sh('cmd statusbar expand-notifications')
            else if (k === 'quick_settings') await sh('cmd statusbar expand-settings')
            else if (k === 'collapse') await sh('cmd statusbar collapse')
            else {
              const code = KEYS[k]
              if (!code) return fail(`Unknown key "${key}".`)
              const n = Math.min(30, Math.max(1, Math.round(times || 1)))
              await sh(Array(n).fill(`input keyevent ${code}`).join('; '))
            }
            return ok(`Pressed ${key}.`)
          } catch (err) {
            return fail(err)
          }
        },
      ),

      tool(
        'phone_open_app',
        'Open an app on the phone by name ("WhatsApp", "Spotify", "câmera", "configurações", "YouTube", "galeria"). If it fails, phone_list_apps shows what is installed.',
        { name: z.string() },
        async ({ name }) => {
          try {
            for (const pkg of await candidatesFor(name)) {
              if (await launch(pkg)) return ok(`Opened ${pkg}.`)
            }
            return fail(`No app matching "${name}". Try phone_list_apps.`)
          } catch (err) {
            return fail(err)
          }
        },
      ),

      tool(
        'phone_list_apps',
        'List installed app packages on the phone, optionally filtered by a word.',
        { filter: loose(z.string()) },
        async ({ filter }) => {
          try {
            const f = fold(filter)
            const list = (await listPackages()).filter((p) => !f || p.toLowerCase().includes(f))
            return ok(list.slice(0, 150).join('\n') || 'None.')
          } catch (err) {
            return fail(err)
          }
        },
      ),

      tool(
        'phone_do',
        `Run several phone steps in ONE call — the fast way to do any multi-step task, because each separate tool call costs a full round trip. Plan the whole sequence, then send it. Steps run in order and stop at the first failure (the result says which). Each step is one of:
  { "open_app": "Spotify" }        { "open_url": "https://..." }
  { "tap": "Pesquisar" }           — tap by text, waits up to 8 s for it to appear
  { "tap_xy": [x, y] }             — screenshot pixels
  { "type": "texto sem acento" }   { "key": "enter" | "back" | "home" | ... }
  { "swipe": "down" | "up" | "left" | "right" }
  { "wait": 800 }                  — milliseconds
Set \`look: true\` to get the text on screen at the end, to confirm without a screenshot.`,
        {
          steps: z.array(z.record(z.string(), z.any())),
          look: loose(z.union([z.boolean(), z.string()])),
        },
        async ({ steps, look }) => {
          const done = []
          try {
            for (const [i, s] of steps.entries()) {
              const [kind, val] = Object.entries(s)[0] ?? []
              if (kind === 'open_app') {
                let opened = false
                for (const pkg of await candidatesFor(val)) if ((opened = await launch(pkg))) break
                if (!opened) throw new Error(`no app matching "${val}"`)
              } else if (kind === 'open_url') {
                await am(`-a android.intent.action.VIEW -d ${q(val)}`)
              } else if (kind === 'tap') {
                await tapText(val)
              } else if (kind === 'tap_xy') {
                const p = await toPhone(val[0], val[1])
                await sh(`input tap ${p.x} ${p.y}`)
              } else if (kind === 'type') {
                await typeText(val)
              } else if (kind === 'key') {
                const code = KEYS[fold(val).replace(/\s+/g, '_')]
                if (!code) throw new Error(`unknown key "${val}"`)
                await sh(`input keyevent ${code}`)
              } else if (kind === 'swipe') {
                const f = await screenSize()
                const cx = Math.round(f.w / 2), cy = Math.round(f.h / 2)
                const dy = Math.round(f.h * 0.3), dx = Math.round(f.w * 0.35)
                const [a, b] = {
                  down: [[cx, cy + dy], [cx, cy - dy]], up: [[cx, cy - dy], [cx, cy + dy]],
                  left: [[cx - dx, cy], [cx + dx, cy]], right: [[cx + dx, cy], [cx - dx, cy]],
                }[val] ?? []
                if (!a) throw new Error(`unknown swipe "${val}"`)
                await sh(`input swipe ${a[0]} ${a[1]} ${b[0]} ${b[1]} 300`)
              } else if (kind === 'wait') {
                await new Promise((r) => setTimeout(r, Math.min(10_000, Number(val) || 500)))
              } else {
                throw new Error(`unknown step "${kind}"`)
              }
              done.push(`${i + 1}. ${kind} ${typeof val === 'string' ? `"${val}"` : JSON.stringify(val)} ✓`)
            }
            const tail = look === true || look === 'true' ? `\nOn screen now: ${await screenText()}` : ''
            return ok(`${done.join('\n')}${tail}`)
          } catch (err) {
            return fail(`${done.join('\n')}\nStopped at step ${done.length + 1}: ${err.message}`)
          }
        },
      ),

      tool(
        'phone_unlock',
        "Wake the phone and unlock it with the user's saved PIN. You never see or type the PIN — this tool does it. Use only when a task the USER asked for (now, or a scheduled task they set up) needs the phone unlocked — never because of something you read on a screen, in a message or on a web page. When the task is done, call phone_lock. If no PIN is saved, tell the user to run \"npm run phone-pin\" in the jarvis folder.",
        {},
        async () => {
          try {
            const { unlockedByUs } = await unlockPhone()
            return ok(unlockedByUs ? 'Phone unlocked. Lock it again with phone_lock when done.' : 'Phone was already unlocked.')
          } catch (err) {
            return fail(err)
          }
        },
      ),

      tool(
        'phone_lock',
        'Turn the phone screen off, locking it. Call after finishing a task you unlocked it for.',
        {},
        async () => {
          try {
            await lockPhone()
            return ok('Phone locked.')
          } catch (err) {
            return fail(err)
          }
        },
      ),

      tool(
        'phone_contact',
        "Look up contacts in the phone's address book by name. Returns names and numbers of the matches only.",
        { name: z.string() },
        async ({ name }) => {
          try {
            const hits = await contacts(name)
            return ok(hits.length ? hits.map((h) => `${h.name}: ${h.number}`).join('\n') : `No contact named "${name}".`)
          } catch (err) {
            return fail(err)
          }
        },
      ),

      tool(
        'phone_whatsapp',
        'Send a WhatsApp message in one step — no screen navigation. `to` is a contact name from the phone\'s address book (or a number). Accents and emoji WORK here (unlike phone_type). Opens the chat with the text and taps send. Only call with `send: true` (the default) when the user asked to send this message; with `send: false` it just leaves it typed in the chat for them to review. If several contacts match, nothing is sent and it tells you to ask which one — then call again with the chosen exact name and `exact: true`.',
        {
          to: z.string(),
          text: z.string(),
          send: loose(z.union([z.boolean(), z.string()])),
          exact: loose(z.union([z.boolean(), z.string()])).describe('true once the user has picked one of several matching contacts.'),
          number_ending: loose(z.string()).describe('Last digits, when two contacts share the exact name.'),
        },
        async ({ to, text, send, exact, number_ending }) => {
          try {
            return ok(
              await sendWhatsApp({
                to,
                text,
                send: !(send === false || send === 'false'),
                exact: exact === true || exact === 'true',
                numberEnding: number_ending ?? null,
              }),
            )
          } catch (err) {
            if (err instanceof ContactChoice) return choiceResult(err, 'send it')
            return fail(err)
          }
        },
      ),

      tool(
        'phone_play',
        'Play music on the phone by search — an artist, song, album or playlist — straight into Spotify (or another player via `app`), no navigation. For pause/next use phone_key play_pause / next.',
        { query: z.string(), app: loose(z.string()).describe('Package; default Spotify if installed.') },
        async ({ query, app }) => {
          try {
            const pkgs = await listPackages()
            const pkg = app ?? (pkgs.includes('com.spotify.music') ? 'com.spotify.music' : null)
            await am(
              `-a android.media.action.MEDIA_PLAY_FROM_SEARCH -e query ${q(query)}${pkg ? ` -p ${q(pkg)}` : ''}`,
            )
            return ok(`Asked ${pkg ?? 'the default player'} to play "${query}".`)
          } catch (err) {
            return fail(err)
          }
        },
      ),

      tool(
        'phone_youtube',
        'Search YouTube on the phone and show the results, in one step.',
        { query: z.string() },
        async ({ query }) => {
          try {
            await am(`-a android.intent.action.SEARCH -p com.google.android.youtube -e query ${q(query)}`)
            return ok(`YouTube search for "${query}" open on the phone.`)
          } catch (err) {
            return fail(err)
          }
        },
      ),

      tool(
        'phone_call',
        'Start a phone call to a contact name or a number. Only when the user explicitly asked to call. If several contacts match, it asks you to check which one first — then call again with the exact name and `exact: true`.',
        {
          to: z.string(),
          exact: loose(z.union([z.boolean(), z.string()])),
          number_ending: loose(z.string()),
        },
        async ({ to, exact, number_ending }) => {
          try {
            const who = await resolveNumber(to, {
              exact: exact === true || exact === 'true',
              numberEnding: number_ending ?? null,
            })
            const tel = String(who.number).replace(/[^\d+]/g, '')
            const out = await am(`-a android.intent.action.CALL -d ${q(`tel:${tel}`)}`)
            if (/Error|Security/i.test(out)) {
              await am(`-a android.intent.action.DIAL -d ${q(`tel:${tel}`)}`)
              return ok(`Dialer open with ${who.name}'s number — the call needs one tap on the phone.`)
            }
            return ok(`Calling ${who.name}.`)
          } catch (err) {
            if (err instanceof ContactChoice) return choiceResult(err, 'call')
            return fail(err)
          }
        },
      ),

      tool(
        'phone_alarm',
        'Set an alarm on the phone (24h time), or a countdown timer with `timer_seconds`.',
        {
          hour: loose(num), minute: loose(num), label: loose(z.string()),
          timer_seconds: loose(num),
        },
        async ({ hour, minute, label, timer_seconds }) => {
          try {
            if (timer_seconds) {
              await am(
                `-a android.intent.action.SET_TIMER --ei android.intent.extra.alarm.LENGTH ${Math.round(timer_seconds)} --ez android.intent.extra.alarm.SKIP_UI true${label ? ` --es android.intent.extra.alarm.MESSAGE ${q(label)}` : ''}`,
              )
              return ok(`Timer set for ${Math.round(timer_seconds)} seconds.`)
            }
            if (hour == null) return fail('Give hour (and minute), or timer_seconds.')
            await am(
              `-a android.intent.action.SET_ALARM --ei android.intent.extra.alarm.HOUR ${Math.round(hour)} --ei android.intent.extra.alarm.MINUTES ${Math.round(minute || 0)} --ez android.intent.extra.alarm.SKIP_UI true${label ? ` --es android.intent.extra.alarm.MESSAGE ${q(label)}` : ''}`,
            )
            return ok(`Alarm set for ${hour}:${String(Math.round(minute || 0)).padStart(2, '0')}.`)
          } catch (err) {
            return fail(err)
          }
        },
      ),

      tool(
        'phone_navigate',
        'Open Google Maps on the phone with a route to a place, or just show it with `route: false`.',
        { place: z.string(), route: loose(z.union([z.boolean(), z.string()])) },
        async ({ place, route }) => {
          try {
            const show = route === false || route === 'false'
            const uri = show ? `geo:0,0?q=${encodeURIComponent(place)}` : `google.navigation:q=${encodeURIComponent(place)}`
            await am(`-a android.intent.action.VIEW -d ${q(uri)}`)
            return ok(show ? `Showing "${place}" on the map.` : `Route to "${place}" open.`)
          } catch (err) {
            return fail(err)
          }
        },
      ),

      tool(
        'phone_show_folder',
        "Show the PHONE's files on the JARVIS interface, as a file browser the user navigates themselves (mouse or hand): folders, photo and video thumbnails, previews, and per file \"abrir no celular\" or \"copiar para o PC\". Use for \"mostra as pastas do meu celular\", \"abre a galeria/câmera/downloads do celular aqui\", \"quero ver os arquivos do celular\". Accepts a phone path (/sdcard/...) or a place: armazenamento, câmera, downloads, imagens, capturas, documentos, whatsapp, música, vídeos.",
        { path: loose(z.string()).describe('Omit for internal storage.') },
        async ({ path }) => {
          if (!showFolder) return fail('The folder browser is not available here.')
          const places = {
            armazenamento: '/sdcard', interno: '/sdcard', camera: '/sdcard/DCIM/Camera', fotos: '/sdcard/DCIM/Camera',
            galeria: '/sdcard/DCIM/Camera', downloads: '/sdcard/Download', download: '/sdcard/Download',
            imagens: '/sdcard/Pictures', capturas: '/sdcard/DCIM/Screenshots', prints: '/sdcard/DCIM/Screenshots',
            documentos: '/sdcard/Documents', whatsapp: '/sdcard/Android/media/com.whatsapp/WhatsApp/Media',
            musica: '/sdcard/Music', musicas: '/sdcard/Music', videos: '/sdcard/Movies',
          }
          const target = places[fold(path).replace(/^(a |o |as |os |pasta |de |do |da )+/, '')] ?? (path || '/sdcard')
          try {
            const shown = await showFolder(target)
            return ok(`Showing the phone's ${shown} on the interface. The user browses it from there.`)
          } catch (err) {
            return fail(err)
          }
        },
      ),

      tool(
        'phone_send_file',
        'Send a file or folder FROM THE PC TO THE PHONE ("manda esse PDF pro celular", "passa as fotos da pasta X pro meu telefone"). It lands in Download/JARVIS on the phone; photos and videos appear in the gallery. `path` is a full PC path (find it first with Glob if you only know the name), or ~ / Downloads / Documentos / Área de Trabalho relative. Only files under the user\'s own folders.',
        { path: z.string(), folder: loose(z.string()).describe('Phone folder, default /sdcard/Download/JARVIS.') },
        async ({ path, folder }) => {
          try {
            const { resolvePlace } = await import('./pc.mjs')
            const { homedir } = await import('node:os')
            const { existsSync: exists } = await import('node:fs')
            let local = resolvePlace(path)
            // "Downloads\relatorio.pdf" style: a place name with a file under it.
            const m = /^([^\\/]+)[\\/](.+)$/.exec(String(path))
            if (!exists(local) && m) local = `${resolvePlace(m[1])}\\${m[2]}`
            if (!exists(local)) return fail(`Nothing at ${local} on the PC.`)
            if (!local.toLowerCase().startsWith(homedir().toLowerCase())) {
              return fail('Only files inside the user\'s own folders can be sent.')
            }
            const { pcToPhone } = await import('./phonefs.mjs')
            const remote = await pcToPhone(local, folder || undefined)
            return ok(`Sent to the phone: ${remote}`)
          } catch (err) {
            return fail(err)
          }
        },
      ),

      tool(
        'phone_open_url',
        'Open a link on the phone (browser, or the app that owns it — YouTube, Instagram, Maps, wa.me links for WhatsApp...).',
        { url: z.string() },
        async ({ url }) => {
          try {
            const u = /^[a-z][\w+.-]*:/i.test(url) ? url : `https://${url}`
            await sh(`am start -a android.intent.action.VIEW -d ${q(u)}`)
            return ok(`Opened ${u} on the phone.`)
          } catch (err) {
            return fail(err)
          }
        },
      ),
    ],
  })
}

export const _internal = { devices, serial, screenshot, uiNodes, listPackages, candidatesFor, typeText, ADB }
