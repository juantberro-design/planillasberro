import { useState, useEffect, useRef } from 'react'
import { collection, doc, onSnapshot, query, where, orderBy, limit, updateDoc, deleteDoc, deleteField, setDoc, runTransaction } from 'firebase/firestore'
import { db } from '../firebase'
import { useAuth } from '../hooks/useAuth.jsx'
import OrdenRetiroForm from '../components/OrdenRetiroForm.jsx'
import CotizadorRetiro from '../components/CotizadorRetiro.jsx'
import {
  ordenarPendientes, etiquetaCuando, textoFechaOrden, linkMapa, fmtPeso, fmtMin,
  momentoTexto, normalizar, valoresDe, PERSONAL, fechaDM, urlUbicacion
} from '../utils/cotizador'
import OrdenRetiroHoja from '../components/OrdenRetiroHoja.jsx'
import { qrDeTexto, armarPDF, imprimirPDF, nombreArchivo } from '../utils/pdfOrden'

// Retiros puntuales (solo admin y coordinador): órdenes de retiro y cotizador.
// Reemplaza al "Sistema de retiros", que era un archivo HTML aparte.
// Pestañas: Pendientes · Documento · Cotizar · Historial · Configurar (solo el admin).
// La sucursal (ej. Salto) también entra: ve solo sus órdenes y no las marca como hechas.
// Puede cambiar o borrar una orden suya mientras esté pendiente y no esté en la planilla de un chofer.
//
// Colecciones:
//  "ordenesRetiro": las órdenes (ver OrdenRetiroForm.jsx). Pendientes = las que tienen hecho: false.
//  "cotizaciones": las cotizaciones guardadas (ver CotizadorRetiro.jsx).
//  "valoresCotizador/actuales": { gasoil, horaChofer, horaPeon, kmPorLitro, actualizadoAt, actualizadoPorNombre }

const CANTIDAD_HISTORIAL = 200

const IS = { width: '100%', padding: '11px 12px', border: '1px solid #ccc', borderRadius: '8px', fontSize: '15px', boxSizing: 'border-box', background: 'white', fontFamily: 'inherit', color: '#1a1a2e' }
const LABEL = { display: 'block', fontSize: '13px', fontWeight: '600', color: '#555', marginBottom: '5px' }
const CAJA = { background: 'white', borderRadius: '12px', padding: '16px', marginBottom: '14px', boxShadow: '0 1px 4px rgba(0,0,0,0.08)' }
const BTN = { padding: '12px 16px', borderRadius: '10px', border: 'none', fontSize: '15px', fontWeight: '600', cursor: 'pointer' }
const BTN_CHICO = { padding: '9px 14px', borderRadius: '8px', border: 'none', fontSize: '14px', fontWeight: '600', cursor: 'pointer' }
const CHIP = { display: 'inline-block', padding: '3px 9px', borderRadius: '999px', fontSize: '12px', fontWeight: '600', marginRight: '6px', marginBottom: '4px' }

// Fila vacía de "Clientes puntuales" (la misma forma que en Planilla.jsx)
const PUNTUAL_VACIO = { cliente: '', estPallets: '', estBultos: '', bultos: '', palletDesarmar: '', comChofer: '', comOficina: '', comCoord: '', spp: '', controlOk: false }

const nombreOrden = o => o.destNombre || o.empresaRetiro || 'este retiro'
const porFechaDeCarga = (a, b) => (b.creadoAt || 0) - (a.creadoAt || 0)

export default function RetirosPuntuales() {
  const { usuario } = useAuth()
  const esAdmin = usuario?.rol === 'admin'
  const esSucursal = usuario?.rol === 'sucursal'
  const [pestania, setPestania] = useState('pendientes')
  const [config, setConfig] = useState(undefined)        // undefined = cargando, null = nunca se guardó
  const [pendientes, setPendientes] = useState(null)
  const [ordenes, setOrdenes] = useState(null)
  const [cotizaciones, setCotizaciones] = useState(null)
  const [cantidad, setCantidad] = useState(CANTIDAD_HISTORIAL)
  const [error, setError] = useState('')
  const [subHistorial, setSubHistorial] = useState('documentos')
  const [buscar, setBuscar] = useState('')
  // Lo que está abierto en los formularios. "clave" cambia para empezar de nuevo.
  const [formOrden, setFormOrden] = useState({ clave: 1 })
  const [formCot, setFormCot] = useState({ clave: 1 })
  const cambiosOrden = useRef(false)
  const cambiosCot = useRef(false)
  const [aviso, setAviso] = useState(null)                // { texto, deshacer }
  const timerAviso = useRef(null)

  useEffect(() => {
    if (!usuario?.uid) return
    const fallo = () => setError('No se pudieron cargar los retiros puntuales. Revisá la conexión y recargá la página.')
    // La sucursal ve solo las pendientes que cargó ella; admin y coordinador ven todas
    const consultaPendientes = esSucursal
      ? query(collection(db, 'ordenesRetiro'), where('hecho', '==', false), where('creadoPor', '==', usuario.uid))
      : query(collection(db, 'ordenesRetiro'), where('hecho', '==', false))
    const cortar = [
      onSnapshot(doc(db, 'valoresCotizador', 'actuales'), s => setConfig(s.exists() ? s.data() : null), fallo),
      onSnapshot(consultaPendientes,
        s => setPendientes(s.docs.map(d => ({ id: d.id, ...d.data() }))), fallo)
    ]
    return () => cortar.forEach(f => f())
  }, [esSucursal, usuario?.uid])

  useEffect(() => {
    if (!usuario?.uid) return
    const fallo = () => setError('No se pudo cargar el historial. Revisá la conexión y recargá la página.')
    // El admin ve el historial de todos (de a 200, con "Mostrar más viejos").
    // El resto ve solo lo que cargó cada uno (son pocas, se traen todas).
    const consulta = coleccion => esAdmin
      ? query(collection(db, coleccion), orderBy('creadoAt', 'desc'), limit(cantidad))
      : query(collection(db, coleccion), where('creadoPor', '==', usuario.uid))
    const cortar = [
      onSnapshot(consulta('ordenesRetiro'),
        s => setOrdenes(s.docs.map(d => ({ id: d.id, ...d.data() })).sort(porFechaDeCarga)), fallo),
      onSnapshot(consulta('cotizaciones'),
        s => setCotizaciones(s.docs.map(d => ({ id: d.id, ...d.data() })).sort(porFechaDeCarga)), fallo)
    ]
    return () => cortar.forEach(f => f())
  }, [cantidad, esAdmin, usuario?.uid])

  useEffect(() => () => clearTimeout(timerAviso.current), [])

  function mostrarAviso(texto, deshacer = null) {
    clearTimeout(timerAviso.current)
    setAviso({ texto, deshacer })
    timerAviso.current = setTimeout(() => setAviso(null), 8000)
  }

  // Antes de cambiar lo que hay en un formulario, si tiene cambios sin guardar se pregunta
  function sePuedeReemplazar(cambios, que) {
    if (!cambios.current) return true
    return window.confirm(`Hay ${que} con cambios sin guardar. ¿Querés descartarlos?`)
  }

  function abrirEnDocumento(contenido) {
    if (!sePuedeReemplazar(cambiosOrden, 'una orden')) return
    cambiosOrden.current = false
    setFormOrden(f => ({ clave: f.clave + 1, ...contenido }))
    setPestania('documento')
    window.scrollTo({ top: 0 })
  }

  function abrirEnCotizar(contenido) {
    if (!sePuedeReemplazar(cambiosCot, 'una cotización')) return
    cambiosCot.current = false
    setFormCot(f => ({ clave: f.clave + 1, ...contenido }))
    setPestania('cotizar')
    window.scrollTo({ top: 0 })
  }

  async function marcarHecha(o) {
    try {
      await updateDoc(doc(db, 'ordenesRetiro', o.id), { hecho: true, hechoAt: Date.now(), hechoPorNombre: usuario?.nombre || '' })
      mostrarAviso(`✓ Marcaste como hecha la orden de ${nombreOrden(o)}.`, () => volverAPendiente(o, true))
    } catch {
      mostrarAviso('No se pudo marcar como hecha. Revisá la conexión y probá de nuevo.')
    }
  }

  async function volverAPendiente(o, desdeDeshacer = false) {
    try {
      await updateDoc(doc(db, 'ordenesRetiro', o.id), { hecho: false, hechoAt: deleteField(), hechoPorNombre: deleteField() })
      if (desdeDeshacer) setAviso(null)
      else mostrarAviso(`La orden de ${nombreOrden(o)} volvió a Pendientes.`)
    } catch {
      mostrarAviso('No se pudo cambiar. Revisá la conexión y probá de nuevo.')
    }
  }

  // Saca la orden de la planilla del chofer: vacía su fila en "Clientes puntuales" y le quita
  // la marca "Asignada a…" (así se puede volver a traer). Se hace todo junto, o no se hace nada.
  // Si el retiro ya tiene bultos, pallets o el ✓ de la oficina, no se borra: hay que verlo en la planilla.
  async function quitarAsignacion(o) {
    const a = o.asignada || {}
    const quien = a.choferNombre || 'el chofer'
    if (!window.confirm(`¿Sacar la orden de ${nombreOrden(o)} de la planilla de ${quien}?\n\nSe borra esa fila de su planilla y la orden queda sin asignar.`)) return
    try {
      await runTransaction(db, async tx => {
        const refOrden = doc(db, 'ordenesRetiro', o.id)
        const refPlanilla = a.fecha && a.choferId && a.turno
          ? doc(db, 'planillas', a.fecha, 'choferes', `${a.choferId}_${a.turno}`)
          : null
        const snap = refPlanilla ? await tx.get(refPlanilla) : null
        if (snap?.exists()) {
          const puntuales = snap.data().clientesPuntuales || []
          const i = puntuales.findIndex(l => l?.ordenRetiroId === o.id)
          if (i >= 0) {
            const fila = puntuales[i]
            if (fila.controlOk || String(fila.bultos || '').trim() || String(fila.palletDesarmar || '').trim()) {
              throw new Error('conDatos')
            }
            const nuevas = [...puntuales]
            nuevas[i] = { ...PUNTUAL_VACIO }
            tx.update(refPlanilla, { clientesPuntuales: nuevas })
          }
        }
        tx.update(refOrden, { asignada: deleteField() })
      })
      mostrarAviso(`Listo: se sacó de la planilla de ${quien}.`)
    } catch (e) {
      mostrarAviso(e?.message === 'conDatos'
        ? `No se sacó: en la planilla de ${quien} ese retiro ya tiene bultos, pallets o el ✓. Revisalo en la planilla.`
        : 'No se pudo sacar. Revisá la conexión y probá de nuevo.')
    }
  }

  async function borrarOrden(o) {
    if (!window.confirm(`¿Borrar la orden de ${nombreOrden(o)}? Después no se puede recuperar.`)) return
    try {
      await deleteDoc(doc(db, 'ordenesRetiro', o.id))
      if (formOrden.orden?.id === o.id) {
        cambiosOrden.current = false
        setFormOrden(f => ({ clave: f.clave + 1 }))
      }
    } catch {
      mostrarAviso('No se pudo borrar. Revisá la conexión y probá de nuevo.')
    }
  }

  async function borrarCotizacion(c) {
    if (!window.confirm(`¿Borrar la cotización de ${c.cliente || 'este cliente'}? Después no se puede recuperar.`)) return
    try {
      await deleteDoc(doc(db, 'cotizaciones', c.id))
      if (formCot.cotizacion?.id === c.id) {
        cambiosCot.current = false
        setFormCot(f => ({ clave: f.clave + 1 }))
      }
    } catch {
      mostrarAviso('No se pudo borrar. Revisá la conexión y probá de nuevo.')
    }
  }

  const cantidadPendientes = pendientes?.length || 0
  const pestanias = [
    ['pendientes', `📋 Pendientes${cantidadPendientes ? ` (${cantidadPendientes})` : ''}`],
    ['documento', '📄 Documento'],
    ['cotizar', '🧮 Cotizar'],
    ['historial', '🕘 Historial'],
    ...(esAdmin ? [['config', '⚙️ Configurar']] : [])
  ]

  return (
    <div style={{ padding: '16px', maxWidth: '760px', margin: '0 auto', paddingBottom: '90px' }}>
      <h2 style={{ fontSize: '24px', margin: '4px 0 2px', color: '#1a1a2e' }}>📄 Retiros puntuales</h2>
      <div style={{ fontSize: '14px', color: '#666', marginBottom: '14px' }}>Órdenes de retiro y cotizaciones</div>

      {error && <div style={{ ...CAJA, background: '#fff5f5', color: '#c53030', border: '1px solid #feb2b2' }}>{error}</div>}

      <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginBottom: '16px', background: '#e2e8f0', borderRadius: '12px', padding: '4px' }}>
        {pestanias.map(([clave, texto]) => (
          <button key={clave} type="button" onClick={() => setPestania(clave)}
            style={{ ...BTN, flex: '1 1 auto', padding: '11px 10px', fontSize: '14px', background: pestania === clave ? 'white' : 'transparent', color: pestania === clave ? '#1a1a2e' : '#555', boxShadow: pestania === clave ? '0 1px 3px rgba(0,0,0,0.15)' : 'none' }}>
            {texto}
          </button>
        ))}
      </div>

      {/* ── PENDIENTES ── */}
      {pestania === 'pendientes' && (
        <Pendientes
          pendientes={pendientes}
          esSucursal={esSucursal}
          onNueva={() => abrirEnDocumento({})}
          onHecha={marcarHecha}
          onAbrir={o => abrirEnDocumento({ orden: o })}
          onQuitarAsignacion={quitarAsignacion}
        />
      )}

      {/* ── DOCUMENTO y COTIZAR: quedan armados aunque se cambie de pestaña, para no perder lo escrito ── */}
      <div style={{ display: pestania === 'documento' ? 'block' : 'none' }}>
        <OrdenRetiroForm
          key={formOrden.clave}
          usuario={usuario}
          orden={formOrden.orden}
          cotizacion={formOrden.cotizacion}
          bloqueada={esSucursal ? motivoBloqueo(formOrden.orden) : ''}
          onCambios={v => { cambiosOrden.current = v }}
          onNueva={() => abrirEnDocumento({})}
        />
      </div>
      <div style={{ display: pestania === 'cotizar' ? 'block' : 'none' }}>
        <CotizadorRetiro
          key={formCot.clave}
          usuario={usuario}
          config={config}
          esAdmin={esAdmin}
          cotizacion={formCot.cotizacion}
          onCambios={v => { cambiosCot.current = v }}
          onArmarOrden={cot => abrirEnDocumento({ cotizacion: cot })}
          onIrAConfig={() => setPestania('config')}
          onNueva={() => abrirEnCotizar({})}
        />
      </div>

      {/* ── HISTORIAL ── */}
      {pestania === 'historial' && (
        <div>
          <div style={{ display: 'flex', gap: '8px', marginBottom: '12px' }}>
            {[['documentos', '📄 Documentos'], ['cotizaciones', '🧮 Cotizaciones']].map(([clave, texto]) => (
              <button key={clave} type="button" onClick={() => { setSubHistorial(clave); setBuscar('') }}
                style={{ ...BTN_CHICO, flex: 1, padding: '11px', background: subHistorial === clave ? '#1a1a2e' : 'white', color: subHistorial === clave ? 'white' : '#444', border: '1px solid #cbd5e0' }}>
                {texto}
              </button>
            ))}
          </div>
          <input value={buscar} onChange={e => setBuscar(e.target.value)} style={{ ...IS, marginBottom: '12px' }}
            placeholder={subHistorial === 'documentos' ? '🔍 Buscar por destinatario, localidad o empresa…' : '🔍 Buscar por cliente o localidad…'} />
          {subHistorial === 'documentos'
            ? <HistorialOrdenes ordenes={ordenes} buscar={buscar} esSucursal={esSucursal} onAbrir={o => abrirEnDocumento({ orden: o })} onHecha={marcarHecha} onPendiente={o => volverAPendiente(o)} onBorrar={borrarOrden} />
            : <HistorialCotizaciones cotizaciones={cotizaciones} ordenes={ordenes} buscar={buscar} onOrden={c => abrirEnDocumento({ cotizacion: c })} onEditar={c => abrirEnCotizar({ cotizacion: c })} onBorrar={borrarCotizacion} />}
          {esAdmin && ((subHistorial === 'documentos' ? ordenes : cotizaciones)?.length || 0) >= cantidad && (
            <button type="button" onClick={() => setCantidad(c => c + CANTIDAD_HISTORIAL)}
              style={{ ...BTN, width: '100%', background: '#e2e8f0', color: '#333' }}>
              Mostrar más viejos
            </button>
          )}
        </div>
      )}

      {/* ── CONFIGURAR (solo el admin) ── */}
      {pestania === 'config' && esAdmin && config !== undefined && (
        <ConfigCotizador key={config?.actualizadoAt || 'nueva'} config={config} usuario={usuario} onGuardado={() => mostrarAviso('✓ Valores guardados. Desde ahora se cotiza con estos.')} />
      )}

      {aviso && (
        <div style={{ position: 'fixed', left: '50%', bottom: '18px', transform: 'translateX(-50%)', width: 'min(560px, calc(100% - 24px))', background: '#1a1a2e', color: 'white', borderRadius: '12px', padding: '14px 16px', boxShadow: '0 6px 20px rgba(0,0,0,0.25)', display: 'flex', gap: '12px', alignItems: 'center', zIndex: 200, fontSize: '15px', boxSizing: 'border-box' }}>
          <span style={{ flex: 1 }}>{aviso.texto}</span>
          {aviso.deshacer && (
            <button type="button" onClick={aviso.deshacer} style={{ ...BTN_CHICO, background: 'white', color: '#1a1a2e' }}>Deshacer</button>
          )}
          <button type="button" onClick={() => setAviso(null)} style={{ background: 'none', border: 'none', color: 'white', fontSize: '20px', cursor: 'pointer', padding: '0 4px' }}>×</button>
        </div>
      )}
    </div>
  )
}

// ── Lista de órdenes que falta hacer ──
// La sucursal no puede cambiar una orden que ya se hizo o que ya está en la planilla de un chofer.
// Devuelve el motivo para mostrarle ('' si la puede cambiar).
function motivoBloqueo(o) {
  if (!o) return ''
  if (o.hecho) return 'Esta orden ya se hizo, así que no se puede cambiar. Podés descargarla o imprimirla.'
  if (o.asignada) return 'Esta orden ya está en la planilla de un chofer, así que no se puede cambiar. Si hay que corregir algo, avisale a la oficina.'
  return ''
}

function Pendientes({ pendientes, esSucursal, onNueva, onHecha, onAbrir, onQuitarAsignacion }) {
  if (pendientes === null) return <div style={{ padding: '30px', textAlign: 'center', color: '#888' }}>Cargando…</div>
  const lista = ordenarPendientes(pendientes)
  return (
    <div>
      <button type="button" onClick={onNueva} style={{ ...BTN, width: '100%', background: '#1a1a2e', color: 'white', marginBottom: '14px' }}>
        + Nueva orden de retiro
      </button>
      {lista.length === 0 ? (
        <div style={{ ...CAJA, textAlign: 'center', color: '#666', padding: '30px 16px' }}>
          No hay órdenes pendientes. 🎉
        </div>
      ) : lista.map(o => <TarjetaPendiente key={o.id} o={o} esSucursal={esSucursal} onHecha={onHecha} onAbrir={onAbrir} onQuitarAsignacion={onQuitarAsignacion} />)}
    </div>
  )
}

function TarjetaPendiente({ o, esSucursal, onHecha, onAbrir, onQuitarAsignacion }) {
  const cuando = etiquetaCuando(o)
  const mapa = linkMapa(o)
  const [marcando, setMarcando] = useState(false)
  async function hecha() {
    setMarcando(true)
    await onHecha(o)
    setMarcando(false)
  }

  // ── Imprimir: arma la hoja escondida, le saca el PDF y lo abre en otra pestaña para imprimir ──
  const [qrImprimir, setQrImprimir] = useState(null)   // mientras tiene algo, la hoja escondida está armada
  const [imprimiendo, setImprimiendo] = useState(false)
  const [avisoImprimir, setAvisoImprimir] = useState(null)   // { tipo: 'ok' | 'error', texto }
  const hojaRef = useRef(null)
  async function imprimir() {
    setAvisoImprimir(null)
    setImprimiendo(true)
    // La pestaña se abre ya, al tocar el botón; si se abre después, el navegador la bloquea
    const ventana = window.open('', '_blank')
    if (ventana) ventana.document.write('<p style="font-family:Arial;padding:30px;font-size:18px">Armando la orden de retiro…</p>')
    try {
      setQrImprimir(await qrDeTexto(urlUbicacion(o)))
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 50))))
      const pdf = await armarPDF(hojaRef.current)
      if (!imprimirPDF(pdf, ventana, nombreArchivo(o.destNombre))) {
        setAvisoImprimir({ tipo: 'ok', texto: 'No se pudo abrir otra pestaña, así que el PDF se descargó. Abrilo e imprimilo desde ahí.' })
      }
    } catch {
      if (ventana) ventana.close()
      setAvisoImprimir({ tipo: 'error', texto: 'No se pudo armar el PDF. Actualizá la página (F5) y probá de nuevo.' })
    }
    setQrImprimir(null)
    setImprimiendo(false)
  }
  return (
    <div style={{ ...CAJA, borderLeft: `5px solid ${cuando.color}` }}>
      <div style={{ ...CHIP, color: cuando.color, background: cuando.fondo, fontSize: '13px' }}>{cuando.texto}</div>
      {o.asignada && (
        <div style={{ ...CHIP, color: '#553c9a', background: '#faf5ff', fontSize: '13px' }}>
          🚚 Asignada a {o.asignada.choferNombre || 'un chofer'} · {fechaDM(o.asignada.fecha)} {o.asignada.turno}
        </div>
      )}
      <div style={{ fontSize: '18px', fontWeight: '700', color: '#1a1a2e', marginTop: '4px' }}>
        {o.destNombre || 'Sin destinatario'}
        {o.destLocalidad && <span style={{ fontWeight: '400', color: '#666' }}> · {o.destLocalidad}</span>}
      </div>
      {(o.empresaRetiro || o.dirRetiro) && (
        <div style={{ fontSize: '14px', color: '#333', marginTop: '6px', lineHeight: 1.4 }}>
          📍 Retira en: {o.empresaRetiro && <b>{o.empresaRetiro}</b>}{o.empresaRetiro && o.dirRetiro ? ' — ' : ''}{o.dirRetiro}
        </div>
      )}
      {o.articulos?.length > 0 && (
        <div style={{ fontSize: '14px', color: '#333', marginTop: '4px', lineHeight: 1.4 }}>📦 {o.articulos.join(' · ')}</div>
      )}
      {o.presupuestoEnSistema ? (
        <div style={{ fontSize: '13px', color: '#555', marginTop: '4px' }}>
          💳 Presupuestado en sistema{o.presupuestoNombre ? ` · a nombre de ${o.presupuestoNombre}` : ''}
        </div>
      ) : (o.formaPago || o.spp) && (
        <div style={{ fontSize: '13px', color: '#555', marginTop: '4px' }}>
          💳 {[o.formaPago, o.spp && `SPP ${o.spp}`].filter(Boolean).join(' · ')}
        </div>
      )}
      <div style={{ fontSize: '12px', color: '#888', marginTop: '6px' }}>
        Cargada por {o.generadoPor || o.creadoPorNombre || '—'}{o.creadoAt ? ` el ${momentoTexto(o.creadoAt)}` : ''}
      </div>
      <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginTop: '12px' }}>
        {!esSucursal && (
          <button type="button" onClick={hecha} disabled={marcando}
            style={{ ...BTN, flex: '2 1 160px', background: '#38a169', color: 'white', opacity: marcando ? 0.6 : 1 }}>
            {marcando ? 'Marcando…' : '✓ Ya se hizo'}
          </button>
        )}
        <button type="button" onClick={() => onAbrir(o)} style={{ ...BTN, flex: '1 1 110px', background: '#e2e8f0', color: '#333' }}>
          ✏️ Abrir
        </button>
        <button type="button" onClick={imprimir} disabled={imprimiendo}
          style={{ ...BTN, flex: '1 1 110px', background: '#f7fafc', color: '#333', border: '1px solid #cbd5e0', opacity: imprimiendo ? 0.6 : 1 }}>
          {imprimiendo ? 'Armando…' : '🖨️ Imprimir'}
        </button>
        {mapa && (
          <a href={mapa} target="_blank" rel="noopener noreferrer"
            style={{ ...BTN, flex: '1 1 110px', background: '#ebf8ff', color: '#2b6cb0', textDecoration: 'none', textAlign: 'center', boxSizing: 'border-box' }}>
            🗺️ Mapa
          </a>
        )}
        {o.asignada && !esSucursal && (
          <button type="button" onClick={() => onQuitarAsignacion(o)} style={{ ...BTN, flex: '1 1 110px', background: '#faf5ff', color: '#553c9a', border: '1px solid #d6bcfa' }}>
            ↩️ Sacar de la planilla
          </button>
        )}
      </div>
      {avisoImprimir && (
        <div style={{ fontSize: '14px', marginTop: '10px', color: avisoImprimir.tipo === 'error' ? '#c53030' : '#2f855a' }}>
          {avisoImprimir.texto}
        </div>
      )}
      {qrImprimir && (
        // La hoja para el PDF, fuera de la pantalla (no se ve, pero se puede "fotografiar")
        <div style={{ position: 'fixed', left: '-10000px', top: 0, width: '595px' }} aria-hidden="true">
          <OrdenRetiroHoja ref={hojaRef} orden={o} qr={qrImprimir} />
        </div>
      )}
    </div>
  )
}

// ── Historial: órdenes (documentos) ──
function HistorialOrdenes({ ordenes, buscar, esSucursal, onAbrir, onHecha, onPendiente, onBorrar }) {
  if (ordenes === null) return <div style={{ padding: '30px', textAlign: 'center', color: '#888' }}>Cargando…</div>
  const q = normalizar(buscar.trim())
  const lista = q ? ordenes.filter(o => normalizar(`${o.destNombre} ${o.destLocalidad} ${o.empresaRetiro}`).includes(q)) : ordenes
  if (!lista.length) {
    return <div style={{ ...CAJA, textAlign: 'center', color: '#666' }}>{q ? 'No hay órdenes que coincidan.' : 'Todavía no hay órdenes guardadas.'}</div>
  }
  return lista.map(o => (
    <div key={o.id} style={CAJA}>
      <div>
        {o.hecho
          ? <span style={{ ...CHIP, color: '#22543d', background: '#c6f6d5' }}>✓ Hecha{o.hechoAt ? ` · ${momentoTexto(o.hechoAt)}` : ''}{o.hechoPorNombre ? ` por ${o.hechoPorNombre}` : ''}</span>
          : <span style={{ ...CHIP, color: '#744210', background: '#fefcbf' }}>🕐 Pendiente</span>}
        <span style={{ ...CHIP, color: '#2b6cb0', background: '#ebf8ff' }}>{textoFechaOrden(o) || '-'}</span>
        {o.presupuestoEnSistema
          ? <span style={{ ...CHIP, color: '#2b6cb0', background: '#ebf8ff' }}>Presupuestado en sistema{o.presupuestoNombre ? ` · a nombre de ${o.presupuestoNombre}` : ''}</span>
          : o.spp && <span style={{ ...CHIP, color: '#2b6cb0', background: '#ebf8ff' }}>SPP: {o.spp}</span>}
      </div>
      <div style={{ fontSize: '17px', fontWeight: '700', color: '#1a1a2e', marginTop: '4px' }}>
        {o.destNombre || 'Sin nombre'}
        {o.destLocalidad && <span style={{ fontWeight: '400', color: '#666' }}> · {o.destLocalidad}</span>}
      </div>
      {(o.empresaRetiro || o.dirRetiro) && (
        <div style={{ fontSize: '13px', color: '#555', marginTop: '4px', lineHeight: 1.4 }}>
          <b>Retiro:</b> {[o.empresaRetiro, o.dirRetiro].filter(Boolean).join(' — ')}
        </div>
      )}
      <div style={{ fontSize: '12px', color: '#888', marginTop: '4px' }}>
        Cargada por {o.generadoPor || o.creadoPorNombre || '—'}{o.creadoAt ? ` el ${momentoTexto(o.creadoAt)}` : ''}
      </div>
      <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginTop: '10px' }}>
        <button type="button" onClick={() => onAbrir(o)} style={{ ...BTN_CHICO, background: '#e2e8f0', color: '#333' }}>✏️ Abrir</button>
        {!esSucursal && (o.hecho
          ? <button type="button" onClick={() => onPendiente(o)} style={{ ...BTN_CHICO, background: '#fefcbf', color: '#744210' }}>↩️ Volver a pendiente</button>
          : <button type="button" onClick={() => onHecha(o)} style={{ ...BTN_CHICO, background: '#38a169', color: 'white' }}>✓ Ya se hizo</button>)}
        {(!esSucursal || !motivoBloqueo(o)) && (
          <button type="button" onClick={() => onBorrar(o)} style={{ ...BTN_CHICO, background: '#fff5f5', color: '#c53030', border: '1px solid #feb2b2' }}>🗑️ Borrar</button>
        )}
      </div>
    </div>
  ))
}

// ── Historial: cotizaciones ──
function HistorialCotizaciones({ cotizaciones, ordenes, buscar, onOrden, onEditar, onBorrar }) {
  if (cotizaciones === null) return <div style={{ padding: '30px', textAlign: 'center', color: '#888' }}>Cargando…</div>
  const q = normalizar(buscar.trim())
  const lista = q ? cotizaciones.filter(c => normalizar(`${c.cliente} ${c.localidad}`).includes(q)) : cotizaciones
  const conOrden = new Set((ordenes || []).map(o => o.cotizacionId).filter(Boolean))
  if (!lista.length) {
    return <div style={{ ...CAJA, textAlign: 'center', color: '#666' }}>{q ? 'No hay cotizaciones que coincidan.' : 'Todavía no hay cotizaciones guardadas.'}</div>
  }
  const tag = { ...CHIP, color: '#2b6cb0', background: '#ebf8ff' }
  return lista.map(c => (
    <div key={c.id} style={CAJA}>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap' }}>
        <div style={{ minWidth: 0 }}>
          <div style={{ fontSize: '17px', fontWeight: '700', color: '#1a1a2e' }}>{c.cliente}</div>
          {c.localidad && <div style={{ fontSize: '13px', color: '#555' }}>📍 {c.localidad}</div>}
          <div style={{ fontSize: '12px', color: '#888' }}>{momentoTexto(c.creadoAt)}{c.creadoPorNombre ? ` · ${c.creadoPorNombre}` : ''}</div>
        </div>
        <div style={{ textAlign: 'right' }}>
          <div style={{ fontSize: '20px', fontWeight: '800', color: '#082850' }}>{fmtPeso(c.precio)}</div>
          <div style={{ fontSize: '12px', fontWeight: '700', color: '#0C3870' }}>+ IVA</div>
          <div style={{ fontSize: '12px', color: '#888' }}>Costo: {fmtPeso(c.costoTotal)}</div>
        </div>
      </div>
      <div style={{ marginTop: '8px' }}>
        <span style={tag}>{PERSONAL[c.personal]?.corto || c.personal}</span>
        <span style={tag}>{fmtMin(c.minCarga)} de carga</span>
        <span style={tag}>{Number(c.kmTotal || 0).toFixed(1)} km total</span>
        <span style={{ ...CHIP, color: '#555', background: '#edf2f7' }}>{c.markup}% margen</span>
        {c.editadoAt && <span style={{ ...CHIP, color: '#555', background: '#edf2f7' }}>✏️ Editada</span>}
        {conOrden.has(c.id) && <span style={{ ...CHIP, color: '#22543d', background: '#c6f6d5' }}>📄 Tiene orden</span>}
      </div>
      {c.aclaraciones && <div style={{ fontSize: '13px', color: '#555', marginTop: '4px', lineHeight: 1.5 }}>{c.aclaraciones}</div>}
      <div style={{ fontSize: '12px', color: '#666', marginTop: '6px' }}>
        ⛽ Comb. {fmtPeso(c.costoCombustible)} · ⏱️ M. obra {fmtPeso(c.costoManoObra)}
      </div>
      <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginTop: '10px' }}>
        <button type="button" onClick={() => onOrden(c)} style={{ ...BTN_CHICO, background: '#1a1a2e', color: 'white' }}>📄 Documento</button>
        <button type="button" onClick={() => onEditar(c)} style={{ ...BTN_CHICO, background: '#e2e8f0', color: '#333' }}>✏️ Editar</button>
        <button type="button" onClick={() => onBorrar(c)} style={{ ...BTN_CHICO, background: '#fff5f5', color: '#c53030', border: '1px solid #feb2b2' }}>🗑️ Borrar</button>
      </div>
    </div>
  ))
}

// ── Configurar: los valores del cotizador (solo el admin) ──
const CAMPOS_CONFIG = [
  ['gasoil', 'Precio del gasoil ($ por litro)', 'Se usa en todos los cálculos de combustible.'],
  ['horaChofer', 'Hora del chofer ($)', 'Lo que cuesta cada hora de trabajo del chofer.'],
  ['horaPeon', 'Hora de cada peón ($)', 'Lo que cuesta cada hora de trabajo de un peón.'],
  ['kmPorLitro', 'Km por litro', 'Cuántos km hace la camioneta con un litro.']
]

function ConfigCotizador({ config, usuario, onGuardado }) {
  const inicial = valoresDe(config)
  const [form, setForm] = useState(() => Object.fromEntries(CAMPOS_CONFIG.map(([k]) => [k, String(inicial[k])])))
  const [guardando, setGuardando] = useState(false)
  const [error, setError] = useState('')

  async function guardar() {
    const valores = {}
    for (const [clave, texto] of CAMPOS_CONFIG) {
      const n = parseFloat(String(form[clave]).replace(',', '.'))
      if (!(n > 0)) { setError(`Revisá «${texto}»: tiene que ser un número mayor que cero.`); return }
      valores[clave] = n
    }
    setError('')
    setGuardando(true)
    try {
      await setDoc(doc(db, 'valoresCotizador', 'actuales'), { ...valores, actualizadoAt: Date.now(), actualizadoPorNombre: usuario?.nombre || '' })
      onGuardado?.()
    } catch {
      setError('No se pudieron guardar los valores. Revisá la conexión y probá de nuevo.')
    }
    setGuardando(false)
  }

  return (
    <div>
      {!config && (
        <div style={{ ...CAJA, background: '#fffaf0', border: '2px solid #f6ad55', fontSize: '15px', color: '#744210' }}>
          Todavía no se guardaron los valores. Los de abajo son los que tenía el sistema anterior:
          revisalos (el precio del gasoil copialo de la pestaña Configurar del sistema viejo) y tocá Guardar.
        </div>
      )}
      <div style={CAJA}>
        {CAMPOS_CONFIG.map(([clave, texto, ayuda]) => (
          <div key={clave} style={{ marginBottom: '14px' }}>
            <label style={LABEL}>{texto}</label>
            <input type="number" inputMode="decimal" min="0" step="0.01" value={form[clave]}
              onChange={e => { setForm(f => ({ ...f, [clave]: e.target.value })); setError('') }} style={IS} />
            <div style={{ fontSize: '12px', color: '#888', marginTop: '4px' }}>{ayuda}</div>
          </div>
        ))}
        {error && <div style={{ color: '#c53030', fontSize: '14px', marginBottom: '10px' }}>{error}</div>}
        <button type="button" onClick={guardar} disabled={guardando}
          style={{ ...BTN, width: '100%', background: '#1a1a2e', color: 'white', opacity: guardando ? 0.6 : 1 }}>
          {guardando ? 'Guardando…' : '💾 Guardar'}
        </button>
        {config?.actualizadoAt && (
          <div style={{ fontSize: '12px', color: '#888', marginTop: '10px', textAlign: 'center' }}>
            Última actualización: {momentoTexto(config.actualizadoAt)}{config.actualizadoPorNombre ? ` por ${config.actualizadoPorNombre}` : ''}
          </div>
        )}
      </div>
    </div>
  )
}
