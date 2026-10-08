import { memo, useCallback, useEffect, useState } from 'react'
import { BRIDGE_HTTP_URL } from '../config'

/**
 * A folder — on this PC or on the phone — browsed on a blade.
 *
 * JARVIS opens it (pc_show_folder / phone_show_folder); from then on it is the
 * user's: click, or pinch, a folder to go in, the arrow to go up, an image or
 * text file to preview it in place. Other files open in their own app — on
 * the PC directly; from the phone, with a choice of opening it on the phone or
 * copying it to the PC. Nothing here asks the model anything, so browsing
 * costs no turns.
 *
 * Phone listings come over ADB (bridge/phonefs.mjs), so photo and video
 * thumbnails come from Android's own thumbnail store and stream in.
 *
 * Scrolling is left to the blade body (no inner scroll container), which is
 * what the peace-sign scroll gesture moves.
 */

type Source = 'pc' | 'phone'

type Entry = {
  name: string
  path: string
  dir: boolean
  size: number | null
  mtime: number
  kind: 'folder' | 'image' | 'text' | 'video' | 'audio' | 'pdf' | 'archive' | 'document' | 'program' | 'file'
}

type Listing = {
  path: string
  name: string
  parent: string | null
  entries: Entry[]
  truncated: boolean
}

type Preview =
  | { kind: 'image'; entry: Entry }
  | { kind: 'text'; entry: Entry; text: string | null; error?: string }
  | { kind: 'file'; entry: Entry }

const ICON: Record<Entry['kind'], string> = {
  folder: '▣',
  image: '◩',
  text: '≡',
  video: '▶',
  audio: '♪',
  pdf: '⎙',
  archive: '⧉',
  document: '▤',
  program: '⚙',
  file: '◇',
}

function size(n: number | null): string {
  if (n === null) return ''
  if (n < 1024) return `${n} B`
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(0)} KB`
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`
  return `${(n / 1024 ** 3).toFixed(1)} GB`
}

const date = (ms: number) =>
  new Date(ms).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', year: '2-digit' })

/** "C:\Users\luan\Downloads\x" or "/sdcard/DCIM" -> clickable crumbs. */
function crumbs(path: string): { label: string; path: string }[] {
  const sep = path.includes('\\') ? '\\' : '/'
  const parts = path.split(sep).filter(Boolean)
  const out: { label: string; path: string }[] = []
  let acc = path.startsWith(sep) ? sep : ''
  for (const p of parts) {
    acc = acc && !acc.endsWith(sep) ? `${acc}${sep}${p}` : `${acc}${p}`
    // A bare drive ("C:") needs its separator to mean the root.
    out.push({ label: p === 'sdcard' ? 'Celular' : p, path: /^[A-Za-z]:$/.test(acc) ? `${acc}${sep}` : acc })
  }
  return out
}

export const FolderView = memo(function FolderView({ start, source = 'pc' }: { start: string; source?: Source }) {
  const phone = source === 'phone'
  const src = phone ? '&src=phone' : ''
  const api = (route: string, path?: string, extra = '') =>
    `${BRIDGE_HTTP_URL}/fs/${route}?${path != null ? `path=${encodeURIComponent(path)}` : ''}${src}${extra}`
  /** Full-size view of an image (shrunk to screen size for phone photos). */
  const imageUrl = (p: string) =>
    phone ? api('raw', p) : `${BRIDGE_HTTP_URL}/file?path=${encodeURIComponent(p)}`
  /** Small picture for the grid — phone photos AND videos have one. */
  const thumbUrl = (p: string) =>
    phone ? api('raw', p, '&thumb=1') : `${BRIDGE_HTTP_URL}/file?path=${encodeURIComponent(p)}`

  const [path, path_] = useState(start)
  const [listing, listing_] = useState<Listing | null>(null)
  const [error, error_] = useState<string | null>(null)
  const [preview, preview_] = useState<Preview | null>(null)
  const [places, places_] = useState<{ name: string; path: string }[]>([])
  const [note, note_] = useState<string | null>(null)
  const [loading, loading_] = useState(false)

  useEffect(() => {
    fetch(api('places'))
      .then((r) => r.json())
      .then((d) => places_(d.places ?? []))
      .catch(() => {})
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source])

  useEffect(() => {
    let gone = false
    error_(null)
    loading_(true)
    fetch(api('list', path))
      .then(async (r) => {
        const d = await r.json()
        if (gone) return
        if (!r.ok) error_(d.error ?? 'Não foi possível abrir esta pasta.')
        else listing_(d)
      })
      .catch(() => !gone && error_('O JARVIS não está respondendo.'))
      .finally(() => !gone && loading_(false))
    return () => {
      gone = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, source])

  const go = useCallback((p: string) => {
    preview_(null)
    note_(null)
    path_(p)
  }, [])

  /** Hand a file to its own app: on the PC, or — for phone files — on the
   *  phone itself or copied to the PC first. */
  const openFile = useCallback(
    async (entry: Entry, to: 'pc' | 'phone' = 'pc') => {
      note_(phone ? (to === 'pc' ? `Copiando ${entry.name} para o PC…` : `Abrindo ${entry.name} no celular…`) : `Abrindo ${entry.name}…`)
      try {
        const r = phone
          ? await fetch(`${BRIDGE_HTTP_URL}/fs/phone-open?src=phone`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ path: entry.path, to }),
            })
          : await fetch(`${BRIDGE_HTTP_URL}/fs/open`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ path: entry.path }),
            })
        const d = await r.json().catch(() => ({}))
        note_(r.ok ? (d.message ?? `${entry.name} aberto no Windows.`) : (d.error ?? 'Não foi possível abrir.'))
      } catch {
        note_('Não foi possível abrir.')
      }
    },
    [phone],
  )

  const activate = useCallback(
    (entry: Entry) => {
      if (entry.dir) return go(entry.path)
      if (entry.kind === 'image') return preview_({ kind: 'image', entry })
      if (entry.kind === 'text') {
        preview_({ kind: 'text', entry, text: null })
        fetch(api('text', entry.path))
          .then(async (r) => {
            const d = await r.json()
            preview_((p) =>
              p?.entry.path === entry.path
                ? { kind: 'text', entry, text: r.ok ? d.text + (d.truncated ? '\n\n[…]' : '') : null, error: r.ok ? undefined : d.error }
                : p,
            )
          })
          .catch(() => preview_({ kind: 'text', entry, text: null, error: 'Falha ao ler.' }))
        return
      }
      // A file that cannot be shown here: offer what can be done with it —
      // open it, or move it across to the other device.
      preview_({ kind: 'file', entry })
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [go, openFile, phone],
  )

  const here = listing?.path ?? path

  /** Inside one of the quick-access places (home, extra roots, phone storage). */
  const reachable = (p: string) => {
    const norm = (s: string) => s.replace(/[\\/]+$/, '').toLowerCase()
    const target = norm(p)
    return places.some((pl) => {
      const root = norm(pl.path)
      return target === root || target.startsWith(`${root}\\`) || target.startsWith(`${root}/`)
    })
  }

  /** PC → phone, into Download/JARVIS. */
  const sendToPhone = useCallback(async (entry: Entry) => {
    note_(`Enviando ${entry.name} para o celular…`)
    try {
      const r = await fetch(`${BRIDGE_HTTP_URL}/fs/send-to-phone`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: entry.path }),
      })
      const d = await r.json().catch(() => ({}))
      note_(r.ok ? d.message : (d.error ?? 'Não foi possível enviar.'))
    } catch {
      note_('Não foi possível enviar.')
    }
  }, [])

  const actions = (entry: Entry) =>
    phone ? (
      <span className="fv-actions">
        <button className="bl-btn" onClick={() => void openFile(entry, 'phone')}>abrir no celular</button>
        <button className="bl-btn" onClick={() => void openFile(entry, 'pc')}>copiar para o PC</button>
      </span>
    ) : (
      <span className="fv-actions">
        <button className="bl-btn" onClick={() => void openFile(entry)}>abrir</button>
        <button className="bl-btn" onClick={() => void sendToPhone(entry)}>enviar para o celular</button>
      </span>
    )

  return (
    <div className="fv">
      <div className="fv-bar">
        <button
          className="bl-btn"
          disabled={!preview && !listing?.parent}
          onClick={() => (preview ? preview_(null) : listing?.parent && go(listing.parent))}
          title={preview ? 'Voltar à pasta' : 'Pasta acima'}
        >
          ↑
        </button>
        {phone && <span className="fv-source">📱</span>}
        <div className="fv-crumbs">
          {crumbs(here).map((c, i, all) =>
            // Above the user's own folders the bridge says no, so those crumbs
            // are only a label — clicking one would just produce an error.
            reachable(c.path) ? (
              <button key={c.path} className={`fv-crumb${i === all.length - 1 ? ' fv-here' : ''}`} onClick={() => go(c.path)}>
                {c.label}
              </button>
            ) : (
              <span key={c.path} className="fv-crumb fv-locked">
                {c.label}
              </span>
            ),
          )}
        </div>
        {loading && <span className="fv-loading">carregando…</span>}
      </div>

      {places.length > 0 && (
        <div className="fv-places">
          {places.map((p) => (
            <button key={p.path} className={`fv-place${p.path === here ? ' fv-here' : ''}`} onClick={() => go(p.path)}>
              {p.name}
            </button>
          ))}
        </div>
      )}

      {note && <div className="fv-note">{note}</div>}
      {error && <p className="bl-note">{error}</p>}

      {preview && (
        <div className="fv-preview">
          <div className="fv-preview-head">
            <span>{preview.entry.name}</span>
            {actions(preview.entry)}
          </div>
          {preview.kind === 'image' && <img className="fv-img" src={imageUrl(preview.entry.path)} alt={preview.entry.name} />}
          {preview.kind === 'text' &&
            (preview.error ? <p className="bl-note">{preview.error}</p> : <pre className="fv-text">{preview.text ?? 'carregando…'}</pre>)}
          {preview.kind === 'file' && (
            <div className="fv-fileinfo">
              {preview.entry.kind === 'video' ? (
                <img className="fv-img fv-videothumb" src={thumbUrl(preview.entry.path)} alt="" />
              ) : (
                <span className="fv-icon fv-bigicon">{ICON[preview.entry.kind]}</span>
              )}
              <p className="bl-note">
                {size(preview.entry.size)} · {date(preview.entry.mtime)}
              </p>
            </div>
          )}
        </div>
      )}

      {!preview && listing && (
        <>
          {listing.entries.length === 0 && <p className="bl-note">Pasta vazia.</p>}
          <div className="fv-grid">
            {listing.entries.map((e) => (
              <button key={e.path} className={`fv-item fv-${e.kind}`} onClick={() => activate(e)} title={e.name}>
                {e.kind === 'image' || (phone && e.kind === 'video') ? (
                  <span className="fv-thumbwrap">
                    <img
                      className="fv-thumb"
                      src={thumbUrl(e.path)}
                      alt=""
                      loading="lazy"
                      onError={(ev) => ((ev.target as HTMLImageElement).style.visibility = 'hidden')}
                    />
                    {e.kind === 'video' && <span className="fv-play">▶</span>}
                  </span>
                ) : (
                  <span className="fv-icon">{ICON[e.kind]}</span>
                )}
                <span className="fv-name">{e.name}</span>
                <span className="fv-meta">{e.dir ? 'pasta' : `${size(e.size)} · ${date(e.mtime)}`}</span>
              </button>
            ))}
          </div>
          {listing.truncated && <p className="bl-note">Mostrando só os primeiros itens desta pasta.</p>}
        </>
      )}
    </div>
  )
})
