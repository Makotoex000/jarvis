import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'

/**
 * Long-term memory — what JARVIS knows about the user across restarts.
 *
 * Plain facts in the user's own words ("O Lucas é colega da faculdade",
 * "Prefere respostas curtas"), kept in jarvis-memory.local.json on this PC and
 * out of git. Every new conversation starts with them in the system prompt, so
 * he does not have to look anything up to know who the user is; the tools add,
 * search and remove.
 *
 * Never a place for secrets: the tool refuses anything that looks like a
 * password, PIN, card or document number.
 */

const FILE = join(dirname(fileURLToPath(import.meta.url)), '..', 'jarvis-memory.local.json')
/** What rides along in every conversation. Beyond this, the newest win. */
const PROMPT_LIMIT = 80

function load() {
  try {
    return existsSync(FILE) ? JSON.parse(readFileSync(FILE, 'utf8')) : []
  } catch {
    return []
  }
}

function save(facts) {
  writeFileSync(FILE, JSON.stringify(facts, null, 2), 'utf8')
}

const fold = (s) =>
  String(s ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()

const words = (s) => fold(s).split(/[^a-z0-9]+/).filter((w) => w.length > 2)

/** Things that must never be written down here. */
const SECRET =
  /\b(senha|password|pin|cvv|cvc|token|api[ -]?key|chave (da api|privada|pix)?)\b|\b\d{4}[ .-]?\d{4}[ .-]?\d{4}[ .-]?\d{4}\b|\b\d{3}\.?\d{3}\.?\d{3}-?\d{2}\b/i

/** The block appended to the system prompt at the start of each conversation. */
export function memoryPrompt() {
  const facts = load()
  if (!facts.length) return ''
  const shown = facts.slice(-PROMPT_LIMIT)
  return (
    `\n\nWHAT YOU KNOW ABOUT THE USER (long-term memory — your own notes from earlier conversations; ` +
    `use them naturally, never recite the list unprompted):\n` +
    shown.map((f) => `- ${f.text}${f.category ? ` [${f.category}]` : ''}`).join('\n')
  )
}

const ok = (text) => ({ content: [{ type: 'text', text }] })
const fail = (text) => ({ isError: true, content: [{ type: 'text', text }] })

export function memoryServer() {
  return createSdkMcpServer({
    name: 'jarvis_memory',
    version: '1.0.0',
    instructions:
      'Long-term memory of the user. What is saved here is in your instructions at ' +
      'the start of every future conversation.',
    alwaysLoad: true,
    tools: [
      tool(
        'remember',
        `Save a lasting fact about the user, so you know it in every future conversation. Use when they ask ("lembra que...", "anota que...", "guarda isso") AND, without being asked, when they state something durable and personal that will obviously matter again: who someone is to them ("o Francisco da faculdade é meu parceiro de projeto"), a preference ("prefiro respostas curtas"), a routine, an address they gave for deliveries. Not passing remarks, not today's errands — schedule those instead. Write it as a short, self-contained sentence in Portuguese, in third person ("O usuário torce para o Corinthians"). If it updates something already saved, pass \`replaces\` with the old note's id. NEVER save passwords, PINs, card or document numbers — refuse and say why.`,
        {
          text: z.string(),
          category: z.string().optional().catch(undefined).describe('pessoas, preferências, rotina, casa, trabalho, estudos, saúde, outros'),
          replaces: z.string().optional().catch(undefined),
        },
        async ({ text, category, replaces }) => {
          const clean = String(text).trim()
          if (!clean) return fail('Nothing to remember.')
          if (SECRET.test(clean)) return fail('Not saved: this looks like a password, PIN, card or document number. Secrets are never kept in memory.')
          const facts = load()
          let replaced = null
          if (replaces) {
            const i = facts.findIndex((f) => f.id === replaces)
            if (i !== -1) replaced = facts.splice(i, 1)[0]
          }
          // An identical note is not saved twice.
          const dup = facts.find((f) => fold(f.text) === fold(clean))
          if (dup) return ok(`Already remembered [${dup.id}].`)
          const fact = {
            id: `m${Date.now().toString(36)}`,
            text: clean,
            category: category || null,
            createdAt: replaced?.createdAt ?? Date.now(),
            updatedAt: Date.now(),
          }
          facts.push(fact)
          save(facts)
          return ok(`${replaced ? 'Updated' : 'Remembered'} [${fact.id}]: ${clean}`)
        },
      ),

      tool(
        'recall',
        'Search long-term memory. Your notes are already in your instructions — use this to find older ones or to answer "o que você sabe sobre mim / sobre o Lucas". Omit `query` to list everything.',
        { query: z.string().optional().catch(undefined) },
        async ({ query }) => {
          const facts = load()
          if (!facts.length) return ok('Memory is empty.')
          let hits = facts
          if (query) {
            const q = words(query)
            hits = facts
              .map((f) => ({ f, score: q.filter((w) => fold(`${f.text} ${f.category ?? ''}`).includes(w)).length }))
              .filter((x) => x.score > 0)
              .sort((a, b) => b.score - a.score)
              .map((x) => x.f)
          }
          if (!hits.length) return ok(`Nothing in memory about "${query}".`)
          return ok(hits.slice(0, 40).map((f) => `[${f.id}] ${f.text}${f.category ? ` (${f.category})` : ''}`).join('\n'))
        },
      ),

      tool(
        'forget',
        'Delete notes from long-term memory — by id (from recall), or every note matching `query`. Use when the user asks to forget something, or when a note turned out wrong. Say what was forgotten.',
        { id: z.string().optional().catch(undefined), query: z.string().optional().catch(undefined) },
        async ({ id, query }) => {
          const facts = load()
          let gone
          if (id) {
            gone = facts.filter((f) => f.id === id)
          } else if (query) {
            const q = words(query)
            gone = facts.filter((f) => q.length && q.every((w) => fold(f.text).includes(w)))
          } else {
            return fail('Give an id or a query.')
          }
          if (!gone.length) return ok('Nothing matched; nothing forgotten.')
          save(facts.filter((f) => !gone.includes(f)))
          return ok(`Forgotten: ${gone.map((f) => f.text).join(' | ')}`)
        },
      ),
    ],
  })
}
