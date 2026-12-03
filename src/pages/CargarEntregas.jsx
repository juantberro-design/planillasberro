import { useState, useEffect } from 'react'
import { collection, doc, onSnapshot, runTransaction, serverTimestamp } from 'firebase/firestore'
import { db } from '../firebase'
import { useAuth } from '../hooks/useAuth.jsx'
import { fechaLocal } from '../utils/fechas'

// ─────────────────────────────────────────────────────────────
// Pantalla CARGAR ENTREGAS (rol "supervisor", ej: Maycol).
// Pensada para el celular y para alguien con poco manejo de la compu:
//   0) elige el día con las flechas ◀ ▶ (por defecto hoy)
//   1) elige el turno (por defecto mañana)
//   2) toca el chofer
//   3) completa destinatario, remitente, bultos y remito → "Agregar"
// La entrega cae en la MISMA planilla del chofer (sección Entregas),
// así el chofer la ve y la puede marcar aunque la oficina no haya llegado.
// Solo puede borrar las que cargó él y que el chofer todavía no marcó.
// ─────────────────────────────────────────────────────────────

const tieneValor = v => v !== undefined && v !== null && String(v).trim() !== ''
const crearId = () => `e${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
const FORM_VACIO = { destinatario: '', remitente: '', bultos: '', remito: '' }

// Suma (o resta) días a una fecha AAAA-MM-DD
function sumarDias(fecha, dias) {
  const [y, m, d] = fecha.split('-').map(Number)
  return fechaLocal(new Date(y, m - 1, d + dias))
}

// "2026-12-03" -> "Hoy · Jueves 03/12"  (o "Mañana · ..." / "Ayer · ...")
const DIAS = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado']
function fechaLinda(fecha) {
  const [y, m, d] = fecha.split('-').map(Number)
  const texto = `${DIAS[new Date(y, m - 1, d).getDay()]} ${String(d).padStart(2, '0')}/${String(m).padStart(2, '0')}`
  const hoy = fechaLocal()
  if (fecha === hoy) return `Hoy · ${texto}`
  if (fecha === sumarDias(hoy, 1)) return `Mañana · ${texto}`
  if (fecha === sumarDias(hoy, -1)) return `Ayer · ${texto}`
  return texto
}

export default function CargarEntregas() {
  const { usuario } = useAuth()
  const [fecha, setFecha] = useState(fechaLocal()) // por defecto hoy, se cambia con las flechas
  const [turno, setTurno] = useState('mañana')
  const [choferId, setChoferId] = useState(null)

  const [todosChoferes, setTodosChoferes] = useState([])
  const [ausencias, setAusencias] = useState([])
  const [planillas, setPlanillas] = useState({}) // { choferId: datos }
  const [form, setForm] = useState(FORM_VACIO)
  const [guardando, setGuardando] = useState(false)
  const [aviso, setAviso] = useState(null) // { tipo: 'ok' | 'error', texto }

  // Choferes en tiempo real
  useEffect(() => {
    const unsub = onSnapshot(collection(db, 'choferes'),
      snap => setTodosChoferes(snap.docs.map(d => ({ id: d.id, ...d.data() }))),
      () => setAviso({ tipo: 'error', texto: 'No se pudieron cargar los choferes. Revisá la conexión a internet.' })
    )
    return () => unsub()
  }, [])

  // Faltas y licencias (para no mostrar a los ausentes)
  useEffect(() => {
    const unsub = onSnapshot(collection(db, 'ausencias'),
      snap => setAusencias(snap.docs.map(d => d.data())),
      () => setAusencias([])
    )
    return () => unsub()
  }, [])

  // Planillas de hoy en el turno elegido, en tiempo real
  useEffect(() => {
    const unsub = onSnapshot(collection(db, 'planillas', fecha, 'choferes'),
      snap => {
        const mapa = {}
        snap.forEach(d => {
          const [id, turnoDoc] = d.id.split('_')
          if (turnoDoc === turno) mapa[id] = d.data()
        })
        setPlanillas(mapa)
      },
      () => setAviso({ tipo: 'error', texto: 'No se pudieron cargar las planillas. Revisá la conexión a internet.' })
    )
    return () => unsub()
  }, [fecha, turno])

  // Mismos choferes que en Seguimiento: fijos activos sin falta + puntuales de hoy/turno
  const estaAusente = id => ausencias.some(a =>
    a.choferId === id && a.desde <= fecha && a.hasta >= fecha &&
    (!a.turno || a.turno === 'ambos' || a.turno === turno)
  )
  const choferes = [
    ...todosChoferes.filter(c => !c.puntual && c.activo && !estaAusente(c.id))
      .sort((a, b) => (a.orden || 0) - (b.orden || 0)),
    ...todosChoferes.filter(c => c.puntual && c.fecha === fecha && c.turno === turno)
      .sort((a, b) => (a.creadoAt || 0) - (b.creadoAt || 0))
  ]
  const chofer = todosChoferes.find(c => c.id === choferId)
  const entregasDe = id => (planillas[id]?.entregas || [])
    .filter(e => tieneValor(e.destinatario) || tieneValor(e.remitente))

  function elegirChofer(id) {
    setChoferId(id)
    setForm(FORM_VACIO)
    setAviso(null)
    window.scrollTo(0, 0)
  }

  async function agregar() {
    if (!tieneValor(form.destinatario)) {
      setAviso({ tipo: 'error', texto: 'Falta escribir el destinatario.' })
      return
    }
    setGuardando(true)
    setAviso(null)
    const nueva = {
      id: crearId(),
      destinatario: form.destinatario.trim(),
      remitente: form.remitente.trim(),
      bultos: form.bultos.trim(),
      remito: form.remito.trim(),
      aCobrar: '', comentarios: '', ok: false, remitoOk: false,
      cargadoPor: usuario.nombre || 'Supervisor',
      cargadoPorUid: usuario.uid
    }
    const ref = doc(db, 'planillas', fecha, 'choferes', `${choferId}_${turno}`)
    try {
      // Lee la planilla recién bajada del servidor y le SUMA la entrega al final
      // (no toca nada de lo que ya estaba cargado).
      await runTransaction(db, async tx => {
        const snap = await tx.get(ref)
        const actuales = snap.exists() ? (snap.data().entregas || []) : []
        tx.set(ref, {
          entregas: [...actuales, nueva],
          modificadoPor: usuario.uid,
          modificadoNombre: usuario.nombre || '',
          modificadoAt: serverTimestamp()
        }, { merge: true })
      })
      setForm(FORM_VACIO)
      setAviso({ tipo: 'ok', texto: '✅ Entrega agregada' })
    } catch (e) {
      console.error('Error al agregar entrega:', e)
      setAviso({ tipo: 'error', texto: 'No se pudo agregar. Revisá que tengas internet y probá de nuevo.' })
    }
    setGuardando(false)
  }

  async function borrar(entrega) {
    if (!window.confirm(`¿Borrar la entrega a "${entrega.destinatario || entrega.remitente}"?`)) return
    const ref = doc(db, 'planillas', fecha, 'choferes', `${choferId}_${turno}`)
    try {
      await runTransaction(db, async tx => {
        const snap = await tx.get(ref)
        if (!snap.exists()) return
        const actuales = snap.data().entregas || []
        const actual = actuales.find(e => e.id === entrega.id)
        // Si mientras tanto el chofer la marcó, ya no se borra
        if (!actual || actual.ok || actual.remitoOk) throw new Error('marcada')
        tx.set(ref, {
          entregas: actuales.filter(e => e.id !== entrega.id),
          modificadoPor: usuario.uid,
          modificadoNombre: usuario.nombre || '',
          modificadoAt: serverTimestamp()
        }, { merge: true })
      })
      setAviso({ tipo: 'ok', texto: 'Entrega borrada' })
    } catch (e) {
      setAviso({ tipo: 'error', texto: e.message === 'marcada'
        ? 'No se puede borrar: el chofer ya la marcó como hecha.'
        : 'No se pudo borrar. Revisá que tengas internet y probá de nuevo.' })
    }
  }

  const puedeBorrar = e => e.cargadoPorUid === usuario.uid && !e.ok && !e.remitoOk
  const contenedor = { padding: '12px', maxWidth: '560px', margin: '0 auto', boxSizing: 'border-box' }

  // ───────────── CARGAR A UN CHOFER ─────────────
  if (choferId) {
    const lista = entregasDe(choferId)
    return (
      <div style={contenedor}>
        <BotonGrande onClick={() => { setChoferId(null); setAviso(null) }} estilo={{ background: 'white', color: '#1a1a2e', border: '1px solid #ccc' }}>
          ← Volver a los choferes
        </BotonGrande>

        <div style={{ margin: '14px 0 2px', fontSize: '22px', fontWeight: '700', color: '#1a1a2e' }}>
          {chofer?.nombre || 'Chofer'}
        </div>
        <div style={{ color: fecha === fechaLocal() ? '#666' : '#c05621', fontSize: '15px', fontWeight: fecha === fechaLocal() ? '400' : '700', marginBottom: '14px' }}>
          {fechaLinda(fecha)} · Turno {turno}
        </div>

        <div style={{ background: 'white', borderRadius: '12px', padding: '16px', boxShadow: '0 1px 4px rgba(0,0,0,0.08)' }}>
          <div style={{ fontSize: '18px', fontWeight: '700', marginBottom: '12px' }}>Agregar entrega</div>
          <CampoGrande label="Destinatario *" value={form.destinatario} onChange={v => setForm({ ...form, destinatario: v })} />
          <CampoGrande label="Remitente" value={form.remitente} onChange={v => setForm({ ...form, remitente: v })} />
          <div style={{ display: 'flex', gap: '10px' }}>
            <div style={{ flex: 1 }}>
              <CampoGrande label="Bultos" value={form.bultos} tipo="number" onChange={v => setForm({ ...form, bultos: v })} />
            </div>
            <div style={{ flex: 1 }}>
              <CampoGrande label="N° remito" value={form.remito} onChange={v => setForm({ ...form, remito: v })} />
            </div>
          </div>
          <BotonGrande onClick={agregar} deshabilitado={guardando} estilo={{ background: '#38a169', color: 'white', border: 'none', fontSize: '19px', padding: '16px' }}>
            {guardando ? 'Agregando…' : '＋ Agregar'}
          </BotonGrande>
          {aviso && <Aviso aviso={aviso} />}
        </div>

        <div style={{ margin: '20px 0 8px', fontSize: '17px', fontWeight: '700', color: '#1a1a2e' }}>
          Entregas que ya tiene ({lista.length})
        </div>
        {lista.length === 0 && <div style={{ color: '#888', fontSize: '15px' }}>Todavía no tiene entregas cargadas.</div>}
        {lista.map(e => (
          <div key={e.id || `${e.destinatario}-${e.remito}`} style={{
            background: e.ok || e.remitoOk ? '#e6f6ec' : 'white', border: '1px solid #e2e8f0',
            borderRadius: '10px', padding: '12px', marginBottom: '8px',
            display: 'flex', alignItems: 'center', gap: '10px'
          }}>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: '16px', fontWeight: '600' }}>{e.destinatario || '(sin destinatario)'}</div>
              <div style={{ fontSize: '13px', color: '#666' }}>
                {[e.remitente && `De: ${e.remitente}`, e.bultos && `${e.bultos} bultos`, e.remito && `Remito ${e.remito}`].filter(Boolean).join(' · ')}
              </div>
              {(e.ok || e.remitoOk) && <div style={{ fontSize: '13px', color: '#1c6b3a', fontWeight: '600' }}>✅ Hecha</div>}
            </div>
            {puedeBorrar(e) && (
              <button onClick={() => borrar(e)} style={{
                background: 'white', color: '#e53e3e', border: '1px solid #e53e3e', borderRadius: '8px',
                padding: '10px 12px', fontSize: '14px', cursor: 'pointer', flexShrink: 0
              }}>Borrar</button>
            )}
          </div>
        ))}
      </div>
    )
  }

  // ───────────── ELEGIR CHOFER ─────────────
  return (
    <div style={contenedor}>
      <div style={{ fontSize: '22px', fontWeight: '700', color: '#1a1a2e', margin: '4px 0 12px' }}>Cargar entregas</div>

      {/* Día: flechas para ir al día anterior / siguiente */}
      <div style={{ display: 'flex', gap: '8px', alignItems: 'center', marginBottom: '8px' }}>
        <button onClick={() => { setFecha(sumarDias(fecha, -1)); setAviso(null) }} style={estiloFlecha}>◀</button>
        <div style={{
          flex: 1, textAlign: 'center', fontSize: '17px', fontWeight: '700', padding: '12px 6px', borderRadius: '10px',
          background: fecha === fechaLocal() ? 'white' : '#fffaf0',
          border: fecha === fechaLocal() ? '1px solid #ccc' : '2px solid #dd6b20',
          color: fecha === fechaLocal() ? '#1a1a2e' : '#c05621'
        }}>
          {fechaLinda(fecha)}
        </div>
        <button onClick={() => { setFecha(sumarDias(fecha, 1)); setAviso(null) }} style={estiloFlecha}>▶</button>
      </div>
      {fecha !== fechaLocal() && (
        <button onClick={() => { setFecha(fechaLocal()); setAviso(null) }} style={{
          display: 'block', width: '100%', padding: '12px', marginBottom: '8px', borderRadius: '10px',
          border: '1px solid #dd6b20', background: 'white', color: '#c05621', fontSize: '16px', fontWeight: '700', cursor: 'pointer'
        }}>
          Volver a hoy
        </button>
      )}

      <div style={{ display: 'flex', gap: '8px', marginBottom: '16px' }}>
        {['mañana', 'tarde'].map(t => (
          <button key={t} onClick={() => setTurno(t)} style={{
            flex: 1, padding: '14px', borderRadius: '10px', fontSize: '17px', fontWeight: '700', cursor: 'pointer',
            border: turno === t ? '2px solid #1a1a2e' : '1px solid #ccc',
            background: turno === t ? '#1a1a2e' : 'white', color: turno === t ? 'white' : '#1a1a2e'
          }}>
            {t === 'mañana' ? '☀️ Mañana' : '🌙 Tarde'}
          </button>
        ))}
      </div>

      <div style={{ color: '#555', fontSize: '15px', marginBottom: '10px' }}>Tocá el chofer al que le querés cargar entregas:</div>
      {aviso && <Aviso aviso={aviso} />}
      {choferes.map(c => {
        const cant = entregasDe(c.id).length
        return (
          <BotonGrande key={c.id} onClick={() => elegirChofer(c.id)} estilo={{ background: 'white', color: '#1a1a2e', border: '1px solid #ccc', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span>🚚 {c.nombre}</span>
            <span style={{ fontSize: '14px', color: '#666', fontWeight: '400' }}>
              {cant === 0 ? 'sin entregas' : `${cant} ${cant === 1 ? 'entrega' : 'entregas'}`}
            </span>
          </BotonGrande>
        )
      })}
      {choferes.length === 0 && <div style={{ color: '#888' }}>No hay choferes para mostrar.</div>}
    </div>
  )
}

const estiloFlecha = {
  width: '56px', padding: '12px 0', borderRadius: '10px', border: '1px solid #ccc',
  background: 'white', color: '#1a1a2e', fontSize: '20px', fontWeight: '700', cursor: 'pointer', flexShrink: 0
}

function BotonGrande({ children, onClick, estilo, deshabilitado }) {
  return (
    <button onClick={onClick} disabled={deshabilitado} style={{
      display: 'block', width: '100%', padding: '15px 16px', marginTop: '10px', borderRadius: '10px',
      fontSize: '17px', fontWeight: '700', cursor: deshabilitado ? 'default' : 'pointer', textAlign: 'left',
      opacity: deshabilitado ? 0.6 : 1, boxSizing: 'border-box', ...estilo
    }}>
      {children}
    </button>
  )
}

function CampoGrande({ label, value, onChange, tipo = 'text' }) {
  return (
    <label style={{ display: 'block', marginBottom: '12px' }}>
      <div style={{ fontSize: '15px', fontWeight: '600', color: '#444', marginBottom: '4px' }}>{label}</div>
      <input type={tipo} inputMode={tipo === 'number' ? 'numeric' : undefined} value={value}
        onChange={e => onChange(e.target.value)}
        style={{ width: '100%', padding: '13px', fontSize: '17px', borderRadius: '8px', border: '1px solid #bbb', boxSizing: 'border-box' }} />
    </label>
  )
}

function Aviso({ aviso }) {
  const ok = aviso.tipo === 'ok'
  return (
    <div style={{
      marginTop: '12px', padding: '12px', borderRadius: '8px', fontSize: '16px', fontWeight: '600',
      background: ok ? '#e6f6ec' : '#fde8e8', color: ok ? '#1c6b3a' : '#9b2c2c'
    }}>
      {aviso.texto}
    </div>
  )
}
