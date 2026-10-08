import { createHash, randomBytes } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'

/**
 * Spotify, controlled through its Web API — no window, no focus, no clicks.
 *
 * The point is the background: "toca tal música a 10%" while a game is
 * fullscreen. Driving the Spotify window would pull it in front of the game;
 * the Web API talks to Spotify's servers, which tell the desktop app what to
 * play. If the app is closed it is started minimised, without activation
 * (startSpotifyInBackground, from desktop.mjs).
 *
 * One-time setup: the user creates a free app at developer.spotify.com with
 * redirect URI http://127.0.0.1:8787/spotify/callback and puts its Client ID
 * in jarvis.env.local as JARVIS_SPOTIFY_CLIENT_ID. Login is OAuth with PKCE —
 * no client secret anywhere. Tokens live in jarvis-spotify.local.json, out of
 * git. Playback control needs Spotify Premium.
 */

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const TOKEN_FILE = join(ROOT, 'jarvis-spotify.local.json')
const PORT = Number(process.env.JARVIS_BRIDGE_PORT || 8787)
const REDIRECT = `http://127.0.0.1:${PORT}/spotify/callback`
const SCOPES = 'user-read-playback-state user-modify-playback-state user-read-currently-playing playlist-read-private'
const API = 'https://api.spotify.com/v1'

const clientId = () => process.env.JARVIS_SPOTIFY_CLIENT_ID?.trim() || ''

let pendingAuth = null // { verifier, state }

function loadTokens() {
  try {
    return existsSync(TOKEN_FILE) ? JSON.parse(readFileSync(TOKEN_FILE, 'utf8')) : null
  } catch {
    return null
  }
}

function saveTokens(t) {
  writeFileSync(TOKEN_FILE, JSON.stringify(t, null, 2), 'utf8')
}

const b64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

/** The URL the user opens to let JARVIS control their Spotify. */
export function spotifyAuthUrl() {
  if (!clientId()) throw new Error('JARVIS_SPOTIFY_CLIENT_ID is not set in jarvis.env.local.')
  const verifier = b64url(randomBytes(48))
  const state = b64url(randomBytes(12))
  pendingAuth = { verifier, state }
  const challenge = b64url(createHash('sha256').update(verifier).digest())
  const q = new URLSearchParams({
    client_id: clientId(),
    response_type: 'code',
    redirect_uri: REDIRECT,
    code_challenge_method: 'S256',
    code_challenge: challenge,
    scope: SCOPES,
    state,
  })
  return `https://accounts.spotify.com/authorize?${q}`
}

async function tokenRequest(params) {
  const r = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: clientId(), ...params }),
  })
  const d = await r.json()
  if (!r.ok) throw new Error(`Spotify login failed: ${d.error_description ?? d.error ?? r.status}`)
  return d
}

/** GET /spotify/callback — Spotify sends the user back here after they approve. */
export async function handleSpotifyCallback(req, res) {
  const url = new URL(req.url, 'http://x')
  if (url.pathname !== '/spotify/callback') return false
  const page = (msg) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(
      `<!doctype html><meta charset="utf-8"><title>JARVIS</title><body style="background:#01060c;color:#7ff3ee;font:16px system-ui;display:grid;place-items:center;height:100vh"><p>${msg}</p></body>`,
    )
  }
  try {
    if (!pendingAuth || url.searchParams.get('state') !== pendingAuth.state) {
      page('Este link expirou. Peça ao JARVIS para conectar o Spotify de novo.')
      return true
    }
    if (url.searchParams.get('error')) {
      page('Conexão cancelada.')
      return true
    }
    const d = await tokenRequest({
      grant_type: 'authorization_code',
      code: url.searchParams.get('code') ?? '',
      redirect_uri: REDIRECT,
      code_verifier: pendingAuth.verifier,
    })
    pendingAuth = null
    saveTokens({ access: d.access_token, refresh: d.refresh_token, expires: Date.now() + d.expires_in * 1000 })
    page('Spotify conectado ao JARVIS. Pode fechar esta aba.')
  } catch (err) {
    page(`Não deu certo: ${String(err.message ?? err)}`)
  }
  return true
}

async function accessToken() {
  const t = loadTokens()
  if (!t) {
    const e = new Error('Spotify is not connected yet. Call spotify_connect.')
    e.code = 'NOT_CONNECTED'
    throw e
  }
  if (Date.now() < t.expires - 60_000) return t.access
  const d = await tokenRequest({ grant_type: 'refresh_token', refresh_token: t.refresh })
  const next = { access: d.access_token, refresh: d.refresh_token ?? t.refresh, expires: Date.now() + d.expires_in * 1000 }
  saveTokens(next)
  return next.access
}

async function api(method, path, body) {
  const r = await fetch(`${API}${path}`, {
    method,
    headers: { authorization: `Bearer ${await accessToken()}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  if (r.status === 204) return null
  const text = await r.text()
  const data = text ? JSON.parse(text) : null
  if (!r.ok) {
    const msg = data?.error?.message ?? r.statusText
    const e = new Error(`Spotify: ${msg} (${r.status})`)
    e.status = r.status
    e.reason = data?.error?.reason
    throw e
  }
  return data
}

// ---------------------------------------------------------------- devices

/** This PC's Spotify app as a playback device — starting it hidden if needed. */
async function device() {
  const pick = (list) =>
    list.find((d) => d.is_active) ??
    list.find((d) => d.type === 'Computer' && d.name.toLowerCase() === (process.env.COMPUTERNAME ?? '').toLowerCase()) ??
    list.find((d) => d.type === 'Computer') ??
    list[0]
  let { devices } = await api('GET', '/me/player/devices')
  let d = pick(devices)
  if (d) return d
  // Spotify is closed: start it minimised, without taking the focus, and wait
  // for it to register with Spotify's servers.
  const { startSpotifyInBackground } = await import('./desktop.mjs')
  await startSpotifyInBackground()
  for (let i = 0; i < 20 && !d; i++) {
    await new Promise((r) => setTimeout(r, 750))
    ;({ devices } = await api('GET', '/me/player/devices'))
    d = pick(devices)
  }
  if (!d) throw new Error('O Spotify não apareceu como aparelho de reprodução. Ele está logado neste PC?')
  return d
}

async function setVolume(percent, deviceId) {
  const v = Math.max(0, Math.min(100, Math.round(Number(percent))))
  await api('PUT', `/me/player/volume?volume_percent=${v}${deviceId ? `&device_id=${deviceId}` : ''}`)
  return v
}

// --------------------------------------------------------------------- tools

const ok = (text) => ({ content: [{ type: 'text', text }] })
const fail = (err) => ({
  isError: true,
  content: [
    {
      type: 'text',
      text:
        err?.code === 'NOT_CONNECTED'
          ? 'O Spotify ainda não está conectado ao JARVIS. Ofereça conectar (spotify_connect).'
          : err?.reason === 'PREMIUM_REQUIRED'
            ? 'O Spotify diz que isso exige conta Premium.'
            : String(err?.message ?? err),
    },
  ],
})
const loose = (s) => s.optional().catch(undefined)

export const SPOTIFY_READ_TOOLS = new Set(['spotify_now_playing', 'spotify_connect'])

export function spotifyServer() {
  return createSdkMcpServer({
    name: 'jarvis_spotify',
    version: '1.0.0',
    instructions:
      'Spotify on this PC, through the Web API: play, pause, skip, volume, what is ' +
      'playing — all in the background, never touching a window. Prefer these to ' +
      'clicking the Spotify app, always; especially while a game is in front.',
    alwaysLoad: true,
    tools: [
      tool(
        'spotify_play',
        'Play music on Spotify, in the background (no window, no focus change — safe during a game). `query` is what the user asked for: a song ("Tempo Perdido Legião Urbana"), an artist, an album or a playlist; set `type` when they said which. `volume` (0-100) sets Spotify\'s volume at the same time ("a 10%"). Starts Spotify minimised if it is closed. Omit `query` to just resume.',
        {
          query: loose(z.string()),
          type: loose(z.enum(['track', 'artist', 'album', 'playlist'])),
          volume: loose(z.union([z.number(), z.string()])),
        },
        async ({ query, type, volume }) => {
          try {
            const d = await device()
            let what = 'resumed'
            let body
            if (query) {
              const kind = type ?? 'track'
              // No `market=from_token`: it needs the user-read-private scope,
              // and without it Spotify refuses the whole search (403).
              const found = await api('GET', `/search?type=${kind}&limit=5&q=${encodeURIComponent(query)}`)
              const item = found?.[`${kind}s`]?.items?.find(Boolean)
              if (!item) return fail(`Nada no Spotify para "${query}" (${kind}).`)
              body = kind === 'track' ? { uris: [item.uri] } : { context_uri: item.uri }
              what =
                kind === 'track'
                  ? `"${item.name}" — ${item.artists.map((a) => a.name).join(', ')}`
                  : `${kind} "${item.name}"${item.owner ? ` (${item.owner.display_name})` : ''}`
            }
            if (volume != null) await setVolume(volume, d.id).catch(() => {})
            await api('PUT', `/me/player/play?device_id=${d.id}`, body)
            return ok(`Tocando ${what} em ${d.name}${volume != null ? ` a ${Math.round(Number(volume))}%` : ''}.`)
          } catch (err) {
            return fail(err)
          }
        },
      ),

      tool(
        'spotify_control',
        'Pause, resume, skip, go back, shuffle or repeat on Spotify — background, no window. Also `volume` (0-100) alone to change only the volume ("abaixa o Spotify pra 10%").',
        {
          action: loose(z.enum(['pause', 'resume', 'next', 'previous', 'shuffle_on', 'shuffle_off', 'repeat_track', 'repeat_off'])),
          volume: loose(z.union([z.number(), z.string()])),
        },
        async ({ action, volume }) => {
          try {
            const d = await device()
            const done = []
            if (action) {
              const call = {
                pause: ['PUT', '/me/player/pause'],
                resume: ['PUT', '/me/player/play'],
                next: ['POST', '/me/player/next'],
                previous: ['POST', '/me/player/previous'],
                shuffle_on: ['PUT', '/me/player/shuffle?state=true'],
                shuffle_off: ['PUT', '/me/player/shuffle?state=false'],
                repeat_track: ['PUT', '/me/player/repeat?state=track'],
                repeat_off: ['PUT', '/me/player/repeat?state=off'],
              }[action]
              await api(call[0], `${call[1]}${call[1].includes('?') ? '&' : '?'}device_id=${d.id}`)
              done.push(action)
            }
            if (volume != null) done.push(`volume ${await setVolume(volume, d.id)}%`)
            return ok(done.length ? `Feito: ${done.join(', ')}.` : 'Nada pedido.')
          } catch (err) {
            return fail(err)
          }
        },
      ),

      tool(
        'spotify_now_playing',
        'What is playing on Spotify right now, and at what volume.',
        {},
        async () => {
          try {
            const p = await api('GET', '/me/player')
            if (!p?.item) return ok('Nada tocando.')
            return ok(
              `${p.is_playing ? 'Playing' : 'Paused'}: "${p.item.name}" — ${p.item.artists?.map((a) => a.name).join(', ')} ` +
                `on ${p.device?.name} at ${p.device?.volume_percent}%.`,
            )
          } catch (err) {
            return fail(err)
          }
        },
      ),

      tool(
        'spotify_connect',
        'Connect the user\'s Spotify account to JARVIS (once). Opens the Spotify login page in their browser; they approve, and JARVIS can control Spotify from then on. If the Client ID is missing, explain the one-time setup: create an app at developer.spotify.com with redirect URI http://127.0.0.1:8787/spotify/callback and put the Client ID in jarvis.env.local as JARVIS_SPOTIFY_CLIENT_ID.',
        {},
        async () => {
          try {
            const url = spotifyAuthUrl()
            const { openUrlInBrowser } = await import('./pc.mjs')
            await openUrlInBrowser(url)
            return ok('Login do Spotify aberto no navegador. Quando o usuário aprovar, fica conectado.')
          } catch (err) {
            return fail(err)
          }
        },
      ),
    ],
  })
}
