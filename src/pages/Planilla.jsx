import { useEffect, useRef, useCallback, useState } from 'react'
import { useParams, useNavigate, useSearchParams } from 'react-router-dom'
import { doc, getDoc, setDoc, addDoc, serverTimestamp, collection, getDocs, increment, onSnapshot, updateDoc, deleteField, query, where } from 'firebase/firestore'
import { db } from '../firebase'
import { hoyLocal } from '../utils/fechas'
import { useAuth } from '../hooks/useAuth.jsx'
import SelectorCliente from '../components/SelectorCliente.jsx'
import CamionetaDelTurno from '../components/CamionetaDelTurno.jsx'
import { useAsignacion } from '../hooks/useAsignacion'
import { useRecepcion } from '../hooks/useRecepcion'
import RecepcionCamioneta from '../components/RecepcionCamioneta.jsx'
import { filaSinCamioneta } from '../utils/vehiculos'
import { textoADias } from '../utils/precargados'
import { ordenarPendientes, etiquetaCuando } from '../utils/cotizador'
import { FotosChofer, BotonVerFotos, VisorFotos, subirFotoRetiro, borrarArchivoFoto, MAX_FOTOS } from '../components/FotosRetiro.jsx'

// Cómo se ven Levantes y Clientes puntuales mientras el chofer no tiene camioneta: grises y sin poder tocarse
const BLOQUEADO = { opacity: 0.4, pointerEvents: 'none', userSelect: 'none' }

function calcularDiff(anterior, nuevo) {
  const cambios = []
  const compararLista = (listaAnterior, listaNueva, seccion) => {
    listaNueva.forEach((item, i) => {
      const ant = listaAnterior[i] || {}
      Object.keys(item).forEach(campo => {
        // Las fotos se anotan en el historial como cantidad ("2 fotos"), no como datos técnicos
        const comoTexto = v => campo === 'fotos'
          ? (Array.isArray(v) && v.length ? `${v.length} foto${v.length === 1 ? '' : 's'}` : '')
          : String(v ?? '')
        const a = comoTexto(ant[campo]), b = comoTexto(item[campo])
        if (a !== b) cambios.push({ seccion, fila: i+1, campo, de: a||'(vacío)', a: b||'(vacío)' })
      })
    })
  }
  if (anterior) {
    compararLista(anterior.entregas||[], nuevo.entregas, 'Entregas')
    compararLista(anterior.levantes||[], nuevo.levantes, 'Levantes')
    compararLista(anterior.clientesPuntuales||[], nuevo.clientesPuntuales, 'Clientes puntuales')
    compararLista(anterior.devoluciones||[], nuevo.devoluciones, 'Devolución pallets')
  }
  return cambios
}

// Calcula cuánto cambió el REC (palletDesarmar en levantes/puntuales) y el DEV (devoluciones)
// por cliente, comparando el estado anterior contra el nuevo. Devuelve un mapa
// { cliente: { rec: delta, dev: delta } } con solo los deltas (pueden ser negativos
// si se borró o redujo un valor).
function calcularDeltasPallets(anterior, nuevo) {
  const deltas = {}

  function sumar(cliente, campo, valor) {
    if (!cliente) return
    if (!deltas[cliente]) deltas[cliente] = { rec: 0, dev: 0 }
    deltas[cliente][campo] += valor
  }

  function procesarListaRec(listaAnterior, listaNueva) {
    listaNueva.forEach((item, i) => {
      const ant = listaAnterior[i] || {}
      const clienteNuevo = item.cliente || ''
      const clienteAnterior = ant.cliente || ''
      const valNuevo = Number(item.palletDesarmar) || 0
      const valAnterior = Number(ant.palletDesarmar) || 0

      if (clienteNuevo === clienteAnterior) {
        // Mismo cliente en la fila: solo cambió la cantidad
        const delta = valNuevo - valAnterior
        if (delta !== 0) sumar(clienteNuevo, 'rec', delta)
      } else {
        // Cambió el cliente de la fila: revertir el valor viejo del cliente viejo,
        // aplicar el valor nuevo al cliente nuevo
        if (valAnterior !== 0) sumar(clienteAnterior, 'rec', -valAnterior)
        if (valNuevo !== 0) sumar(clienteNuevo, 'rec', valNuevo)
      }
    })
  }

  function procesarDevoluciones(listaAnterior, listaNueva) {
    listaNueva.forEach((item, i) => {
      const ant = listaAnterior[i] || {}
      const clienteNuevo = item.cliente || ''
      const clienteAnterior = ant.cliente || ''
      const valNuevo = Number(item.cantidad) || 0
      const valAnterior = Number(ant.cantidad) || 0

      if (clienteNuevo === clienteAnterior) {
        const delta = valNuevo - valAnterior
        if (delta !== 0) sumar(clienteNuevo, 'dev', delta)
      } else {
        if (valAnterior !== 0) sumar(clienteAnterior, 'dev', -valAnterior)
        if (valNuevo !== 0) sumar(clienteNuevo, 'dev', valNuevo)
      }
    })
  }

  procesarListaRec(anterior?.levantes || [], nuevo.levantes)
  procesarListaRec(anterior?.clientesPuntuales || [], nuevo.clientesPuntuales)
  procesarDevoluciones(anterior?.devoluciones || [], nuevo.devoluciones)

  return deltas
}

function hoy() { return hoyLocal() }
// Antes de las 12:00 -> mañana, después -> tarde
function turnoActual() { return new Date().getHours() < 12 ? 'mañana' : 'tarde' }
let contadorId = 0
const crearIdEntrega = () => `e${Date.now()}-${(contadorId++).toString(36)}`
const entregaVacia = () => ({ id: crearIdEntrega(), remitente:'', destinatario:'', aCobrar:'', bultos:'', remito:'', comentarios:'', ok:false, remitoOk:false })
// estPallets / estBultos = carga estimada del retiro (la cargan el coordinador o el admin)
const levanteVacio = () => ({ cliente:'', estPallets:'', estBultos:'', bultos:'', palletDesarmar:'', comChofer:'', comOficina:'', controlOk:false })
// Clientes puntuales además tienen:
//   comCoord = comentario del coordinador (lo escriben coordinador y admin)
//   comCoordPara = para quién es ese comentario: 'ambos' (por defecto), 'chofer' (no lo ven los operadores)
//                  u 'oficina' (no lo ve el chofer). Lo eligen coordinador y admin.
//   spp      = SPP (lo escriben coordinador y admin; lo ve la oficina, NO el chofer)
//   ordenRetiroId, ordenDir, ordenMaps = si vino de una orden de "Retiros puntuales" (para el botón "Cómo llegar")
//   ordenDest, ordenObs = destinatario y observaciones de la orden (los ve el chofer)
//   presupuestoEnSistema = la orden dice «Presupuestado en sistema»: en SPP se muestra eso y no se escribe
//                          (se cambia desde la orden, en Retiros puntuales, y se pasa solo a esta fila)
//   presupuestoNombre = a nombre de quién está ese presupuesto (sale al lado)
const puntualVacio = () => ({ cliente:'', estPallets:'', estBultos:'', bultos:'', palletDesarmar:'', comChofer:'', comOficina:'', comCoord:'', comCoordPara:'ambos', spp:'', controlOk:false })

// ── Botón "Cómo llegar" (Google Maps o Waze) ──
// Busca coordenadas dentro de un link largo de Google Maps (@-34.9,-56.1 · ?q=-34.9,-56.1 · !3d-34.9!4d-56.1)
function coordenadasDeLink(link) {
  const t = link || ''
  const m = t.match(/@(-?\d+\.\d+),(-?\d+\.\d+)/)
    || t.match(/[?&](?:q|ll|query|destination)=(-?\d+\.\d+),\s*(-?\d+\.\d+)/)
    || t.match(/!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/)
  return m ? `${m[1]},${m[2]}` : ''
}
// Links para ir al retiro. Waze no entiende los links cortos de Google (maps.app.goo.gl):
// usa las coordenadas si el link las trae y, si no, busca la dirección escrita.
function linksComoLlegar(l) {
  const link = (l.ordenMaps || '').trim()
  const dir = (l.ordenDir || '').trim()
  const coords = coordenadasDeLink(link)
  const busqueda = dir ? encodeURIComponent(`${dir}, Uruguay`) : ''
  const google = link || (busqueda ? `https://www.google.com/maps/search/?api=1&query=${busqueda}` : '')
  const waze = coords ? `https://waze.com/ul?ll=${coords}&navigate=yes`
    : busqueda ? `https://waze.com/ul?q=${busqueda}&navigate=yes` : ''
  return { google, waze }
}
// Destinatario y observaciones de la orden, para el chofer (se ven grandes porque son importantes)
function InfoOrdenChofer({ l }) {
  if (!l.ordenDest && !l.ordenObs) return null
  return (
    <>
      {l.ordenDest && (
        <div style={{ marginTop:'10px', padding:'10px 12px', background:'#f0fff4', border:'1px solid #9ae6b4', borderRadius:'8px', fontSize:'15px', color:'#22543d' }}>
          👤 <strong>Destinatario:</strong> {l.ordenDest}
        </div>
      )}
      {l.ordenObs && (
        <div style={{ marginTop:'10px', padding:'10px 12px', background:'#fffaf0', border:'2px solid #f6ad55', borderRadius:'8px', fontSize:'15px', color:'#7b341e' }}>
          ⚠️ <strong>Observaciones:</strong> {l.ordenObs}
        </div>
      )}
    </>
  )
}

function BotonComoLlegar({ l }) {
  const [abierto, setAbierto] = useState(false)
  const { google, waze } = linksComoLlegar(l)
  if (!google && !waze) return null
  const estiloApp = { flex:'1 1 120px', padding:'11px 14px', borderRadius:'8px', fontSize:'15px', fontWeight:'600', textAlign:'center', textDecoration:'none', boxSizing:'border-box' }
  return (
    <div style={{ marginTop:'10px' }}>
      {!abierto ? (
        <button type="button" onClick={() => setAbierto(true)}
          style={{ width:'100%', padding:'12px', background:'#ebf8ff', color:'#2b6cb0', border:'1px solid #90cdf4', borderRadius:'8px', fontSize:'15px', fontWeight:'600', cursor:'pointer' }}>
          🗺️ Cómo llegar
        </button>
      ) : (
        <div style={{ display:'flex', gap:'8px', flexWrap:'wrap' }}>
          {google && <a href={google} target="_blank" rel="noopener noreferrer" onClick={() => setAbierto(false)} style={{ ...estiloApp, background:'#2b6cb0', color:'white' }}>Google Maps</a>}
          {waze && <a href={waze} target="_blank" rel="noopener noreferrer" onClick={() => setAbierto(false)} style={{ ...estiloApp, background:'#33ccff', color:'#1a1a2e' }}>Waze</a>}
          <button type="button" onClick={() => setAbierto(false)} style={{ padding:'11px 14px', background:'#edf2f7', color:'#555', border:'none', borderRadius:'8px', fontSize:'15px', cursor:'pointer' }}>Cancelar</button>
        </div>
      )}
    </div>
  )
}

// Columnas de la tabla de retiros: Cliente | Est. pallets | Est. bultos | Bultos | Pallets a desarmar | Com. chofer | Com. oficina | ✓
const GRILLA_RETIROS = '1.3fr 64px 64px 70px 90px 1fr 1fr 44px'
const TITULOS_RETIROS = ['Cliente','Est. pallets','Est. bultos','Bultos','Pallets a desarmar','Com. chofer','Com. oficina','✓']
// Misma tabla pero SIN las dos columnas de estimado (para los operadores)
const GRILLA_RETIROS_SIN_EST = '1.3fr 70px 90px 1fr 1fr 44px'
const TITULOS_RETIROS_SIN_EST = ['Cliente','Bultos','Pallets a desarmar','Com. chofer','Com. oficina','✓']

// "2 pallets · 15 bultos" (o vacío si no hay estimado)
function textoEstimado(l) {
  const partes = []
  if (l.estPallets) partes.push(`${l.estPallets} ${Number(l.estPallets) === 1 ? 'pallet' : 'pallets'}`)
  if (l.estBultos) partes.push(`${l.estBultos} ${Number(l.estBultos) === 1 ? 'bulto' : 'bultos'}`)
  return partes.join(' · ')
}
const devVacia = () => ({ cliente:'', cantidad:'' })

const IS = { width:'100%', padding:'10px', border:'1px solid #ddd', borderRadius:'6px', fontSize:'16px', boxSizing:'border-box' }
const ISD = { ...IS, background:'#f5f5f5', color:'#888', cursor:'not-allowed' }
const LS = { fontSize:'12px', color:'#666', marginBottom:'4px', display:'block' }

// ── Estado del guardado ──
// Vive FUERA de React a propósito: si fuera un useState de la planilla, cada
// cambio re-dibujaría toda la planilla y el campo donde se está escribiendo
// perdería el foco. Así, solo se re-dibuja la barra de abajo.
//   'ok'         -> todo guardado (confirmado por Firebase)
//   'pendiente'  -> hay cambios esperando para guardarse
//   'guardando'  -> se están mandando a Firebase
//   'error'      -> falló el guardado
function crearEstadoGuardado() {
  let valor = { estado: 'ok', hora: null }
  const oyentes = new Set()
  return {
    get: () => valor,
    set: (nuevo) => {
      const siguiente = { ...valor, ...nuevo }
      if (siguiente.estado === valor.estado && siguiente.hora === valor.hora) return
      valor = siguiente
      oyentes.forEach(f => f(valor))
    },
    suscribir: (f) => { oyentes.add(f); return () => { oyentes.delete(f) } }
  }
}

function horaActual() {
  const d = new Date()
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

// Barra fija abajo de la pantalla: muestra si está todo guardado y,
// para la oficina, el botón para guardar en el momento.
function BarraGuardado({ store, mostrarBoton, onGuardar }) {
  const [valor, setValor] = useState(store.get())
  const [lento, setLento] = useState(false)

  useEffect(() => store.suscribir(setValor), [store])

  // Si tarda más de 8 segundos, casi seguro es falta de internet
  useEffect(() => {
    setLento(false)
    if (valor.estado !== 'guardando') return
    const t = setTimeout(() => setLento(true), 8000)
    return () => clearTimeout(t)
  }, [valor.estado])

  const textos = {
    ok:        { texto: valor.hora ? `✅ Todo guardado · ${valor.hora}` : '✅ Todo guardado', color: '#2f855a' },
    pendiente: { texto: '🟠 Cambios sin guardar', color: '#c05621' },
    guardando: { texto: lento ? '⏳ Esperando conexión... no cierres la planilla' : '⏳ Guardando...', color: '#555' },
    error:     { texto: '🔴 No se pudo guardar. Revisá internet y tocá Guardar.', color: '#c53030' }
  }
  const { texto, color } = textos[valor.estado] || textos.ok
  const ocupado = valor.estado === 'guardando'

  return (
    <div className="berro-header-no-print" style={{
      position: 'fixed', left: 0, right: 0, bottom: 0, zIndex: 50,
      background: valor.estado === 'error' ? '#fff5f5' : 'white',
      borderTop: `2px solid ${valor.estado === 'error' ? '#feb2b2' : '#e2e8f0'}`,
      boxShadow: '0 -2px 8px rgba(0,0,0,0.08)'
    }}>
      <div style={{ maxWidth: '1100px', margin: '0 auto', padding: '10px 16px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', boxSizing: 'border-box' }}>
        <span style={{ fontSize: '15px', fontWeight: '600', color }}>{texto}</span>
        {mostrarBoton && (
          <button onClick={onGuardar} disabled={ocupado}
            style={{
              padding: '12px 22px', fontSize: '16px', fontWeight: '700', borderRadius: '10px', border: 'none',
              background: ocupado ? '#a0aec0' : '#1a1a2e', color: 'white',
              cursor: ocupado ? 'default' : 'pointer', whiteSpace: 'nowrap', flexShrink: 0
            }}>
            💾 Guardar
          </button>
        )}
      </div>
    </div>
  )
}

export default function Planilla() {
  const { fecha, choferId } = useParams()
  const [searchParams] = useSearchParams()
  const { usuario } = useAuth()
  const navigate = useNavigate()

  const esChofer = usuario.rol === 'chofer'
  const esOficina = ['admin', 'operador', 'coordinador'].includes(usuario.rol)
  // Solo el coordinador y el admin pueden escribir la carga estimada
  const puedeEstimar = ['admin', 'coordinador'].includes(usuario.rol)
  // Solo el coordinador y el admin pueden traer órdenes de "Retiros puntuales" a la planilla
  const puedeTraerOrden = ['admin', 'coordinador'].includes(usuario.rol)
  // Los operadores NO ven la carga estimada (los confunde). La ven admin, coordinador y el chofer.
  const verEstimado = usuario.rol !== 'operador'
  const grillaRetiros = verEstimado ? GRILLA_RETIROS : GRILLA_RETIROS_SIN_EST
  const titulosRetiros = verEstimado ? TITULOS_RETIROS : TITULOS_RETIROS_SIN_EST
  const soloLectura = esChofer && fecha < hoy()
  // ¿Este usuario ve el comentario del coordinador de esta fila?
  //   'oficina' → no lo ve el chofer · 'chofer' → no lo ven los operadores · 'ambos' → lo ven todos
  function veComCoord(l) {
    if (!l.comCoord) return false
    const para = l.comCoordPara || 'ambos'
    if (esChofer) return para !== 'oficina'
    if (usuario.rol === 'operador') return para !== 'chofer'
    return true
  }

  const [nombreChofer, setNombreChofer] = useState('')
  const [todosClientes, setTodosClientes] = useState([])
  const [turno, setTurno] = useState(
    searchParams.get('turno') === 'tarde' ? 'tarde' :
    searchParams.get('turno') === 'mañana' ? 'mañana' :
    turnoActual()
  )
  // Camioneta del chofer en este turno (solo la oficina lo necesita; el chofer no gasta lecturas en esto).
  // Mientras no tenga camioneta, la oficina no puede cargarle retiros (salvo turnos que ya pasaron).
  const asign = useAsignacion(fecha, turno, esOficina)
  const bloqueado = esOficina && asign.cargado && !asign.congelado && filaSinCamioneta(asign.filaDe(choferId))
  // Chofer: antes de ver la planilla de hoy tiene que contestar si su camioneta está bien
  const rec = useRecepcion(usuario, esChofer)
  const [cargando, setCargando] = useState(true)
  const [okStates, setOkStates] = useState([false])
  const [remitoOkStates, setRemitoOkStates] = useState([false])
  const [avisoPlantilla, setAvisoPlantilla] = useState('') // mensaje de éxito/error al cargar plantilla
  // "📄 Traer orden de retiro" (solo admin y coordinador): null = cerrado, 'cargando', 'error' o la lista de órdenes
  const [ordenesParaTraer, setOrdenesParaTraer] = useState(null)
  const [avisoPuntual, setAvisoPuntual] = useState('')
  const [cargandoPlantilla, setCargandoPlantilla] = useState(false)
  // Se incrementa cada vez que se aplican datos remotos (nunca mientras hay una
  // edición local pendiente). Forma parte de la key de los inputs no controlados
  // para que se actualicen visualmente cuando llega un cambio de otro dispositivo.
  const [refreshKey, setRefreshKey] = useState(0)

  // Datos viven completamente fuera de React en refs
  const datos = useRef({
    entregas: [entregaVacia()],
    levantes: Array(9).fill(null).map(levanteVacio),
    clientesPuntuales: Array(4).fill(null).map(puntualVacio),
    devoluciones: Array(3).fill(null).map(devVacia)
  })
  const datosAnteriores = useRef(null)
  const timerRef = useRef(null)
  const listo = useRef(false)
  const guardandoRef = useRef(false)      // true mientras hay un guardado corriendo
  const guardarPendiente = useRef(false)  // true si llegó otro pedido de guardar mientras tanto
  const estadoGuardado = useRef(null)     // estado de la barra de guardado (ver crearEstadoGuardado)
  if (!estadoGuardado.current) estadoGuardado.current = crearEstadoGuardado()
  // Ids de filas de "entregas" agregadas en este dispositivo que todavía no
  // se vieron confirmadas en un snapshot de Firestore. Mientras un id esté
  // acá, aplicarDatos() la va a mantener en pantalla aunque el snapshot que
  // llegue todavía no la tenga (por ejemplo, por internet lento). Solo sale
  // de esta lista cuando Firestore la confirma, o cuando se borra a mano.
  const filasSinConfirmar = useRef(new Set())
  const usuarioRef = useRef(usuario)
  useEffect(() => { usuarioRef.current = usuario }, [usuario])

  // Snapshot visual para renders selectivos
  const [snapshot, setSnapshot] = useState(null)

  // ── Fotos de mercadería en los retiros ──
  // Hay UN solo selector de archivos (cámara) para toda la planilla, fuera de las tarjetas:
  // las tarjetas se vuelven a dibujar seguido y, si el selector estuviera adentro, la foto
  // se podría perder mientras el chofer está en la cámara.
  const inputFotoRef = useRef(null)
  const fotoDestino = useRef(null)                      // { seccion, i } del retiro al que va la foto
  const [subiendoFoto, setSubiendoFoto] = useState({}) // { 'levantes-3': true }
  const [errorFoto, setErrorFoto] = useState({})       // { 'levantes-3': 'mensaje' }
  const [fotosAbiertas, setFotosAbiertas] = useState(null) // { fotos, titulo } que se ven en grande

  useEffect(() => { cargarChoferYClientes() }, [choferId])

  // Escucha en tiempo real el documento de este chofer/fecha/turno.
  // Antes se leía una sola vez con getDoc, así que si el chofer marcaba una
  // hora desde el celular, quien tenía la planilla abierta en la compu no lo
  // veía hasta recargar la página.
  //
  // Resguardos para no pisar una edición en curso:
  // - Se ignoran los snapshots con hasPendingWrites=true (son el eco de
  //   nuestro propio guardado, todavía no confirmado por el servidor).
  // - Se ignoran los snapshots mientras hay un guardado con debounce pendiente
  //   (timerRef.current), para no pisar lo que se está por guardar.
  // - Se ignoran también mientras hay un guardado EN VUELO (guardandoRef),
  //   es decir, ya se mandó a Firestore pero todavía no llegó la confirmación.
  //   Esto es clave con internet lento/entrecortado: sin este resguardo, una
  //   actualización que llega mientras nuestro guardado todavía viaja puede
  //   pisar en pantalla lo que acabamos de agregar (ej: una fila nueva),
  //   aunque el guardado en sí no se haya perdido.
  useEffect(() => {
    listo.current = false
    if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = null }
    estadoGuardado.current.set({ estado: 'ok', hora: null })
    setCargando(true)
    const ref = doc(db, 'planillas', fecha, 'choferes', `${choferId}_${turno}`)
    let primerSnapshot = true

    const unsub = onSnapshot(ref, snap => {
      if (snap.metadata.hasPendingWrites) return
      if (!primerSnapshot && (timerRef.current || guardandoRef.current)) return

      aplicarDatos(snap, primerSnapshot)

      if (primerSnapshot) {
        primerSnapshot = false
        setCargando(false)
        setTimeout(() => { listo.current = true }, 200)
      }
    }, () => {
      setCargando(false)
    })

    return () => {
      unsub()
      // Si se sale de esta planilla (menú, botón atrás del celular, etc.) con
      // un cambio esperando para guardarse, se guarda en ese momento en vez
      // de perderlo. Este "guardar" es el de ESTA planilla (misma fecha/turno).
      if (timerRef.current) {
        clearTimeout(timerRef.current)
        timerRef.current = null
        guardar()
      }
    }
  }, [fecha, choferId, turno])

  async function cargarChoferYClientes() {
    const [sc, sk] = await Promise.all([
      getDoc(doc(db, 'choferes', choferId)),
      getDocs(collection(db, 'clientes'))
    ])
    setNombreChofer(sc.exists() ? sc.data().nombre : choferId)
    setTodosClientes(sk.docs.map(d => d.data().nombre).sort())
  }

  function aplicarDatos(snap, esCargaInicial) {
    if (snap.exists()) {
      const d = snap.data()
      datos.current = {
        entregas: (() => {
          // A cada fila que llega de Firestore le aseguramos un id estable.
          // Las filas guardadas antes de este cambio no tienen id propio,
          // así que les asignamos uno basado en su posición (se mantiene
          // igual mientras no cambie el orden).
          const entrantes = (d.entregas||[entregaVacia()]).map((x, idx) => ({
            ...entregaVacia(), ...x, id: x.id || `legacy-${idx}`
          }))

          // El filtro de filas vacías solo se aplica en la carga inicial
          // (para limpiar filas viejas guardadas de días anteriores).
          // En las actualizaciones en tiempo real posteriores NO se filtra,
          // porque si no, una fila recién agregada (todavía vacía) se borra
          // sola apenas se confirma el guardado en Firestore.
          let base
          if (!esCargaInicial) {
            base = entrantes.length > 0 ? entrantes : [entregaVacia()]
          } else {
            const conDatos = entrantes.filter(e => e.remitente || e.destinatario || e.aCobrar || e.bultos || e.remito || e.comentarios)
            base = conDatos.length > 0 ? conDatos : [entregaVacia()]
          }

          // Filas agregadas en este dispositivo que todavía no llegaron
          // confirmadas en este snapshot: las mantenemos igual, al final.
          // Solo desaparecen cuando Firestore las confirma (match por id)
          // o cuando se borran a mano (ahí se sacan de filasSinConfirmar).
          const idsEntrantes = new Set(base.map(e => e.id))
          const pendientes = (datos.current.entregas || [])
            .filter(e => filasSinConfirmar.current.has(e.id) && !idsEntrantes.has(e.id))
          idsEntrantes.forEach(id => filasSinConfirmar.current.delete(id))

          return [...base, ...pendientes]
        })(),
        levantes: (d.levantes||Array(9).fill(null).map(levanteVacio)).map(x=>({...levanteVacio(),...x})),
        clientesPuntuales: (d.clientesPuntuales||Array(4).fill(null).map(puntualVacio)).map(x=>({...puntualVacio(),...x})),
        devoluciones: d.devoluciones||Array(3).fill(null).map(devVacia)
      }
      datosAnteriores.current = JSON.parse(JSON.stringify(datos.current))
    } else {
      datos.current = {
        entregas: [entregaVacia()],
        levantes: Array(9).fill(null).map(levanteVacio),
        clientesPuntuales: Array(4).fill(null).map(puntualVacio),
        devoluciones: Array(3).fill(null).map(devVacia)
      }
      datosAnteriores.current = null
    }
    setOkStates(datos.current.entregas.map(e => e.ok || false))
    setRemitoOkStates(datos.current.entregas.map(e => e.remitoOk || false))
    setSnapshot(JSON.parse(JSON.stringify(datos.current)))
    // Solo llegamos acá cuando no hay edición local pendiente, así que es
    // seguro remontar los inputs no controlados para que muestren el dato fresco.
    setRefreshKey(k => k + 1)
  }

  const guardar = useCallback(async () => {
    if (!listo.current || soloLectura) return

    // Si ya hay un guardado en curso, no arrancamos otro en paralelo:
    // avisamos que hay uno pendiente y el guardado en curso se va a
    // encargar de volver a guardar (con los datos más frescos) al terminar.
    // Esto evita que, con internet fallando, un guardado viejo llegue
    // atrasado a Firestore y pise (borre) un cambio más nuevo, como una
    // fila recién agregada.
    if (guardandoRef.current) {
      guardarPendiente.current = true
      return
    }

    guardandoRef.current = true
    estadoGuardado.current.set({ estado: 'guardando' })

    try {
    do {
      guardarPendiente.current = false

      const ref = doc(db, 'planillas', fecha, 'choferes', `${choferId}_${turno}`)
      const nuevo = JSON.parse(JSON.stringify(datos.current))
      const diff = calcularDiff(datosAnteriores.current, nuevo)

      // Calculamos qué cambió en términos de pallets, para actualizar el saldo acumulado por cliente
      const deltas = calcularDeltasPallets(datosAnteriores.current, nuevo)
      const promesasSaldo = Object.entries(deltas)
        .filter(([, d]) => d.rec !== 0 || d.dev !== 0)
        .map(([cliente, d]) => {
          const idCliente = cliente.toLowerCase().replace(/\s+/g, '-')
          return setDoc(doc(db, 'saldosPallets', idCliente), {
            cliente,
            rec: increment(d.rec),
            dev: increment(d.dev)
          }, { merge: true })
        })

      await Promise.all([
        setDoc(ref, { ...nuevo, modificadoPor: usuarioRef.current.uid, modificadoNombre: usuarioRef.current.nombre, modificadoAt: serverTimestamp() }, { merge: true }),
        ...promesasSaldo
      ])

      if (diff.length > 0 || !datosAnteriores.current) {
        await addDoc(collection(db, 'planillas', fecha, 'choferes', `${choferId}_${turno}`, 'historial'), {
          modificadoPor: usuarioRef.current.uid, modificadoNombre: usuarioRef.current.nombre,
          modificadoAt: new Date().toISOString(), fecha, choferId, turno, cambios: diff, snapshot: nuevo
        })
        datosAnteriores.current = nuevo
      }
      // Si mientras guardábamos llegó otro pedido de guardar (guardarPendiente),
      // repetimos el guardado tomando los datos más actuales — así nunca se
      // pierde una fila o un cambio por culpa de un guardado atrasado.
    } while (guardarPendiente.current)

      guardandoRef.current = false
      // "Todo guardado" solo cuando Firebase confirmó. Si mientras tanto se
      // escribió algo más, queda como pendiente (se guarda solo en unos segundos).
      estadoGuardado.current.set(timerRef.current ? { estado: 'pendiente' } : { estado: 'ok', hora: horaActual() })
    } catch (e) {
      console.error('Error al guardar la planilla:', e)
      guardandoRef.current = false
      guardarPendiente.current = false
      estadoGuardado.current.set({ estado: 'error' })
    }
  }, [fecha, choferId, turno, soloLectura])

  // Siempre apunta a la versión actual de guardar (para usarla desde eventos del navegador)
  const guardarRef = useRef(guardar)
  guardarRef.current = guardar

  // Guarda YA lo que haya (botón "Guardar") y espera a que Firebase confirme.
  // Devuelve true si quedó todo guardado, false si falló.
  async function guardarAhora() {
    if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = null }
    if (!listo.current || soloLectura) return true
    await guardar()
    // Si había otro guardado en camino, esperamos a que termine también
    while (guardandoRef.current) await new Promise(r => setTimeout(r, 200))
    return estadoGuardado.current.get().estado !== 'error'
  }

  // Antes de salir de la planilla (botón ← o cambio de turno):
  // si hay algo sin guardar, primero se guarda y después se sale.
  // Si el guardado falla, NO se sale, y queda el aviso rojo abajo.
  async function salirSeguro(accion) {
    if (timerRef.current || guardandoRef.current) {
      const ok = await guardarAhora()
      if (!ok) return
    }
    accion()
  }

  // Si se intenta cerrar la pestaña con cambios sin guardar, el navegador pregunta.
  // En el celular, si se pasa a otra app (WhatsApp, etc.), se guarda en ese momento.
  useEffect(() => {
    function alCerrar(e) {
      if (timerRef.current || guardandoRef.current) { e.preventDefault(); e.returnValue = '' }
    }
    function alOcultar() {
      if (document.visibilityState === 'hidden' && timerRef.current) {
        clearTimeout(timerRef.current)
        timerRef.current = null
        guardarRef.current()
      }
    }
    window.addEventListener('beforeunload', alCerrar)
    document.addEventListener('visibilitychange', alOcultar)
    return () => {
      window.removeEventListener('beforeunload', alCerrar)
      document.removeEventListener('visibilitychange', alOcultar)
    }
  }, [])

  function programar(delay) {
    if (!listo.current || soloLectura) return
    if (timerRef.current) clearTimeout(timerRef.current)
    if (delay === 0) {
      timerRef.current = null
      guardar()
    } else {
      timerRef.current = setTimeout(() => { timerRef.current = null; guardar() }, delay)
      if (!guardandoRef.current) estadoGuardado.current.set({ estado: 'pendiente' })
    }
  }

  function set(seccion, i, campo, valor, delay=3000) {
    datos.current[seccion][i][campo] = valor
    setSnapshot(JSON.parse(JSON.stringify(datos.current)))
    programar(delay)
  }

  // ── Fotos de mercadería ──
  // Busca la fila del retiro: primero en la misma posición y, si la oficina movió las filas
  // mientras se subía la foto, por el nombre del cliente.
  function filaDelRetiro(seccion, i, cliente) {
    const lista = datos.current[seccion]
    if (lista[i] && lista[i].cliente === cliente) return i
    return lista.findIndex(f => f.cliente === cliente)
  }

  // Botón "📷 Sacar foto" de una tarjeta: abre la cámara
  function sacarFoto(seccion, i) {
    const clave = `${seccion}-${i}`
    fotoDestino.current = { seccion, i, cliente: datos.current[seccion][i].cliente }
    setErrorFoto(e => ({ ...e, [clave]: '' }))
    if (inputFotoRef.current) {
      inputFotoRef.current.value = '' // así se puede volver a elegir aunque sea la misma
      inputFotoRef.current.click()
    }
  }

  // Cuando el chofer sacó la foto: se achica, se sube y se anota en el retiro
  async function alElegirFoto(ev) {
    const archivo = ev.target.files && ev.target.files[0]
    const destino = fotoDestino.current
    if (!archivo || !destino) return
    const clave = `${destino.seccion}-${destino.i}`
    setSubiendoFoto(s => ({ ...s, [clave]: true }))
    try {
      const foto = await subirFotoRetiro(archivo, { fecha, choferId, turno, usuario: usuarioRef.current })
      const fila = filaDelRetiro(destino.seccion, destino.i, destino.cliente)
      if (fila < 0) throw new Error('El retiro ya no está en la planilla')
      const actuales = datos.current[destino.seccion][fila].fotos || []
      if (actuales.length >= MAX_FOTOS) {
        await borrarArchivoFoto(foto).catch(() => {})
        setErrorFoto(e => ({ ...e, [clave]: `Ya hay ${MAX_FOTOS} fotos en este retiro (es el máximo).` }))
        return
      }
      datos.current[destino.seccion][fila].fotos = [...actuales, foto]
      setSnapshot(JSON.parse(JSON.stringify(datos.current)))
      programar(0)
    } catch (e) {
      console.error('Error al subir la foto:', e)
      setErrorFoto(er => ({ ...er, [clave]: 'No se pudo subir la foto. Revisá la señal y probá de nuevo.' }))
    } finally {
      setSubiendoFoto(s => ({ ...s, [clave]: false }))
    }
  }

  // El chofer borra una foto suya (la ✕ roja sobre la miniatura)
  async function borrarFoto(seccion, i, foto) {
    const clave = `${seccion}-${i}`
    setErrorFoto(e => ({ ...e, [clave]: '' }))
    try {
      await borrarArchivoFoto(foto)
      const fila = filaDelRetiro(seccion, i, datos.current[seccion][i]?.cliente)
      if (fila >= 0) {
        datos.current[seccion][fila].fotos = (datos.current[seccion][fila].fotos || []).filter(f => f.path !== foto.path)
        setSnapshot(JSON.parse(JSON.stringify(datos.current)))
        programar(0)
      }
    } catch (e) {
      console.error('Error al borrar la foto:', e)
      setErrorFoto(er => ({ ...er, [clave]: 'No se pudo borrar la foto. Probá de nuevo.' }))
    }
  }

  // ── "Sin mercadería" ──
  // El chofer marca que fue al retiro y no había nada. Cuenta como retiro hecho.
  // Solo en los retiros comunes (levantes): los clientes puntuales se coordinan antes y siempre hay mercadería.
  // Al marcarlo se vacían Bultos y Pallets a desarmar (y quedan bloqueados); al desmarcarlo se habilitan de nuevo.
  function marcarSinMercaderia(seccion, i) {
    const fila = datos.current[seccion][i]
    if (!fila) return
    if (fila.sinMercaderia) {
      fila.sinMercaderia = false
    } else {
      const tieneDatos = String(fila.bultos ?? '').trim() !== '' || String(fila.palletDesarmar ?? '').trim() !== ''
      if (tieneDatos && !window.confirm('Ya cargaste bultos o pallets en este retiro. Si marcás "Sin mercadería" se borran. ¿Seguir?')) return
      fila.sinMercaderia = true
      fila.bultos = ''
      fila.palletDesarmar = ''
    }
    setSnapshot(JSON.parse(JSON.stringify(datos.current)))
    programar(0)
  }

  // ── Órdenes de retiro (pestaña "Retiros puntuales") ──
  // Una orden pendiente se trae a "Clientes puntuales" de esta planilla. La fila queda unida a la
  // orden (ordenRetiroId) y, cuando la oficina le pone el ✓, la orden se marca sola como "Ya se hizo".

  // Abre la lista de órdenes pendientes que todavía no están en la planilla de ningún chofer
  async function abrirOrdenesParaTraer() {
    setAvisoPuntual('')
    setOrdenesParaTraer('cargando')
    try {
      const snap = await getDocs(query(collection(db, 'ordenesRetiro'), where('hecho', '==', false)))
      const libres = snap.docs.map(d => ({ id: d.id, ...d.data() })).filter(o => !o.asignada)
      setOrdenesParaTraer(ordenarPendientes(libres))
    } catch {
      setOrdenesParaTraer('error')
    }
  }

  // Carga la orden en la primera fila vacía de Clientes puntuales (o agrega una fila al final)
  async function traerOrden(o) {
    try {
      // Primero se marca la orden como asignada, así no se puede traer dos veces
      await updateDoc(doc(db, 'ordenesRetiro', o.id), {
        asignada: { fecha, turno, choferId, choferNombre: nombreChofer || '', porNombre: usuario?.nombre || '', at: Date.now() }
      })
    } catch {
      setOrdenesParaTraer(null)
      setAvisoPuntual('No se pudo traer la orden. Revisá la conexión y probá de nuevo.')
      return
    }
    const fila = {
      ...puntualVacio(),
      cliente: o.empresaRetiro || o.destNombre || 'Retiro puntual',
      comCoord: (o.articulos || []).join(', '),   // la mercadería que hay que retirar
      spp: o.spp || '',
      presupuestoEnSistema: !!o.presupuestoEnSistema,
      presupuestoNombre: o.presupuestoNombre || '',
      ordenRetiroId: o.id,
      ordenDir: o.dirRetiro || '',                 // no se muestra: es para el botón "Cómo llegar"
      ordenMaps: o.mapsLink || '',
      ordenDest: [o.destNombre, o.destLocalidad].filter(Boolean).join(' · '),
      ordenObs: o.destObs || ''
    }
    const puntuales = datos.current.clientesPuntuales
    const vacia = puntuales.findIndex(l => !l.cliente || !l.cliente.trim())
    if (vacia >= 0) puntuales[vacia] = fila
    else puntuales.push(fila)
    setSnapshot(JSON.parse(JSON.stringify(datos.current)))
    setRefreshKey(k => k + 1) // para que los casilleros muestren lo que se cargó
    programar(0)
    setOrdenesParaTraer(null)
    setAvisoPuntual(`Se cargó la orden de ${fila.cliente}. Cuando le pongas el ✓, se marca sola como hecha.`)
    setTimeout(() => setAvisoPuntual(''), 6000)
  }

  // Si se cambia el SPP en la planilla, se cambia también en la orden de retiro (solo coordinador y admin)
  function sincronizarSpp(i) {
    const fila = datos.current.clientesPuntuales[i]
    if (!puedeTraerOrden || !fila?.ordenRetiroId) return
    updateDoc(doc(db, 'ordenesRetiro', fila.ordenRetiroId), { spp: (fila.spp || '').trim() })
      .catch(() => setAvisoPuntual('El SPP quedó en la planilla, pero no se pudo cambiar en la orden de retiro. Revisá la conexión.'))
  }

  // ✓ de la oficina en Clientes puntuales. Si la fila vino de una orden de retiro,
  // la orden se marca como hecha (o vuelve a pendiente si se saca el ✓).
  function tildarPuntual(i) {
    const fila = datos.current.clientesPuntuales[i]
    const nuevo = !fila.controlOk
    set('clientesPuntuales', i, 'controlOk', nuevo, 0)
    if (!fila.ordenRetiroId) return
    updateDoc(doc(db, 'ordenesRetiro', fila.ordenRetiroId), nuevo
      ? { hecho: true, hechoAt: Date.now(), hechoPorNombre: usuario?.nombre || '' }
      : { hecho: false, hechoAt: deleteField(), hechoPorNombre: deleteField() }
    ).catch(() => setAvisoPuntual('El ✓ quedó en la planilla, pero no se pudo marcar la orden en Retiros puntuales. Avisale al coordinador.'))
  }

  // Verifica si la planilla actual (este chofer/turno/fecha) tiene algo cargado en Levantes.
  // Solo Levantes importa para esta validación, ya que es lo que la plantilla precargada llena.
  function planillaTieneAlgoEnLevantes() {
    return datos.current.levantes.some(l => l.cliente && l.cliente.trim())
  }

  // Día de la semana de esta planilla (0 = domingo, 1 = lunes ... 6 = sábado)
  const NOMBRES_DIAS = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado']
  function diaDeLaPlanilla() {
    const [y, m, d] = fecha.split('-').map(Number)
    return new Date(y, m - 1, d).getDay()
  }

  // Lee la plantilla precargada de un chofer para este turno.
  // Devuelve { clientes, salteados }: solo los clientes que van el día de la semana de esta planilla,
  // y cuántos se dejaron afuera porque no van ese día.
  // Los clientes sin días guardados (plantillas viejas) van todos los días.
  // Los domingos no se pueden marcar en la plantilla, así que ese día se carga todo.
  async function leerPlantilla(idChofer) {
    const snap = await getDoc(doc(db, 'retirosPrecargados', `${idChofer}_${turno}`))
    if (!snap.exists()) return { clientes: [], salteados: 0 }
    const lista = snap.data().clientes || []
    const listaDias = snap.data().dias || []
    const dia = diaDeLaPlanilla()
    const clientes = []
    let salteados = 0
    lista.forEach((c, i) => {
      if (!c || !c.trim()) return
      const diasCliente = textoADias(listaDias[i]) // null = todos los días (plantillas viejas)
      const va = dia === 0 || !diasCliente || diasCliente.includes(dia)
      if (va) clientes.push(c)
      else salteados++
    })
    return { clientes, salteados }
  }

  // Botón "Cargar planilla precargada".
  // Además de la plantilla propia, suma las de los choferes que están con falta/licencia
  // este día y turno y que tienen a ESTE chofer como reemplazo (colección "ausencias").
  //  - Planilla vacía: carga lo propio + lo de los ausentes (sin repetir clientes).
  //  - Planilla ya cargada: si hay ausentes a cargo, agrega al final solo sus clientes que falten;
  //    si no hay, avisa como antes y no toca nada.
  //  - Si ESTE chofer es el que está ausente, no carga y avisa quién hace sus retiros.
  async function cargarPlantillaPrecargada() {
    setAvisoPlantilla('')
    setCargandoPlantilla(true)
    try {
      const snapAusencias = await getDocs(collection(db, 'ausencias'))
      const ausenciasHoy = snapAusencias.docs
        .map(d => d.data())
        .filter(a => a.desde <= fecha && a.hasta >= fecha && (!a.turno || a.turno === 'ambos' || a.turno === turno))
      const nombreTipo = a => (a.tipo === 'licencia' ? 'licencia' : 'falta')

      // ¿Este chofer está ausente?
      const propia = ausenciasHoy.find(a => a.choferId === choferId)
      if (propia) {
        setAvisoPlantilla(propia.reemplazoId
          ? `${propia.choferNombre || 'Este chofer'} está con ${nombreTipo(propia)}. Sus retiros precargados los hace ${propia.reemplazoNombre || 'otro chofer'}: cargalos desde la planilla de ese chofer.`
          : `${propia.choferNombre || 'Este chofer'} está con ${nombreTipo(propia)} este día. No se cargó la plantilla.`)
        setCargandoPlantilla(false)
        return
      }

      // Ausentes cuyos retiros hace este chofer
      const aCargo = ausenciasHoy.filter(a => a.reemplazoId === choferId)
      const plantillasAusentes = await Promise.all(aCargo.map(async a => ({
        nombre: a.choferNombre || 'otro chofer',
        tipo: nombreTipo(a),
        ...(await leerPlantilla(a.choferId))
      })))
      // Texto para el aviso cuando hay clientes que no van este día de la semana
      const textoDia = salteados => salteados > 0
        ? ` (${NOMBRES_DIAS[diaDeLaPlanilla()]}: ${salteados} no van este día)`
        : ''
      const salteadosAusentes = plantillasAusentes.reduce((t, p) => t + p.salteados, 0)
      const textoAusentes = plantillasAusentes
        .filter(p => p.clientes.length)
        .map(p => `${p.nombre} (${p.tipo})`)
        .join(', ')

      // Para no repetir clientes (sin importar mayúsculas ni espacios)
      const clave = c => c.trim().toUpperCase()

      if (planillaTieneAlgoEnLevantes()) {
        if (aCargo.length === 0) {
          setAvisoPlantilla('Esta planilla ya tiene clientes cargados en Levantes. Borrá los datos a mano si querés reemplazarlos por la plantilla precargada.')
          setCargandoPlantilla(false)
          return
        }
        // Agregar solo los clientes de los ausentes que todavía no están
        const yaEstan = new Set(datos.current.levantes.filter(l => l.cliente && l.cliente.trim()).map(l => clave(l.cliente)))
        const aAgregar = []
        plantillasAusentes.forEach(p => p.clientes.forEach(c => {
          if (!yaEstan.has(clave(c))) { yaEstan.add(clave(c)); aAgregar.push(c) }
        }))
        if (aAgregar.length === 0) {
          setAvisoPlantilla(textoAusentes
            ? `Los clientes de ${textoAusentes} ya están todos en esta planilla.`
            : salteadosAusentes > 0
              ? `Los clientes de los choferes que cubre no van los ${NOMBRES_DIAS[diaDeLaPlanilla()]}.`
              : 'Los choferes que cubre este chofer no tienen plantilla precargada para este turno.')
          setCargandoPlantilla(false)
          return
        }
        // Se usan primero las filas vacías (sin mover las filas que ya tienen datos) y después se agregan filas al final
        const levantes = datos.current.levantes
        let pendientes = [...aAgregar]
        for (let i = 0; i < levantes.length && pendientes.length; i++) {
          if (!levantes[i].cliente || !levantes[i].cliente.trim()) {
            levantes[i] = { ...levanteVacio(), cliente: pendientes.shift() }
          }
        }
        pendientes.forEach(cliente => levantes.push({ ...levanteVacio(), cliente }))
        setSnapshot(JSON.parse(JSON.stringify(datos.current)))
        programar(0)
        setAvisoPlantilla(`Se cargaron ${aAgregar.length} cliente${aAgregar.length !== 1 ? 's' : ''} de ${textoAusentes}${textoDia(salteadosAusentes)}.`)
        setTimeout(() => setAvisoPlantilla(''), 6000)
        setCargandoPlantilla(false)
        return
      }

      // Planilla vacía: lo propio + lo de los ausentes, sin repetir
      const { clientes: propios, salteados: salteadosPropios } = await leerPlantilla(choferId)
      const salteadosTotal = salteadosPropios + salteadosAusentes
      const vistos = new Set()
      const todos = []
      const agregar = c => { if (!vistos.has(clave(c))) { vistos.add(clave(c)); todos.push(c) } }
      propios.forEach(agregar)
      const cantPropios = todos.length
      plantillasAusentes.forEach(p => p.clientes.forEach(agregar))
      const cantAusentes = todos.length - cantPropios

      if (todos.length === 0) {
        setAvisoPlantilla(salteadosTotal > 0
          ? `Ningún cliente de la plantilla va los ${NOMBRES_DIAS[diaDeLaPlanilla()]}. No se cargó nada.`
          : 'No hay una plantilla precargada guardada para este chofer y turno. Podés crearla desde Admin → Retiros precargados.')
        setCargandoPlantilla(false)
        return
      }
      const nuevosLevantes = todos.map(cliente => ({ ...levanteVacio(), cliente }))
      // Si la plantilla tiene menos clientes que filas actuales, se completan con filas vacías
      while (nuevosLevantes.length < datos.current.levantes.length) {
        nuevosLevantes.push(levanteVacio())
      }
      datos.current.levantes = nuevosLevantes
      setSnapshot(JSON.parse(JSON.stringify(datos.current)))
      programar(0)
      setAvisoPlantilla(cantAusentes > 0
        ? `Se cargaron ${cantPropios} cliente${cantPropios !== 1 ? 's' : ''} propio${cantPropios !== 1 ? 's' : ''} + ${cantAusentes} de ${textoAusentes}${textoDia(salteadosTotal)}.`
        : `Se cargaron ${cantPropios} cliente${cantPropios !== 1 ? 's' : ''} de la plantilla${textoDia(salteadosTotal)}.`)
      setTimeout(() => setAvisoPlantilla(''), cantAusentes > 0 ? 6000 : 4000)
    } catch (e) {
      setAvisoPlantilla('Error al cargar la plantilla. Probá de nuevo.')
    }
    setCargandoPlantilla(false)
  }

  if (cargando || !snapshot) return <div style={{ padding:'40px', textAlign:'center' }}>Cargando...</div>
  if (esChofer && fecha === hoy() && !rec.cargado) return <div style={{ padding:'40px', textAlign:'center' }}>Cargando...</div>
  if (esChofer && fecha === hoy() && rec.pendiente) return <RecepcionCamioneta rec={rec} usuario={usuario} />

  const { entregas, levantes, clientesPuntuales, devoluciones } = snapshot
  const levantesChofer = levantes.map((l,i)=>({...l,_i:i})).filter(l=>l.cliente)
  const puntualesChofer = clientesPuntuales.map((l,i)=>({...l,_i:i})).filter(l=>l.cliente)
  const entregasChofer = entregas.map((e,i)=>({...e,_i:i})).filter(e=>e.remitente||e.destinatario)

  // Input no controlado que no pierde foco
  function Campo({ seccion, i, campo, delay=5000, type='text', disabled=false, placeholder='', alSalir }) {
    const initialValue = datos.current[seccion][i][campo]
    return (
      <input
        key={`${fecha}-${choferId}-${turno}-${seccion}-${i}-${campo}-${refreshKey}`}
        defaultValue={initialValue}
        disabled={disabled}
        type={type}
        placeholder={placeholder}
        style={disabled ? ISD : IS}
        onChange={ev => {
          datos.current[seccion][i][campo] = ev.target.value
          programar(delay)
        }}
        onBlur={alSalir}
      />
    )
  }

  function FilaLevante({ l, i, seccion, clienteEditable, oficina }) {
    const controlOk = snapshot[seccion][i]?.controlOk || false
    const fotos = snapshot[seccion][i]?.fotos || []
    const sinMerc = !!snapshot[seccion][i]?.sinMercaderia
    return (
      <>
      <div style={{ display:'grid', gridTemplateColumns:grillaRetiros, gap:'6px', marginBottom:'8px', alignItems:'end', background: controlOk ? '#e6ffed' : 'transparent', borderRadius:'8px', padding:'4px', boxSizing:'border-box' }}>
        <div>
          {clienteEditable ? (
            <SelectorCliente
              value={l.cliente}
              disabled={soloLectura}
              clientes={todosClientes}
              style={soloLectura ? ISD : IS}
              onSelect={(nombre) => set(seccion, i, 'cliente', nombre, 0)}
            />
          ) : (
            <div style={{...ISD, display:'flex', alignItems:'center'}}>{l.cliente}</div>
          )}
        </div>
        {verEstimado && <div><Campo seccion={seccion} i={i} campo="estPallets" type="number" delay={3000} disabled={soloLectura || !puedeEstimar} /></div>}
        {verEstimado && <div><Campo seccion={seccion} i={i} campo="estBultos" type="number" delay={3000} disabled={soloLectura || !puedeEstimar} /></div>}
        <div><Campo seccion={seccion} i={i} campo="bultos" type="number" delay={3000} disabled={soloLectura || sinMerc} placeholder={sinMerc ? 'Sin merc.' : ''} /></div>
        <div><Campo seccion={seccion} i={i} campo="palletDesarmar" type="number" delay={3000} disabled={soloLectura || sinMerc} /></div>
        <div><Campo seccion={seccion} i={i} campo="comChofer" delay={5000} disabled={soloLectura && !esChofer} placeholder="..." /></div>
        <div><Campo seccion={seccion} i={i} campo="comOficina" delay={5000} disabled={!esOficina} placeholder="..." /></div>
        <div style={{ display:'flex', justifyContent:'center', alignItems:'center' }}>
          {oficina ? (
            <button
              onClick={() => { set(seccion, i, 'controlOk', !datos.current[seccion][i].controlOk, 0) }}
              title="Control oficina"
              style={{ width:'36px', height:'36px', borderRadius:'50%', border:`2px solid ${controlOk?'#3182ce':'#ddd'}`, background:controlOk?'#3182ce':'white', color:controlOk?'white':'#aaa', cursor:'pointer', fontSize:'16px', display:'flex', alignItems:'center', justifyContent:'center' }}>
              ✓
            </button>
          ) : (
            <div style={{ width:'36px', height:'36px', borderRadius:'50%', border:`2px solid ${controlOk?'#3182ce':'#ddd'}`, background:controlOk?'#3182ce':'white', display:'flex', alignItems:'center', justifyContent:'center', fontSize:'16px', color:controlOk?'white':'#ddd' }}>
              ✓
            </div>
          )}
        </div>
      </div>
      {(fotos.length > 0 || sinMerc) && (
        <div style={{ margin:'-4px 0 12px 4px', display:'flex', gap:'8px', alignItems:'center', flexWrap:'wrap' }}>
          {sinMerc && (
            <span style={{ background:'#feebc8', color:'#9c4221', border:'1px solid #f6ad55', borderRadius:'12px', padding:'3px 10px', fontSize:'12px', fontWeight:'600' }}>
              🚫 Sin mercadería (lo marcó el chofer)
            </span>
          )}
          {fotos.length > 0 && <BotonVerFotos fotos={fotos} onAbrir={() => setFotosAbiertas({ fotos, titulo: l.cliente })} />}
        </div>
      )}
      </>
    )
  }

  function HeaderLevante() {
    return (
      <div style={{ display:'grid', gridTemplateColumns:grillaRetiros, gap:'6px', marginBottom:'4px' }}>
        {titulosRetiros.map(h => <label key={h} style={LS}>{h}</label>)}
      </div>
    )
  }

  // Tarjeta vertical para la vista del chofer en celular — un cliente por tarjeta.
  // El layout en tabla (FilaLevante) sigue siendo el que usa la oficina en pantallas grandes.
  function TarjetaLevanteChofer({ l, i, seccion }) {
    return (
      <div style={{
        background: l.controlOk ? '#e6ffed' : '#f8f9fa', border: `1px solid ${l.controlOk ? '#a3e8b8' : '#e2e8f0'}`, borderRadius:'10px',
        padding:'14px', marginBottom:'12px'
      }}>
        <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom:'12px' }}>
          <span style={{ fontWeight:'700', fontSize:'16px', color:'#1a1a2e' }}>{l.cliente}</span>
          {l.sinMercaderia && !l.controlOk && (
            <span style={{ background:'#dd6b20', color:'white', borderRadius:'12px', padding:'2px 10px', fontSize:'11px', fontWeight:'600' }}>
              Sin mercadería
            </span>
          )}
          {l.controlOk && (
            <span style={{ background:'#3182ce', color:'white', borderRadius:'12px', padding:'2px 10px', fontSize:'11px', fontWeight:'600' }}>
              ✓ Controlado
            </span>
          )}
        </div>

        {textoEstimado(l) && (
          <div style={{ marginBottom:'12px', padding:'8px 12px', background:'#ebf8ff', border:'1px solid #90cdf4', borderRadius:'8px', fontSize:'15px', color:'#2c5282' }}>
            📦 <strong>Carga estimada:</strong> {textoEstimado(l)}
          </div>
        )}

        <div style={{ display:'grid', gridTemplateColumns:'1fr 1fr', gap:'10px', marginBottom:'10px' }}>
          <div>
            <label style={LS}>Bultos</label>
            <Campo seccion={seccion} i={i} campo="bultos" type="number" delay={3000} disabled={soloLectura || !!l.sinMercaderia} placeholder={l.sinMercaderia ? 'Sin mercadería' : ''} />
          </div>
          <div>
            <label style={LS}>Pallets a desarmar</label>
            <Campo seccion={seccion} i={i} campo="palletDesarmar" type="number" delay={3000} disabled={soloLectura || !!l.sinMercaderia} />
          </div>
        </div>

        <div>
          <label style={LS}>Comentario</label>
          <Campo seccion={seccion} i={i} campo="comChofer" delay={5000} disabled={soloLectura} placeholder="Agregar comentario..." />
        </div>

        {l.comOficina && (
          <div style={{ marginTop:'10px', padding:'8px 10px', background:'#fff8e1', borderRadius:'6px', fontSize:'13px', color:'#8a6d00' }}>
            <strong>Oficina:</strong> {l.comOficina}
          </div>
        )}

        {seccion === 'clientesPuntuales' && <InfoOrdenChofer l={l} />}
        {seccion === 'clientesPuntuales' && veComCoord(l) && (
          <div style={{ marginTop:'10px', padding:'10px 12px', background:'#faf5ff', border:'1px solid #d6bcfa', borderRadius:'8px', fontSize:'15px', color:'#44337a' }}>
            📝 <strong>Coordinador:</strong> {l.comCoord}
          </div>
        )}
        {seccion === 'clientesPuntuales' && <BotonComoLlegar l={l} />}

        <FotosChofer
          fotos={l.fotos}
          uidActual={usuario.uid}
          puedeEditar={!soloLectura}
          subiendo={!!subiendoFoto[`${seccion}-${i}`]}
          error={errorFoto[`${seccion}-${i}`]}
          onSacar={() => sacarFoto(seccion, i)}
          onBorrar={foto => borrarFoto(seccion, i, foto)}
          onAbrir={() => setFotosAbiertas({ fotos: l.fotos || [], titulo: l.cliente })}
          sinMercaderia={!!l.sinMercaderia}
          onSinMercaderia={seccion === 'levantes' ? () => marcarSinMercaderia(seccion, i) : undefined}
        />
      </div>
    )
  }

  return (
    <div style={{ padding:'clamp(12px,4vw,24px)', paddingBottom: soloLectura ? undefined : '90px', maxWidth:'1100px', margin:'0 auto' }}>
      {/* Header */}
      <div style={{ display:'flex', alignItems:'center', gap:'10px', marginBottom:'20px', flexWrap:'wrap' }}>
        <button onClick={() => salirSeguro(() => navigate('/'))} style={{ background:'none', border:'none', cursor:'pointer', fontSize:'20px', padding:'4px' }}>←</button>
        <div>
          <h2 style={{ margin:0, color:'#1a1a2e', fontSize:'clamp(17px,4.5vw,22px)' }}>{nombreChofer}</h2>
          <div style={{ fontSize:'13px', color:'#888' }}>{fecha}</div>
        </div>
        {soloLectura && (
          <span style={{ background:'#fff3cd', color:'#856404', padding:'4px 12px', borderRadius:'20px', fontSize:'12px', fontWeight:'600' }}>
            Solo lectura
          </span>
        )}
        <div style={{ marginLeft:'auto', display:'flex', alignItems:'center', gap:'10px', flexWrap:'wrap' }}>
          <div style={{ display:'flex', gap:'6px' }}>
            {['mañana','tarde'].map(t => (
              <button key={t} onClick={() => { if (t !== turno) salirSeguro(() => setTurno(t)) }}
                style={{ padding:'10px 16px', borderRadius:'8px', border:'none', cursor:'pointer', fontWeight:'600', fontSize:'14px', background:turno===t?'#1a1a2e':'#e2e8f0', color:turno===t?'white':'#444' }}>
                {t.charAt(0).toUpperCase()+t.slice(1)}
              </button>
            ))}
          </div>
        </div>
      </div>

      {esOficina && <CamionetaDelTurno asign={asign} fecha={fecha} turno={turno} choferId={choferId} usuario={usuario} />}

      {/* ENTREGAS oficina */}
      {esOficina && (
        <div style={{ background:'white', borderRadius:'12px', padding:'20px', marginBottom:'20px', boxShadow:'0 1px 4px rgba(0,0,0,0.06)' }}>
          <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom:'16px' }}>
            <h3 style={{ margin:0, color:'#1a1a2e' }}>Entregas</h3>
            <button onClick={() => {
              const nueva = entregaVacia()
              filasSinConfirmar.current.add(nueva.id)
              datos.current.entregas = [...datos.current.entregas, nueva]
              setSnapshot(JSON.parse(JSON.stringify(datos.current)))
              programar(0)
            }}
              style={{ padding:'6px 14px', background:'#ebf8ff', color:'#3182ce', border:'1px solid #3182ce', borderRadius:'8px', fontSize:'13px', fontWeight:'700', cursor:'pointer' }}>
              + Agregar entrega
            </button>
          </div>
          {entregas.map((e, i) => (
            <div key={i} style={{ display:'grid', gridTemplateColumns:'1fr 1fr 100px 80px 110px 1fr 80px 32px', gap:'8px', marginBottom:'10px', alignItems:'end', background: snapshot.entregas[i]?.remitoOk ? '#e6ffed' : snapshot.entregas[i]?.ok ? '#fffde7' : 'transparent', borderRadius:'8px', padding:'4px', boxSizing:'border-box' }}>
              <div>{i===0&&<label style={LS}>Remitente</label>}<Campo seccion="entregas" i={i} campo="remitente" delay={5000} /></div>
              <div>{i===0&&<label style={LS}>Destinatario</label>}<Campo seccion="entregas" i={i} campo="destinatario" delay={5000} /></div>
              <div>{i===0&&<label style={LS}>A cobrar</label>}<Campo seccion="entregas" i={i} campo="aCobrar" delay={5000} /></div>
              <div>{i===0&&<label style={LS}>Bultos</label>}<Campo seccion="entregas" i={i} campo="bultos" type="number" delay={3000} /></div>
              <div>{i===0&&<label style={LS}>N° remito</label>}<Campo seccion="entregas" i={i} campo="remito" delay={5000} /></div>
              <div>{i===0&&<label style={LS}>Comentarios</label>}<Campo seccion="entregas" i={i} campo="comentarios" delay={5000} /></div>
              {/* Si la cargó un supervisor (pantalla "Cargar entregas"), se avisa para no cargarla dos veces */}
              {e.cargadoPor && (
                <div style={{ gridColumn:'1 / -1', order:99, fontSize:'11px', color:'#6b46c1', fontWeight:'600', marginTop:'-4px' }}>
                  📱 Cargó {e.cargadoPor}
                </div>
              )}
              <div style={{ display:'flex', flexDirection:'column', alignItems:'center', gap:'4px' }}>
                {i===0&&<label style={{...LS, textAlign:'center', whiteSpace:'nowrap'}}>Chofer / Remito</label>}
                <div style={{ display:'flex', gap:'4px', alignItems:'center' }}>
                  {/* Check amarillo del chofer (solo lectura para oficina) */}
                  <div
                    title="Chofer marcó OK"
                    style={{ width:'32px', height:'32px', borderRadius:'50%', border:`2px solid ${snapshot.entregas[i]?.ok ? '#f59e0b' : '#ddd'}`, background: snapshot.entregas[i]?.ok ? '#fef3c7' : 'white', color: snapshot.entregas[i]?.ok ? '#f59e0b' : '#ccc', fontSize:'15px', display:'flex', alignItems:'center', justifyContent:'center', flexShrink:0 }}>
                    ✓
                  </div>
                  {/* Check verde de oficina — remito firmado recibido */}
                  <button
                    onClick={() => {
                      const nuevoValor = !datos.current.entregas[i].remitoOk
                      set('entregas', i, 'remitoOk', nuevoValor, 0)
                      setRemitoOkStates(prev => { const n=[...prev]; n[i]=nuevoValor; return n })
                    }}
                    title="Remito firmado recibido"
                    style={{ width:'32px', height:'32px', borderRadius:'50%', border:`2px solid ${snapshot.entregas[i]?.remitoOk ? '#38a169' : '#ddd'}`, background: snapshot.entregas[i]?.remitoOk ? '#38a169' : 'white', color: snapshot.entregas[i]?.remitoOk ? 'white' : '#aaa', cursor:'pointer', fontSize:'15px', display:'flex', alignItems:'center', justifyContent:'center', flexShrink:0 }}>
                    ✓
                  </button>
                </div>
              </div>
              <div style={{ display:'flex', alignItems:'flex-end', paddingBottom:'2px' }}>
                {i===0&&<div style={{ height:'20px' }}/>}
                {datos.current.entregas.length > 1 && (
                  <button onClick={() => {
                    filasSinConfirmar.current.delete(datos.current.entregas[i].id)
                    datos.current.entregas = datos.current.entregas.filter((_, idx) => idx !== i)
                    setSnapshot(JSON.parse(JSON.stringify(datos.current)))
                    programar(0)
                  }}
                    title="Quitar fila"
                    style={{ width:'28px', height:'28px', background:'none', border:'none', color:'#ccc', fontSize:'18px', cursor:'pointer', padding:0, display:'flex', alignItems:'center', justifyContent:'center' }}>
                    ✕
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* ENTREGAS chofer */}
      {esChofer && entregasChofer.length > 0 && (
        <div style={{ background:'white', borderRadius:'12px', padding:'20px', marginBottom:'20px', boxShadow:'0 1px 4px rgba(0,0,0,0.06)' }}>
          <h3 style={{ margin:'0 0 16px', color:'#1a1a2e' }}>Entregas</h3>

          {/* Tarjetas — mobile */}
          <div className="berro-tarjetas-chofer">
            {entregasChofer.map(e => {
              const i = e._i
              return (
                <div key={i} style={{ background: okStates[i] ? '#fffde7' : '#f8f9fa', border: `1px solid ${okStates[i] ? '#fcd34d' : '#e2e8f0'}`, borderRadius:'10px', padding:'14px', marginBottom:'12px' }}>
                  <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom:'10px' }}>
                    <span style={{ fontWeight:'700', fontSize:'15px', color:'#1a1a2e' }}>{e.remitente} → {e.destinatario}</span>
                    <button disabled={soloLectura}
                      onClick={() => { set('entregas', i, 'ok', !datos.current.entregas[i].ok, 0); setOkStates(prev => { const n=[...prev]; n[i]=!n[i]; return n }) }}
                      style={{ width:'36px', height:'36px', flexShrink:0, borderRadius:'50%', border:`2px solid ${okStates[i]?'#f59e0b':'#ddd'}`, background:okStates[i]?'#fef3c7':'white', color:okStates[i]?'#f59e0b':'#aaa', cursor:soloLectura?'not-allowed':'pointer', fontSize:'16px', display:'flex', alignItems:'center', justifyContent:'center' }}>
                      ✓
                    </button>
                  </div>
                  <div style={{ display:'grid', gridTemplateColumns:'1fr 1fr', gap:'8px', marginBottom:'10px', fontSize:'13px', color:'#666' }}>
                    <div><strong>A cobrar:</strong> {e.aCobrar || '-'}</div>
                    <div><strong>Bultos:</strong> {e.bultos || '-'}</div>
                    <div><strong>N° remito:</strong> {e.remito || '-'}</div>
                  </div>
                  <label style={LS}>Comentario</label>
                  <Campo seccion="entregas" i={i} campo="comentarios" delay={5000} disabled={soloLectura} placeholder="Comentario..." />
                </div>
              )
            })}
          </div>

          {/* Tabla — desktop */}
          <div className="berro-tabla-chofer" style={{ overflowX:'auto' }}>
            <div style={{ display:'grid', gridTemplateColumns:'1fr 1fr 100px 80px 110px 1fr 60px', gap:'8px', marginBottom:'4px' }}>
              {['Remitente','Destinatario','A cobrar','Bultos','N° remito','Comentarios','OK'].map(h=><label key={h} style={LS}>{h}</label>)}
            </div>
            {entregasChofer.map(e => {
              const i = e._i
              return (
                <div key={i} style={{ display:'grid', gridTemplateColumns:'1fr 1fr 100px 80px 110px 1fr 60px', gap:'8px', marginBottom:'8px', alignItems:'center', background: okStates[i] ? '#fffde7' : 'transparent', borderRadius:'8px', padding:'4px', boxSizing:'border-box' }}>
                  <div style={{...ISD, display:'flex', alignItems:'center'}}>{e.remitente}</div>
                  <div style={{...ISD, display:'flex', alignItems:'center'}}>{e.destinatario}</div>
                  <div style={{...ISD, display:'flex', alignItems:'center'}}>{e.aCobrar}</div>
                  <div style={{...ISD, display:'flex', alignItems:'center'}}>{e.bultos}</div>
                  <div style={{...ISD, display:'flex', alignItems:'center'}}>{e.remito}</div>
                  <Campo seccion="entregas" i={e._i} campo="comentarios" delay={5000} disabled={soloLectura} placeholder="Comentario..." />
                  <div style={{ display:'flex', justifyContent:'center' }}>
                    <button disabled={soloLectura}
                      onClick={() => { set('entregas', i, 'ok', !datos.current.entregas[i].ok, 0); setOkStates(prev => { const n=[...prev]; n[i]=!n[i]; return n }) }}
                      style={{ width:'36px', height:'36px', borderRadius:'50%', border:`2px solid ${okStates[i]?'#f59e0b':'#ddd'}`, background:okStates[i]?'#fef3c7':'white', color:okStates[i]?'#f59e0b':'#aaa', cursor:soloLectura?'not-allowed':'pointer', fontSize:'16px', display:'flex', alignItems:'center', justifyContent:'center' }}>
                      ✓
                    </button>
                  </div>
                </div>
              )
            })}
          </div>
        </div>
      )}


      {/* LEVANTES */}
      <div style={{ background:'white', borderRadius:'12px', padding:'20px', marginBottom:'20px', boxShadow:'0 1px 4px rgba(0,0,0,0.06)', ...(bloqueado ? BLOQUEADO : {}) }}>
        <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom:'12px', flexWrap:'wrap', gap:'10px' }}>
          <h3 style={{ margin:0, color:'#1a1a2e' }}>Levantes</h3>
          {esOficina && (
            <button onClick={cargarPlantillaPrecargada} disabled={cargandoPlantilla}
              style={{ padding:'8px 16px', background:'#ebf8ff', color:'#3182ce', border:'1px solid #3182ce', borderRadius:'8px', fontSize:'13px', fontWeight:'600', cursor: cargandoPlantilla ? 'not-allowed' : 'pointer' }}>
              {cargandoPlantilla ? 'Cargando...' : '📋 Cargar planilla precargada'}
            </button>
          )}
        </div>
        {avisoPlantilla && (
          <div style={{ background: avisoPlantilla.startsWith('Se cargaron') ? '#e6ffed' : '#fff3cd', color: avisoPlantilla.startsWith('Se cargaron') ? '#276749' : '#856404', padding:'10px 14px', borderRadius:'8px', fontSize:'13px', marginBottom:'14px' }}>
            {avisoPlantilla}
          </div>
        )}
        {esOficina && <div style={{ overflowX:'auto' }}><HeaderLevante />{levantes.map((l,i)=><FilaLevante key={i} l={l} i={i} seccion="levantes" clienteEditable={true} oficina={true} />)}</div>}
        {esChofer && (levantesChofer.length===0
          ? <p style={{ color:'#888', fontSize:'14px' }}>No hay clientes cargados para este turno todavía.</p>
          : <>
              {/* Tarjetas — vista mobile del chofer */}
              <div className="berro-tarjetas-chofer">
                {levantesChofer.map(l => <TarjetaLevanteChofer key={l._i} l={l} i={l._i} seccion="levantes" />)}
              </div>
              {/* Tabla — vista desktop del chofer */}
              <div className="berro-tabla-chofer" style={{ overflowX:'auto' }}>
                <HeaderLevante />
                {levantesChofer.map(l=><FilaLevante key={l._i} l={l} i={l._i} seccion="levantes" clienteEditable={false} oficina={false} />)}
              </div>
            </>
        )}
      </div>

      {/* CLIENTES PUNTUALES oficina */}
      {esOficina && (
        <div style={{ background:'white', borderRadius:'12px', padding:'20px', marginBottom:'20px', boxShadow:'0 1px 4px rgba(0,0,0,0.06)', overflowX:'auto', ...(bloqueado ? BLOQUEADO : {}) }}>
          <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom:'12px', flexWrap:'wrap', gap:'10px' }}>
            <h3 style={{ margin:0, color:'#1a1a2e' }}>Clientes puntuales</h3>
            {puedeTraerOrden && !soloLectura && (
              <button onClick={abrirOrdenesParaTraer}
                style={{ padding:'8px 16px', background:'#ebf8ff', color:'#3182ce', border:'1px solid #3182ce', borderRadius:'8px', fontSize:'13px', fontWeight:'600', cursor:'pointer' }}>
                📄 Traer orden de retiro
              </button>
            )}
          </div>
          {avisoPuntual && (
            <div style={{ background: avisoPuntual.startsWith('Se cargó') ? '#e6ffed' : '#fff3cd', color: avisoPuntual.startsWith('Se cargó') ? '#276749' : '#856404', padding:'10px 14px', borderRadius:'8px', fontSize:'13px', marginBottom:'14px' }}>
              {avisoPuntual}
            </div>
          )}
          <div style={{ display:'grid', gridTemplateColumns:grillaRetiros, gap:'6px', marginBottom:'4px' }}>
            {titulosRetiros.map(h=><label key={h} style={LS}>{h}</label>)}
          </div>
          {clientesPuntuales.map((l,i) => (
            <div key={i}>
            <div style={{ display:'grid', gridTemplateColumns:grillaRetiros, gap:'6px', marginBottom:'8px', alignItems:'end', background: snapshot.clientesPuntuales[i]?.controlOk ? '#e6ffed' : 'transparent', borderRadius:'8px', padding:'4px', boxSizing:'border-box' }}>
              <Campo seccion="clientesPuntuales" i={i} campo="cliente" delay={5000} placeholder="Nombre cliente" />
              {verEstimado && <Campo seccion="clientesPuntuales" i={i} campo="estPallets" type="number" delay={3000} disabled={!puedeEstimar} />}
              {verEstimado && <Campo seccion="clientesPuntuales" i={i} campo="estBultos" type="number" delay={3000} disabled={!puedeEstimar} />}
              <Campo seccion="clientesPuntuales" i={i} campo="bultos" type="number" delay={3000} />
              <Campo seccion="clientesPuntuales" i={i} campo="palletDesarmar" type="number" delay={3000} />
              <Campo seccion="clientesPuntuales" i={i} campo="comChofer" delay={5000} placeholder="..." />
              <Campo seccion="clientesPuntuales" i={i} campo="comOficina" delay={5000} placeholder="..." />
              <div style={{ display:'flex', justifyContent:'center', alignItems:'center' }}>
                <button
                  onClick={() => tildarPuntual(i)}
                  title="Control oficina"
                  style={{ width:'36px', height:'36px', borderRadius:'50%', border:`2px solid ${snapshot.clientesPuntuales[i]?.controlOk?'#3182ce':'#ddd'}`, background:snapshot.clientesPuntuales[i]?.controlOk?'#3182ce':'white', color:snapshot.clientesPuntuales[i]?.controlOk?'white':'#aaa', cursor:'pointer', fontSize:'16px', display:'flex', alignItems:'center', justifyContent:'center' }}>
                  ✓
                </button>
              </div>
            </div>
            {l.fotos?.length > 0 && (
              <div style={{ margin:'-4px 0 12px 4px' }}>
                <BotonVerFotos fotos={l.fotos} onAbrir={() => setFotosAbiertas({ fotos: l.fotos, titulo: l.cliente })} />
              </div>
            )}
            {(puedeTraerOrden ?(l.cliente || l.ordenRetiroId) : (l.spp || veComCoord(l) || l.ordenRetiroId)) && (
              <div style={{ display:'flex', gap:'10px 16px', flexWrap:'wrap', alignItems:'center', background:'#faf5ff', border:'1px solid #d6bcfa', borderRadius:'8px', padding:'8px 12px', margin:'-2px 0 14px' }}>
                <div style={{ display:'flex', alignItems:'center', gap:'8px' }}>
                  <span style={{ fontSize:'13px', fontWeight:'700', color:'#553c9a', whiteSpace:'nowrap' }}>💵 SPP</span>
                  {l.presupuestoEnSistema
                    ? <span style={{ fontSize:'15px', color:'#1a1a2e' }}>
                        <b>Presupuestado en sistema</b>
                        {l.presupuestoNombre && <> · a nombre de <b>{l.presupuestoNombre}</b></>}
                      </span>
                    : puedeTraerOrden
                      ? <div style={{ width:'120px' }}><Campo seccion="clientesPuntuales" i={i} campo="spp" delay={3000} placeholder="—" alSalir={() => sincronizarSpp(i)} /></div>
                      : <span style={{ fontSize:'15px', fontWeight:'700', color:'#1a1a2e' }}>{l.spp || '—'}</span>}
                </div>
                <div style={{ display:'flex', alignItems:'center', gap:'8px', flex:'1 1 280px', minWidth:0, flexWrap:'wrap' }}>
                  <span style={{ fontSize:'13px', fontWeight:'700', color:'#553c9a', whiteSpace:'nowrap' }}>📝 Com. coordinador</span>
                  {puedeTraerOrden
                    ? <div style={{ flex:1 }}><Campo seccion="clientesPuntuales" i={i} campo="comCoord" delay={5000} placeholder="Ej: mercadería a retirar" /></div>
                    : <span style={{ fontSize:'15px', color:'#1a1a2e' }}>{veComCoord(l) ? l.comCoord : '—'}</span>}
                  {puedeTraerOrden && (
                    <div style={{ display:'flex', alignItems:'center', gap:'4px', flexShrink:0 }}>
                      <span style={{ fontSize:'12px', color:'#553c9a', whiteSpace:'nowrap' }}>Lo ve:</span>
                      {[['ambos','Ambos'],['chofer','Chofer'],['oficina','Oficina']].map(([valor, texto]) => {
                        const elegido = (l.comCoordPara || 'ambos') === valor
                        return (
                          <button key={valor} type="button" disabled={soloLectura}
                            onClick={() => set('clientesPuntuales', i, 'comCoordPara', valor, 0)}
                            style={{ padding:'5px 10px', borderRadius:'6px', fontSize:'12px', fontWeight:'600', cursor:'pointer', whiteSpace:'nowrap',
                              border:`1px solid ${elegido ? '#553c9a' : '#d6bcfa'}`, background: elegido ? '#553c9a' : 'white', color: elegido ? 'white' : '#553c9a' }}>
                            {texto}
                          </button>
                        )
                      })}
                    </div>
                  )}
                </div>
                {(l.ordenDest || l.ordenObs) && (
                  <div style={{ flexBasis:'100%', display:'flex', gap:'6px 16px', flexWrap:'wrap', fontSize:'14px' }}>
                    {l.ordenDest && <span style={{ color:'#22543d' }}>👤 <strong>Destinatario:</strong> {l.ordenDest}</span>}
                    {l.ordenObs && <span style={{ color:'#7b341e' }}>⚠️ <strong>Observaciones:</strong> {l.ordenObs}</span>}
                  </div>
                )}
                {l.ordenRetiroId && (
                  <div style={{ flexBasis:'100%', fontSize:'12px', color:'#2b6cb0' }}>
                    📄 Orden de retiro — {l.controlOk ? 'marcada como hecha en Retiros puntuales' : 'al ponerle el ✓ se marca como hecha en Retiros puntuales'}
                  </div>
                )}
              </div>
            )}
            </div>
          ))}
        </div>
      )}

      {/* Ventana para elegir la orden de retiro */}
      {ordenesParaTraer !== null && (
        <div onClick={() => setOrdenesParaTraer(null)}
          style={{ position:'fixed', inset:0, background:'rgba(0,0,0,0.45)', zIndex:300, display:'flex', alignItems:'flex-start', justifyContent:'center', padding:'40px 12px', overflowY:'auto' }}>
          <div onClick={ev => ev.stopPropagation()}
            style={{ background:'white', borderRadius:'12px', padding:'18px', width:'min(560px, 100%)', boxSizing:'border-box', boxShadow:'0 8px 24px rgba(0,0,0,0.25)' }}>
            <div style={{ display:'flex', justifyContent:'space-between', alignItems:'center', marginBottom:'6px' }}>
              <h3 style={{ margin:0, color:'#1a1a2e' }}>📄 Traer orden de retiro</h3>
              <button onClick={() => setOrdenesParaTraer(null)} style={{ background:'none', border:'none', fontSize:'22px', cursor:'pointer', color:'#666' }}>×</button>
            </div>
            <p style={{ margin:'0 0 14px', fontSize:'13px', color:'#666' }}>
              Elegí la orden para cargarla en Clientes puntuales de {nombreChofer || 'este chofer'} ({turno}).
            </p>
            {ordenesParaTraer === 'cargando' && <p style={{ color:'#888' }}>Cargando…</p>}
            {ordenesParaTraer === 'error' && <p style={{ color:'#c53030' }}>No se pudieron cargar las órdenes. Revisá la conexión y probá de nuevo.</p>}
            {Array.isArray(ordenesParaTraer) && ordenesParaTraer.length === 0 && (
              <p style={{ color:'#666' }}>No hay órdenes pendientes para asignar. Las que ya están en la planilla de algún chofer no aparecen acá.</p>
            )}
            {Array.isArray(ordenesParaTraer) && ordenesParaTraer.map(o => {
              const cuando = etiquetaCuando(o)
              return (
                <button key={o.id} onClick={() => traerOrden(o)}
                  style={{ display:'block', width:'100%', textAlign:'left', background:'#f8f9fa', border:'1px solid #e2e8f0', borderLeft:`5px solid ${cuando.color}`, borderRadius:'10px', padding:'12px', marginBottom:'10px', cursor:'pointer', fontFamily:'inherit' }}>
                  <span style={{ display:'inline-block', fontSize:'12px', fontWeight:'600', color:cuando.color, background:cuando.fondo, padding:'2px 8px', borderRadius:'999px' }}>{cuando.texto}</span>
                  <div style={{ fontSize:'16px', fontWeight:'700', color:'#1a1a2e', marginTop:'4px' }}>📍 {o.empresaRetiro || 'Sin empresa'}</div>
                  {o.dirRetiro && <div style={{ fontSize:'13px', color:'#555' }}>{o.dirRetiro}</div>}
                  <div style={{ fontSize:'13px', color:'#555', marginTop:'2px' }}>
                    Para: {o.destNombre || '—'}{o.destLocalidad ? ` · ${o.destLocalidad}` : ''}
                  </div>
                  {o.articulos?.length > 0 && <div style={{ fontSize:'13px', color:'#555' }}>📦 {o.articulos.join(' · ')}</div>}
                </button>
              )
            })}
          </div>
        </div>
      )}

      {/* CLIENTES PUNTUALES chofer */}
      {esChofer && puntualesChofer.length > 0 && (
        <div style={{ background:'white', borderRadius:'12px', padding:'20px', marginBottom:'20px', boxShadow:'0 1px 4px rgba(0,0,0,0.06)' }}>
          <h3 style={{ margin:'0 0 16px', color:'#1a1a2e' }}>Clientes puntuales</h3>
          <div className="berro-tarjetas-chofer">
            {puntualesChofer.map(l => <TarjetaLevanteChofer key={l._i} l={l} i={l._i} seccion="clientesPuntuales" />)}
          </div>
          <div className="berro-tabla-chofer" style={{ overflowX:'auto' }}>
            <HeaderLevante />
            {puntualesChofer.map(l => (
              <div key={l._i}>
                <FilaLevante l={l} i={l._i} seccion="clientesPuntuales" clienteEditable={false} oficina={false} />
                {(veComCoord(l) || l.ordenDir || l.ordenMaps || l.ordenDest || l.ordenObs) && (
                  <div style={{ background:'#faf5ff', border:'1px solid #d6bcfa', borderRadius:'8px', padding:'8px 12px', margin:'-2px 0 14px', maxWidth:'480px' }}>
                    <InfoOrdenChofer l={l} />
                    {veComCoord(l) && <div style={{ fontSize:'14px', color:'#44337a' }}>📝 <strong>Coordinador:</strong> {l.comCoord}</div>}
                    <BotonComoLlegar l={l} />
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* DEVOLUCIÓN PALLETS */}
      <div style={{ background:'white', borderRadius:'12px', padding:'20px', marginBottom:'20px', boxShadow:'0 1px 4px rgba(0,0,0,0.06)' }}>
        <h3 style={{ margin:'0 0 16px', color:'#1a1a2e' }}>Devolución de Pallets</h3>
        {devoluciones.map((d,i) => (
          <div key={i} style={{ display:'grid', gridTemplateColumns:'1fr 120px', gap:'8px', marginBottom:'10px', alignItems:'end' }}>
            <div>
              {i===0&&<label style={LS}>Cliente</label>}
              <SelectorCliente
                value={d.cliente}
                disabled={soloLectura}
                clientes={todosClientes}
                style={soloLectura ? ISD : IS}
                onSelect={(nombre) => set('devoluciones', i, 'cliente', nombre, 0)}
              />
            </div>
            <div>
              {i===0&&<label style={LS}>Cantidad</label>}
              <Campo seccion="devoluciones" i={i} campo="cantidad" type="number" delay={3000} disabled={soloLectura} />
            </div>
          </div>
        ))}
      </div>

      {!soloLectura && (
        <BarraGuardado store={estadoGuardado.current} mostrarBoton={esOficina} onGuardar={guardarAhora} />
      )}

      {/* Cámara para las fotos de mercadería (invisible; la abre el botón "📷 Sacar foto") */}
      <input ref={inputFotoRef} type="file" accept="image/*" capture="environment"
        onChange={alElegirFoto} style={{ display:'none' }} />

      {/* Fotos en grande */}
      {fotosAbiertas && (
        <VisorFotos fotos={fotosAbiertas.fotos} titulo={fotosAbiertas.titulo} onCerrar={() => setFotosAbiertas(null)} />
      )}

      <style>{`
        .berro-tarjetas-chofer { display: none; }
        .berro-tabla-chofer { display: block; }
        @media (max-width: 720px) {
          .berro-tarjetas-chofer { display: block; }
          .berro-tabla-chofer { display: none; }
        }
      `}</style>
    </div>
  )
}
