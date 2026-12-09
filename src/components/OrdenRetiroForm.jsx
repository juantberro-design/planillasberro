import { useState, useRef, useEffect } from 'react'
import { collection, addDoc, updateDoc, doc, runTransaction } from 'firebase/firestore'
import { db } from '../firebase'
import OrdenRetiroHoja from './OrdenRetiroHoja.jsx'
import { esLinkMaps, urlUbicacion, fmtPeso } from '../utils/cotizador'
import { qrDeTexto, armarPDF, nombreArchivo, puedeCompartirArchivos } from '../utils/pdfOrden'
import { hoyLocal } from '../utils/fechas'

// "Documento": el formulario de la orden de retiro. Se completa y se guarda (queda en Pendientes),
// y se saca el PDF para imprimir o mandar por WhatsApp.
//
// Colección "ordenesRetiro":
//   fechaModo: 'fecha' | 'coordinar' | 'pronto', fecha: AAAA-MM-DD (solo con 'fecha')
//   formaPago, spp, articulos: [texto], empresaRetiro, dirRetiro, mapsLink,
//   presupuestoEnSistema: true si se tocó «Presupuestado en sistema». Ahí no se muestran la forma
//     de pago ni el SPP (quedan guardados por si se apaga): el documento dice "Hay un presupuesto en sistema"
//     y la planilla del chofer, en SPP, "Presupuestado en sistema".
//   presupuestoNombre: a nombre de quién está ese presupuesto (obligatorio si está prendido)
//   destNombre, destLocalidad, destDir, destObs,
//   cotizacionId: la cotización de la que salió ('' si no salió de una), generadoPor: nombre de quien la hizo,
//   hecho: true cuando alguien marca "Ya se hizo" (más hechoAt y hechoPorNombre),
//   creadoAt, creadoPor, creadoPorNombre, editadoAt, editadoPorNombre

const IS = { width: '100%', padding: '11px 12px', border: '1px solid #ccc', borderRadius: '8px', fontSize: '15px', boxSizing: 'border-box', background: 'white', fontFamily: 'inherit', color: '#1a1a2e' }
const LABEL = { display: 'block', fontSize: '13px', fontWeight: '600', color: '#555', marginBottom: '5px' }
const CAJA = { background: 'white', borderRadius: '12px', padding: '16px', marginBottom: '14px', boxShadow: '0 1px 4px rgba(0,0,0,0.08)' }
const TITULO = { fontSize: '13px', fontWeight: '700', color: '#1a1a2e', textTransform: 'uppercase', letterSpacing: '0.04em', marginBottom: '12px' }
const BTN = { padding: '12px 16px', borderRadius: '10px', border: 'none', fontSize: '15px', fontWeight: '600', cursor: 'pointer' }
const FILA = { display: 'flex', gap: '12px', flexWrap: 'wrap', marginBottom: '12px' }
const COL = { flex: '1 1 220px', minWidth: 0 }

const CAMPOS_VACIOS = {
  fechaModo: 'fecha', fecha: '', formaPago: '', spp: '', presupuestoEnSistema: false, presupuestoNombre: '', articulos: [''],
  empresaRetiro: '', dirRetiro: '', mapsLink: '',
  destNombre: '', destLocalidad: '', destDir: '', destObs: ''
}

// Campos con los que arranca el formulario: los de una orden guardada (para editarla),
// los de una cotización (para armar su orden) o vacíos
function camposIniciales(orden, cotizacion) {
  if (orden) {
    const campos = { ...CAMPOS_VACIOS }
    for (const clave of Object.keys(CAMPOS_VACIOS)) if (orden[clave] != null) campos[clave] = orden[clave]
    campos.articulos = orden.articulos?.length ? [...orden.articulos] : ['']
    return campos
  }
  const campos = { ...CAMPOS_VACIOS, fecha: hoyLocal(), articulos: [''] }
  if (cotizacion) {
    campos.destNombre = cotizacion.cliente || ''
    campos.destLocalidad = cotizacion.localidad || ''
    if (cotizacion.referencia) campos.destObs = 'Tel/ref: ' + cotizacion.referencia
    if (cotizacion.aclaraciones) campos.articulos = [cotizacion.aclaraciones]
    campos.spp = fmtPeso(cotizacion.precio) + ' + IVA'
  }
  return campos
}

const esperarDibujo = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 50))))

// Cómo está «Presupuestado en sistema» en una orden (prendido o no, y a nombre de quién),
// para saber al guardar si cambió y hay que pasarlo a la planilla
const clavePresupuesto = o => (o?.presupuestoEnSistema ? 'si|' + (o.presupuestoNombre || '').trim() : 'no')

// Si la orden ya está en la planilla de un chofer, le pasa a su fila de "Clientes puntuales" la marca
// «Presupuestado en sistema», a nombre de quién está y el SPP de la orden, así la planilla muestra lo mismo
// que el documento. Lee la orden recién guardada, porque la pudieron haber asignado mientras estaba abierta.
async function pasarPresupuestoALaPlanilla(ordenId) {
  await runTransaction(db, async tx => {
    const snapOrden = await tx.get(doc(db, 'ordenesRetiro', ordenId))
    const o = snapOrden.exists() ? snapOrden.data() : null
    const a = o?.asignada
    if (!a?.fecha || !a?.choferId || !a?.turno) return   // no está en ninguna planilla
    const refPlanilla = doc(db, 'planillas', a.fecha, 'choferes', `${a.choferId}_${a.turno}`)
    const snapPlanilla = await tx.get(refPlanilla)
    if (!snapPlanilla.exists()) return
    const puntuales = snapPlanilla.data().clientesPuntuales || []
    const i = puntuales.findIndex(l => l?.ordenRetiroId === ordenId)
    if (i < 0) return
    const fila = puntuales[i]
    const presupuesto = !!o.presupuestoEnSistema
    const presupuestoNombre = o.presupuestoNombre || ''
    const spp = o.spp || ''
    if (!!fila.presupuestoEnSistema === presupuesto && (fila.presupuestoNombre || '') === presupuestoNombre
      && (fila.spp || '') === spp) return   // ya está igual
    const nuevas = [...puntuales]
    nuevas[i] = { ...fila, presupuestoEnSistema: presupuesto, presupuestoNombre, spp }
    tx.update(refPlanilla, { clientesPuntuales: nuevas })
  })
}

// orden: la orden a editar (o nada para una nueva). cotizacion: para precargar una orden nueva.
// onCambios(true/false): avisa si quedaron cambios sin guardar.
// bloqueada: si trae un texto, la orden no se puede cambiar (la sucursal, con una orden hecha o asignada):
// se muestra el texto, no se guarda nada y solo se puede sacar el PDF.
export default function OrdenRetiroForm({ usuario, orden, cotizacion, onCambios, onNueva, bloqueada = '' }) {
  const [campos, setCampos] = useState(() => camposIniciales(orden, cotizacion))
  const [ordenId, setOrdenId] = useState(orden?.id || null)
  const cotizacionId = orden ? (orden.cotizacionId || '') : (cotizacion?.id || '')
  const generadoPor = orden?.generadoPor || usuario?.nombre || ''
  const [ocupado, setOcupado] = useState('')      // '' | 'guardar' | 'pdf' | 'compartir'
  const [mensaje, setMensaje] = useState(null)    // { tipo: 'ok' | 'error', texto }
  const [vistaPrevia, setVistaPrevia] = useState(false)
  const [qr, setQr] = useState({ url: '', img: null })
  const hojaRef = useRef(null)
  // «Presupuestado en sistema» (y a nombre de quién) tal como quedó guardado: si al guardar cambió, se pasa a la planilla
  const presupuestoGuardado = useRef(clavePresupuesto(orden))
  const [avisoPlanilla, setAvisoPlanilla] = useState('')
  // Solo admin y coordinador tocan las planillas (la sucursal no puede cambiar una orden que ya está en una)
  const tocaPlanillas = usuario?.rol === 'admin' || usuario?.rol === 'coordinador'
  const ubicacion = urlUbicacion(campos)
  const compartir = puedeCompartirArchivos()

  // El QR de la vista previa se arma de nuevo si cambia la ubicación
  useEffect(() => {
    if (!vistaPrevia || qr.url === ubicacion) return
    let vigente = true
    qrDeTexto(ubicacion).then(img => { if (vigente) setQr({ url: ubicacion, img }) }).catch(() => {})
    return () => { vigente = false }
  }, [vistaPrevia, ubicacion, qr.url])

  function marcarCambios(valor) {
    onCambios?.(valor)
  }

  function cambiar(campo, valor) {
    if (bloqueada) return   // orden que no se puede cambiar: los campos quedan como están
    setCampos(c => ({ ...c, [campo]: valor }))
    setMensaje(null)
    marcarCambios(true)
  }

  function cambiarArticulo(i, valor) {
    if (bloqueada) return   // orden que no se puede cambiar: los campos quedan como están
    setCampos(c => ({ ...c, articulos: c.articulos.map((a, j) => (j === i ? valor : a)) }))
    setMensaje(null)
    marcarCambios(true)
  }

  function agregarArticulo() {
    if (bloqueada) return   // orden que no se puede cambiar: los campos quedan como están
    setCampos(c => ({ ...c, articulos: [...c.articulos, ''] }))
  }

  function quitarArticulo(i) {
    if (bloqueada) return   // orden que no se puede cambiar: los campos quedan como están
    setCampos(c => (c.articulos.length > 1 ? { ...c, articulos: c.articulos.filter((_, j) => j !== i) } : { ...c, articulos: [''] }))
    marcarCambios(true)
  }

  // "A coordinar" y "Pronto" se prenden y se apagan; apagados, vuelve a la fecha
  function elegirModoFecha(modo) {
    if (bloqueada) return   // orden que no se puede cambiar: los campos quedan como están
    setCampos(c => ({ ...c, fechaModo: c.fechaModo === modo ? 'fecha' : modo, fecha: c.fecha || hoyLocal() }))
    setMensaje(null)
    marcarCambios(true)
  }

  function problema() {
    if (!campos.destNombre.trim() && !campos.empresaRetiro.trim()) {
      return 'Completá al menos el nombre del destinatario o la empresa donde se retira.'
    }
    if (campos.fechaModo === 'fecha' && !campos.fecha) {
      return 'Poné la fecha del retiro, o tocá «A coordinar» o «Pronto».'
    }
    if (campos.presupuestoEnSistema && !campos.presupuestoNombre.trim()) {
      return 'Poné a nombre de quién está el presupuesto en sistema.'
    }
    return ''
  }

  // Guarda la orden (nueva o cambios). Devuelve true si salió bien.
  async function guardar() {
    if (bloqueada) return true   // no se puede cambiar: el PDF sale con lo que ya estaba guardado
    const datos = {
      ...campos,
      fecha: campos.fechaModo === 'fecha' ? campos.fecha : '',
      articulos: campos.articulos.map(a => a.trim()).filter(Boolean),
      mapsLink: campos.mapsLink.trim(),
      presupuestoNombre: campos.presupuestoNombre.trim(),
      cotizacionId,
      generadoPor
    }
    try {
      if (ordenId) {
        await updateDoc(doc(db, 'ordenesRetiro', ordenId), {
          ...datos, editadoAt: Date.now(), editadoPorNombre: usuario?.nombre || ''
        })
      } else {
        const ref = await addDoc(collection(db, 'ordenesRetiro'), {
          ...datos, hecho: false,
          creadoAt: Date.now(), creadoPor: usuario?.uid || '', creadoPorNombre: usuario?.nombre || ''
        })
        setOrdenId(ref.id)
      }
      marcarCambios(false)
    } catch {
      setMensaje({ tipo: 'error', texto: 'No se pudo guardar la orden. Revisá la conexión y probá de nuevo.' })
      return false
    }
    // Si se prendió o apagó «Presupuestado en sistema», o cambió a nombre de quién está, y la orden ya está
    // en la planilla de un chofer, se cambia también ahí. Una orden nueva todavía no está en ninguna planilla.
    const presupuesto = clavePresupuesto(datos)
    if (presupuesto === presupuestoGuardado.current) {
      setAvisoPlanilla('')
    } else {
      try {
        if (ordenId && tocaPlanillas) await pasarPresupuestoALaPlanilla(ordenId)
        presupuestoGuardado.current = presupuesto
        setAvisoPlanilla('')
      } catch {
        // La orden quedó guardada igual; al volver a guardar se intenta de nuevo
        setAvisoPlanilla('La orden se guardó, pero no se pudo cambiar en la planilla del chofer. Revisá la conexión y tocá Guardar de nuevo.')
      }
    }
    return true
  }

  async function botonGuardar() {
    const error = problema()
    if (error) { setMensaje({ tipo: 'error', texto: error }); return }
    const eraNueva = !ordenId
    setOcupado('guardar')
    const ok = await guardar()
    setOcupado('')
    if (ok) setMensaje({ tipo: 'ok', texto: eraNueva ? '✓ Orden guardada. Ya aparece en Pendientes.' : '✓ Cambios guardados.' })
  }

  // Abre la vista previa (con el QR listo) y devuelve la hoja para sacarle el PDF
  async function prepararHoja() {
    if (qr.url !== ubicacion) {
      const img = await qrDeTexto(ubicacion)
      setQr({ url: ubicacion, img })
    }
    setVistaPrevia(true)
    await esperarDibujo()
    return hojaRef.current
  }

  async function botonDescargar() {
    const error = problema()
    if (error) { setMensaje({ tipo: 'error', texto: error }); return }
    setOcupado('pdf')
    setMensaje(null)
    const ok = await guardar()
    if (ok) {
      try {
        const pdf = await armarPDF(await prepararHoja())
        pdf.save(nombreArchivo(campos.destNombre))
        setMensaje({ tipo: 'ok', texto: '✓ PDF descargado. La orden quedó guardada.' })
      } catch {
        setMensaje({ tipo: 'error', texto: 'La orden se guardó, pero no se pudo armar el PDF. Probá de nuevo.' })
      }
    }
    setOcupado('')
  }

  async function botonCompartir() {
    const error = problema()
    if (error) { setMensaje({ tipo: 'error', texto: error }); return }
    setOcupado('compartir')
    setMensaje(null)
    let archivo
    try {
      const pdf = await armarPDF(await prepararHoja())
      archivo = new File([pdf.output('blob')], nombreArchivo(campos.destNombre), { type: 'application/pdf' })
    } catch {
      setOcupado('')
      setMensaje({ tipo: 'error', texto: 'No se pudo armar el PDF. Probá de nuevo.' })
      return
    }
    if (!navigator.canShare({ files: [archivo] })) {
      setOcupado('')
      setMensaje({ tipo: 'error', texto: 'Este navegador no deja mandar archivos directamente. Descargá el PDF y adjuntalo a mano en WhatsApp.' })
      return
    }
    // Se guarda mientras se abre el menú de compartir (si se espera, el navegador puede no dejar compartir)
    const guardado = guardar()
    try {
      await navigator.share({ files: [archivo], title: 'Documento de retiro', text: 'Documento de retiro — ' + (campos.destNombre || '') })
    } catch (e) {
      if (e?.name !== 'AbortError') {
        setMensaje({ tipo: 'error', texto: 'No se pudo compartir el documento. Probá descargarlo y mandarlo a mano.' })
      }
    }
    const ok = await guardado
    setOcupado('')
    if (ok) setMensaje(m => m || { tipo: 'ok', texto: '✓ La orden quedó guardada.' })
  }

  function botonNueva() {
    onNueva?.()
  }

  const linkOk = esLinkMaps(campos.mapsLink)
  const estadoLink = !campos.mapsLink.trim()
    ? { color: '#888', texto: 'El QR del PDF va a apuntar a esta ubicación.' }
    : linkOk
      ? { color: '#2f855a', texto: '✓ Link de Google Maps detectado.' }
      : { color: '#c53030', texto: 'No parece un link de Google Maps. Revisá que esté bien copiado.' }

  const botonModo = activo => ({
    ...BTN, padding: '10px 14px', fontSize: '14px',
    background: activo ? '#1a1a2e' : '#e2e8f0', color: activo ? 'white' : '#444'
  })

  return (
    <div>
      {bloqueada && (
        <div style={{ ...CAJA, background: '#fff5f5', border: '1px solid #feb2b2', fontSize: '15px', color: '#c53030' }}>
          🔒 {bloqueada}
        </div>
      )}
      {orden && !bloqueada && (
        <div style={{ ...CAJA, background: '#fffaf0', border: '1px solid #fbd38d', fontSize: '14px', color: '#744210' }}>
          ✏️ Estás editando la orden de <b>{orden.destNombre || orden.empresaRetiro || 'este retiro'}</b>. Al guardar, se actualiza.
          {orden.hecho && ' Ya está marcada como hecha.'}
        </div>
      )}
      {!orden && cotizacion && (
        <div style={{ ...CAJA, background: '#ebf8ff', border: '1px solid #90cdf4', fontSize: '14px', color: '#2a4365' }}>
          Datos de <b>{cotizacion.cliente}</b> precargados desde la cotización. Completá el resto y guardá.
        </div>
      )}

      <div style={CAJA}>
        <div style={TITULO}>Identificación</div>
        <label style={LABEL}>Fecha del retiro</label>
        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
          {campos.fechaModo === 'fecha' && (
            <input type="date" value={campos.fecha} onChange={e => cambiar('fecha', e.target.value)}
              style={{ ...IS, width: 'auto', flex: '1 1 170px' }} />
          )}
          <button type="button" onClick={() => elegirModoFecha('coordinar')} style={botonModo(campos.fechaModo === 'coordinar')}>A coordinar</button>
          <button type="button" onClick={() => elegirModoFecha('pronto')} style={botonModo(campos.fechaModo === 'pronto')}>Pronto</button>
        </div>
        <div style={{ fontSize: '13px', color: '#666', marginTop: '10px' }}>Generado por: <b>{generadoPor}</b></div>
      </div>

      <div style={CAJA}>
        {/* «Presupuestado en sistema» se prende y se apaga (como «A coordinar»). Prendido, en vez de
            la forma de pago y el SPP dice "Hay un presupuesto en sistema" y hay que poner a nombre de quién está
            (lo escrito queda guardado por si se apaga) */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px', flexWrap: 'wrap', marginBottom: '12px' }}>
          <div style={{ ...TITULO, marginBottom: 0 }}>Pago</div>
          <button type="button" onClick={() => cambiar('presupuestoEnSistema', !campos.presupuestoEnSistema)} style={botonModo(campos.presupuestoEnSistema)}>
            {campos.presupuestoEnSistema ? '✓ Presupuestado en sistema' : 'Presupuestado en sistema'}
          </button>
        </div>
        {campos.presupuestoEnSistema ? (
          <>
            <div style={{ padding: '14px 16px', borderRadius: '8px', background: '#ebf8ff', border: '1px solid #90cdf4', color: '#2a4365', fontSize: '16px', fontWeight: '700', marginBottom: '12px' }}>
              Hay un presupuesto en sistema
            </div>
            <label style={LABEL}>¿A nombre de quién está el presupuesto?</label>
            <input value={campos.presupuestoNombre} onChange={e => cambiar('presupuestoNombre', e.target.value)} placeholder="ej. Centro Médico de Salto" style={IS} />
          </>
        ) : (
          <>
            <div style={{ marginBottom: '12px' }}>
              <label style={LABEL}>Forma de pago</label>
              <input value={campos.formaPago} onChange={e => cambiar('formaPago', e.target.value)} placeholder="ej. Contra entrega en Salto" style={IS} />
            </div>
            <label style={LABEL}>SPP — costo de retiro ya cotizado</label>
            <input value={campos.spp} onChange={e => cambiar('spp', e.target.value)} placeholder="ej. $48.000 + IVA" style={IS} />
          </>
        )}
      </div>

      <div style={CAJA}>
        <div style={TITULO}>Artículos a retirar</div>
        {campos.articulos.map((a, i) => (
          <div key={i} style={{ display: 'flex', gap: '8px', marginBottom: '8px' }}>
            <input value={a} onChange={e => cambiarArticulo(i, e.target.value)} placeholder="Descripción del artículo" style={IS} />
            <button type="button" onClick={() => quitarArticulo(i)} title="Quitar"
              style={{ ...BTN, padding: '8px 14px', background: '#f7fafc', color: '#999', border: '1px solid #e2e8f0', fontSize: '20px', lineHeight: 1 }}>×</button>
          </div>
        ))}
        <button type="button" onClick={agregarArticulo}
          style={{ ...BTN, width: '100%', background: 'white', color: '#2b6cb0', border: '1px dashed #90cdf4', fontSize: '14px' }}>
          + Agregar artículo
        </button>
      </div>

      <div style={CAJA}>
        <div style={TITULO}>Dirección de retiro (Montevideo)</div>
        <div style={{ marginBottom: '12px' }}>
          <label style={LABEL}>Empresa / nombre de quien se retira</label>
          <input value={campos.empresaRetiro} onChange={e => cambiar('empresaRetiro', e.target.value)} placeholder="ej. Maderas del Norte S.A." style={IS} />
        </div>
        <div style={{ marginBottom: '12px' }}>
          <label style={LABEL}>Descripción de la dirección</label>
          <textarea value={campos.dirRetiro} onChange={e => cambiar('dirRetiro', e.target.value)} rows={3}
            placeholder="ej. Ruta 101 y Camino Gallo. Ingreso por Camino Gallo a 50mt de la rotonda" style={{ ...IS, resize: 'vertical' }} />
        </div>
        <label style={LABEL}>Link de Google Maps</label>
        <input value={campos.mapsLink} onChange={e => cambiar('mapsLink', e.target.value)} placeholder="Pegá acá el link de Google Maps" style={IS} />
        <div style={{ fontSize: '12px', color: estadoLink.color, marginTop: '5px' }}>
          {estadoLink.texto}
          {linkOk && (
            <>{' '}<a href={campos.mapsLink.trim()} target="_blank" rel="noopener noreferrer" style={{ color: '#2b6cb0' }}>Probar el link</a></>
          )}
        </div>
      </div>

      <div style={CAJA}>
        <div style={TITULO}>Datos de entrega en destino</div>
        <div style={FILA}>
          <div style={COL}>
            <label style={LABEL}>Nombre del destinatario</label>
            <input value={campos.destNombre} onChange={e => cambiar('destNombre', e.target.value)} placeholder="ej. José Cincunegui" style={IS} />
          </div>
          <div style={COL}>
            <label style={LABEL}>Localidad</label>
            <input value={campos.destLocalidad} onChange={e => cambiar('destLocalidad', e.target.value)} placeholder="ej. Salto" style={IS} />
          </div>
        </div>
        <div style={{ marginBottom: '12px' }}>
          <label style={LABEL}>Dirección de entrega</label>
          <input value={campos.destDir} onChange={e => cambiar('destDir', e.target.value)} placeholder="ej. Córdoba 711" style={IS} />
        </div>
        <label style={LABEL}>Observaciones (opcional)</label>
        <input value={campos.destObs} onChange={e => cambiar('destObs', e.target.value)} placeholder="ej. Llamar antes de llegar" style={IS} />
      </div>

      {mensaje && (
        <div style={{ ...CAJA, fontSize: '15px', background: mensaje.tipo === 'ok' ? '#f0fff4' : '#fff5f5', color: mensaje.tipo === 'ok' ? '#22543d' : '#c53030', border: `1px solid ${mensaje.tipo === 'ok' ? '#9ae6b4' : '#feb2b2'}` }}>
          {mensaje.texto}
        </div>
      )}
      {avisoPlanilla && (
        <div style={{ ...CAJA, fontSize: '15px', background: '#fffaf0', color: '#744210', border: '1px solid #fbd38d' }}>
          ⚠️ {avisoPlanilla}
        </div>
      )}

      <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', marginBottom: '14px' }}>
        {!bloqueada && (
          <button type="button" onClick={botonGuardar} disabled={!!ocupado}
            style={{ ...BTN, flex: '1 1 150px', background: '#1a1a2e', color: 'white', opacity: ocupado ? 0.6 : 1 }}>
            {ocupado === 'guardar' ? 'Guardando...' : '💾 Guardar'}
          </button>
        )}
        <button type="button" onClick={botonDescargar} disabled={!!ocupado}
          style={{ ...BTN, flex: '1 1 150px', background: '#124B99', color: 'white', opacity: ocupado ? 0.6 : 1 }}>
          {ocupado === 'pdf' ? 'Armando el PDF...' : '⬇️ Descargar PDF'}
        </button>
        {compartir && (
          <button type="button" onClick={botonCompartir} disabled={!!ocupado}
            style={{ ...BTN, flex: '1 1 150px', background: '#25D366', color: 'white', opacity: ocupado ? 0.6 : 1 }}>
            {ocupado === 'compartir' ? 'Armando el PDF...' : '📤 Enviar / WhatsApp'}
          </button>
        )}
      </div>
      <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', marginBottom: '14px' }}>
        <button type="button" onClick={() => setVistaPrevia(v => !v)} disabled={!!ocupado}
          style={{ ...BTN, flex: '1 1 150px', background: '#e2e8f0', color: '#333' }}>
          {vistaPrevia ? 'Ocultar la vista previa' : '👁 Ver cómo queda'}
        </button>
        <button type="button" onClick={botonNueva} disabled={!!ocupado}
          style={{ ...BTN, flex: '1 1 150px', background: '#e2e8f0', color: '#333' }}>
          🧹 Empezar una orden nueva
        </button>
      </div>

      {vistaPrevia && (
        <div style={{ marginBottom: '20px' }}>
          <div style={{ fontSize: '13px', color: '#666', marginBottom: '8px' }}>Vista previa</div>
          <div style={{ overflowX: 'auto', background: '#e2e8f0', borderRadius: '10px', padding: '12px' }}>
            <div style={{ width: '595px', margin: '0 auto', boxShadow: '0 2px 10px rgba(0,0,0,0.12)' }}>
              <OrdenRetiroHoja ref={hojaRef} orden={{ ...campos, generadoPor }} qr={qr.url === ubicacion ? qr.img : null} />
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
