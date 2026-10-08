import { useEffect, useRef, useState } from 'react'
import { BRIDGE_WS_URL } from '../config'
import { configureHands, disableHands, enableHands, hands, type Hand } from '../lib/hands'
import { Pointer } from '../ui/Pointer'

/**
 * The hand as the Windows mouse.
 *
 * Runs in a transparent, click-through, always-on-top window that the desktop
 * app lays over one monitor (electron/main.cjs). The camera and the hand
 * model run here; every frame, the hand becomes real cursor movement and real
 * clicks, sent to the bridge's /input socket and applied with SendInput — so
 * it works on the Start button, the taskbar, any program.
 *
 *   point (index finger)   move the cursor
 *   hold still for 2 s     click (the ring fills; move away to arm again)
 *   pinch                  press — hold to drag, release to let go
 *   two fingers (✌)        scroll: move the hand down / up
 *   fist or open hand      pause: the cursor stays put, reposition freely
 *
 * The skeleton is drawn by the same Pointer component as in JARVIS, aligned
 * to the real cursor because this window covers exactly the monitor it moves.
 */

const DWELL_MS = 2000
/** Movement (px) that still counts as holding still. */
const DWELL_STILL_PX = 22
/** Movement needed after a dwell click before another can start. */
const DWELL_REARM_PX = 45
/** Hand travel (px) per scroll notch. */
const SCROLL_PX = 28

const params = new URLSearchParams(location.search)
const MONITOR = Number(params.get('monitor') || 0) || undefined

export function Overlay() {
  const [status, status_] = useState('iniciando a câmera…')
  const [gesture, gesture_] = useState('')
  const ws = useRef<WebSocket | null>(null)

  useEffect(() => {
    document.documentElement.classList.add('overlay')
    configureHands({ domEvents: false, zoom: 1.35 })

    // --- the socket to the bridge, re-dialled if it drops -------------------
    let closed = false
    const dial = () => {
      if (closed) return
      const s = new WebSocket(`${BRIDGE_WS_URL.replace(/\/+$/, '')}/input`)
      s.onclose = () => {
        if (ws.current === s) ws.current = null
        setTimeout(dial, 1000)
      }
      s.onopen = () => {
        ws.current = s
      }
    }
    dial()
    const send = (m: Record<string, unknown>) => {
      if (ws.current?.readyState === WebSocket.OPEN) ws.current.send(JSON.stringify({ monitor: MONITOR, ...m }))
    }

    // --- per-frame controller -----------------------------------------------
    let pressed = false
    let lastX = -1
    let lastY = -1
    let still = { x: 0, y: 0, since: 0 }
    let armed = true
    let scrollY: number | null = null
    let scrollAcc = 0

    const pick = (): Hand | undefined =>
      hands.find((h) => h.handedness === 'right') ?? hands[0]

    const move = (x: number, y: number) => {
      if (Math.abs(x - lastX) < 0.5 && Math.abs(y - lastY) < 0.5) return
      lastX = x
      lastY = y
      send({ op: 'move', nx: x / window.innerWidth, ny: y / window.innerHeight })
    }

    const release = () => {
      if (pressed) send({ op: 'up' })
      pressed = false
    }

    const tick = () => {
      const h = pick()
      if (!h) {
        release()
        scrollY = null
        gesture_('')
        return
      }
      for (const other of hands) if (other !== h) other.dwell = 0
      gesture_(h.gesture)
      const now = performance.now()

      // Pinch: press where the hand was aimed, drag while held.
      if (h.pinched) {
        h.dwell = 0
        if (!pressed) {
          move(h.aimX, h.aimY)
          send({ op: 'down' })
          pressed = true
        } else {
          move(h.x, h.y)
        }
        return
      }
      release()

      // Two fingers: scroll by vertical travel.
      if (h.gesture === 'peace') {
        h.dwell = 0
        if (scrollY === null) scrollY = h.y
        scrollAcc += h.y - scrollY
        scrollY = h.y
        const notches = Math.trunc(scrollAcc / SCROLL_PX)
        if (notches) {
          send({ op: 'wheel', amount: notches })
          scrollAcc -= notches * SCROLL_PX
        }
        return
      }
      scrollY = null
      scrollAcc = 0

      // Pointing (thumb in or out) moves the cursor; anything else is a pause.
      const pointing = h.gesture === 'point' || (h.gesture === 'frame' && hands.length === 1)
      if (!pointing) {
        h.dwell = 0
        still.since = 0
        return
      }
      move(h.x, h.y)

      // Dwell: holding still is a click.
      const drift = Math.hypot(h.x - still.x, h.y - still.y)
      if (!armed) {
        h.dwell = 0
        if (drift > DWELL_REARM_PX) {
          armed = true
          still = { x: h.x, y: h.y, since: now }
        }
        return
      }
      if (!still.since || drift > DWELL_STILL_PX) {
        still = { x: h.x, y: h.y, since: now }
        h.dwell = 0
        return
      }
      h.dwell = Math.min(1, (now - still.since) / DWELL_MS)
      if (h.dwell >= 1) {
        send({ op: 'click' })
        h.dwell = 0
        armed = false
      }
    }
    const timer = setInterval(tick, 16)

    enableHands()
      .then(() => status_('ativo'))
      .catch((err: Error) =>
        status_(err?.name === 'NotAllowedError' ? 'câmera bloqueada' : `erro na câmera: ${err?.message ?? err}`),
      )

    return () => {
      closed = true
      clearInterval(timer)
      release()
      disableHands()
      ws.current?.close()
    }
  }, [])

  const hint: Record<string, string> = {
    point: '☝ movendo · pare 2 s para clicar',
    frame: '☝ movendo · pare 2 s para clicar',
    pinch: '🤏 pressionando',
    peace: '✌ rolando',
    fist: '✊ pausa',
    open: '🖐 pausa',
  }

  return (
    <>
      <Pointer />
      <div className="ov-chip">
        <span className="ov-dot" />
        MOUSE POR GESTOS · {status === 'ativo' ? (hint[gesture] ?? 'mostre a mão') : status}
      </div>
    </>
  )
}
