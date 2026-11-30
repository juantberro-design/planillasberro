import { useState, useEffect } from 'react'
import { useNavigate } from 'react-router-dom'
import { collection, getDocs, getDoc, addDoc, deleteDoc, updateDoc, doc, onSnapshot } from 'firebase/firestore'
import { db } from '../firebase'
import { hoyLocal, fechaLocal } from '../utils/fechas'
import { useAuth } from '../hooks/useAuth.jsx'
import AvisoCamionetas from '../components/AvisoCamionetas.jsx'
import AlertaReportes from '../components/AlertaReportes.jsx'
import { useAsignacion } from '../hooks/useAsignacion'
import { useRecepcion } from '../hooks/useRecepcion'
import RecepcionCamioneta, { CamionetaDelChofer } from '../components/RecepcionCamioneta.jsx'
import { filaSinCamioneta } from '../utils/vehiculos'
import { useGps } from '../hooks/useGps'
import { textoUnidad, cuandoTexto, mapaUrl } from '../utils/gps'

function hoy() {
  return hoyLocal()
}

// Antes de las 12:00 -> mañana, después -> tarde
function turnoActual() {
  return new Date().getHours() < 12 ? 'mañana' : 'tarde'
}

// Un levante/cliente puntual cuenta como "hecho" (para el número de la tarjeta) cuando el chofer cargó los bultos.
function levanteHecho(l) {
  return !!(l.cliente && l.bultos !== undefined && l.bultos !== null && String(l.bultos).trim() !== '')
}

// Un levante/cliente puntual está "confirmado" cuando la oficina le marcó el tilde azul de control.
// El color de la tarjeta (amarillo/verde) depende SOLO de esto.
// (Ya no se usan los horarios de llegada/salida: esa información ahora viene del GPS.)
function levanteConfirmado(l) {
  return !!(l.cliente && l.controlOk)
}

// Una entrega cuenta como "completa" si tiene remitente o destinatario Y la oficina confirmó el remito firmado
function entregaCompleta(e) {
  return !!((e.remitente || e.destinatario) && e.remitoOk)
}

function calcularProgreso(data) {
  const levantesConCliente = (data?.levantes || []).filter(l => l.cliente)
  const puntualesConCliente = (data?.clientesPuntuales || []).filter(l => l.cliente)
  const entregasConDatos = (data?.entregas || []).filter(e => e.remitente || e.destinatario)

  return {
    levantes: {
      hechos: levantesConCliente.filter(levanteHecho).length,
      confirmados: levantesConCliente.filter(levanteConfirmado).length,
      total: levantesConCliente.length
    },
    puntuales: {
      hechos: puntualesConCliente.filter(levanteHecho).length,
      confirmados: puntualesConCliente.filter(levanteConfirmado).length,
      total: puntualesConCliente.length
    },
    entregas: { hechos: entregasConDatos.filter(entregaCompleta).length, total: entregasConDatos.length }
  }
}

function ProgresoLinea({ label, valor, colorFijo }) {
  if (valor.total === 0) return null
  const completo = valor.hechos === valor.total
  const color = colorFijo || (completo ? '#38a169' : '#444')
  return (
    <div style={{ fontSize: '11px', fontWeight: '700', color, whiteSpace: 'nowrap' }}>
      {label} {valor.hechos}/{valor.total}
    </div>
  )
}

// Una planilla está "vacía" si no tiene ningún levante, puntual, entrega ni devolución cargada.
// Se usa para permitir borrar un chofer puntual solo cuando no se pierde nada.
function planillaVacia(data) {
  if (!data) return true
  const hayLevantes = (data.levantes || []).some(l => l.cliente)
  const hayPuntuales = (data.clientesPuntuales || []).some(l => l.cliente)
  const hayEntregas = (data.entregas || []).some(e => e.remitente || e.destinatario)
  const hayDevoluciones = (data.devoluciones || []).some(d => d.cliente || d.cantidad)
  return !(hayLevantes || hayPuntuales || hayEntregas || hayDevoluciones)
}

// Para el color de la tarjeta: en levantes y puntuales cuenta el tilde de oficina (confirmados);
// en entregas sigue contando el OK del remito.
function parteLista(p) {
  const listos = p.confirmados !== undefined ? p.confirmados : p.hechos
  return listos === p.total
}

// Color de la tarjeta del chofer:
//  - 'verde':    tiene algo asignado y TODO está listo (levantes, puntuales y entregas)
//  - 'amarillo': levantes y puntuales listos (tiene al menos uno), pero falta el OK de alguna entrega
//  - null:       cualquier otro caso (tarjeta blanca)
function estadoChofer(progreso) {
  if (!progreso) return null
  const { levantes, puntuales, entregas } = progreso
  const tieneAlgo = levantes.total + puntuales.total + entregas.total > 0
  if (!tieneAlgo) return null
  const retirosListos = parteLista(levantes) && parteLista(puntuales)
  if (retirosListos && parteLista(entregas)) return 'verde'
  if (retirosListos && levantes.total + puntuales.total > 0) return 'amarillo'
  return null
}

// ─── AUSENCIAS (faltas y licencias) ───
// Cada ausencia se guarda en la colección "ausencias" con un rango de fechas:
//   { choferId, choferNombre, tipo: 'falta' | 'licencia', desde: 'AAAA-MM-DD', hasta: 'AAAA-MM-DD',
//     turno: 'ambos' | 'mañana' | 'tarde', reemplazoId, reemplazoNombre, nota }
// reemplazoId: chofer que hace los retiros precargados del ausente en ese período (opcional).
// Un chofer está ausente un día y turno si ese día cae entre "desde" y "hasta" (incluidos)
// y la ausencia es de todo el día ("ambos") o de ese turno.
// Las ausencias viejas, sin campo turno, cuentan como todo el día.
// Las fechas AAAA-MM-DD se pueden comparar como texto, por eso alcanza con <= y >=.
function ausenciaCubreTurno(a, turno) {
  return !a.turno || a.turno === 'ambos' || a.turno === turno
}
function ausenciaEnFecha(ausencias, choferId, fecha, turno) {
  return ausencias.find(a =>
    a.choferId === choferId && a.desde <= fecha && a.hasta >= fecha && ausenciaCubreTurno(a, turno)
  ) || null
}

// Texto corto del turno de una ausencia: '' si es todo el día, ' (mañana)' o ' (tarde)' si es medio día
function textoTurnoAusencia(a) {
  return !a.turno || a.turno === 'ambos' ? '' : ` (${a.turno})`
}

// "2026-11-10" -> "10/11"
function fechaCorta(f) {
  const [, m, d] = f.split('-')
  return `${d}/${m}`
}

// Día anterior a una fecha AAAA-MM-DD
function diaAnterior(f) {
  const [y, m, d] = f.split('-').map(Number)
  return fechaLocal(new Date(y, m - 1, d - 1))
}

const NOMBRE_TIPO = { falta: 'Falta', licencia: 'Licencia' }

// Colores de cada estado: fondo, borde, texto principal y texto secundario
const COLORES_TARJETA = {
  verde:    { fondo: '#22A04B', borde: '#1C8A40', texto: 'white',   textoSuave: '#E3F5E8' },
  amarillo: { fondo: '#F6C744', borde: '#DDA916', texto: '#4A3500', textoSuave: '#6B5210' },
  blanco:   { fondo: 'white',   borde: '#e2e8f0', texto: '#1a1a2e', textoSuave: '#888' }
}

export default function Dashboard() {
  const { usuario } = useAuth()
  const navigate = useNavigate()

  const [fecha, setFecha] = useState(() => {
    return sessionStorage.getItem('dashboard_fecha') || hoy()
  })
  const [turno, setTurno] = useState(() => {
    return sessionStorage.getItem('dashboard_turno') || turnoActual()
  })

  function cambiarFecha(nuevaFecha) {
    sessionStorage.setItem('dashboard_fecha', nuevaFecha)
    setFecha(nuevaFecha)
  }

  function cambiarTurno(nuevoTurno) {
    sessionStorage.setItem('dashboard_turno', nuevoTurno)
    setTurno(nuevoTurno)
  }

  function irAHoy() {
    const fechaHoy = hoy()
    sessionStorage.setItem('dashboard_fecha', fechaHoy)
    setFecha(fechaHoy)
  }
  // Todos los choferes de la base: los fijos y los puntuales de cualquier día
  const [todosChoferes, setTodosChoferes] = useState([])
  const [progresoPorChofer, setProgresoPorChofer] = useState({}) // { choferId: { levantes, puntuales, entregas } }
  const [cargando, setCargando] = useState(true)
  const [cargandoProgreso, setCargandoProgreso] = useState(false)

  // Buscador
  const [busqueda, setBusqueda] = useState('')
  const [buscando, setBuscando] = useState(false)
  const [resultadosBusqueda, setResultadosBusqueda] = useState(null)

  // Chofer puntual (contratado por un día y turno)
  const [mostrarAgregarPuntual, setMostrarAgregarPuntual] = useState(false)
  const [nombrePuntual, setNombrePuntual] = useState('')
  const [guardandoPuntual, setGuardandoPuntual] = useState(false)
  const [avisoPuntual, setAvisoPuntual] = useState('')
  // La mayoría de los puntuales vienen con su vehículo: por eso arranca marcado
  const [puntualPropio, setPuntualPropio] = useState(true)

  // Ausencias
  const [ausencias, setAusencias] = useState([])
  const [mostrarAusentes, setMostrarAusentes] = useState(false)
  const [mostrarVentanaAusencias, setMostrarVentanaAusencias] = useState(false)
  const [formAusencia, setFormAusencia] = useState({ choferId: '', tipo: 'falta', desde: '', hasta: '', turno: 'ambos', reemplazoId: '', nota: '' })
  const [guardandoAusencia, setGuardandoAusencia] = useState(false)
  const [avisoAusencia, setAvisoAusencia] = useState('')

  const esChofer = usuario.rol === 'chofer'
  const esOficina = ['admin', 'operador', 'coordinador'].includes(usuario.rol)
  // Solo el admin y el coordinador pueden marcar o quitar ausencias
  const puedeMarcarAusencias = ['admin', 'coordinador'].includes(usuario.rol)
  // Camionetas del turno: para marcar en la tarjeta a los choferes que no tienen ninguna
  const asign = useAsignacion(fecha, turno, esOficina)
  // Chofer: su camioneta de ahora y si ya contestó "¿Está todo bien?" hoy
  const rec = useRecepcion(usuario, esChofer)

  // GPS: dónde está AHORA la camioneta de cada chofer (solo la oficina, mirando el día de hoy).
  // Se usa la camioneta que el chofer maneja en el turno de ahora, aunque se esté mirando el otro turno.
  const gps = useGps(esOficina && fecha === hoy())
  const turnoAhora = turnoActual()
  const asignAhora = useAsignacion(hoy(), turnoAhora, gps.instalado && turno !== turnoAhora)
  const asignGps = turno === turnoAhora ? asign : asignAhora
  function ubicacionDe(choferId) {
    if (!gps.alDia || !asignGps.cargado) return null
    const fila = asignGps.filaDe(choferId)
    const vehiculo = fila?.vehiculoId ? asignGps.vehiculoPorId(fila.vehiculoId) : null
    if (!vehiculo?.matricula) return null
    const unidad = gps.unidad(vehiculo.matricula)
    if (unidad) return { ...textoUnidad(unidad, gps.ahora), mapa: mapaUrl(unidad) }
    if (gps.sinGps(vehiculo.matricula)) return { icono: '📡', texto: 'Sin GPS' }
    return null
  }

  // Ausencias en tiempo real (solo la oficina las necesita; el chofer siempre ve su tarjeta)
  useEffect(() => {
    if (!esOficina) return
    const unsub = onSnapshot(
      collection(db, 'ausencias'),
      snap => setAusencias(snap.docs.map(d => ({ id: d.id, ...d.data() }))),
      () => setAusencias([])
    )
    return () => unsub()
  }, [esOficina])

  // Lista de choferes en tiempo real: así, si un operador agrega un chofer
  // puntual, a los demás operadores les aparece sin recargar la página.
  useEffect(() => {
    const unsub = onSnapshot(
      collection(db, 'choferes'),
      snap => {
        setTodosChoferes(snap.docs.map(d => ({ id: d.id, ...d.data() })))
        setCargando(false)
      },
      () => setCargando(false)
    )
    return () => unsub()
  }, [])

  // Choferes que se muestran en la grilla:
  //  - los fijos que están activos (en el orden de Admin)
  //  - después, los puntuales creados para ESTA fecha y ESTE turno (en el orden en que se agregaron)
  const fijos = todosChoferes
    .filter(c => !c.puntual && c.activo)
    .sort((a, b) => (a.orden || 0) - (b.orden || 0))
  const puntualesDelTurno = todosChoferes
    .filter(c => c.puntual && c.fecha === fecha && c.turno === turno)
    .sort((a, b) => (a.creadoAt || 0) - (b.creadoAt || 0))
  const choferes = [...fijos, ...puntualesDelTurno]
  const hayChoferes = todosChoferes.length > 0

  // Escucha en tiempo real la carpeta de choferes del día/turno seleccionado.
  // Antes esto se leía una sola vez con getDocs, así que si un chofer marcaba
  // algo en el celular, la oficina no lo veía hasta recargar la página a mano.
  // Con onSnapshot, Firestore empuja los cambios apenas se guardan.
  useEffect(() => {
    if (!esOficina || !hayChoferes) return
    setCargandoProgreso(true)
    const unsub = onSnapshot(
      collection(db, 'planillas', fecha, 'choferes'),
      snap => {
        const mapa = {}
        snap.forEach(docSnap => {
          const parts = docSnap.id.split('_')
          const choferId = parts[0]
          const turnoDoc = parts[1]
          if (turnoDoc !== turno) return
          mapa[choferId] = calcularProgreso(docSnap.data())
        })
        setProgresoPorChofer(mapa)
        setCargandoProgreso(false)
      },
      () => {
        setProgresoPorChofer({})
        setCargandoProgreso(false)
      }
    )
    return () => unsub()
  }, [fecha, turno, hayChoferes, esOficina])

  // Choferes fijos ausentes en la fecha elegida.
  // Si un ausente igual tiene cosas cargadas en su planilla ese turno, se sigue mostrando
  // (con la etiqueta), para que no "desaparezca" trabajo que hay que controlar.
  const tieneTareas = id => {
    const p = progresoPorChofer[id]
    return !!p && (p.levantes.total + p.puntuales.total + p.entregas.total) > 0
  }
  const ausentesDelDia = esOficina
    ? fijos.filter(c => ausenciaEnFecha(ausencias, c.id, fecha, turno))
    : []
  const ausentesOcultos = ausentesDelDia.filter(c => !tieneTareas(c.id))
  const idsOcultos = new Set(mostrarAusentes ? [] : ausentesOcultos.map(c => c.id))

  const choferesFiltrados = esChofer
    ? choferes.filter(c => c.id === usuario.choferId)
    : choferes.filter(c => !idsOcultos.has(c.id))

  // Ausencias que siguen vigentes o son a futuro (para la lista de la ventana)
  const ausenciasVigentes = ausencias
    .filter(a => a.hasta >= hoy())
    .sort((a, b) => a.desde.localeCompare(b.desde))

  function abrirVentanaAusencias() {
    setFormAusencia({ choferId: '', tipo: 'falta', desde: fecha, hasta: fecha, turno: 'ambos', reemplazoId: '', nota: '' })
    setAvisoAusencia('')
    setMostrarVentanaAusencias(true)
  }

  async function guardarAusencia() {
    const { choferId, tipo, desde, hasta, turno: turnoAusencia, reemplazoId, nota } = formAusencia
    if (!choferId) { setAvisoAusencia('Elegí el chofer.'); return }
    if (!desde || !hasta) { setAvisoAusencia('Completá las dos fechas.'); return }
    if (hasta < desde) { setAvisoAusencia('La fecha "hasta" no puede ser anterior a "desde".'); return }
    if (reemplazoId && reemplazoId === choferId) { setAvisoAusencia('El reemplazo tiene que ser otro chofer.'); return }
    const chofer = todosChoferes.find(c => c.id === choferId)
    const reemplazo = reemplazoId ? todosChoferes.find(c => c.id === reemplazoId) : null
    setGuardandoAusencia(true)
    setAvisoAusencia('')
    try {
      await addDoc(collection(db, 'ausencias'), {
        choferId,
        choferNombre: chofer?.nombre || '',
        tipo,
        desde,
        hasta,
        turno: turnoAusencia,
        reemplazoId: reemplazoId || '',
        reemplazoNombre: reemplazo?.nombre || '',
        nota: nota.trim(),
        creadoAt: Date.now(),
        creadoPor: usuario.nombre || usuario.email || ''
      })
      // Dejamos la ventana abierta y limpiamos el formulario, por si hay que marcar a otro
      setFormAusencia({ choferId: '', tipo: 'falta', desde: fecha, hasta: fecha, turno: 'ambos', reemplazoId: '', nota: '' })
    } catch {
      setAvisoAusencia('No se pudo guardar la ausencia. Revisá la conexión y probá de nuevo.')
    }
    setGuardandoAusencia(false)
  }

  // Quitar una ausencia:
  //  - si todavía no empezó, se borra.
  //  - si ya empezó (el chofer volvió antes), se corta en el día de ayer, así queda el registro de los días que faltó.
  async function quitarAusencia(a) {
    const fechaHoy = hoy()
    const yaEmpezo = a.desde < fechaHoy
    const mensaje = yaEmpezo
      ? `¿${a.choferNombre} vuelve hoy? La ausencia queda registrada hasta ayer.`
      : `¿Quitar la ${NOMBRE_TIPO[a.tipo]?.toLowerCase() || 'ausencia'} de ${a.choferNombre}?`
    if (!window.confirm(mensaje)) return
    try {
      if (yaEmpezo) await updateDoc(doc(db, 'ausencias', a.id), { hasta: diaAnterior(fechaHoy) })
      else await deleteDoc(doc(db, 'ausencias', a.id))
    } catch {
      window.alert('No se pudo quitar la ausencia. Revisá la conexión y probá de nuevo.')
    }
  }

  // Totales generales sumando todos los choferes del turno seleccionado
  const totales = Object.values(progresoPorChofer).reduce((acc, p) => {
    acc.levantes.hechos += p.levantes.hechos; acc.levantes.total += p.levantes.total
    acc.puntuales.hechos += p.puntuales.hechos; acc.puntuales.total += p.puntuales.total
    acc.entregas.hechos += p.entregas.hechos; acc.entregas.total += p.entregas.total
    return acc
  }, { levantes: { hechos: 0, total: 0 }, puntuales: { hechos: 0, total: 0 }, entregas: { hechos: 0, total: 0 } })

  function abrirAgregarPuntual() {
    setNombrePuntual('')
    setAvisoPuntual('')
    setPuntualPropio(true)
    setMostrarAgregarPuntual(true)
  }

  async function agregarPuntual() {
    const nombre = nombrePuntual.trim()
    if (!nombre) {
      setAvisoPuntual('Escribí el nombre del chofer.')
      return
    }
    setGuardandoPuntual(true)
    setAvisoPuntual('')
    try {
      await addDoc(collection(db, 'choferes'), {
        nombre,
        puntual: true,
        activo: false, // así no aparece como chofer fijo en ninguna lista
        fecha,
        turno,
        vehiculoPropio: puntualPropio, // si viene con su vehículo, no hace falta asignarle camioneta
        creadoAt: Date.now(),
        creadoPor: usuario.nombre || usuario.email || ''
      })
      setMostrarAgregarPuntual(false)
    } catch {
      setAvisoPuntual('No se pudo agregar el chofer. Revisá la conexión y probá de nuevo.')
    }
    setGuardandoPuntual(false)
  }

  async function borrarPuntual(chofer) {
    try {
      const ref = doc(db, 'planillas', fecha, 'choferes', `${chofer.id}_${turno}`)
      const snap = await getDoc(ref)
      if (!planillaVacia(snap.exists() ? snap.data() : null)) {
        window.alert(`No se puede borrar a ${chofer.nombre} porque su planilla ya tiene cosas cargadas.`)
        return
      }
      if (!window.confirm(`¿Borrar el chofer puntual ${chofer.nombre}?`)) return
      if (snap.exists()) await deleteDoc(ref)
      await deleteDoc(doc(db, 'choferes', chofer.id))
    } catch {
      window.alert('No se pudo borrar el chofer. Revisá la conexión y probá de nuevo.')
    }
  }

  async function buscarCliente() {
    if (!busqueda.trim()) return
    setBuscando(true)
    setResultadosBusqueda(null)
    const termino = busqueda.trim().toUpperCase()
    const resultados = []

    try {
      const snap = await getDocs(collection(db, 'planillas', hoy(), 'choferes'))
      snap.forEach(docSnap => {
        const data = docSnap.data()
        const parts = docSnap.id.split('_')
        const choferId = parts[0]
        const turnoDoc = parts[1]
        const choferReal = todosChoferes.find(c => c.id === choferId)
        const choferNombre = choferReal ? choferReal.nombre : choferId

        const allLevantes = [
          ...(data.levantes || []).map(l => ({ ...l, seccion: 'Levante' })),
          ...(data.clientesPuntuales || []).map(l => ({ ...l, seccion: 'Cliente puntual' }))
        ]

        allLevantes.forEach((l, idx) => {
          if (l.cliente && l.cliente.toUpperCase().includes(termino)) {
            resultados.push({
              choferId,
              choferNombre,
              turno: turnoDoc,
              cliente: l.cliente,
              seccion: l.seccion,
              bultos: l.bultos,
              palletDesarmar: l.palletDesarmar
            })
          }
        })
      })
    } catch {}

    setResultadosBusqueda(resultados)
    setBuscando(false)
  }

  if (cargando) return <div style={{ padding: '40px', textAlign: 'center', color: '#888' }}>Cargando...</div>
  // El chofer primero tiene que contestar si su camioneta está bien (una vez por día por camioneta)
  if (esChofer && !rec.cargado) return <div style={{ padding: '40px', textAlign: 'center', color: '#888' }}>Cargando...</div>
  if (esChofer && rec.pendiente) return <RecepcionCamioneta rec={rec} usuario={usuario} />

  return (
    <div style={{ padding: 'clamp(12px, 4vw, 24px)', maxWidth: '900px', margin: '0 auto' }}>
      {usuario.rol === 'admin' && <AvisoCamionetas />}
      {/* Ventana de alerta de fallas y daños nuevos en camionetas (Juan y Alvaro) */}
      {['admin', 'coordinador'].includes(usuario.rol) && (
        <AlertaReportes usuario={usuario} onVer={id => navigate(`/vehiculos?ficha=${id}`)} />
      )}
      {esChofer && <CamionetaDelChofer rec={rec} usuario={usuario} />}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '16px', flexWrap: 'wrap', gap: '12px' }}>
        <h2 style={{ margin: 0, color: '#1a1a2e' }}>Planillas del día</h2>
        <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
          <input
            type="date"
            value={fecha}
            onChange={e => cambiarFecha(e.target.value)}
            style={{ padding: '8px 12px', border: '1px solid #ddd', borderRadius: '8px', fontSize: '15px' }}
          />
          {fecha !== hoy() && (
            <button
              onClick={irAHoy}
              style={{ padding: '8px 14px', background: '#1976d2', color: 'white', border: 'none', borderRadius: '8px', cursor: 'pointer', fontSize: '13px', fontWeight: '600', whiteSpace: 'nowrap' }}
            >
              📅 Ir a hoy
            </button>
          )}
        </div>
      </div>

      {/* SELECTOR DE TURNO + TOTALES — solo oficina */}
      {esOficina && (
        <div style={{ background: 'white', borderRadius: '12px', padding: '14px 18px', marginBottom: '20px', boxShadow: '0 1px 4px rgba(0,0,0,0.06)', display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '12px' }}>
          <div style={{ display: 'flex', gap: '6px' }}>
            {['mañana', 'tarde'].map(t => (
              <button key={t} onClick={() => cambiarTurno(t)}
                style={{ padding: '9px 18px', borderRadius: '8px', border: 'none', cursor: 'pointer', fontWeight: '600', fontSize: '14px', background: turno === t ? '#1a1a2e' : '#e2e8f0', color: turno === t ? 'white' : '#444' }}>
                {t.charAt(0).toUpperCase() + t.slice(1)}
              </button>
            ))}
          </div>
          <div style={{ display: 'flex', gap: '16px', flexWrap: 'wrap' }}>
            {cargandoProgreso ? (
              <span style={{ fontSize: '13px', color: '#888' }}>Calculando totales...</span>
            ) : (
              <>
                <ProgresoLinea label="Total Levantes" valor={totales.levantes} />
                <ProgresoLinea label="Total Entregas" valor={totales.entregas} />
                <ProgresoLinea label="Total Puntuales" valor={totales.puntuales} />
              </>
            )}
          </div>
        </div>
      )}

      {/* BUSCADOR — solo para admin/operador */}
      {esOficina && (
        <div style={{ background: 'white', borderRadius: '12px', padding: 'clamp(12px,3vw,20px)', marginBottom: '20px', boxShadow: '0 1px 4px rgba(0,0,0,0.06)' }}>
          <div style={{ fontWeight: '600', color: '#1a1a2e', marginBottom: '10px', fontSize: '14px' }}>
            🔍 Buscar cliente en planillas de hoy
          </div>
          <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
            <input
              type="text"
              value={busqueda}
              onChange={e => setBusqueda(e.target.value)}
              onKeyDown={e => e.key === 'Enter' && buscarCliente()}
              placeholder="Nombre del cliente..."
              style={{ flex: '1 1 160px', padding: '11px 12px', border: '1px solid #ddd', borderRadius: '8px', fontSize: '16px', minWidth: 0 }}
            />
            <button
              onClick={buscarCliente}
              disabled={buscando || !busqueda.trim()}
              style={{ padding: '11px 18px', background: busqueda.trim() ? '#1a1a2e' : '#aaa', color: 'white', border: 'none', borderRadius: '8px', fontSize: '14px', fontWeight: '600', cursor: busqueda.trim() ? 'pointer' : 'not-allowed', whiteSpace: 'nowrap' }}>
              {buscando ? '...' : 'Buscar'}
            </button>
            {resultadosBusqueda !== null && (
              <button onClick={() => { setBusqueda(''); setResultadosBusqueda(null) }}
                style={{ padding: '11px 14px', background: '#f0f0f0', color: '#444', border: 'none', borderRadius: '8px', fontSize: '14px', cursor: 'pointer' }}>
                ✕
              </button>
            )}
          </div>

          {resultadosBusqueda !== null && (
            <div style={{ marginTop: '14px' }}>
              {resultadosBusqueda.length === 0 ? (
                <p style={{ color: '#888', fontSize: '14px', margin: 0 }}>No se encontró "{busqueda}" en las planillas de hoy.</p>
              ) : (
                <>
                  <p style={{ color: '#666', fontSize: '13px', marginBottom: '10px' }}>
                    {resultadosBusqueda.length} resultado{resultadosBusqueda.length !== 1 ? 's' : ''} para "{busqueda}":
                  </p>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                    {resultadosBusqueda.map((r, i) => (
                      <div key={i}
                        onClick={() => navigate(`/planilla/${hoy()}/${r.choferId}`)}
                        style={{ display: 'flex', alignItems: 'center', gap: '12px', padding: '10px 14px', background: '#f8f9fa', borderRadius: '8px', cursor: 'pointer', border: '1px solid #e2e8f0', flexWrap: 'wrap' }}
                        onMouseOver={e => e.currentTarget.style.background = '#e8f0fe'}
                        onMouseOut={e => e.currentTarget.style.background = '#f8f9fa'}>
                        <span style={{ fontWeight: '700', color: '#1a1a2e' }}>{r.choferNombre}</span>
                        <span style={{ background: '#e2e8f0', padding: '2px 8px', borderRadius: '10px', fontSize: '12px', color: '#444' }}>{r.turno}</span>
                        <span style={{ fontWeight: '600', color: '#3182ce' }}>{r.cliente}</span>
                        <span style={{ fontSize: '12px', color: '#888' }}>{r.seccion}</span>
                        {r.bultos && <span style={{ fontSize: '12px', color: '#666' }}>📦 {r.bultos} bultos</span>}
                      </div>
                    ))}
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      )}

      {/* ACCIONES RÁPIDAS — solo para admin/operador */}
      {esOficina && (
        <div style={{ display: 'flex', gap: '10px', marginBottom: '20px', flexWrap: 'wrap' }}>
          <button
            onClick={() => navigate(`/imprimir/${fecha}`)}
            style={{ display: 'flex', alignItems: 'center', gap: '8px', padding: '10px 18px', background: 'white', color: '#1a1a2e', border: '1px solid #e2e8f0', borderRadius: '8px', fontSize: '14px', fontWeight: '600', cursor: 'pointer', boxShadow: '0 1px 4px rgba(0,0,0,0.06)' }}>
            🖨 Imprimir planillas del día
          </button>
          <button
            onClick={() => navigate('/retiros')}
            style={{ display: 'flex', alignItems: 'center', gap: '8px', padding: '10px 18px', background: 'white', color: '#1a1a2e', border: '1px solid #e2e8f0', borderRadius: '8px', fontSize: '14px', fontWeight: '600', cursor: 'pointer', boxShadow: '0 1px 4px rgba(0,0,0,0.06)' }}>
            📋 Consultar retiros del turno
          </button>
          {puedeMarcarAusencias && (
            <button
              onClick={abrirVentanaAusencias}
              style={{ display: 'flex', alignItems: 'center', gap: '8px', padding: '10px 18px', background: 'white', color: '#1a1a2e', border: '1px solid #e2e8f0', borderRadius: '8px', fontSize: '14px', fontWeight: '600', cursor: 'pointer', boxShadow: '0 1px 4px rgba(0,0,0,0.06)' }}>
              🚫 Faltas y licencias
            </button>
          )}
        </div>
      )}

      {/* AVISO DE AUSENTES + BOTÓN MOSTRAR/OCULTAR — solo oficina */}
      {esOficina && ausentesDelDia.length > 0 && (
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', flexWrap: 'wrap', background: '#f7f7f9', border: '1px solid #e2e8f0', borderRadius: '10px', padding: '10px 14px', marginBottom: '14px', fontSize: '13px', color: '#555' }}>
          <span>
            🚫 Ausentes el {fechaCorta(fecha)} ({turno}): <strong>{ausentesDelDia.map(c => c.nombre).join(', ')}</strong>
          </span>
          {ausentesOcultos.length > 0 && (
            <button
              onClick={() => setMostrarAusentes(!mostrarAusentes)}
              style={{ padding: '6px 12px', background: 'white', color: '#1a1a2e', border: '1px solid #cbd5e0', borderRadius: '6px', fontSize: '13px', fontWeight: '600', cursor: 'pointer', whiteSpace: 'nowrap' }}>
              {mostrarAusentes ? 'Ocultar ausentes' : `Mostrar ausentes (${ausentesOcultos.length})`}
            </button>
          )}
        </div>
      )}

      {/* AVISO SI EL GPS DEJÓ DE ACTUALIZARSE — solo oficina, mirando el día de hoy */}
      {esOficina && gps.atrasado && (
        <div style={{ background: '#fffaf0', border: '1px solid #fbd38d', borderRadius: '10px', padding: '10px 14px', marginBottom: '14px', fontSize: '13px', color: '#744210', lineHeight: 1.4 }}>
          📡 {gps.actualizado
            ? `El GPS no se actualiza desde ${cuandoTexto(gps.actualizado, gps.ahora)}`
            : 'El GPS todavía no pudo traer datos'}, por eso no se ve dónde está cada camioneta.
          {usuario.rol === 'admin' && (
            <>
              {' '}Si sigue así, avisale a Gabriel que revise el programa «GPS Berro» en el servidor.
              {gps.error && <div style={{ marginTop: '4px', fontSize: '12px', color: '#975a16' }}>Detalle: {gps.error}</div>}
            </>
          )}
        </div>
      )}

      {/* GRILLA DE CHOFERES */}
      {choferesFiltrados.length === 0 ? (
        <div style={{ textAlign: 'center', padding: '40px', color: '#888' }}>
          No hay choferes activos. Agregá choferes desde el panel de Admin.
        </div>
      ) : (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(170px, 1fr))', gap: '12px' }}>
          {choferesFiltrados.map(chofer => {
            const progreso = progresoPorChofer[chofer.id]
            const estado = esOficina ? estadoChofer(progreso) : null
            const colores = COLORES_TARJETA[estado || 'blanco']
            // En blanco, los contadores mantienen su color normal (verde si esa parte está completa)
            const colorContador = estado ? colores.texto : null
            const ausencia = esOficina ? ausenciaEnFecha(ausencias, chofer.id, fecha, turno) : null
            const ubicacion = esOficina ? ubicacionDe(chofer.id) : null
            return (
              <div
                key={chofer.id}
                onClick={() => navigate(`/planilla/${fecha}/${chofer.id}${esOficina ? `?turno=${turno}` : ''}`)}
                style={{ background: colores.fondo, border: `1px solid ${colores.borde}`, borderRadius: '12px', padding: '16px', cursor: 'pointer', transition: 'all 0.2s', boxShadow: '0 1px 4px rgba(0,0,0,0.06)', position: 'relative', opacity: ausencia && !estado ? 0.6 : 1 }}
                onMouseOver={e => e.currentTarget.style.boxShadow = '0 4px 12px rgba(0,0,0,0.12)'}
                onMouseOut={e => e.currentTarget.style.boxShadow = '0 1px 4px rgba(0,0,0,0.06)'}
              >
                {esOficina && progreso && (
                  <div style={{ position: 'absolute', top: '10px', right: '10px', textAlign: 'right' }}>
                    <ProgresoLinea label="Levantes" valor={progreso.levantes} colorFijo={colorContador} />
                    <ProgresoLinea label="Entregas" valor={progreso.entregas} colorFijo={colorContador} />
                    <ProgresoLinea label="Puntuales" valor={progreso.puntuales} colorFijo={colorContador} />
                  </div>
                )}
                <div style={{ fontSize: '28px', marginBottom: '8px' }}>🚚</div>
                {chofer.puntual && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '6px' }}>
                    <span style={{ background: estado ? 'rgba(255,255,255,0.35)' : '#ebf4ff', color: estado ? colores.texto : '#2b6cb0', fontSize: '11px', fontWeight: '700', padding: '2px 8px', borderRadius: '10px' }}>
                      Puntual
                    </span>
                    {esOficina && (
                      <button
                        onClick={e => { e.stopPropagation(); borrarPuntual(chofer) }}
                        title="Borrar chofer puntual"
                        style={{ background: 'transparent', border: 'none', color: estado ? colores.texto : '#e53e3e', cursor: 'pointer', fontSize: '13px', padding: '2px 4px', lineHeight: 1 }}>
                        ✕
                      </button>
                    )}
                  </div>
                )}
                {ausencia && (
                  <div style={{ marginBottom: '6px' }}>
                    <span style={{ background: estado ? 'rgba(255,255,255,0.35)' : '#fde8e8', color: estado ? colores.texto : '#c53030', fontSize: '11px', fontWeight: '700', padding: '2px 8px', borderRadius: '10px' }}>
                      {NOMBRE_TIPO[ausencia.tipo] || 'Ausente'}{textoTurnoAusencia(ausencia)} hasta {fechaCorta(ausencia.hasta)}
                    </span>
                  </div>
                )}
                {esOficina && asign.cargado && !asign.congelado && asign.filaDe(chofer.id) && filaSinCamioneta(asign.filaDe(chofer.id)) && (
                  <div style={{ marginBottom: '6px' }}>
                    <span style={{ background: '#c53030', color: 'white', fontSize: '12px', fontWeight: '700', padding: '3px 9px', borderRadius: '10px' }}>
                      ⚠️ Sin camioneta
                    </span>
                  </div>
                )}
                <div style={{ fontWeight: '600', color: colores.texto }}>{chofer.nombre}</div>
                <div style={{ fontSize: '13px', color: colores.textoSuave, marginTop: '4px' }}>{fecha}{esOficina ? ` · ${turno}` : ''}</div>
                {ubicacion && (
                  <div style={{ marginTop: '8px', fontSize: '12px', lineHeight: 1.35, fontWeight: '600', color: estado ? colores.texto : '#2d3748' }}>
                    {ubicacion.icono} {ubicacion.texto}
                    {ubicacion.mapa && (
                      <>
                        {' · '}
                        <a
                          href={ubicacion.mapa}
                          target="_blank"
                          rel="noopener noreferrer"
                          onClick={e => e.stopPropagation()}
                          style={{ color: '#2b6cb0', textDecoration: 'underline', whiteSpace: 'nowrap' }}
                        >
                          Ver mapa
                        </a>
                      </>
                    )}
                  </div>
                )}
              </div>
            )
          })}
          {esOficina && (
            <div
              onClick={abrirAgregarPuntual}
              style={{ border: '2px dashed #cbd5e0', borderRadius: '12px', padding: '16px', cursor: 'pointer', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', color: '#4a5568', minHeight: '100px', background: 'transparent' }}
              onMouseOver={e => e.currentTarget.style.background = '#f7fafc'}
              onMouseOut={e => e.currentTarget.style.background = 'transparent'}
            >
              <div style={{ fontSize: '28px', fontWeight: '300', lineHeight: 1 }}>+</div>
              <div style={{ fontSize: '13px', fontWeight: '600', marginTop: '6px', textAlign: 'center' }}>Agregar chofer puntual</div>
            </div>
          )}
        </div>
      )}

      {/* VENTANA PARA AGREGAR CHOFER PUNTUAL */}
      {mostrarAgregarPuntual && (
        <div
          onClick={() => !guardandoPuntual && setMostrarAgregarPuntual(false)}
          style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.4)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000, padding: '16px' }}>
          <div onClick={e => e.stopPropagation()}
            style={{ background: 'white', borderRadius: '12px', padding: '24px', maxWidth: '360px', width: '100%', boxShadow: '0 4px 20px rgba(0,0,0,0.2)', boxSizing: 'border-box' }}>
            <h3 style={{ margin: '0 0 6px', color: '#1a1a2e' }}>Agregar chofer puntual</h3>
            <p style={{ margin: '0 0 16px', fontSize: '13px', color: '#666' }}>
              Solo para el {fecha.split('-').reverse().join('/')}, turno {turno}.
            </p>
            <label style={{ fontSize: '13px', color: '#666', marginBottom: '6px', display: 'block' }}>Nombre del chofer</label>
            <input
              autoFocus
              type="text"
              value={nombrePuntual}
              onChange={e => { setNombrePuntual(e.target.value); setAvisoPuntual('') }}
              onKeyDown={e => e.key === 'Enter' && agregarPuntual()}
              placeholder="Ej: Juan Pérez"
              style={{ width: '100%', padding: '11px 12px', border: '1px solid #ddd', borderRadius: '8px', fontSize: '16px', boxSizing: 'border-box' }}
            />
            <label style={{ display: 'flex', alignItems: 'center', gap: '10px', marginTop: '14px', fontSize: '15px', cursor: 'pointer' }}>
              <input type="checkbox" checked={puntualPropio} onChange={e => setPuntualPropio(e.target.checked)}
                style={{ width: '20px', height: '20px' }} />
              Viene con vehículo propio
            </label>
            {!puntualPropio && (
              <p style={{ margin: '6px 0 0', fontSize: '13px', color: '#975a16' }}>
                Alvaro o Juan le tienen que asignar una camioneta antes de cargarle retiros.
              </p>
            )}
            {avisoPuntual && <p style={{ margin: '8px 0 0', fontSize: '13px', color: '#e53e3e' }}>{avisoPuntual}</p>}
            <div style={{ display: 'flex', gap: '10px', marginTop: '18px' }}>
              <button onClick={() => setMostrarAgregarPuntual(false)} disabled={guardandoPuntual}
                style={{ flex: 1, padding: '12px', background: '#f0f0f0', color: '#444', border: 'none', borderRadius: '8px', cursor: 'pointer', fontWeight: '600', fontSize: '14px' }}>
                Cancelar
              </button>
              <button onClick={agregarPuntual} disabled={guardandoPuntual}
                style={{ flex: 1, padding: '12px', background: '#1a1a2e', color: 'white', border: 'none', borderRadius: '8px', cursor: 'pointer', fontWeight: '600', fontSize: '14px' }}>
                {guardandoPuntual ? 'Agregando...' : 'Agregar'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* VENTANA DE FALTAS Y LICENCIAS — solo admin y coordinador */}
      {mostrarVentanaAusencias && (
        <div
          onClick={() => !guardandoAusencia && setMostrarVentanaAusencias(false)}
          style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.4)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000, padding: '16px' }}>
          <div onClick={e => e.stopPropagation()}
            style={{ background: 'white', borderRadius: '12px', padding: '24px', maxWidth: '440px', width: '100%', maxHeight: '90vh', overflowY: 'auto', boxShadow: '0 4px 20px rgba(0,0,0,0.2)', boxSizing: 'border-box' }}>
            <h3 style={{ margin: '0 0 6px', color: '#1a1a2e' }}>Faltas y licencias</h3>
            <p style={{ margin: '0 0 16px', fontSize: '13px', color: '#666' }}>
              El chofer no aparece en el inicio durante esos días. Al terminar, vuelve a aparecer solo.
            </p>

            <label style={{ fontSize: '13px', color: '#666', marginBottom: '6px', display: 'block' }}>Chofer</label>
            <select
              value={formAusencia.choferId}
              onChange={e => {
                const nuevoId = e.target.value
                // Si el reemplazo elegido era el mismo chofer, se limpia
                setFormAusencia({ ...formAusencia, choferId: nuevoId, reemplazoId: formAusencia.reemplazoId === nuevoId ? '' : formAusencia.reemplazoId })
                setAvisoAusencia('')
              }}
              style={{ width: '100%', padding: '11px 12px', border: '1px solid #ddd', borderRadius: '8px', fontSize: '16px', boxSizing: 'border-box', background: 'white' }}>
              <option value="">Elegí un chofer...</option>
              {fijos.map(c => <option key={c.id} value={c.id}>{c.nombre}</option>)}
            </select>

            <label style={{ fontSize: '13px', color: '#666', margin: '14px 0 6px', display: 'block' }}>Motivo</label>
            <div style={{ display: 'flex', gap: '6px' }}>
              {['falta', 'licencia'].map(t => (
                <button key={t} onClick={() => setFormAusencia({ ...formAusencia, tipo: t })}
                  style={{ flex: 1, padding: '10px', borderRadius: '8px', border: 'none', cursor: 'pointer', fontWeight: '600', fontSize: '14px', background: formAusencia.tipo === t ? '#1a1a2e' : '#e2e8f0', color: formAusencia.tipo === t ? 'white' : '#444' }}>
                  {NOMBRE_TIPO[t]}
                </button>
              ))}
            </div>

            <div style={{ display: 'flex', gap: '10px', marginTop: '14px' }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <label style={{ fontSize: '13px', color: '#666', marginBottom: '6px', display: 'block' }}>Desde</label>
                <input type="date" value={formAusencia.desde}
                  onChange={e => {
                    const desde = e.target.value
                    // Si "hasta" quedó antes que "desde", lo emparejamos
                    const hasta = formAusencia.hasta && formAusencia.hasta < desde ? desde : formAusencia.hasta
                    setFormAusencia({ ...formAusencia, desde, hasta }); setAvisoAusencia('')
                  }}
                  style={{ width: '100%', padding: '10px', border: '1px solid #ddd', borderRadius: '8px', fontSize: '15px', boxSizing: 'border-box' }} />
              </div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <label style={{ fontSize: '13px', color: '#666', marginBottom: '6px', display: 'block' }}>Hasta (incluido)</label>
                <input type="date" value={formAusencia.hasta}
                  onChange={e => { setFormAusencia({ ...formAusencia, hasta: e.target.value }); setAvisoAusencia('') }}
                  style={{ width: '100%', padding: '10px', border: '1px solid #ddd', borderRadius: '8px', fontSize: '15px', boxSizing: 'border-box' }} />
              </div>
            </div>

            <label style={{ fontSize: '13px', color: '#666', margin: '14px 0 6px', display: 'block' }}>Turno</label>
            <div style={{ display: 'flex', gap: '6px' }}>
              {[['ambos', 'Todo el día'], ['mañana', 'Solo mañana'], ['tarde', 'Solo tarde']].map(([valor, texto]) => (
                <button key={valor} onClick={() => setFormAusencia({ ...formAusencia, turno: valor })}
                  style={{ flex: 1, padding: '10px 6px', borderRadius: '8px', border: 'none', cursor: 'pointer', fontWeight: '600', fontSize: '13px', background: formAusencia.turno === valor ? '#1a1a2e' : '#e2e8f0', color: formAusencia.turno === valor ? 'white' : '#444' }}>
                  {texto}
                </button>
              ))}
            </div>
            {formAusencia.turno !== 'ambos' && formAusencia.desde !== formAusencia.hasta && (
              <p style={{ margin: '6px 0 0', fontSize: '12px', color: '#666' }}>
                Se aplica a la {formAusencia.turno} de todos los días entre esas fechas.
              </p>
            )}

            <label style={{ fontSize: '13px', color: '#666', margin: '14px 0 6px', display: 'block' }}>Sus retiros precargados los hace</label>
            <select
              value={formAusencia.reemplazoId}
              onChange={e => setFormAusencia({ ...formAusencia, reemplazoId: e.target.value })}
              style={{ width: '100%', padding: '11px 12px', border: '1px solid #ddd', borderRadius: '8px', fontSize: '16px', boxSizing: 'border-box', background: 'white' }}>
              <option value="">Nadie</option>
              {fijos.filter(c => c.id !== formAusencia.choferId).map(c => <option key={c.id} value={c.id}>{c.nombre}</option>)}
            </select>
            {formAusencia.reemplazoId && (
              <p style={{ margin: '6px 0 0', fontSize: '12px', color: '#666' }}>
                En esos días, al apretar "Cargar planilla precargada" en la planilla del reemplazo, se suman estos clientes a los suyos.
              </p>
            )}

            <label style={{ fontSize: '13px', color: '#666', margin: '14px 0 6px', display: 'block' }}>Nota (opcional)</label>
            <input type="text" value={formAusencia.nota}
              onChange={e => setFormAusencia({ ...formAusencia, nota: e.target.value })}
              placeholder="Ej: problema familiar"
              style={{ width: '100%', padding: '11px 12px', border: '1px solid #ddd', borderRadius: '8px', fontSize: '16px', boxSizing: 'border-box' }} />

            {avisoAusencia && <p style={{ margin: '8px 0 0', fontSize: '13px', color: '#e53e3e' }}>{avisoAusencia}</p>}

            <div style={{ display: 'flex', gap: '10px', marginTop: '18px' }}>
              <button onClick={() => setMostrarVentanaAusencias(false)} disabled={guardandoAusencia}
                style={{ flex: 1, padding: '12px', background: '#f0f0f0', color: '#444', border: 'none', borderRadius: '8px', cursor: 'pointer', fontWeight: '600', fontSize: '14px' }}>
                Cerrar
              </button>
              <button onClick={guardarAusencia} disabled={guardandoAusencia}
                style={{ flex: 1, padding: '12px', background: '#1a1a2e', color: 'white', border: 'none', borderRadius: '8px', cursor: 'pointer', fontWeight: '600', fontSize: '14px' }}>
                {guardandoAusencia ? 'Guardando...' : 'Guardar ausencia'}
              </button>
            </div>

            {/* Lista de ausencias de hoy en adelante */}
            <div style={{ marginTop: '22px', borderTop: '1px solid #eee', paddingTop: '14px' }}>
              <div style={{ fontWeight: '600', color: '#1a1a2e', fontSize: '14px', marginBottom: '10px' }}>Ausencias cargadas</div>
              {ausenciasVigentes.length === 0 ? (
                <p style={{ margin: 0, fontSize: '13px', color: '#888' }}>No hay faltas ni licencias de hoy en adelante.</p>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                  {ausenciasVigentes.map(a => (
                    <div key={a.id} style={{ display: 'flex', alignItems: 'center', gap: '10px', padding: '10px 12px', background: '#f8f9fa', borderRadius: '8px', border: '1px solid #e2e8f0' }}>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ fontWeight: '600', color: '#1a1a2e', fontSize: '14px' }}>{a.choferNombre}</div>
                        <div style={{ fontSize: '12px', color: '#666' }}>
                          {NOMBRE_TIPO[a.tipo] || 'Ausencia'}{textoTurnoAusencia(a)} · {a.desde === a.hasta ? fechaCorta(a.desde) : `${fechaCorta(a.desde)} al ${fechaCorta(a.hasta)}`}
                          {a.reemplazoNombre ? ` · retiros: ${a.reemplazoNombre}` : ''}
                          {a.nota ? ` · ${a.nota}` : ''}
                        </div>
                      </div>
                      <button onClick={() => quitarAusencia(a)}
                        style={{ padding: '6px 10px', background: '#fff5f5', color: '#e53e3e', border: '1px solid #e53e3e', borderRadius: '6px', fontSize: '12px', fontWeight: '600', cursor: 'pointer', whiteSpace: 'nowrap' }}>
                        Quitar
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
