import { useState } from 'react'
import { ref, uploadBytes, getDownloadURL, deleteObject } from 'firebase/storage'
import { storage } from '../firebase'

// ─────────────────────────────────────────────────────────────
// FOTOS DE MERCADERÍA EN LOS RETIROS
// El chofer saca una foto (por ej. si retira algo raro) y la oficina la puede ver.
// - Las fotos se guardan en Firebase Storage, en la carpeta:
//     fotos-retiros/<fecha>/<chofer>_<turno>/<uid de quien la sacó>/<archivo>.jpg
//   (el uid en la carpeta es lo que permite que cada uno borre solo las suyas)
// - En la planilla, cada retiro guarda la lista "fotos": [{ url, path, uid, nombre, hora }]
// ─────────────────────────────────────────────────────────────

export const MAX_FOTOS = 5

// Achica la foto en el mismo celular antes de subirla (lado más largo: 1600 px, JPEG).
// Una foto de 4–5 MB queda en unos 200–300 KB: sube rápido aunque haya poca señal.
export async function comprimirFoto(archivo, ladoMax = 1600, calidad = 0.7) {
  const url = URL.createObjectURL(archivo)
  try {
    const img = await new Promise((ok, mal) => {
      const i = new Image()
      i.onload = () => ok(i)
      i.onerror = mal
      i.src = url
    })
    const escala = Math.min(1, ladoMax / Math.max(img.width, img.height))
    const canvas = document.createElement('canvas')
    canvas.width = Math.round(img.width * escala)
    canvas.height = Math.round(img.height * escala)
    canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height)
    const blob = await new Promise(ok => canvas.toBlob(ok, 'image/jpeg', calidad))
    return blob || archivo // si el celular no pudo achicarla, se sube como vino
  } finally {
    URL.revokeObjectURL(url)
  }
}

// Sube una foto y devuelve el dato que se guarda en la planilla
export async function subirFotoRetiro(archivo, { fecha, choferId, turno, usuario }) {
  const blob = await comprimirFoto(archivo)
  const nombreArchivo = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}.jpg`
  const path = `fotos-retiros/${fecha}/${choferId}_${turno}/${usuario.uid}/${nombreArchivo}`
  const r = ref(storage, path)
  await uploadBytes(r, blob, { contentType: 'image/jpeg' })
  const url = await getDownloadURL(r)
  const ahora = new Date()
  const hora = `${String(ahora.getHours()).padStart(2, '0')}:${String(ahora.getMinutes()).padStart(2, '0')}`
  return { url, path, uid: usuario.uid, nombre: usuario.nombre || '', hora }
}

// Borra el archivo de Storage. Si ya no existía, no es un error.
export async function borrarArchivoFoto(foto) {
  try {
    await deleteObject(ref(storage, foto.path))
  } catch (e) {
    if (e?.code !== 'storage/object-not-found') throw e
  }
}

// Botón chico "📷 2 fotos" que abre las fotos en grande
export function BotonVerFotos({ fotos, onAbrir, style }) {
  if (!fotos || fotos.length === 0) return null
  return (
    <button type="button" onClick={onAbrir}
      style={{
        background: '#ebf8ff', color: '#2b6cb0', border: '1px solid #90cdf4', borderRadius: '8px',
        padding: '6px 12px', fontSize: '13px', fontWeight: '600', cursor: 'pointer', whiteSpace: 'nowrap',
        fontFamily: 'inherit', ...style
      }}>
      📷 Ver {fotos.length === 1 ? 'foto' : `${fotos.length} fotos`}
    </button>
  )
}

// Ventana con las fotos en grande. Solo para mirar.
export function VisorFotos({ fotos, titulo, onCerrar }) {
  if (!fotos) return null
  return (
    <div onClick={onCerrar}
      style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.8)', zIndex: 400, overflowY: 'auto', padding: '16px', boxSizing: 'border-box' }}>
      <div onClick={ev => ev.stopPropagation()} style={{ maxWidth: '900px', margin: '0 auto' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', color: 'white', marginBottom: '12px' }}>
          <strong style={{ fontSize: '16px' }}>📷 {titulo || 'Fotos'}</strong>
          <button type="button" onClick={onCerrar}
            style={{ background: 'rgba(255,255,255,0.15)', color: 'white', border: 'none', borderRadius: '8px', padding: '8px 14px', fontSize: '15px', cursor: 'pointer' }}>
            ✕ Cerrar
          </button>
        </div>
        {fotos.length === 0 && <p style={{ color: 'white' }}>No hay fotos.</p>}
        {fotos.map((f, i) => (
          <div key={f.path || i} style={{ marginBottom: '16px' }}>
            <img src={f.url} alt={`Foto ${i + 1}`}
              style={{ width: '100%', height: 'auto', display: 'block', borderRadius: '8px', background: '#222' }} />
            <div style={{ color: '#ddd', fontSize: '13px', marginTop: '4px' }}>
              {[f.nombre, f.hora && `${f.hora} hs`].filter(Boolean).join(' · ')}
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}

// Botón + ventana juntos (para pantallas donde no se recarga todo seguido, como Seguimiento)
export function VerFotos({ fotos, titulo }) {
  const [abierto, setAbierto] = useState(false)
  if (!fotos || fotos.length === 0) return null
  return (
    <>
      <BotonVerFotos fotos={fotos} onAbrir={() => setAbierto(true)} />
      {abierto && <VisorFotos fotos={fotos} titulo={titulo} onCerrar={() => setAbierto(false)} />}
    </>
  )
}

// Parte de la tarjeta del chofer: miniaturas + botón "📷 Sacar foto".
// No guarda estado propio (la tarjeta se vuelve a dibujar seguido); todo viene de la planilla.
// sinMercaderia / onSinMercaderia (opcionales): botón "Sin mercadería" al lado de "Sacar foto".
// El chofer lo toca cuando fue a retirar y no había nada; lo vuelve a tocar para desmarcarlo.
export function FotosChofer({ fotos, uidActual, puedeEditar, subiendo, error, onSacar, onBorrar, onAbrir, sinMercaderia, onSinMercaderia }) {
  const lista = fotos || []
  const lleno = lista.length >= MAX_FOTOS
  return (
    <div style={{ marginTop: '12px' }}>
      {lista.length > 0 && (
        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginBottom: '8px' }}>
          {lista.map((f, idx) => (
            <div key={f.path || idx} style={{ position: 'relative' }}>
              <img src={f.url} alt="Foto" onClick={onAbrir}
                style={{ width: '64px', height: '64px', objectFit: 'cover', borderRadius: '8px', border: '1px solid #ddd', display: 'block', cursor: 'pointer' }} />
              {puedeEditar && f.uid === uidActual && (
                <button type="button" title="Borrar foto"
                  onClick={() => { if (window.confirm('¿Borrar esta foto?')) onBorrar(f) }}
                  style={{
                    position: 'absolute', top: '-8px', right: '-8px', width: '26px', height: '26px', borderRadius: '50%',
                    border: 'none', background: '#e53e3e', color: 'white', fontSize: '14px', lineHeight: '26px',
                    padding: 0, cursor: 'pointer', boxShadow: '0 1px 3px rgba(0,0,0,0.3)'
                  }}>
                  ✕
                </button>
              )}
            </div>
          ))}
        </div>
      )}
      {puedeEditar && (
        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
        {subiendo
          ? <div style={{ fontSize: '14px', color: '#2b6cb0', padding: '8px 0' }}>⏳ Subiendo foto…</div>
          : lleno
            ? <div style={{ fontSize: '13px', color: '#888' }}>Ya hay {MAX_FOTOS} fotos (es el máximo).</div>
            : <button type="button" onClick={onSacar}
                style={{
                  background: 'white', color: '#1a1a2e', border: '1px solid #cbd5e0', borderRadius: '8px',
                  padding: '10px 16px', fontSize: '15px', fontWeight: '600', cursor: 'pointer', fontFamily: 'inherit'
                }}>
                📷 Sacar foto
              </button>}
        {onSinMercaderia && (
          <button type="button" onClick={onSinMercaderia}
            style={{
              background: sinMercaderia ? '#dd6b20' : 'white', color: sinMercaderia ? 'white' : '#1a1a2e',
              border: `1px solid ${sinMercaderia ? '#dd6b20' : '#cbd5e0'}`, borderRadius: '8px',
              padding: '10px 16px', fontSize: '15px', fontWeight: '600', cursor: 'pointer', fontFamily: 'inherit'
            }}>
            {sinMercaderia ? '✓ Sin mercadería' : '🚫 Sin mercadería'}
          </button>
        )}
        </div>
      )}
      {error && <div style={{ fontSize: '13px', color: '#c53030', marginTop: '6px' }}>{error}</div>}
    </div>
  )
}
