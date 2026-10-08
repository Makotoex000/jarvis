import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { ContactChoice, choiceResult, lookupContact, sendWhatsApp, withUnlockedPhone } from './phone.mjs'

/**
 * Scheduled tasks — "no dia 12 de novembro, manda uma mensagem pro Lucas".
 *
 * Two kinds:
 *   whatsapp    — a message to a contact. Resolved to a number when it is
 *                 scheduled (so an ambiguous name is caught while the user is
 *                 there to answer), and sent at the time with no model in the
 *                 loop: unlock, send, lock. Deterministic and cheap.
 *   instruction — anything else, in words ("abre o Spotify e toca a playlist
 *                 X"). At the time, a fresh agent session carries it out with
 *                 the PC and phone tools.
 *
 * Stored in jarvis-tasks.local.json, so they survive restarts. They run only
 * while JARVIS is running — and while anything is pending, JARVIS asks
 * Windows not to sleep. A locked PC is fine for phone tasks (the bridge keeps
 * running behind the lock screen); PC clicks and typing cannot happen until
 * someone unlocks it, and Windows offers no way to do that from a program.
 */

const FILE = join(dirname(fileURLToPath(import.meta.url)), '..', 'jarvis-tasks.local.json')
/** Missed by more than this (JARVIS was off) → reported, not run late. */
const LATE_LIMIT_MS = 6 * 60 * 60 * 1000

let tasks = []
let runners = null
let ticking = false

function load() {
  try {
    tasks = existsSync(FILE) ? JSON.parse(readFileSync(FILE, 'utf8')) : []
  } catch {
    tasks = []
  }
}

function save() {
  try {
    writeFileSync(FILE, JSON.stringify(tasks, null, 2), 'utf8')
  } catch (err) {
    console.warn('[jarvis] could not save tasks:', err.message)
  }
}

const fmt = (ms) =>
  new Date(ms).toLocaleString('pt-BR', {
    weekday: 'long', day: '2-digit', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit',
  })

/**
 * date "2026-11-12" | "11-12" | "12/11" (day first, as in Brazil) | "12/11/2026";
 * time "09:00" (default 09:00); or in_minutes. A date with no year that has
 * already passed this year means next year.
 */
function parseWhen({ date, time, in_minutes }) {
  if (in_minutes != null && in_minutes !== '') {
    const m = Number(in_minutes)
    if (!(m > 0)) throw new Error('in_minutes precisa ser positivo.')
    return Date.now() + m * 60_000
  }
  if (!date) throw new Error('Informe uma data (e hora), ou in_minutes.')
  const now = new Date()
  let y, mo, d
  let m
  if ((m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(date))) [y, mo, d] = [m[1], m[2], m[3]].map(Number)
  else if ((m = /^(\d{1,2})-(\d{1,2})$/.exec(date))) [mo, d] = [m[1], m[2]].map(Number)
  else if ((m = /^(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?$/.exec(date))) {
    d = Number(m[1])
    mo = Number(m[2])
    if (m[3]) y = Number(m[3].length === 2 ? `20${m[3]}` : m[3])
  } else throw new Error(`Data não reconhecida: "${date}". Use AAAA-MM-DD.`)
  const [hh, mm] = /^(\d{1,2})(?::(\d{2}))?$/.test(String(time ?? '').trim())
    ? String(time).trim().split(':').map(Number)
    : [9, 0]
  const explicitYear = y != null
  y ??= now.getFullYear()
  let at = new Date(y, mo - 1, d, hh, mm || 0, 0, 0)
  if (!explicitYear && at.getTime() < now.getTime()) at = new Date(y + 1, mo - 1, d, hh, mm || 0, 0, 0)
  if (Number.isNaN(at.getTime())) throw new Error('Data inválida.')
  if (at.getTime() < now.getTime() - 60_000) throw new Error(`${fmt(at.getTime())} já passou.`)
  return at.getTime()
}

// ------------------------------------------------------------- keeping awake

let awakeApi = null
let awakeOn = false

/** Ask Windows not to sleep while a task is waiting; release it otherwise. */
async function keepAwake(on) {
  if (process.platform !== 'win32' || on === awakeOn) return
  try {
    if (!awakeApi) {
      const koffi = (await import('koffi')).default
      awakeApi = koffi.load('kernel32.dll').func('uint32 __stdcall SetThreadExecutionState(uint32 flags)')
    }
    // ES_CONTINUOUS | ES_SYSTEM_REQUIRED — the display may still turn off.
    awakeApi(on ? 0x80000001 : 0x80000000)
    awakeOn = on
    console.log(`[jarvis] ${on ? 'keeping the PC awake for scheduled tasks' : 'PC may sleep again'}`)
  } catch (err) {
    console.warn('[jarvis] keep-awake failed:', err.message)
  }
}

// ---------------------------------------------------------------------- run

async function run(task) {
  // Re-read before claiming it: if JARVIS is open twice, the other copy may
  // have taken this task already — and a message must never go out twice.
  load()
  const fresh = tasks.find((t) => t.id === task.id)
  if (!fresh || fresh.status !== 'pending') return
  task = fresh
  task.status = 'running'
  task.runner = process.pid
  save()
  try {
    let result
    if (task.kind === 'whatsapp') {
      result = await withUnlockedPhone(() =>
        sendWhatsApp({ to: task.name, number: task.number, text: task.text, send: true }),
      )
    } else {
      result = await runners.instruction(task.text)
    }
    task.status = 'done'
    task.result = String(result ?? '').slice(0, 500)
  } catch (err) {
    task.status = 'failed'
    task.result = String(err?.message ?? err).slice(0, 500)
  }
  task.ranAt = Date.now()
  // Merge into the latest file rather than overwrite it with a stale copy.
  const outcome = { status: task.status, result: task.result, ranAt: task.ranAt }
  load()
  const latest = tasks.find((t) => t.id === task.id)
  if (latest) Object.assign(latest, outcome)
  save()
  console.log(`[jarvis] task ${task.id} ${task.status}: ${task.result}`)
  runners.notify?.(task)
}

async function tick() {
  if (ticking) return
  ticking = true
  try {
    // Another copy of JARVIS, or a chat, may have changed the file.
    load()
    const now = Date.now()
    for (const t of tasks) {
      if (t.status !== 'pending' || t.when > now) continue
      if (now - t.when > LATE_LIMIT_MS) {
        t.status = 'missed'
        t.result = 'O JARVIS não estava ligado na hora marcada.'
        save()
        runners.notify?.(t)
        continue
      }
      await run(t)
    }
  } finally {
    ticking = false
    void keepAwake(tasks.some((t) => t.status === 'pending'))
  }
}

/**
 * @param {{ instruction: (text: string) => Promise<string>, notify?: (task: object) => void }} r
 */
export function startScheduler(r) {
  runners = r
  load()
  // A task that was mid-run when JARVIS stopped is not retried blindly — a
  // message might already have gone out.
  const alive = (pid) => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }
  for (const t of tasks) {
    // Running in another copy of JARVIS that is still open: leave it be.
    if (t.status === 'running' && !(t.runner && t.runner !== process.pid && alive(t.runner))) {
      t.status = 'failed'
      t.result = 'Interrompida quando o JARVIS fechou; não repetida para não duplicar.'
    }
  }
  save()
  void tick()
  setInterval(() => void tick(), 20_000)
}

function add(task) {
  load()
  const id = `t${Date.now().toString(36)}`
  const entry = { id, status: 'pending', createdAt: Date.now(), ...task }
  tasks.push(entry)
  save()
  void keepAwake(true)
  return entry
}

// --------------------------------------------------------------------- tools

const STATUS = {
  pending: 'PENDENTE', running: 'EXECUTANDO', done: 'FEITA', failed: 'FALHOU', missed: 'PERDIDA', cancelled: 'CANCELADA',
}

const ok = (text) => ({ content: [{ type: 'text', text }] })
const fail = (err) => ({ isError: true, content: [{ type: 'text', text: String(err?.message ?? err) }] })
const loose = (s) => s.optional().catch(undefined)
const whenSchema = {
  date: loose(z.string()).describe('YYYY-MM-DD (preferred), or DD/MM. Use the date in the [agora: ...] note to resolve "amanhã", "sexta", "dia 12".'),
  time: loose(z.string()).describe('HH:MM, 24h. Default 09:00 — ask if the time matters and they did not say.'),
  in_minutes: loose(z.union([z.number(), z.string()])).describe('Instead of a date: run this many minutes from now.'),
}

export function scheduleServer() {
  return createSdkMcpServer({
    name: 'jarvis_schedule',
    version: '1.0.0',
    instructions:
      'Tasks for later: messages and actions at a set date and time, carried out ' +
      'by JARVIS on its own. Use when the user says "no dia...", "amanhã às...", ' +
      '"daqui a X minutos...", "me lembra de...".',
    alwaysLoad: true,
    tools: [
      tool(
        'schedule_whatsapp',
        'Schedule a WhatsApp message to a contact for a later date/time. JARVIS unlocks the phone, sends it and locks it again at that time. The contact is resolved now — if several match, it says so; ask the user which. Read the date and time back to the user in your confirmation.',
        {
          to: z.string(),
          text: z.string(),
          ...whenSchema,
          exact: loose(z.union([z.boolean(), z.string()])).describe('true once the user has picked one of several matching contacts.'),
          number_ending: loose(z.string()),
        },
        async ({ to, text, date, time, in_minutes, exact, number_ending }) => {
          try {
            const when = parseWhen({ date, time, in_minutes })
            let who
            try {
              who = await lookupContact(to, {
                exact: exact === true || exact === 'true',
                numberEnding: number_ending ?? null,
              })
            } catch (err) {
              // Which contact? Ask now, while the user is here to answer —
              // not at nine in the morning on the day.
              if (err instanceof ContactChoice) return choiceResult(err, 'schedule it')
              if (/No contact named/.test(err.message)) throw err
              // The phone may simply not be connected right now; the name is
              // resolved again at send time in that case.
              who = { name: to, number: null }
            }
            const t = add({ kind: 'whatsapp', when, name: who.name, number: who.number, text })
            return ok(
              `Agendado [${t.id}]: WhatsApp para ${who.name} em ${fmt(when)} — "${text}".` +
                (who.number ? '' : ' (O celular não está conectado agora: o contato será confirmado na hora do envio.)'),
            )
          } catch (err) {
            return fail(err)
          }
        },
      ),

      tool(
        'schedule_task',
        'Schedule anything else for later, described in words as you would carry it out ("abrir o Spotify no celular e tocar a playlist Foco", "no PC, abrir o VS Code"). At the time, JARVIS does it on its own with the PC and phone tools, unlocking the phone if needed. PC actions need the PC unlocked at that moment. Read the date and time back to the user.',
        { instruction: z.string(), ...whenSchema },
        async ({ instruction, date, time, in_minutes }) => {
          try {
            const when = parseWhen({ date, time, in_minutes })
            const t = add({ kind: 'instruction', when, text: instruction })
            return ok(`Agendado [${t.id}] para ${fmt(when)}: ${instruction}`)
          } catch (err) {
            return fail(err)
          }
        },
      ),

      tool(
        'list_tasks',
        'List scheduled tasks — pending ones, and the results of recent ones (sent, failed, missed).',
        {},
        async () => {
          load()
          const recent = tasks
            .filter((t) => t.status === 'pending' || Date.now() - (t.ranAt ?? t.when) < 7 * 86_400_000)
            .sort((a, b) => a.when - b.when)
          if (!recent.length) return ok('Nenhuma tarefa agendada.')
          return ok(
            recent
              .map((t) => {
                const what = t.kind === 'whatsapp' ? `WhatsApp para ${t.name}: "${t.text}"` : t.text
                return `[${t.id}] ${STATUS[t.status] ?? t.status} — ${fmt(t.when)} — ${what}${t.result ? ` → ${t.result}` : ''}`
              })
              .join('\n'),
          )
        },
      ),

      tool(
        'cancel_task',
        'Cancel a pending scheduled task by its id (from list_tasks).',
        { id: z.string() },
        async ({ id }) => {
          load()
          const t = tasks.find((x) => x.id === id)
          if (!t) return fail(`Não existe a tarefa ${id}.`)
          if (t.status !== 'pending') return fail(`A tarefa ${id} já está ${STATUS[t.status] ?? t.status}.`)
          t.status = 'cancelled'
          save()
          void keepAwake(tasks.some((x) => x.status === 'pending'))
          return ok(`Cancelada [${id}].`)
        },
      ),
    ],
  })
}
