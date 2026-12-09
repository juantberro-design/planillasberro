import { forwardRef } from 'react'
import { textoFechaOrden } from '../utils/cotizador'

// La hoja de la orden de retiro (tamaño A4), con el mismo diseño que el sistema anterior.
// Se usa para la vista previa y para sacar el PDF.

const AZUL = '#124B99'
const AZUL_OSCURO = '#0C3870'
const AZUL_MAS_OSCURO = '#082850'
const AZUL_CLARO = '#E8EFF9'

const S = {
  hoja: { background: 'white', width: '595px', minHeight: '400px', margin: '0 auto', padding: '40px', fontFamily: 'Arial, sans-serif', fontSize: '13px', lineHeight: 1.5, color: '#1a1a1a', boxSizing: 'border-box', textAlign: 'left' },
  encabezado: { display: 'flex', justifyContent: 'center', alignItems: 'flex-start', marginBottom: '16px', borderBottom: `3px solid ${AZUL}`, paddingBottom: '14px' },
  logo: { height: '46px' },
  cajaPago: { background: AZUL_CLARO, border: `1.5px solid ${AZUL}`, borderRadius: '6px', padding: '14px 18px', marginBottom: '14px' },
  etiqueta: { fontSize: '11px', fontWeight: 'bold', color: AZUL_OSCURO, textTransform: 'uppercase', letterSpacing: '0.04em', marginBottom: '2px' },
  valor: { fontWeight: 'bold', color: AZUL_MAS_OSCURO, fontSize: '14px' },
  seccion: { border: '1px solid #ccc', borderRadius: '5px', padding: '12px 16px', marginBottom: '12px' },
  seccionTitulo: { fontWeight: 'bold', fontSize: '11px', color: '#555', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: '6px' },
  seccionTexto: { fontSize: '13px', color: '#222', lineHeight: 1.7 },
  pie: { display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end', marginTop: '24px', borderTop: '1px solid #eee', paddingTop: '16px' },
  qrTexto: { fontSize: '10px', color: '#888', marginTop: '4px', textAlign: 'center' },
  generado: { background: '#f5f5f5', border: '1px solid #ddd', borderRadius: '4px', padding: '8px 14px', fontSize: '12px', color: '#555', display: 'inline-block', whiteSpace: 'nowrap' }
}

// Color de la fecha: naranja "A coordinar", verde "Pronto para retirar"
function estiloFecha(fechaModo) {
  if (fechaModo === 'coordinar') return { color: '#e07b00', fontStyle: 'italic' }
  if (fechaModo === 'pronto') return { color: '#2e7d32', fontStyle: 'italic' }
  return { color: '#222' }
}

// orden: los datos de la orden. qr: imagen del código QR (o null mientras se arma).
const OrdenRetiroHoja = forwardRef(function OrdenRetiroHoja({ orden, qr }, ref) {
  const articulos = (orden.articulos || []).map(a => String(a).trim()).filter(Boolean)
  return (
    <div ref={ref} style={S.hoja}>
      <div style={S.encabezado}>
        <img src="/logo-orden-retiro.png" alt="Berro Transportes" style={S.logo} />
      </div>

      <div style={S.cajaPago}>
        {orden.presupuestoEnSistema ? (
          // «Presupuestado en sistema»: no van la forma de pago ni el SPP, sí a nombre de quién está
          <>
            <div style={{ ...S.valor, fontSize: '15px' }}>Hay un presupuesto en sistema</div>
            {orden.presupuestoNombre && (
              <>
                <div style={{ ...S.etiqueta, marginTop: '8px' }}>A nombre de</div>
                <div style={S.valor}>{orden.presupuestoNombre}</div>
              </>
            )}
          </>
        ) : (
          <>
            <div style={S.etiqueta}>Forma de pago</div>
            <div style={S.valor}>{orden.formaPago || '-'}</div>
            <div style={{ ...S.etiqueta, marginTop: '8px' }}>SPP</div>
            <div style={S.valor}>{orden.spp || '-'}</div>
          </>
        )}
      </div>

      <div style={S.seccion}>
        <div style={S.seccionTitulo}>Artículos a retirar</div>
        <div style={S.seccionTexto}>
          {articulos.length ? articulos.map((a, i) => <div key={i}>{a}</div>) : <div>-</div>}
        </div>
      </div>

      <div style={S.seccion}>
        <div style={S.seccionTitulo}>Retiro en Montevideo</div>
        <div style={S.seccionTexto}>
          {orden.empresaRetiro && (
            <div style={{ fontWeight: 'bold', color: AZUL_MAS_OSCURO, marginBottom: '4px' }}>{orden.empresaRetiro}</div>
          )}
          <strong style={estiloFecha(orden.fechaModo)}>{textoFechaOrden(orden)}</strong>
          {' — '}{orden.dirRetiro || '-'}
        </div>
      </div>

      <div style={S.seccion}>
        <div style={S.seccionTitulo}>Datos para la entrega en destino</div>
        <div style={S.seccionTexto}>
          <div><strong>Nombre:</strong> {orden.destNombre || '-'}</div>
          <div><strong>Dirección:</strong> {orden.destDir || '-'}</div>
          <div><strong>Localidad:</strong> {orden.destLocalidad || '-'}</div>
          {orden.destObs && <div style={{ marginTop: '4px', color: '#666' }}><em>{orden.destObs}</em></div>}
        </div>
      </div>

      <div style={S.pie}>
        <div>
          {orden.generadoPor && (
            <div style={S.generado}>
              Generado por <strong style={{ color: AZUL_MAS_OSCURO, marginLeft: '4px' }}>{orden.generadoPor}</strong>
            </div>
          )}
        </div>
        <div>
          {qr
            ? <img src={qr} width="100" height="100" alt="" style={{ border: '1px solid #ddd', borderRadius: '4px', display: 'block' }} />
            : <div style={{ width: '100px', height: '100px' }} />}
          <div style={S.qrTexto}>Escanear para ver<br />ubicación de retiro</div>
        </div>
      </div>
    </div>
  )
})

export default OrdenRetiroHoja
