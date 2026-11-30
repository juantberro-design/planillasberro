import { cuandoTexto } from '../utils/gps'

// Aviso cuando el GPS dejó de actualizarse (dentro del horario en que tendría que traer datos).
// gps: lo que devuelve useGps. Al admin además le dice qué hacer y le muestra el detalle del error.
export default function AvisoGps({ gps, esAdmin }) {
  if (!gps?.atrasado) return null
  return (
    <div style={{ background: '#fffaf0', border: '1px solid #fbd38d', borderRadius: '10px', padding: '10px 14px', marginBottom: '14px', fontSize: '13px', color: '#744210', lineHeight: 1.4 }}>
      📡 {gps.actualizado
        ? `El GPS no se actualiza desde ${cuandoTexto(gps.actualizado, gps.ahora)}`
        : 'El GPS todavía no pudo traer datos'}, por eso no se ve dónde está cada camioneta.
      {esAdmin && (
        <>
          {' '}Si sigue así, avisale a Gabriel que revise el programa «GPS Berro» en el servidor.
          {gps.error && <div style={{ marginTop: '4px', fontSize: '12px', color: '#975a16' }}>Detalle: {gps.error}</div>}
        </>
      )}
    </div>
  )
}
