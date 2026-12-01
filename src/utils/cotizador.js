// Retiros puntuales: el cálculo del cotizador y los textos de las órdenes de retiro.
// El cálculo es el mismo del "Sistema de retiros" anterior (el archivo HTML), así los precios dan igual.

import { fechaLocal, hoyLocal } from './fechas'

// Valores que usa el cálculo. Los carga el admin en Configurar.
// Estos son los que tenía fijos el sistema anterior; se usan solo para completar el formulario la primera vez.
export const VALORES_POR_DEFECTO = { gasoil: 58, horaChofer: 485, horaPeon: 350, kmPorLitro: 4 }

// Quiénes van al retiro: texto para elegir, texto corto para el historial y cantidad de peones
export const PERSONAL = {
  chofer: { opcion: 'Solo el chofer', corto: 'Solo chofer', peones: 0 },
  '1peon': { opcion: 'Chofer + 1 peón', corto: 'Chofer + 1 peón', peones: 1 },
  '2peon': { opcion: 'Chofer + 2 peones', corto: 'Chofer + 2 peones', peones: 2 },
  '3peon': { opcion: 'Chofer + 3 peones', corto: 'Chofer + 3 peones', peones: 3 }
}

// Márgenes sobre el costo que se pueden elegir (en %)
export const MARGENES = [50, 80, 100, 120, 150]

// Los valores guardados, completando con los de por defecto lo que falte o esté mal
export function valoresDe(config) {
  const v = { ...VALORES_POR_DEFECTO }
  for (const clave of Object.keys(v)) {
    const n = Number(config?.[clave])
    if (Number.isFinite(n) && n > 0) v[clave] = n
  }
  return v
}

// Calcula el precio del retiro.
// datos: { kmIda, minViaje, minCarga, personal, markup }, tal cual se escriben en el formulario.
// Devuelve null si falta la distancia o el tiempo de viaje.
export function calcularCotizacion(datos, config) {
  const v = valoresDe(config)
  const kmIda = parseFloat(datos.kmIda)
  const minViaje = parseFloat(datos.minViaje)
  if (!(kmIda > 0) || !(minViaje > 0)) return null
  const minCarga = parseFloat(datos.minCarga) || 60
  const peones = PERSONAL[datos.personal]?.peones || 0
  const markup = Number(datos.markup) || 100

  // Las mismas cuentas, en el mismo orden, que el sistema anterior
  const kmTotal = kmIda * 2
  const litros = kmTotal / v.kmPorLitro
  const costoCombustible = litros * v.gasoil
  const minViajeTotalRound = minViaje * 2
  const minTotales = minCarga + minViajeTotalRound
  const horasTotales = minTotales / 60
  const costoChofer = v.horaChofer * horasTotales
  const costoPeones = v.horaPeon * peones * horasTotales
  const costoManoObra = costoChofer + costoPeones
  const costoTotal = costoCombustible + costoManoObra
  const margen = costoTotal * (markup / 100)
  const precio = costoTotal + margen

  return {
    kmIda, minViaje, minCarga, peones, markup,
    kmTotal, litros: parseFloat(litros.toFixed(2)), minViajeTotalRound, minTotales,
    costoCombustible, costoManoObra, costoTotal, margen, precio,
    valores: v
  }
}

// 48000 -> "$48.000"
export function fmtPeso(n) {
  return '$' + Math.round(n).toLocaleString('es-UY')
}

// 62.5 -> "$62,5" (con decimales, para los valores de Configurar)
export function fmtValor(n) {
  return '$' + Number(n).toLocaleString('es-UY', { maximumFractionDigits: 2 })
}

// 90 -> "1h 30min"
export function fmtMin(min) {
  const m = Math.round(min)
  if (m >= 60) {
    const h = Math.floor(m / 60)
    const r = m % 60
    return r ? h + 'h ' + r + 'min' : h + 'h'
  }
  return m + 'min'
}

// ── Órdenes de retiro ──

const dosCifras = n => String(n).padStart(2, '0')
const DIAS = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb']

// "2026-12-15" -> "15/12/2026"
export function fechaDMA(f) {
  if (!f) return ''
  const [a, m, d] = f.split('-')
  return `${d}/${m}/${a}`
}

// "2026-12-15" -> "15/12"
export function fechaDM(f) {
  if (!f) return ''
  const [, m, d] = f.split('-')
  return `${d}/${m}`
}

// Momento guardado (milisegundos) -> "01/12 15:40"
export function momentoTexto(ms) {
  if (!ms) return ''
  const d = new Date(ms)
  return `${dosCifras(d.getDate())}/${dosCifras(d.getMonth() + 1)} ${dosCifras(d.getHours())}:${dosCifras(d.getMinutes())}`
}

// Fecha del retiro como se imprime: "15/12/2026", "A coordinar" o "Pronto para retirar"
export function textoFechaOrden(o) {
  if (o.fechaModo === 'coordinar') return 'A coordinar'
  if (o.fechaModo === 'pronto') return 'Pronto para retirar'
  return fechaDMA(o.fecha)
}

// ¿Parece un link de Google Maps? (el mismo control que hacía el sistema anterior)
export function esLinkMaps(texto) {
  const t = (texto || '').trim()
  return ['maps.google', 'goo.gl/maps', 'maps.app.goo.gl', 'google.com/maps'].some(p => t.includes(p))
}

// Adónde apunta el QR de la hoja: el link de Google Maps; si no hay, una búsqueda con la dirección
export function urlUbicacion(o) {
  const link = (o.mapsLink || '').trim()
  if (link) return link
  if (o.dirRetiro) return 'https://maps.google.com/?q=' + encodeURIComponent(o.dirRetiro + ', Montevideo, Uruguay')
  return 'https://maps.google.com/?q=Montevideo,Uruguay'
}

// Link para el botón "Ver mapa" de las listas ('' si no hay ni link ni dirección)
export function linkMapa(o) {
  const link = (o.mapsLink || '').trim()
  if (link) return link
  const dir = (o.dirRetiro || '').trim()
  return dir ? 'https://maps.google.com/?q=' + encodeURIComponent(dir + ', Montevideo, Uruguay') : ''
}

function manianaLocal(hoy) {
  const d = new Date(hoy + 'T12:00:00')
  d.setDate(d.getDate() + 1)
  return fechaLocal(d)
}

// Orden de la lista de pendientes:
// 1) atrasadas y de hoy, 2) "pronto para retirar", 3) con fecha más adelante, 4) "a coordinar"
export function grupoPendiente(o, hoy = hoyLocal()) {
  if (o.fechaModo === 'pronto') return 2
  if (o.fechaModo === 'coordinar' || !o.fecha) return 4
  return o.fecha <= hoy ? 1 : 3
}

export function ordenarPendientes(lista, hoy = hoyLocal()) {
  return [...lista].sort((a, b) =>
    grupoPendiente(a, hoy) - grupoPendiente(b, hoy)
    || (a.fechaModo === 'fecha' ? (a.fecha || '') : '').localeCompare(b.fechaModo === 'fecha' ? (b.fecha || '') : '')
    || (a.creadoAt || 0) - (b.creadoAt || 0))
}

// Cartelito de cuándo es el retiro, para las tarjetas
export function etiquetaCuando(o, hoy = hoyLocal()) {
  if (o.fechaModo === 'pronto') return { texto: '✅ Pronto para retirar', color: '#22543d', fondo: '#e6fffa' }
  if (o.fechaModo === 'coordinar' || !o.fecha) return { texto: '🕐 A coordinar', color: '#744210', fondo: '#fefcbf' }
  if (o.fecha < hoy) return { texto: `⚠️ Atrasada: era para el ${fechaDM(o.fecha)}`, color: '#c53030', fondo: '#fff5f5' }
  if (o.fecha === hoy) return { texto: '📅 Hoy', color: '#c05621', fondo: '#fffaf0' }
  if (o.fecha === manianaLocal(hoy)) return { texto: '📅 Mañana', color: '#2b6cb0', fondo: '#ebf8ff' }
  const dia = DIAS[new Date(o.fecha + 'T12:00:00').getDay()]
  return { texto: `📅 ${dia} ${fechaDM(o.fecha)}`, color: '#2b6cb0', fondo: '#ebf8ff' }
}

// Para buscar sin importar mayúsculas ni tildes
export function normalizar(texto) {
  return String(texto || '').toLowerCase().normalize('NFD').replace(/\p{M}/gu, '')
}
