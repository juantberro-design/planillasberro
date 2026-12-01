import { useState } from 'react'
import { collection, addDoc, updateDoc, doc } from 'firebase/firestore'
import { db } from '../firebase'
import { calcularCotizacion, valoresDe, fmtPeso, fmtValor, fmtMin, PERSONAL, MARGENES } from '../utils/cotizador'

// "Cotizar": calcula el precio de un retiro puntual y lo guarda en el historial.
//
// Colección "cotizaciones":
//   cliente, localidad, referencia, aclaraciones, personal, kmIda, minViaje, minCarga, markup,
//   lo calculado (peones, kmTotal, litros, minViajeTotalRound, minTotales, costoCombustible,
//   costoManoObra, costoTotal, margen, precio) y los valores con los que se calculó (valores),
//   creadoAt, creadoPor, creadoPorNombre, editadoAt, editadoPorNombre

const IS = { width: '100%', padding: '11px 12px', border: '1px solid #ccc', borderRadius: '8px', fontSize: '15px', boxSizing: 'border-box', background: 'white', fontFamily: 'inherit', color: '#1a1a2e' }
const LABEL = { display: 'block', fontSize: '13px', fontWeight: '600', color: '#555', marginBottom: '5px' }
const CAJA = { background: 'white', borderRadius: '12px', padding: '16px', marginBottom: '14px', boxShadow: '0 1px 4px rgba(0,0,0,0.08)' }
const TITULO = { fontSize: '13px', fontWeight: '700', color: '#1a1a2e', textTransform: 'uppercase', letterSpacing: '0.04em', marginBottom: '12px' }
const BTN = { padding: '12px 16px', borderRadius: '10px', border: 'none', fontSize: '15px', fontWeight: '600', cursor: 'pointer' }
const FILA = { display: 'flex', gap: '12px', flexWrap: 'wrap', marginBottom: '12px' }
const COL = { flex: '1 1 220px', minWidth: 0 }
const METRICA = { flex: '1 1 140px', background: '#f7fafc', borderRadius: '10px', padding: '10px 12px' }

const FORM_VACIO = {
  cliente: '', localidad: '', referencia: '', aclaraciones: '',
  kmIda: '', minViaje: '', personal: 'chofer', minCarga: '60', markup: 100
}

function formInicial(cot) {
  if (!cot) return { ...FORM_VACIO }
  return {
    cliente: cot.cliente || '', localidad: cot.localidad || '',
    referencia: cot.referencia || '', aclaraciones: cot.aclaraciones || '',
    kmIda: String(cot.kmIda || ''), minViaje: String(cot.minViaje || ''),
    personal: cot.personal || 'chofer', minCarga: String(cot.minCarga || 60), markup: cot.markup || 100
  }
}

// config: los valores guardados en Configurar (null si nunca se guardaron, undefined mientras se cargan).
// cotizacion: la cotización a editar (o nada para una nueva).
export default function CotizadorRetiro({ usuario, config, esAdmin, cotizacion, onCambios, onArmarOrden, onIrAConfig, onNueva }) {
  const [form, setForm] = useState(() => formInicial(cotizacion))
  const [resultado, setResultado] = useState(null)
  const [cotizacionId, setCotizacionId] = useState(cotizacion?.id || null)
  const [guardada, setGuardada] = useState(null)   // la cotización tal como quedó guardada
  const [guardando, setGuardando] = useState(false)
  const [mensaje, setMensaje] = useState(null)     // { tipo: 'ok' | 'error', texto }
  const valores = valoresDe(config)
  const cargandoValores = config === undefined   // todavía no llegaron de Firebase
  const sinValores = config === null             // el admin nunca los guardó
  const noSePuede = cargandoValores || sinValores

  function cambiar(campo, valor) {
    setForm(f => ({ ...f, [campo]: valor }))
    // Si cambian los datos, el precio que estaba en pantalla ya no vale: hay que volver a calcular
    setResultado(null)
    setGuardada(null)
    setMensaje(null)
    onCambios?.(true)
  }

  function calcular() {
    if (!form.cliente.trim()) { setMensaje({ tipo: 'error', texto: 'Completá el nombre del cliente.' }); return }
    const r = calcularCotizacion(form, config)
    if (!r) { setMensaje({ tipo: 'error', texto: 'Poné la distancia de ida y el tiempo de viaje.' }); return }
    setResultado(r)
    setGuardada(null)
    setMensaje(null)
  }

  async function guardar() {
    if (!resultado) return
    const datos = {
      cliente: form.cliente.trim(), localidad: form.localidad.trim(),
      referencia: form.referencia.trim(), aclaraciones: form.aclaraciones.trim(),
      personal: form.personal,
      ...resultado
    }
    setGuardando(true)
    try {
      let id = cotizacionId
      if (id) {
        await updateDoc(doc(db, 'cotizaciones', id), { ...datos, editadoAt: Date.now(), editadoPorNombre: usuario?.nombre || '' })
      } else {
        const ref = await addDoc(collection(db, 'cotizaciones'), {
          ...datos, creadoAt: Date.now(), creadoPor: usuario?.uid || '', creadoPorNombre: usuario?.nombre || ''
        })
        id = ref.id
        setCotizacionId(id)
      }
      setGuardada({ id, ...datos })
      setMensaje({ tipo: 'ok', texto: cotizacion ? '✓ Cotización actualizada.' : '✓ Cotización guardada en el historial.' })
      onCambios?.(false)
    } catch {
      setMensaje({ tipo: 'error', texto: 'No se pudo guardar la cotización. Revisá la conexión y probá de nuevo.' })
    }
    setGuardando(false)
  }

  const r = resultado

  return (
    <div>
      {cotizacion && (
        <div style={{ ...CAJA, background: '#fffaf0', border: '1px solid #fbd38d', fontSize: '14px', color: '#744210', display: 'flex', gap: '10px', alignItems: 'center', flexWrap: 'wrap' }}>
          <span style={{ flex: '1 1 200px' }}>✏️ Estás editando una cotización guardada. Al guardar, se actualiza en el historial.</span>
          <button type="button" onClick={() => onNueva?.()} style={{ ...BTN, padding: '8px 14px', fontSize: '14px', background: '#e2e8f0', color: '#333' }}>Cancelar</button>
        </div>
      )}

      {sinValores && (
        <div style={{ ...CAJA, background: '#fffaf0', border: '2px solid #f6ad55', fontSize: '15px', color: '#744210' }}>
          {esAdmin ? (
            <>
              Antes de cotizar, revisá y guardá los valores en Configurar: precio del gasoil, hora del chofer y del peón, y km por litro.
              <button type="button" onClick={() => onIrAConfig?.()} style={{ ...BTN, display: 'block', marginTop: '10px', background: '#dd6b20', color: 'white' }}>Ir a Configurar</button>
            </>
          ) : (
            <>Todavía no están cargados los valores del cotizador (gasoil, hora del chofer y del peón). Pedile al admin que los cargue en Configurar.</>
          )}
        </div>
      )}

      <div style={CAJA}>
        <div style={TITULO}>Datos del cliente</div>
        <div style={FILA}>
          <div style={COL}>
            <label style={LABEL}>A nombre de</label>
            <input value={form.cliente} onChange={e => cambiar('cliente', e.target.value)} placeholder="Nombre del cliente…" style={IS} />
          </div>
          <div style={COL}>
            <label style={LABEL}>Localidad de destino</label>
            <input value={form.localidad} onChange={e => cambiar('localidad', e.target.value)} placeholder="ej: Maldonado, Colonia…" style={IS} />
          </div>
        </div>
        <div style={{ marginBottom: '12px' }}>
          <label style={LABEL}>Teléfono / referencia</label>
          <input value={form.referencia} onChange={e => cambiar('referencia', e.target.value)} placeholder="Opcional…" style={IS} />
        </div>
        <label style={LABEL}>Aclaraciones del retiro</label>
        <textarea value={form.aclaraciones} onChange={e => cambiar('aclaraciones', e.target.value)} rows={3}
          placeholder="Descripción de la mercadería, acceso, piso, etc." style={{ ...IS, resize: 'vertical' }} />
      </div>

      <div style={CAJA}>
        <div style={TITULO}>Ruta</div>
        <div style={{ ...FILA, marginBottom: 0 }}>
          <div style={COL}>
            <label style={LABEL}>Distancia ida (km)</label>
            <input type="number" inputMode="decimal" min="1" step="0.5" value={form.kmIda} onChange={e => cambiar('kmIda', e.target.value)} placeholder="ej: 12" style={IS} />
          </div>
          <div style={COL}>
            <label style={LABEL}>Tiempo de viaje ida (minutos)</label>
            <input type="number" inputMode="numeric" min="1" step="1" value={form.minViaje} onChange={e => cambiar('minViaje', e.target.value)} placeholder="ej: 25" style={IS} />
          </div>
        </div>
      </div>

      <div style={CAJA}>
        <div style={TITULO}>Equipo y carga</div>
        <div style={FILA}>
          <div style={COL}>
            <label style={LABEL}>Personal</label>
            <select value={form.personal} onChange={e => cambiar('personal', e.target.value)} style={IS}>
              {Object.entries(PERSONAL).map(([clave, p]) => <option key={clave} value={clave}>{p.opcion}</option>)}
            </select>
          </div>
          <div style={COL}>
            <label style={LABEL}>Tiempo estimado de carga (minutos)</label>
            <input type="number" inputMode="numeric" min="5" max="720" step="5" value={form.minCarga} onChange={e => cambiar('minCarga', e.target.value)} style={IS} />
          </div>
        </div>
        <label style={LABEL}>Margen sobre costo</label>
        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
          {MARGENES.map(m => (
            <button key={m} type="button" onClick={() => cambiar('markup', m)}
              style={{ ...BTN, padding: '10px 14px', fontSize: '14px', background: form.markup === m ? '#124B99' : 'white', color: form.markup === m ? 'white' : '#333', border: `1px solid ${form.markup === m ? '#124B99' : '#ccc'}` }}>
              {m}%
            </button>
          ))}
        </div>
      </div>

      <button type="button" onClick={calcular} disabled={noSePuede}
        style={{ ...BTN, width: '100%', background: noSePuede ? '#a0aec0' : '#124B99', color: 'white', fontSize: '16px', padding: '14px', cursor: noSePuede ? 'not-allowed' : 'pointer' }}>
        🧮 Calcular precio de retiro
      </button>
      {!noSePuede && (
        <div style={{ fontSize: '12px', color: '#888', marginTop: '6px', textAlign: 'center' }}>
          Con: gasoil {fmtValor(valores.gasoil)} el litro · chofer {fmtValor(valores.horaChofer)} la hora · peón {fmtValor(valores.horaPeon)} la hora · {valores.kmPorLitro.toLocaleString('es-UY')} km por litro
        </div>
      )}

      {mensaje && (
        <div style={{ ...CAJA, marginTop: '14px', fontSize: '15px', background: mensaje.tipo === 'ok' ? '#f0fff4' : '#fff5f5', color: mensaje.tipo === 'ok' ? '#22543d' : '#c53030', border: `1px solid ${mensaje.tipo === 'ok' ? '#9ae6b4' : '#feb2b2'}` }}>
          {mensaje.texto}
        </div>
      )}

      {r && (
        <div style={{ marginTop: '14px' }}>
          <div style={{ ...CAJA, border: '1.5px solid #124B99', background: '#E8EFF9', textAlign: 'center' }}>
            <div style={{ fontSize: '13px', color: '#0C3870', fontWeight: '600' }}>Precio a cobrar al cliente</div>
            <div style={{ fontSize: '34px', fontWeight: '800', color: '#082850', margin: '2px 0' }}>{fmtPeso(r.precio)}</div>
            <div style={{ fontSize: '13px', fontWeight: '700', color: '#0C3870' }}>+ IVA</div>
            <div style={{ fontSize: '13px', color: '#0C3870', marginTop: '6px' }}>Costo real: {fmtPeso(r.costoTotal)} · Margen: {fmtPeso(r.margen)}</div>
          </div>
          <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', marginBottom: '10px' }}>
            <div style={METRICA}><div style={{ fontSize: '12px', color: '#666' }}>⛽ Combustible</div><div style={{ fontSize: '17px', fontWeight: '700' }}>{fmtPeso(r.costoCombustible)}</div></div>
            <div style={METRICA}><div style={{ fontSize: '12px', color: '#666' }}>⏱️ Mano de obra</div><div style={{ fontSize: '17px', fontWeight: '700' }}>{fmtPeso(r.costoManoObra)}</div></div>
            <div style={METRICA}><div style={{ fontSize: '12px', color: '#666' }}>💰 Costo total</div><div style={{ fontSize: '17px', fontWeight: '700', color: '#124B99' }}>{fmtPeso(r.costoTotal)}</div></div>
          </div>
          <div style={{ fontSize: '13px', color: '#666', marginBottom: '14px', lineHeight: 1.5 }}>
            {r.kmTotal.toFixed(1)} km totales · {(r.kmTotal / r.valores.kmPorLitro).toFixed(1)} litros · Viaje ida y vuelta: {fmtMin(r.minViajeTotalRound)} · Carga: {fmtMin(r.minCarga)} · Total: {fmtMin(r.minTotales)}
          </div>
          <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
            {guardada ? (
              <button type="button" onClick={() => onArmarOrden?.(guardada)}
                style={{ ...BTN, flex: '1 1 200px', background: '#1a1a2e', color: 'white' }}>
                📄 Armar la orden con esta cotización
              </button>
            ) : (
              <button type="button" onClick={guardar} disabled={guardando}
                style={{ ...BTN, flex: '1 1 200px', background: '#1a1a2e', color: 'white', opacity: guardando ? 0.6 : 1 }}>
                {guardando ? 'Guardando...' : cotizacion ? '💾 Actualizar cotización' : '💾 Guardar cotización'}
              </button>
            )}
            <button type="button" onClick={() => onNueva?.()}
              style={{ ...BTN, flex: '1 1 140px', background: '#e2e8f0', color: '#333' }}>
              Nueva cotización
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
