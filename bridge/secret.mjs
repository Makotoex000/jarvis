import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Secrets at rest, encrypted with Windows DPAPI.
 *
 * DPAPI ties the ciphertext to this Windows user account: another account on
 * the PC, or the file copied to another machine, cannot decrypt it. Nothing to
 * manage — no key file, no master password.
 *
 * The one secret today is the phone's unlock PIN. It is written by
 * scripts/phone-pin.mjs, typed by the user into a terminal, and read only by
 * phone.mjs at the moment it unlocks the phone. It is never part of a prompt,
 * a tool result or a log line: the model can ask for the phone to be
 * unlocked, it cannot learn how.
 */

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const PIN_FILE = join(ROOT, 'jarvis-phone-pin.local')
const ENTROPY = Buffer.from('jarvis-phone-pin-v1')

let api = null

async function dpapi() {
  if (api) return api
  if (process.platform !== 'win32') throw new Error('Secret storage needs Windows (DPAPI).')
  const koffi = (await import('koffi')).default
  const crypt32 = koffi.load('crypt32.dll')
  const kernel32 = koffi.load('kernel32.dll')
  koffi.struct('JDATA_BLOB', { cbData: 'uint32', pbData: 'void *' })
  api = {
    koffi,
    protect: crypt32.func(
      'bool __stdcall CryptProtectData(JDATA_BLOB *data, const char16_t *desc, JDATA_BLOB *entropy, void *reserved, void *prompt, uint32 flags, _Out_ JDATA_BLOB *out)',
    ),
    unprotect: crypt32.func(
      'bool __stdcall CryptUnprotectData(JDATA_BLOB *data, void *desc, JDATA_BLOB *entropy, void *reserved, void *prompt, uint32 flags, _Out_ JDATA_BLOB *out)',
    ),
    free: kernel32.func('void * __stdcall LocalFree(void *mem)'),
  }
  return api
}

const UI_FORBIDDEN = 0x1 // CRYPTPROTECT_UI_FORBIDDEN

async function seal(plain) {
  const a = await dpapi()
  const input = Buffer.from(plain, 'utf8')
  const out = {}
  const ok = a.protect(
    { cbData: input.length, pbData: input },
    'JARVIS',
    { cbData: ENTROPY.length, pbData: ENTROPY },
    null, null, UI_FORBIDDEN, out,
  )
  input.fill(0)
  if (!ok) throw new Error('Windows refused to encrypt the secret.')
  const bytes = Buffer.from(a.koffi.decode(out.pbData, 'uint8_t', out.cbData))
  a.free(out.pbData)
  return bytes.toString('base64')
}

async function open(sealed) {
  const a = await dpapi()
  const input = Buffer.from(sealed, 'base64')
  const out = {}
  const ok = a.unprotect(
    { cbData: input.length, pbData: input },
    null,
    { cbData: ENTROPY.length, pbData: ENTROPY },
    null, null, UI_FORBIDDEN, out,
  )
  if (!ok) throw new Error('The saved PIN could not be decrypted on this Windows account.')
  const bytes = Buffer.from(a.koffi.decode(out.pbData, 'uint8_t', out.cbData))
  a.free(out.pbData)
  const text = bytes.toString('utf8')
  bytes.fill(0)
  return text
}

export async function savePhonePin(pin) {
  writeFileSync(PIN_FILE, await seal(pin), 'utf8')
}

export function hasPhonePin() {
  return existsSync(PIN_FILE)
}

export function forgetPhonePin() {
  if (existsSync(PIN_FILE)) unlinkSync(PIN_FILE)
}

/** Only for phone.mjs's unlock — never return this to a tool result. */
export async function readPhonePin() {
  if (!existsSync(PIN_FILE)) return null
  return open(readFileSync(PIN_FILE, 'utf8').trim())
}
