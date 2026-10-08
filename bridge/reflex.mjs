/**
 * Reflexes — short, exact commands answered without the model.
 *
 * "Que horas são", "pausa a música", "abre o Spotify", "bloqueia o celular":
 * a model round trip adds two to four seconds and spends the user's plan on
 * something a regular expression can settle. Only whole, simple utterances
 * match; anything longer or with a second clause ("abre o Spotify e toca
 * Legião") is left for the model, which handles it properly.
 *
 * This file only recognises. server.mjs carries the commands out, because the
 * executors live there (or are reached from there).
 */

const fold = (s) =>
  String(s ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[!?.,;:]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

/** "Jarvis, ...", "por favor", "aí" — politeness and vocatives around a command. */
function core(text) {
  return fold(text)
    .replace(/^(ok |ei |hey |e ai |oi )?(jarvis|jervis|travis)\b ?/, '')
    .replace(/\b(por favor|pfv|pra mim|ai|rapidinho|agora)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

const ON_PHONE = /\b(no|do|pelo) (meu )?(celular|telefone|cel)\b/

/**
 * @returns {null | { kind: string, args?: object }}
 */
export function matchReflex(text) {
  const raw = core(text)
  if (!raw || raw.split(' ').length > 8) return null
  // A second clause means a real request — leave it to the model.
  if (/\b(e (depois|tambem|toca|manda|abre|pesquisa|coloca)|depois|entao)\b/.test(raw)) return null
  const phone = ON_PHONE.test(raw)
  const t = raw.replace(ON_PHONE, '').replace(/\s+/g, ' ').trim()

  if (/^(que horas (sao|e)|que hora e|horas|me diz as horas)$/.test(t)) return { kind: 'time' }
  if (/^((entra|entre|vai|volta|fica|fique|modo) ?(em|no|pro|para o|pra)? ?(modo )?standby|standby|pode (descansar|dormir|ir)|vai dormir|por enquanto e so|e so isso|para de (me )?ouvir|dispensado)$/.test(t)) {
    return { kind: 'standby' }
  }
  if (/^(que dia (e|eh) hoje|qual (e )?a data( de hoje)?|que data e hoje|hoje e que dia)$/.test(t)) return { kind: 'date' }

  // Music and volume.
  const media = [
    [/^(pausa|pausar|pause|para a musica|pausa a musica|pausa o som|pausa a playlist)$/, 'play_pause'],
    [/^(play|toca|continua|continua a musica|volta a tocar|despausa|solta a musica)$/, 'play_pause'],
    [/^(proxima|proxima musica|pula|pula a musica|passa a musica|avanca a musica|next)$/, 'next'],
    [/^(anterior|musica anterior|volta a musica|volta uma musica|previous)$/, 'previous'],
    [/^(aumenta|aumenta o volume|sobe o volume|mais alto|volume up)$/, 'volume_up'],
    [/^(abaixa|abaixa o volume|diminui o volume|baixa o volume|mais baixo|volume down)$/, 'volume_down'],
    [/^(muta|mutar|silencia|silencio|tira o som|desmuta|volta o som|mute)$/, 'mute'],
  ]
  for (const [re, action] of media) if (re.test(t)) return { kind: 'media', args: { action, phone } }

  let m
  if ((m = /^(abre|abrir|abra|inicia|executa|open) (o |a |os |as )?(app |aplicativo |programa )?(.{2,30})$/.exec(t))) {
    const name = m[4].trim()
    // Folders, sites and files have their own tools and need the model.
    if (!/\b(pasta|site|arquivo|link|pagina|www|\.com|https?)\b/.test(name)) {
      return { kind: 'open_app', args: { name, phone } }
    }
  }

  if (/^(bloqueia|trava|bloquear|apaga a tela)( o| a)?( tela)?$/.test(t) && phone) return { kind: 'lock_phone' }
  if (/^(bloqueia|trava) (o )?(meu )?(celular|telefone)$/.test(raw)) return { kind: 'lock_phone' }

  if ((m = /^(troca|muda|usa|coloca|volta) (pro|para o|pra|o|no) (haiku|sonnet|opus)( 5 5)?$/.exec(t))) {
    return { kind: 'model', args: { model: m[3] } }
  }

  if (/^(liga|ativa|ligar) (o )?(mouse (por|de|com) gestos|os gestos|gestos)$/.test(t)) return { kind: 'gestures', args: { on: true } }
  if (/^(desliga|desativa|desligar) (o )?(mouse (por|de|com) gestos|os gestos|gestos)$/.test(t)) return { kind: 'gestures', args: { on: false } }

  return null
}

// --------------------------------------------------------- spoken numbers

const UNITS = ['zero', 'um', 'dois', 'três', 'quatro', 'cinco', 'seis', 'sete', 'oito', 'nove', 'dez',
  'onze', 'doze', 'treze', 'catorze', 'quinze', 'dezesseis', 'dezessete', 'dezoito', 'dezenove']
const TENS = ['', '', 'vinte', 'trinta', 'quarenta', 'cinquenta']

/** 0..59 in words — "vinte e três". */
export function numberPt(n, feminine = false) {
  let w
  if (n < 20) w = UNITS[n]
  else w = TENS[Math.floor(n / 10)] + (n % 10 ? ` e ${UNITS[n % 10]}` : '')
  if (feminine) w = w.replace(/\bum$/, 'uma').replace(/\bdois$/, 'duas')
  return w
}

const MONTHS = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro']
const WEEKDAYS = ['domingo', 'segunda-feira', 'terça-feira', 'quarta-feira', 'quinta-feira', 'sexta-feira', 'sábado']

export function timeSentence(d = new Date()) {
  const h = d.getHours()
  const min = d.getMinutes()
  const hours = h === 0 ? 'meia-noite' : h === 12 ? 'meio-dia' : numberPt(h, true)
  const plural = h === 1 || h === 0 || h === 12 ? 'É' : 'São'
  return `${plural} ${hours}${min ? ` e ${numberPt(min)}` : ' em ponto'}, senhor.`
}

export function dateSentence(d = new Date()) {
  const day = d.getDate() === 1 ? 'primeiro' : numberPt(d.getDate())
  return `Hoje é ${WEEKDAYS[d.getDay()]}, ${day} de ${MONTHS[d.getMonth()]}, senhor.`
}
