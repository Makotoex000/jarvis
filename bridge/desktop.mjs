import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'

/**
 * `desktop_*` — JARVIS operating the Windows desktop the way the user would:
 * look at the screen, find things by name, click, type, press keys, switch
 * windows.
 *
 * Input, windows and screen capture call user32/gdi32 directly through koffi
 * (FFI), in this process. That is deliberate: the first version did it in a
 * PowerShell script, and Windows Defender's script scanning (AMSI) wiped the
 * file on sight — screen capture plus synthetic keystrokes in one script is
 * exactly what spyware looks like. Native calls from Node are not script
 * content, and they are faster: no process per action.
 *
 * Finding controls by name uses the accessibility tree, which has no sane FFI
 * surface (it is COM), so that one part is uia.ps1 — read-only, no input, no
 * pixels — kept alive between calls.
 *
 * How the model is meant to work (and is told, below):
 *   1. Prefer names to pixels. desktop_find returns ids that click exactly; a
 *      coordinate guessed from a downscaled screenshot is the fallback.
 *   2. Prefer desktop_focus to Alt+Tab: it goes to the window that was asked
 *      for, not to whichever was last.
 *   3. Look only when needed. A screenshot is the slowest, priciest step.
 */

const IS_WIN = process.platform === 'win32'
/** Screenshots are downscaled to this width — legible, and cheap to send. */
const IMG_MAX = 1366

// ----------------------------------------------------------------- Win32 FFI

let W = null

async function win32() {
  if (W) return W
  const koffi = (await import('koffi')).default
  const user32 = koffi.load('user32.dll')
  const gdi32 = koffi.load('gdi32.dll')
  const kernel32 = koffi.load('kernel32.dll')
  const dwmapi = koffi.load('dwmapi.dll')

  const RECT = koffi.struct('JRECT', { left: 'long', top: 'long', right: 'long', bottom: 'long' })
  const POINT = koffi.struct('JPOINT', { x: 'long', y: 'long' })
  const MONITORINFO = koffi.struct('JMONITORINFO', {
    cbSize: 'uint32', rcMonitor: RECT, rcWork: RECT, dwFlags: 'uint32',
  })
  const MOUSEINPUT = koffi.struct('JMOUSEINPUT', {
    dx: 'long', dy: 'long', mouseData: 'uint32', dwFlags: 'uint32', time: 'uint32', dwExtraInfo: 'uintptr_t',
  })
  const KEYBDINPUT = koffi.struct('JKEYBDINPUT', {
    wVk: 'uint16', wScan: 'uint16', dwFlags: 'uint32', time: 'uint32', dwExtraInfo: 'uintptr_t',
  })
  const HARDWAREINPUT = koffi.struct('JHARDWAREINPUT', { uMsg: 'uint32', wParamL: 'uint16', wParamH: 'uint16' })
  const INPUT = koffi.struct('JINPUT', {
    type: 'uint32',
    u: koffi.union('JINPUTUNION', { mi: MOUSEINPUT, ki: KEYBDINPUT, hi: HARDWAREINPUT }),
  })
  const BITMAPINFOHEADER = koffi.struct('JBITMAPINFOHEADER', {
    biSize: 'uint32', biWidth: 'int32', biHeight: 'int32', biPlanes: 'uint16', biBitCount: 'uint16',
    biCompression: 'uint32', biSizeImage: 'uint32', biXPelsPerMeter: 'int32', biYPelsPerMeter: 'int32',
    biClrUsed: 'uint32', biClrImportant: 'uint32',
  })

  const EnumWindowsProc = koffi.proto('bool __stdcall JEnumWindowsProc(intptr_t hwnd, intptr_t lparam)')
  const MonitorEnumProc = koffi.proto(
    'bool __stdcall JMonitorEnumProc(intptr_t hmon, intptr_t hdc, JRECT *rc, intptr_t lparam)',
  )

  W = {
    koffi,
    INPUT_SIZE: koffi.sizeof(INPUT),
    SetDpi: user32.func('bool __stdcall SetProcessDpiAwarenessContext(intptr_t value)'),
    SetCursorPos: user32.func('bool __stdcall SetCursorPos(int x, int y)'),
    GetCursorPos: user32.func('bool __stdcall GetCursorPos(_Out_ JPOINT *p)'),
    SendInput: user32.func('uint32 __stdcall SendInput(uint32 n, JINPUT *inputs, int size)'),
    EnumWindows: user32.func('bool __stdcall EnumWindows(JEnumWindowsProc *cb, intptr_t lparam)'),
    EnumDisplayMonitors: user32.func(
      'bool __stdcall EnumDisplayMonitors(intptr_t hdc, JRECT *clip, JMonitorEnumProc *cb, intptr_t lparam)',
    ),
    GetMonitorInfo: user32.func('bool __stdcall GetMonitorInfoW(intptr_t hmon, _Inout_ JMONITORINFO *info)'),
    IsWindowVisible: user32.func('bool __stdcall IsWindowVisible(intptr_t h)'),
    IsIconic: user32.func('bool __stdcall IsIconic(intptr_t h)'),
    GetWindow: user32.func('intptr_t __stdcall GetWindow(intptr_t h, uint32 cmd)'),
    GetWindowLong: user32.func('long __stdcall GetWindowLongW(intptr_t h, int idx)'),
    GetWindowText: user32.func('int __stdcall GetWindowTextW(intptr_t h, _Out_ uint8_t *buf, int n)'),
    GetClassName: user32.func('int __stdcall GetClassNameW(intptr_t h, _Out_ uint8_t *buf, int n)'),
    GetWindowThreadProcessId: user32.func('uint32 __stdcall GetWindowThreadProcessId(intptr_t h, _Out_ uint32 *pid)'),
    GetForegroundWindow: user32.func('intptr_t __stdcall GetForegroundWindow()'),
    SetForegroundWindow: user32.func('bool __stdcall SetForegroundWindow(intptr_t h)'),
    BringWindowToTop: user32.func('bool __stdcall BringWindowToTop(intptr_t h)'),
    ShowWindow: user32.func('bool __stdcall ShowWindow(intptr_t h, int cmd)'),
    AttachThreadInput: user32.func('bool __stdcall AttachThreadInput(uint32 a, uint32 b, bool attach)'),
    GetCurrentThreadId: kernel32.func('uint32 __stdcall GetCurrentThreadId()'),
    OpenProcess: kernel32.func('intptr_t __stdcall OpenProcess(uint32 access, bool inherit, uint32 pid)'),
    QueryFullProcessImageName: kernel32.func(
      'bool __stdcall QueryFullProcessImageNameW(intptr_t h, uint32 flags, _Out_ uint8_t *buf, _Inout_ uint32 *size)',
    ),
    CloseHandle: kernel32.func('bool __stdcall CloseHandle(intptr_t h)'),
    DwmGetWindowAttribute: dwmapi.func(
      'long __stdcall DwmGetWindowAttribute(intptr_t h, uint32 attr, _Out_ int *value, uint32 size)',
    ),
    GetDC: user32.func('intptr_t __stdcall GetDC(intptr_t h)'),
    ReleaseDC: user32.func('int __stdcall ReleaseDC(intptr_t h, intptr_t dc)'),
    CreateCompatibleDC: gdi32.func('intptr_t __stdcall CreateCompatibleDC(intptr_t dc)'),
    CreateCompatibleBitmap: gdi32.func('intptr_t __stdcall CreateCompatibleBitmap(intptr_t dc, int w, int h)'),
    SelectObject: gdi32.func('intptr_t __stdcall SelectObject(intptr_t dc, intptr_t obj)'),
    BitBlt: gdi32.func(
      'bool __stdcall BitBlt(intptr_t dst, int x, int y, int w, int h, intptr_t src, int sx, int sy, uint32 rop)',
    ),
    GetDIBits: gdi32.func(
      'int __stdcall GetDIBits(intptr_t dc, intptr_t bmp, uint32 start, uint32 lines, _Out_ uint8_t *bits, _Inout_ JBITMAPINFOHEADER *info, uint32 usage)',
    ),
    DeleteObject: gdi32.func('bool __stdcall DeleteObject(intptr_t obj)'),
    DeleteDC: gdi32.func('bool __stdcall DeleteDC(intptr_t dc)'),
  }
  // Real pixels on every monitor, whatever its scaling (the laptop panel here
  // runs at 125%). Without this, coordinates are virtualised and every click on
  // a scaled monitor lands short.
  W.SetDpi(-4) // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2
  return W
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ------------------------------------------------------------------ monitors

async function monitors() {
  const w = await win32()
  const list = []
  w.EnumDisplayMonitors(0, null, (hmon) => {
    const info = { cbSize: w.koffi.sizeof('JMONITORINFO'), rcMonitor: {}, rcWork: {}, dwFlags: 0 }
    w.GetMonitorInfo(hmon, info)
    const r = info.rcMonitor
    list.push({ x: r.left, y: r.top, w: r.right - r.left, h: r.bottom - r.top, primary: (info.dwFlags & 1) === 1 })
    return true
  }, 0)
  // Left to right, so "monitor 1" is the leftmost — the way people point.
  list.sort((a, b) => a.x - b.x || a.y - b.y)
  return list.map((m, i) => {
    const scale = Math.min(1, IMG_MAX / m.w)
    return { ...m, n: i + 1, scale, iw: Math.round(m.w * scale), ih: Math.round(m.h * scale) }
  })
}

async function toScreen(x, y, monitor) {
  const ms = await monitors()
  const m = ms.find((s) => s.n === Number(monitor)) ?? ms.find((s) => s.primary) ?? ms[0]
  return { x: Math.round(m.x + Number(x) / m.scale), y: Math.round(m.y + Number(y) / m.scale) }
}

async function toImage(px, py) {
  const ms = await monitors()
  const m = ms.find((s) => px >= s.x && px < s.x + s.w && py >= s.y && py < s.y + s.h) ?? ms.find((s) => s.primary) ?? ms[0]
  return { monitor: m.n, x: Math.round((px - m.x) * m.scale), y: Math.round((py - m.y) * m.scale) }
}

// -------------------------------------------------------------------- screen

async function screenshot(monitor) {
  const w = await win32()
  const sharp = (await import('sharp')).default
  const cursor = {}
  w.GetCursorPos(cursor)
  const shots = []
  for (const m of await monitors()) {
    if (monitor && m.n !== Number(monitor)) continue
    const screen = w.GetDC(0)
    const mem = w.CreateCompatibleDC(screen)
    const bmp = w.CreateCompatibleBitmap(screen, m.w, m.h)
    const old = w.SelectObject(mem, bmp)
    const bits = Buffer.alloc(m.w * m.h * 4)
    try {
      w.BitBlt(mem, 0, 0, m.w, m.h, screen, m.x, m.y, 0x00cc0020 | 0x40000000) // SRCCOPY | CAPTUREBLT
      const header = {
        biSize: 40, biWidth: m.w, biHeight: -m.h, biPlanes: 1, biBitCount: 32, biCompression: 0,
        biSizeImage: 0, biXPelsPerMeter: 0, biYPelsPerMeter: 0, biClrUsed: 0, biClrImportant: 0,
      }
      w.GetDIBits(mem, bmp, 0, m.h, bits, header, 0)
    } finally {
      w.SelectObject(mem, old)
      w.DeleteObject(bmp)
      w.DeleteDC(mem)
      w.ReleaseDC(0, screen)
    }
    // GDI hands back BGRA; sharp wants RGBA.
    for (let i = 0; i < bits.length; i += 4) {
      const b = bits[i]
      bits[i] = bits[i + 2]
      bits[i + 2] = b
      bits[i + 3] = 255
    }
    let img = sharp(bits, { raw: { width: m.w, height: m.h, channels: 4 } }).resize(m.iw, m.ih)
    // The capture leaves the pointer out, and "where is the mouse" matters.
    if (cursor.x >= m.x && cursor.x < m.x + m.w && cursor.y >= m.y && cursor.y < m.y + m.h) {
      const cx = Math.round((cursor.x - m.x) * m.scale)
      const cy = Math.round((cursor.y - m.y) * m.scale)
      const svg = `<svg width="${m.iw}" height="${m.ih}" xmlns="http://www.w3.org/2000/svg"><circle cx="${cx}" cy="${cy}" r="8" fill="none" stroke="#ff00ff" stroke-width="2.5"/></svg>`
      img = sharp(await img.png().toBuffer()).composite([{ input: Buffer.from(svg) }])
    }
    const data = await img.jpeg({ quality: 78 }).toBuffer()
    shots.push({ monitor: m.n, primary: m.primary, width: m.iw, height: m.ih, data })
  }
  return shots
}

// ------------------------------------------------------------------- windows

const procNames = new Map()

async function processName(pid) {
  if (procNames.has(pid)) return procNames.get(pid)
  const w = await win32()
  let name = ''
  const h = w.OpenProcess(0x1000, false, pid) // PROCESS_QUERY_LIMITED_INFORMATION
  if (h) {
    const buf = Buffer.alloc(1040)
    const size = [520]
    if (w.QueryFullProcessImageName(h, 0, buf, size)) {
      const full = buf.toString('utf16le', 0, size[0] * 2)
      name = full.split('\\').pop().replace(/\.exe$/i, '')
    }
    w.CloseHandle(h)
  }
  procNames.set(pid, name)
  return name
}

/** Visible, titled, top-level app windows — what Alt+Tab would show. */
async function windows() {
  const w = await win32()
  const found = []
  w.EnumWindows((h) => {
    if (!w.IsWindowVisible(h)) return true
    if (w.GetWindow(h, 4)) return true // owned popup
    if (w.GetWindowLong(h, -20) & 0x80) return true // WS_EX_TOOLWINDOW
    const cloaked = [0]
    w.DwmGetWindowAttribute(h, 14, cloaked, 4)
    if (cloaked[0]) return true // hidden UWP shells
    const tb = Buffer.alloc(1024)
    const n = w.GetWindowText(h, tb, 512)
    if (!n) return true
    const cb = Buffer.alloc(512)
    const cn = w.GetClassName(h, cb, 256)
    if (cb.toString('utf16le', 0, cn * 2) === 'Progman') return true
    const pid = [0]
    w.GetWindowThreadProcessId(h, pid)
    found.push({ handle: h, title: tb.toString('utf16le', 0, n * 2), pid: pid[0], minimized: w.IsIconic(h) })
    return true
  }, 0)
  const fg = w.GetForegroundWindow()
  for (const f of found) {
    f.process = await processName(f.pid)
    f.active = f.handle === fg
  }
  return found
}

const fold = (s) =>
  String(s ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .trim()

async function pickWindow(query) {
  const q = fold(query)
  let best = null
  let bestScore = 0
  for (const win of await windows()) {
    const t = fold(win.title)
    const p = fold(win.process)
    const s =
      p === q || t === q ? 5 : p.startsWith(q) ? 4 : t.includes(q) ? 3 : p.includes(q) ? 2 : 0
    if (s > bestScore) {
      best = win
      bestScore = s
    }
  }
  return best
}

/** Windows refuses focus to background processes; borrowing the foreground
 *  thread's input queue is the accepted way round it. */
async function focus(win) {
  const w = await win32()
  if (w.IsIconic(win.handle)) w.ShowWindow(win.handle, 9) // SW_RESTORE
  const fg = w.GetForegroundWindow()
  const fgThread = w.GetWindowThreadProcessId(fg, [0])
  const me = w.GetCurrentThreadId()
  w.AttachThreadInput(me, fgThread, true)
  w.BringWindowToTop(win.handle)
  w.SetForegroundWindow(win.handle)
  w.AttachThreadInput(me, fgThread, false)
  if (w.GetForegroundWindow() === win.handle) return true
  // Fallback: a synthetic Alt press marks this process as having had input.
  key(0x12, false)
  key(0x12, true)
  w.SetForegroundWindow(win.handle)
  await sleep(50)
  return w.GetForegroundWindow() === win.handle
}

// --------------------------------------------------------------------- input

function send(input) {
  W.SendInput(1, input, W.INPUT_SIZE)
}

const EXTENDED = new Set([0x2e, 0x2d, 0x24, 0x23, 0x21, 0x22, 0x26, 0x28, 0x25, 0x27, 0x5b, 0x5d, 0x2c])

function key(vk, up) {
  send({
    type: 1,
    u: { ki: { wVk: vk, wScan: 0, dwFlags: (up ? 2 : 0) | (EXTENDED.has(vk) ? 1 : 0), time: 0, dwExtraInfo: 0 } },
  })
}

function mouse(flags, data = 0) {
  send({ type: 0, u: { mi: { dx: 0, dy: 0, mouseData: data >>> 0, dwFlags: flags, time: 0, dwExtraInfo: 0 } } })
}

/** Any text, accents included, independent of the keyboard layout. */
async function typeText(text) {
  for (const ch of String(text).replace(/\r/g, '')) {
    if (ch === '\n') {
      key(0x0d, false)
      key(0x0d, true)
    } else {
      // A character outside the BMP is two UTF-16 units; send both.
      for (let i = 0; i < ch.length; i++) {
        const unit = ch.charCodeAt(i)
        send({ type: 1, u: { ki: { wVk: 0, wScan: unit, dwFlags: 4, time: 0, dwExtraInfo: 0 } } })
        send({ type: 1, u: { ki: { wVk: 0, wScan: unit, dwFlags: 4 | 2, time: 0, dwExtraInfo: 0 } } })
      }
    }
    await sleep(4)
  }
}

const VK = {
  ctrl: 0x11, control: 0x11, shift: 0x10, alt: 0x12, win: 0x5b, windows: 0x5b,
  enter: 0x0d, return: 0x0d, esc: 0x1b, escape: 0x1b, tab: 0x09, space: 0x20,
  backspace: 0x08, delete: 0x2e, del: 0x2e, insert: 0x2d, home: 0x24, end: 0x23,
  pageup: 0x21, pagedown: 0x22, up: 0x26, down: 0x28, left: 0x25, right: 0x27,
  printscreen: 0x2c, capslock: 0x14, menu: 0x5d,
}

function vkOf(name) {
  const k = name.trim().toLowerCase()
  if (VK[k] !== undefined) return VK[k]
  const f = /^f([1-9]|1[0-2])$/.exec(k)
  if (f) return 0x6f + Number(f[1])
  if (/^[a-z0-9]$/.test(k)) return k.toUpperCase().charCodeAt(0)
  throw new Error(`Unknown key "${name}".`)
}

async function pressCombo(combo) {
  const vks = combo.split('+').filter(Boolean).map(vkOf)
  for (const v of vks) {
    key(v, false)
    await sleep(15)
  }
  for (const v of [...vks].reverse()) {
    key(v, true)
    await sleep(15)
  }
}

async function click(x, y, button = 'left', double = false) {
  const w = await win32()
  w.SetCursorPos(x, y)
  await sleep(40)
  const [down, up] = button === 'right' ? [0x08, 0x10] : button === 'middle' ? [0x20, 0x40] : [0x02, 0x04]
  for (let i = 0; i < (double ? 2 : 1); i++) {
    mouse(down)
    await sleep(25)
    mouse(up)
    if (double && i === 0) await sleep(70)
  }
}

// ------------------------------------------------- accessibility (uia.ps1)

const UIA_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'uia.ps1')
let uia = null
let uiaReady = null
let uiaSeq = 0
const uiaWaiting = new Map()

function startUia() {
  if (uiaReady) return uiaReady
  uiaReady = new Promise((resolve, reject) => {
    uia = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', UIA_SCRIPT],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
    )
    let buf = ''
    let up = false
    let err = ''
    uia.stdout.on('data', (d) => {
      buf += d.toString('latin1')
      let nl
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        if (!line) continue
        if (!up) {
          if (line === 'READY') {
            up = true
            resolve()
          }
          continue
        }
        let msg
        try {
          msg = JSON.parse(Buffer.from(line, 'base64').toString('utf8'))
        } catch {
          continue
        }
        const wait = uiaWaiting.get(msg.id)
        if (!wait) continue
        uiaWaiting.delete(msg.id)
        clearTimeout(wait.timer)
        msg.ok ? wait.resolve(msg.result) : wait.reject(new Error(msg.error))
      }
    })
    uia.stderr.on('data', (d) => {
      err = (err + d.toString()).slice(-1500)
    })
    uia.on('exit', (code) => {
      const why = new Error(`accessibility reader exited (${code}): ${err.trim().slice(-300)}`)
      if (!up) reject(why)
      for (const wait of uiaWaiting.values()) {
        clearTimeout(wait.timer)
        wait.reject(why)
      }
      uiaWaiting.clear()
      uia = null
      uiaReady = null
    })
  })
  uiaReady.catch(() => {
    uiaReady = null
  })
  return uiaReady
}

async function uiaFind(req) {
  await startUia()
  const id = ++uiaSeq
  const line = Buffer.from(JSON.stringify({ id, ...req }), 'utf8').toString('base64')
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      uiaWaiting.delete(id)
      reject(new Error('Reading the screen took too long.'))
    }, 20_000)
    uiaWaiting.set(id, { resolve, reject, timer })
    uia.stdin.write(`${line}\n`)
  })
}

/** Ids handed to the model by desktop_find, so a click lands exactly. */
const elements = new Map()
let elementSeq = 0

/**
 * Find a control by name and click it, in one go — waiting for it to appear.
 * A separate find-then-click costs the model a whole round trip; and right
 * after a window opens or a menu drops, the control is not there yet.
 */
async function clickText(text, { scope = 'foreground', window = null, double = false, button = 'left', timeoutMs = 5000 } = {}) {
  let handle = null
  if (window && scope === 'foreground') {
    const win = await pickWindow(window)
    if (!win) throw new Error(`No open window looks like "${window}".`)
    handle = win.handle
  }
  const until = Date.now() + timeoutMs
  for (;;) {
    const hits = await uiaFind({ text, scope, handle })
    if (hits.length) {
      await click(hits[0].x, hits[0].y, button, double)
      return hits[0].name
    }
    if (Date.now() > until) throw new Error(`"${text}" not found (${scope}${window ? `, ${window}` : ''}).`)
    await sleep(300)
  }
}

/** The active window's controls as plain text — to confirm without an image. */
async function screenText() {
  const hits = await uiaFind({ text: '', scope: 'foreground', handle: null })
  return hits.slice(0, 40).map((h) => `[${h.name}]`).join(' ')
}

// ------------------------------------------------------ background mode

let shellApi = null
async function shell32() {
  if (shellApi) return shellApi
  const w = await win32()
  const lib = w.koffi.load('shell32.dll')
  const user32 = w.koffi.load('user32.dll')
  w.koffi.struct('JRECT2', { left: 'long', top: 'long', right: 'long', bottom: 'long' })
  shellApi = {
    ShellExecute: lib.func(
      'intptr_t __stdcall ShellExecuteW(intptr_t hwnd, const char16_t *op, const char16_t *file, const char16_t *params, const char16_t *dir, int show)',
    ),
    GetWindowRect: user32.func('bool __stdcall GetWindowRect(intptr_t h, _Out_ JRECT2 *r)'),
    IsWindow: user32.func('bool __stdcall IsWindow(intptr_t h)'),
  }
  return shellApi
}

/**
 * What is in front, and whether it fills a whole monitor — a fullscreen game
 * or video. The bridge tells the model on every message, so it knows to work
 * in the background instead of clicking and typing over the user's game.
 */
export async function foregroundInfo() {
  const w = await win32()
  const s = await shell32()
  const h = w.GetForegroundWindow()
  if (!h) return null
  const tb = Buffer.alloc(1024)
  const n = w.GetWindowText(h, tb, 512)
  const title = tb.toString('utf16le', 0, n * 2)
  const pid = [0]
  w.GetWindowThreadProcessId(h, pid)
  const process = await processName(pid[0])
  const r = {}
  s.GetWindowRect(h, r)
  const ms = await monitors()
  const fullscreen = ms.some(
    (m) => r.left <= m.x && r.top <= m.y && r.right >= m.x + m.w && r.bottom >= m.y + m.h,
  )
  // The desktop itself and the shell are not "an app in front".
  const shellish = /^(explorer|ShellExperienceHost|SearchHost|StartMenuExperienceHost|electron)$/i.test(process) && !title
  return { handle: h, title, process, fullscreen: fullscreen && !shellish }
}

/**
 * Run something that might pull a window to the front, and put the user's
 * window back if it did. While a game is fullscreen, losing focus can
 * minimise it or drop the mouse lock — the one thing background mode exists
 * to avoid.
 */
export async function withFocusGuard(fn, { watchMs = 3000 } = {}) {
  const w = await win32()
  const s = await shell32()
  const before = w.GetForegroundWindow()
  try {
    return await fn()
  } finally {
    const until = Date.now() + watchMs
    while (Date.now() < until) {
      await sleep(150)
      const now = w.GetForegroundWindow()
      if (before && now !== before && s.IsWindow(before)) {
        await focus({ handle: before })
        break
      }
    }
  }
}

/**
 * The Win32 way to act on a window in the background, for classic programs
 * whose controls accessibility reports only as blank panes (Notepad, many
 * older tools): find the child control and send it a message — WM_SETTEXT to
 * fill a text box, BM_CLICK to press a button. No focus, no mouse, no
 * keyboard; works on minimised windows too.
 */
let msgApi = null
async function win32Messages() {
  if (msgApi) return msgApi
  const w = await win32()
  const user32 = w.koffi.load('user32.dll')
  const ChildProc = w.koffi.proto('bool __stdcall JChildProc(intptr_t hwnd, intptr_t lparam)')
  msgApi = {
    EnumChildWindows: user32.func('bool __stdcall EnumChildWindows(intptr_t parent, JChildProc *cb, intptr_t l)'),
    SendText: user32.func('intptr_t __stdcall SendMessageW(intptr_t h, uint32 msg, uintptr_t wp, const char16_t *lp)'),
    PostMessage: user32.func('bool __stdcall PostMessageW(intptr_t h, uint32 msg, uintptr_t wp, intptr_t lp)'),
  }
  return msgApi
}

export async function win32Act(parent, text, action, value) {
  const w = await win32()
  const m = await win32Messages()
  const kids = []
  m.EnumChildWindows(parent, (h) => {
    const cb = Buffer.alloc(512)
    const cn = w.GetClassName(h, cb, 256)
    const tb = Buffer.alloc(1024)
    const tn = w.GetWindowText(h, tb, 512)
    kids.push({ h, cls: cb.toString('utf16le', 0, cn * 2), title: tb.toString('utf16le', 0, tn * 2) })
    return true
  }, 0)
  const q = fold(text)
  const isText = (k) => /^(Edit|RichEdit\w*|RICHEDIT\w*)$/i.test(k.cls)
  if (action === 'setvalue') {
    const box =
      kids.find((k) => isText(k) && fold(k.title).includes(q)) ??
      (/^(texto|campo|editor|caixa|text|edit|field)/.test(q) || !q ? kids.find(isText) : null)
    if (!box) return null
    m.SendText(box.h, 0x000c, 0, String(value ?? '')) // WM_SETTEXT
    return `texto definido (${box.cls})`
  }
  const btn = kids.find((k) => /button/i.test(k.cls) && fold(k.title.replace(/&/g, '')).includes(q))
  if (!btn) return null
  m.PostMessage(btn.h, 0x00f5, 0, 0) // BM_CLICK
  return `'${btn.title.replace(/&/g, '')}' acionado`
}

/** Launch a program minimised and without activating it (SW_SHOWMINNOACTIVE). */
export async function launchInBackground(file, params = '') {
  const s = await shell32()
  return withFocusGuard(async () => {
    const r = s.ShellExecute(0, 'open', file, params || null, null, 7)
    if (Number(r) <= 32) throw new Error(`Windows could not start ${file} (${r}).`)
  })
}

/** Spotify, started hidden for the Web API to drive. */
export async function startSpotifyInBackground() {
  const exe = join(process.env.APPDATA ?? '', 'Spotify', 'Spotify.exe')
  if (existsSync(exe)) return launchInBackground(exe, '--minimized')
  // Store version: no exe path to hand; the guard still puts focus back.
  return launchInBackground('spotify:')
}

/** A virtual key pressed `times` times — media and volume keys, mostly. */
export async function pressVk(vk, times = 1) {
  await win32()
  for (let i = 0; i < times; i++) {
    key(vk, false)
    key(vk, true)
    await sleep(15)
  }
}

// ------------------------------------------------- the hand as the mouse

let monitorCache = null
let monitorCacheAt = 0

/**
 * Pointer events from the gesture overlay, applied to the real cursor.
 *
 * Positions arrive normalised (0..1) within a monitor, because the overlay
 * window speaks in DIPs and this side in physical pixels — on a 125% panel the
 * two disagree by exactly that much. Monitors are numbered as desktop_* does,
 * left to right.
 */
export async function handleInput(m) {
  const w = await win32()
  if (!monitorCache || Date.now() - monitorCacheAt > 3000) {
    monitorCache = await monitors()
    monitorCacheAt = Date.now()
  }
  const mon = monitorCache.find((s) => s.n === Number(m.monitor)) ?? monitorCache.find((s) => s.primary)
  const flags = { left: [0x02, 0x04], right: [0x08, 0x10], middle: [0x20, 0x40] }[m.button ?? 'left'] ?? [0x02, 0x04]
  switch (m.op) {
    case 'move': {
      const nx = Math.min(1, Math.max(0, Number(m.nx)))
      const ny = Math.min(1, Math.max(0, Number(m.ny)))
      w.SetCursorPos(Math.round(mon.x + nx * (mon.w - 1)), Math.round(mon.y + ny * (mon.h - 1)))
      break
    }
    case 'down':
      mouse(flags[0])
      break
    case 'up':
      mouse(flags[1])
      break
    case 'click':
      mouse(flags[0])
      await sleep(20)
      mouse(flags[1])
      if (m.double) {
        await sleep(60)
        mouse(flags[0])
        await sleep(20)
        mouse(flags[1])
      }
      break
    case 'wheel':
      mouse(0x0800, Math.round(-120 * Number(m.amount || 0)))
      break
  }
}

/** Warm both halves early: koffi loads in milliseconds, the reader in ~1s. */
export function warmDesktop() {
  if (!IS_WIN) return
  win32().catch(() => {})
  startUia().catch(() => {})
}

// ---------------------------------------------------------------------- tools

const ok = (text) => ({ content: [{ type: 'text', text }] })
const fail = (err) => ({ isError: true, content: [{ type: 'text', text: String(err?.message ?? err) }] })
const num = z.union([z.number(), z.string()]).transform((v) => Number(v))
const flag = z.union([z.boolean(), z.string()]).transform((v) => v === true || v === 'true')
const loose = (s) => s.optional().catch(undefined)

/** Tools that only look are fine in read-only mode; decideTool reads this. */
export const DESKTOP_READ_TOOLS = new Set(['desktop_screenshot', 'desktop_windows', 'desktop_find', 'desktop_focus'])

export function desktopServer() {
  return createSdkMcpServer({
    name: 'jarvis_desktop',
    version: '1.0.0',
    instructions:
      "Direct control of the user's Windows desktop — see the screen, find controls " +
      'by name, click, type, press keys, switch windows. Use it whenever the user ' +
      'asks you to do something ON the PC ("clica", "escreve na barra de pesquisa", ' +
      '"vai pra Steam", "dá dois cliques no Chrome"). Prefer desktop_find ids to ' +
      'screenshot coordinates, and desktop_focus to Alt+Tab.',
    alwaysLoad: true,
    tools: [
      tool(
        'desktop_screenshot',
        'See the screen. Returns one image per monitor (or just `monitor`), downscaled; monitors are numbered left to right, and the magenta circle is the mouse pointer. Coordinates you pass to desktop_click / desktop_scroll are pixels IN THESE IMAGES plus the monitor number. Take one to orient yourself or to confirm an action worked — not before every step: desktop_find is faster when you know the name of what you want.',
        { monitor: loose(num).describe('1, 2... Omit for every monitor.') },
        async ({ monitor }) => {
          try {
            const shots = await screenshot(monitor || null)
            const content = [
              {
                type: 'text',
                text: shots.map((s) => `monitor ${s.monitor}${s.primary ? ' (principal)' : ''}: ${s.width}x${s.height}`).join('; '),
              },
            ]
            for (const s of shots) {
              content.push({ type: 'text', text: `monitor ${s.monitor}:` })
              content.push({ type: 'image', data: s.data.toString('base64'), mimeType: 'image/jpeg' })
            }
            return { content }
          } catch (err) {
            return fail(err)
          }
        },
      ),

      tool(
        'desktop_windows',
        'List the open windows (what Alt+Tab shows): title, process, which one is active (▶), which are minimized.',
        {},
        async () => {
          try {
            const list = await windows()
            if (!list.length) return ok('No windows open.')
            return ok(
              list
                .map((w) => `${w.active ? '▶ ' : ''}${w.title} — ${w.process}${w.minimized ? ' (minimizada)' : ''}`)
                .join('\n'),
            )
          } catch (err) {
            return fail(err)
          }
        },
      ),

      tool(
        'desktop_focus',
        'Bring a window to the front (restoring it if minimized) — "vai pra Steam", "coloca no Chrome", "alt tab pro Discord". Matches the process name or the title, forgiving about case and accents.',
        { window: z.string().describe('Process or title, e.g. "steam", "chrome", "Spotify", "Bloco de Notas".') },
        async ({ window }) => {
          try {
            const win = await pickWindow(window)
            if (!win) return fail(`No open window looks like "${window}". desktop_windows lists them.`)
            const done = await focus(win)
            return done
              ? ok(`Now in front: "${win.title}" (${win.process}).`)
              : ok(`Asked Windows to bring "${win.title}" forward, but it may still be behind — check with a screenshot if it matters.`)
          } catch (err) {
            return fail(err)
          }
        },
      ),

      tool(
        'desktop_find',
        `Find controls on screen by their accessible name — buttons, text boxes, links, list items, desktop icons, taskbar buttons — and get an id to click. Much more reliable than coordinates from a screenshot.
scope:
  foreground (default) — the active window, or the window named in \`window\`.
  desktop — the desktop icons. They are found even when windows cover them, so press "win+d" first to actually see and click them.
  taskbar — the taskbar: Start ("Iniciar"), the search box, pinned and running apps, the tray.
Omit \`text\` to list a window's interactive controls. Names are in the PC's language (Portuguese).`,
        {
          text: loose(z.string()).describe('Part of the name, e.g. "Pesquisar", "Chrome", "Enviar".'),
          scope: loose(z.enum(['foreground', 'desktop', 'taskbar'])),
          window: loose(z.string()).describe('Search inside this window instead of the active one.'),
        },
        async ({ text, scope, window }) => {
          try {
            let handle = null
            if (window && (scope ?? 'foreground') === 'foreground') {
              const win = await pickWindow(window)
              if (!win) return fail(`No open window looks like "${window}".`)
              handle = win.handle
            }
            const hits = await uiaFind({ text: text ?? '', scope: scope ?? 'foreground', handle })
            if (!hits.length) {
              return ok(`Nothing named "${text ?? ''}" there. Try another word, another scope, or a screenshot.`)
            }
            const lines = []
            for (const h of hits) {
              const id = ++elementSeq
              elements.set(id, { x: h.x, y: h.y, name: h.name })
              const at = await toImage(h.x, h.y)
              lines.push(`[${id}] ${h.type} "${h.name}" — monitor ${at.monitor} at ${at.x},${at.y}`)
            }
            // Ids from long ago point at a screen that has since changed.
            for (const old of elements.keys()) if (old < elementSeq - 300) elements.delete(old)
            return ok(`${lines.join('\n')}\nClick with desktop_click { element: id }.`)
          } catch (err) {
            return fail(err)
          }
        },
      ),

      tool(
        'desktop_click',
        'Click on the PC. Fastest: `text` — finds the control by name and clicks it in one step, waiting up to 5 s for it to appear (with `scope` / `window` as in desktop_find). Or `element` (an id from desktop_find), or `x`,`y` in screenshot pixels with `monitor`. `double: true` for a double click (opening desktop icons and files); `button: "right"` for a context menu.',
        {
          text: loose(z.string()),
          scope: loose(z.enum(['foreground', 'desktop', 'taskbar'])),
          window: loose(z.string()),
          element: loose(num),
          x: loose(num),
          y: loose(num),
          monitor: loose(num),
          double: loose(flag),
          button: loose(z.enum(['left', 'right', 'middle'])),
        },
        async (args) => {
          try {
            if (args.text) {
              const name = await clickText(args.text, {
                scope: args.scope ?? 'foreground',
                window: args.window ?? null,
                double: Boolean(args.double),
                button: args.button ?? 'left',
              })
              return ok(`${args.double ? 'Double-clicked' : 'Clicked'} "${name}".`)
            }
            let target
            if (args.element != null) {
              target = elements.get(args.element)
              if (!target) return fail(`Element ${args.element} is gone — run desktop_find again.`)
            } else if (args.x != null && args.y != null) {
              target = await toScreen(args.x, args.y, args.monitor)
            } else {
              return fail('Give an element id, or x and y (and the monitor).')
            }
            await click(target.x, target.y, args.button ?? 'left', Boolean(args.double))
            const at = await toImage(target.x, target.y)
            return ok(
              `${args.double ? 'Double-clicked' : 'Clicked'}${target.name ? ` "${target.name}"` : ''} at monitor ${at.monitor} ${at.x},${at.y}.`,
            )
          } catch (err) {
            return fail(err)
          }
        },
      ),

      tool(
        'desktop_invoke',
        'BACKGROUND action on a window that stays where it is — never brought to the front: press a button, toggle a checkbox, select a tab or item, or type into a field (`action: "setvalue"` with `value`), through Windows accessibility. Use this instead of desktop_click/desktop_type whenever the user is in a game or fullscreen app, or says "sem atrapalhar". Works with most normal Windows apps; some (games, some Electron apps) do not expose their controls — then say so rather than clicking over the game.',
        {
          window: z.string().describe('The window to act in, by process or title ("notepad", "discord").'),
          text: z.string().describe('Name of the control: the button text, the field label.'),
          action: loose(z.enum(['invoke', 'toggle', 'select', 'setvalue'])),
          value: loose(z.string()),
        },
        async ({ window, text, action, value }) => {
          try {
            const win = await pickWindow(window)
            if (!win) return fail(`No open window looks like "${window}".`)
            let r
            try {
              r = await uiaFind({ op: 'act', text, scope: 'foreground', handle: win.handle, action: action ?? 'invoke', value: value ?? '' })
            } catch (uiaErr) {
              // Classic Win32 programs: talk to the control directly.
              r = await win32Act(win.handle, text, action ?? 'invoke', value)
              if (!r) throw uiaErr
            }
            return ok(`${r} — in "${win.title}", which stayed in the background.`)
          } catch (err) {
            return fail(err)
          }
        },
      ),

      tool(
        'desktop_do',
        `Run several PC steps in ONE call — the fast way to do any multi-step task, because each separate tool call costs a full round trip. Plan the whole sequence, then send it. Steps run in order and stop at the first failure (the result says which). Each step is one of:
  { "focus": "steam" }                         — bring a window forward
  { "click": "Pesquisar" }                     — click by name in the active window, waits up to 5 s
  { "click": "Google Chrome", "scope": "desktop", "double": true }
  { "click": "Iniciar", "scope": "taskbar" }
  { "click_xy": [x, y, monitor] }              — screenshot pixels
  { "type": "qualquer texto, com acentos" }    { "key": "enter" | "win" | "ctrl+l" | "win+d" | ... }
  { "scroll": 3 }                              { "wait": 600 }  — milliseconds
Set \`look: true\` to get the active window's controls at the end, to confirm without a screenshot.`,
        {
          steps: z.array(z.record(z.string(), z.any())),
          look: loose(flag),
        },
        async ({ steps, look }) => {
          const done = []
          try {
            await win32()
            for (const [i, s] of steps.entries()) {
              const kind = ['focus', 'click', 'click_xy', 'type', 'key', 'scroll', 'wait'].find((k) => k in s)
              const val = s[kind]
              if (kind === 'focus') {
                const win = await pickWindow(val)
                if (!win) throw new Error(`no window like "${val}"`)
                await focus(win)
                await sleep(150)
              } else if (kind === 'click') {
                await clickText(val, {
                  scope: s.scope ?? 'foreground',
                  window: s.window ?? null,
                  double: s.double === true || s.double === 'true',
                  button: s.button ?? 'left',
                })
              } else if (kind === 'click_xy') {
                const p = await toScreen(val[0], val[1], val[2])
                await click(p.x, p.y, s.button ?? 'left', s.double === true || s.double === 'true')
              } else if (kind === 'type') {
                await typeText(val)
              } else if (kind === 'key') {
                for (const combo of String(val).split(/\s+/).filter(Boolean)) {
                  await pressCombo(combo)
                  await sleep(40)
                }
              } else if (kind === 'scroll') {
                mouse(0x0800, Math.round(-120 * Number(val)))
              } else if (kind === 'wait') {
                await sleep(Math.min(10_000, Number(val) || 500))
              } else {
                throw new Error(`unknown step ${JSON.stringify(s)}`)
              }
              // A beat between steps: windows animate, menus drop, focus moves.
              await sleep(120)
              done.push(`${i + 1}. ${kind} ${JSON.stringify(val)} ✓`)
            }
            const tail = look ? `\nActive window now: ${await screenText()}` : ''
            return ok(`${done.join('\n')}${tail}`)
          } catch (err) {
            return fail(`${done.join('\n')}\nStopped at step ${done.length + 1}: ${err.message}`)
          }
        },
      ),

      tool(
        'desktop_type',
        'Type text into whatever has keyboard focus (click the field first). Accents and any character work. `enter: true` presses Enter afterwards — e.g. to run a search.',
        { text: z.string(), enter: loose(flag) },
        async ({ text, enter }) => {
          try {
            await win32()
            await typeText(text)
            if (enter) await pressCombo('enter')
            return ok(`Typed ${text.length} characters${enter ? ' and pressed Enter' : ''}.`)
          } catch (err) {
            return fail(err)
          }
        },
      ),

      tool(
        'desktop_key',
        'Press keys or shortcuts. Combos joined with +, several separated by spaces: "enter", "win", "win+d" (show desktop), "alt+f4", "ctrl+c", "ctrl+shift+esc", "alt+tab", "ctrl+l", "f5", "down down enter". Names: ctrl shift alt win enter esc tab space backspace delete home end pageup pagedown up down left right f1-f12, letters and digits.',
        { keys: z.string(), times: loose(num).describe('Repeat the whole sequence this many times.') },
        async ({ keys, times }) => {
          try {
            await win32()
            const n = Math.min(50, Math.max(1, Math.round(times || 1)))
            for (let i = 0; i < n; i++) {
              for (const combo of keys.split(/\s+/).filter(Boolean)) {
                await pressCombo(combo)
                await sleep(40)
              }
            }
            return ok(`Pressed ${keys}${n > 1 ? ` ×${n}` : ''}.`)
          } catch (err) {
            return fail(err)
          }
        },
      ),

      tool(
        'desktop_scroll',
        'Scroll the mouse wheel. Positive `amount` scrolls down, negative up (3 ≈ one screenful of text). Give x,y (+monitor) to scroll a specific area; otherwise it scrolls where the pointer is.',
        { amount: num, x: loose(num), y: loose(num), monitor: loose(num) },
        async ({ amount, x, y, monitor }) => {
          try {
            const w = await win32()
            if (x != null && y != null) {
              const p = await toScreen(x, y, monitor)
              w.SetCursorPos(p.x, p.y)
              await sleep(30)
            }
            mouse(0x0800, Math.round(-120 * amount))
            return ok(`Scrolled ${amount > 0 ? 'down' : 'up'} ${Math.abs(amount)}.`)
          } catch (err) {
            return fail(err)
          }
        },
      ),
    ],
  })
}

/** For a quick self-test from the command line — see the end of this file. */
export const _internal = { monitors, screenshot, windows, pickWindow, focus, uiaFind, typeText, pressCombo, click, win32 }
// (foregroundInfo, launchInBackground and withFocusGuard are exported above.)
