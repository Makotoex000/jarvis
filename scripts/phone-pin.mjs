#!/usr/bin/env node
// Save (or remove) the phone's unlock PIN, encrypted with Windows DPAPI.
//
//   npm run phone-pin            — type the PIN (hidden), saved encrypted
//   npm run phone-pin -- --forget — delete it
//
// Typed here, in a terminal, on purpose: said aloud it would go through speech
// recognition and into the model's context. JARVIS reads it only to unlock.

import { forgetPhonePin, hasPhonePin, savePhonePin } from '../bridge/secret.mjs'

if (process.argv.includes('--forget')) {
  forgetPhonePin()
  console.log('PIN apagado. O JARVIS não consegue mais desbloquear o celular.')
  process.exit(0)
}

function ask(prompt) {
  return new Promise((resolve) => {
    process.stdout.write(prompt)
    const stdin = process.stdin
    stdin.setRawMode?.(true)
    stdin.resume()
    stdin.setEncoding('utf8')
    let value = ''
    const onData = (ch) => {
      if (ch === '\r' || ch === '\n') {
        stdin.setRawMode?.(false)
        stdin.pause()
        stdin.off('data', onData)
        process.stdout.write('\n')
        resolve(value)
      } else if (ch === '\u0003') {
        process.stdout.write('\n')
        process.exit(1)
      } else if (ch === '\u007f' || ch === '\b') {
        if (value) {
          value = value.slice(0, -1)
          process.stdout.write('\b \b')
        }
      } else {
        value += ch
        process.stdout.write('*')
      }
    }
    stdin.on('data', onData)
  })
}

console.log('')
console.log('PIN do celular para o JARVIS')
console.log('----------------------------')
console.log('Fica salvo criptografado pelo Windows (só a sua conta lê).')
console.log('O Claude nunca vê o PIN — o JARVIS só o usa para desbloquear.')
if (hasPhonePin()) console.log('(Já existe um PIN salvo; o novo substitui.)')
console.log('')

const pin = await ask('Digite o PIN: ')
if (!/^[\x20-\x7e]{4,32}$/.test(pin)) {
  console.log('PIN inválido (4 a 32 caracteres, sem acentos). Nada foi salvo.')
  process.exit(1)
}
const again = await ask('Repita o PIN: ')
if (again !== pin) {
  console.log('Os dois não batem. Nada foi salvo.')
  process.exit(1)
}
await savePhonePin(pin)
console.log('Salvo. Reinicie o JARVIS para ele usar.')
process.exit(0)
