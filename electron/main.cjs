/**
 * JARVIS as a Windows program.
 *
 * One process that owns everything the browser tab could not:
 *   - the bridge (the brain), started and kept alive as a child process —
 *     run by this same executable in Node mode, so no separate Node install;
 *   - the interface, served from the built app on localhost:5180 (inside the
 *     range the bridge trusts) and shown in its own window;
 *   - a global hotkey to talk from any program (Alt+Space by default);
 *   - the hand-as-mouse overlay: a transparent, click-through window over one
 *     monitor (Alt+G, the tray, or by voice);
 *   - a tray icon, "start with Windows", and a single instance — two copies
 *     would mean two schedulers and a message sent twice.
 */

const { app, BrowserWindow, Tray, Menu, globalShortcut, screen, session, nativeImage } = require('electron')
const { spawn, spawnSync } = require('node:child_process')
const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')

const ROOT = path.join(__dirname, '..')
const DIST = path.join(ROOT, 'dist')
const UI_PORT = 5180
const UI_URL = `http://localhost:${UI_PORT}`
const ICON = path.join(__dirname, 'icon.png')
const LOG_DIR = path.join(ROOT, 'logs')

// ------------------------------------------------------------------- config

/** jarvis.env.local → process.env, exactly as iniciar-jarvis.ps1 did. */
function loadEnv() {
  try {
    for (const line of fs.readFileSync(path.join(ROOT, 'jarvis.env.local'), 'utf8').split(/\r?\n/)) {
      const m = /^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line)
      if (m && m[2] !== '') process.env[m[1]] = m[2]
    }
  } catch {
    /* no config — defaults throughout */
  }
}
loadEnv()

const BRIDGE_PORT = Number(process.env.JARVIS_BRIDGE_PORT || 8787)
const TALK_KEY = process.env.JARVIS_HOTKEY || 'Alt+Space'
const GESTURE_KEY = process.env.JARVIS_GESTURE_HOTKEY || 'Alt+G'

// Keep listening while hidden: the whole point of a background assistant.
app.commandLine.appendSwitch('disable-renderer-backgrounding')
app.commandLine.appendSwitch('disable-background-timer-throttling')
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => showMain())
}

let mainWin = null
let overlayWin = null
let overlayMonitor = Number(process.env.JARVIS_GESTURE_MONITOR || 0) || null
let tray = null
let quitting = false
let bridge = null

const log = (...a) => {
  const line = `[${new Date().toISOString()}] ${a.join(' ')}\n`
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true })
    fs.appendFileSync(path.join(LOG_DIR, 'app.log'), line)
  } catch {
    /* logging is best effort */
  }
}

// ------------------------------------------------------------ build the UI

/** Newest modification time under a folder. */
function newest(dir) {
  let t = 0
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    t = Math.max(t, e.isDirectory() ? newest(p) : fs.statSync(p).mtimeMs)
  }
  return t
}

/** Rebuild the interface if the source changed since the last build. */
function ensureBuilt() {
  const built = path.join(DIST, 'index.html')
  const srcTime = Math.max(newest(path.join(ROOT, 'src')), fs.statSync(path.join(ROOT, 'index.html')).mtimeMs)
  if (fs.existsSync(built) && fs.statSync(built).mtimeMs >= srcTime) return
  log('building the interface…')
  // MediaPipe's runtime is copied out of node_modules into public/ (see
  // scripts/start.mjs) so the build carries it.
  const wasm = path.join(ROOT, 'public', 'mediapipe')
  const from = path.join(ROOT, 'node_modules', '@mediapipe', 'tasks-vision', 'wasm')
  if (!fs.existsSync(path.join(wasm, 'vision_wasm_internal.wasm')) && fs.existsSync(from)) {
    fs.cpSync(from, wasm, { recursive: true })
  }
  const r = spawnSync(process.execPath, [path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js'), 'build'], {
    cwd: ROOT,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    encoding: 'utf8',
    windowsHide: true,
  })
  log('build exit', r.status, (r.stderr || '').slice(-500))
}

// ----------------------------------------------------------- serve the UI

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.json': 'application/json', '.wasm': 'application/wasm', '.mp3': 'audio/mpeg',
  '.woff2': 'font/woff2', '.data': 'application/octet-stream', '.binarypb': 'application/octet-stream',
}

function serveUi() {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const url = decodeURIComponent((req.url || '/').split('?')[0])
      let file = path.normalize(path.join(DIST, url))
      if (!file.startsWith(DIST)) {
        res.writeHead(403)
        return res.end()
      }
      if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(DIST, 'index.html')
      res.writeHead(200, {
        'content-type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream',
        'cache-control': 'no-cache',
      })
      fs.createReadStream(file).pipe(res)
    })
    server.on('error', reject)
    server.listen(UI_PORT, '127.0.0.1', () => resolve(server))
  })
}

// ------------------------------------------------------------- the bridge

function portBusy(port) {
  return new Promise((resolve) => {
    const s = http.get({ host: '127.0.0.1', port, path: '/health', timeout: 800 }, (res) => {
      res.resume()
      resolve(true)
    })
    s.on('error', () => resolve(false))
    s.on('timeout', () => {
      s.destroy()
      resolve(false)
    })
  })
}

let bridgeRestarts = 0

async function startBridge() {
  if (await portBusy(BRIDGE_PORT)) {
    log(`a bridge is already running on ${BRIDGE_PORT}; using it`)
    return
  }
  fs.mkdirSync(LOG_DIR, { recursive: true })
  const out = fs.openSync(path.join(LOG_DIR, 'bridge.log'), 'a')
  bridge = spawn(process.execPath, [path.join(ROOT, 'bridge', 'server.mjs')], {
    cwd: ROOT,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    stdio: ['ignore', out, out],
    windowsHide: true,
  })
  log('bridge started, pid', bridge.pid)
  bridge.on('exit', (code) => {
    log('bridge exited', code)
    bridge = null
    if (quitting) return
    // Back on its feet, but not in a tight loop if it keeps failing.
    const delay = Math.min(30_000, 1000 * 2 ** bridgeRestarts++)
    setTimeout(() => void startBridge(), delay)
  })
}

/** Commands from the model ("liga o mouse por gestos") over the bridge's /shell socket. */
function connectShell() {
  const WebSocket = require(path.join(ROOT, 'node_modules', 'ws'))
  const dial = () => {
    if (quitting) return
    const ws = new WebSocket(`ws://localhost:${BRIDGE_PORT}/shell`, { origin: UI_URL })
    ws.on('message', (raw) => {
      let m
      try {
        m = JSON.parse(raw.toString())
      } catch {
        return
      }
      if (m.type === 'gestures') setGestures(Boolean(m.on), m.monitor)
    })
    ws.on('close', () => setTimeout(dial, 2000))
    ws.on('error', () => {})
  }
  dial()
}

// ---------------------------------------------------------------- windows

function createMain() {
  mainWin = new BrowserWindow({
    width: 1400,
    height: 900,
    title: 'J.A.R.V.I.S.',
    icon: ICON,
    backgroundColor: '#01060c',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      backgroundThrottling: false,
      // Sound without a click first — JARVIS powers on by himself.
      autoplayPolicy: 'no-user-gesture-required',
    },
  })
  mainWin.loadURL(UI_URL)
  mainWin.once('ready-to-show', () => mainWin.show())
  mainWin.webContents.on('did-finish-load', () => {
    setTimeout(() => {
      mainWin?.webContents.executeJavaScript("window.dispatchEvent(new Event('jarvis-poweron'))").catch(() => {})
    }, 600)
  })
  // Closing hides to the tray; JARVIS keeps listening for the hotkey.
  mainWin.on('close', (e) => {
    if (!quitting) {
      e.preventDefault()
      mainWin.hide()
    }
  })
}

function showMain() {
  if (!mainWin) return
  if (mainWin.isMinimized()) mainWin.restore()
  mainWin.show()
  mainWin.focus()
}

/** Displays left to right — the same numbering as the desktop_* tools. */
function displaysInOrder() {
  return screen.getAllDisplays().sort((a, b) => a.bounds.x - b.bounds.x || a.bounds.y - b.bounds.y)
}

function setGestures(on, monitor) {
  if (monitor) overlayMonitor = Number(monitor)
  if (!on) {
    overlayWin?.close()
    overlayWin = null
    buildTray()
    return
  }
  const list = displaysInOrder()
  const n = Math.min(list.length, Math.max(1, overlayMonitor || list.indexOf(screen.getPrimaryDisplay()) + 1))
  overlayMonitor = n
  const d = list[n - 1]
  if (overlayWin) overlayWin.close()
  overlayWin = new BrowserWindow({
    ...d.bounds,
    transparent: true,
    frame: false,
    resizable: false,
    movable: false,
    focusable: false,
    skipTaskbar: true,
    hasShadow: false,
    alwaysOnTop: true,
    backgroundColor: '#00000000',
    webPreferences: { backgroundThrottling: false },
  })
  overlayWin.setAlwaysOnTop(true, 'screen-saver')
  overlayWin.setIgnoreMouseEvents(true)
  overlayWin.setBounds(d.bounds)
  overlayWin.loadURL(`${UI_URL}/?overlay=1&monitor=${n}`)
  overlayWin.on('closed', () => {
    overlayWin = null
    buildTray()
  })
  buildTray()
}

const talk = () => {
  mainWin?.webContents.executeJavaScript("window.dispatchEvent(new Event('jarvis-talk'))").catch(() => {})
}

// ------------------------------------------------------------------- tray

function buildTray() {
  if (!tray) {
    tray = new Tray(nativeImage.createFromPath(ICON).resize({ width: 16, height: 16 }))
    tray.setToolTip('J.A.R.V.I.S.')
    tray.on('click', () => showMain())
  }
  const login = app.getLoginItemSettings({ path: process.execPath, args: [ROOT] }).openAtLogin
  const monitors = displaysInOrder()
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Abrir JARVIS', click: showMain },
      { label: `Falar (${TALK_KEY})`, click: talk },
      { type: 'separator' },
      {
        label: `Mouse por gestos (${GESTURE_KEY})`,
        type: 'checkbox',
        checked: Boolean(overlayWin),
        click: () => setGestures(!overlayWin),
      },
      {
        label: 'Monitor dos gestos',
        submenu: monitors.map((d, i) => ({
          label: `Monitor ${i + 1}${d.id === screen.getPrimaryDisplay().id ? ' (principal)' : ''}`,
          type: 'radio',
          checked: overlayMonitor === i + 1,
          click: () => {
            overlayMonitor = i + 1
            if (overlayWin) setGestures(true)
            else buildTray()
          },
        })),
      },
      { type: 'separator' },
      {
        label: 'Iniciar com o Windows',
        type: 'checkbox',
        checked: login,
        click: (item) => {
          app.setLoginItemSettings({ openAtLogin: item.checked, path: process.execPath, args: [ROOT] })
        },
      },
      { label: 'Abrir pasta de logs', click: () => require('electron').shell.openPath(LOG_DIR) },
      { type: 'separator' },
      {
        label: 'Sair',
        click: () => {
          quitting = true
          app.quit()
        },
      },
    ]),
  )
}

// -------------------------------------------------------------------- run

app.whenReady().then(async () => {
  // Microphone and camera, for this app's own pages only.
  const ours = (url) => typeof url === 'string' && url.startsWith(UI_URL)
  session.defaultSession.setPermissionRequestHandler((wc, perm, cb) => {
    cb(['media', 'microphone', 'camera', 'audioCapture', 'videoCapture'].includes(perm) && ours(wc.getURL()))
  })
  session.defaultSession.setPermissionCheckHandler((wc, perm) => perm === 'media' && ours(wc?.getURL?.() ?? ''))

  try {
    ensureBuilt()
  } catch (err) {
    log('build failed:', err.message)
  }
  try {
    await serveUi()
  } catch (err) {
    log('cannot serve UI on', UI_PORT, err.message)
  }
  await startBridge()
  // Give the bridge a moment before the page dials it.
  for (let i = 0; i < 40 && !(await portBusy(BRIDGE_PORT)); i++) await new Promise((r) => setTimeout(r, 250))
  connectShell()
  createMain()
  buildTray()

  if (!globalShortcut.register(TALK_KEY, talk)) log('hotkey taken:', TALK_KEY)
  if (!globalShortcut.register(GESTURE_KEY, () => setGestures(!overlayWin))) log('hotkey taken:', GESTURE_KEY)
})

app.on('window-all-closed', (e) => {
  // Stay in the tray.
  if (!quitting) e.preventDefault?.()
})

app.on('before-quit', () => {
  quitting = true
  globalShortcut.unregisterAll()
  bridge?.kill()
})
