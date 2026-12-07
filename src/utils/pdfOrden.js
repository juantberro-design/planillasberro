// PDF de la orden de retiro. Igual que en el sistema anterior: se saca una imagen de la hoja
// (la vista previa) y se pone en una página A4.
// Las librerías se cargan recién cuando se usan, así la app no se hace más pesada para los demás.

import { hoyLocal } from './fechas'

// Imagen del código QR (para la hoja) que apunta a la ubicación del retiro
export async function qrDeTexto(texto) {
  const { default: QRCode } = await import('qrcode')
  return QRCode.toDataURL(texto, { errorCorrectionLevel: 'M', width: 240, margin: 1 })
}

// Espera a que las imágenes de la hoja (logo y QR) estén cargadas, para que salgan en el PDF
async function esperarImagenes(hoja) {
  const imagenes = [...hoja.querySelectorAll('img')]
  await Promise.all(imagenes.map(img => (img.complete ? Promise.resolve() : img.decode().catch(() => {}))))
}

// hoja: el elemento de la vista previa. Devuelve el PDF (de jsPDF).
export async function armarPDF(hoja) {
  const [{ default: html2canvas }, { jsPDF }] = await Promise.all([import('html2canvas'), import('jspdf')])
  await esperarImagenes(hoja)
  const canvas = await html2canvas(hoja, { scale: 2, useCORS: true, backgroundColor: '#ffffff' })
  const pdf = new jsPDF({ orientation: 'portrait', unit: 'pt', format: 'a4' })
  const anchoPagina = pdf.internal.pageSize.getWidth()
  const altoPagina = pdf.internal.pageSize.getHeight()
  const proporcion = canvas.height / canvas.width
  pdf.addImage(canvas.toDataURL('image/png'), 'PNG', 0, 0, anchoPagina, Math.min(anchoPagina * proporcion, altoPagina))
  return pdf
}

// Abre el PDF en la pestaña "ventana" (abierta antes, al tocar el botón) con la ventana de impresión lista.
// Si el navegador no dejó abrir la pestaña, descarga el PDF. Devuelve false en ese caso.
export function imprimirPDF(pdf, ventana, nombre) {
  if (!ventana || ventana.closed) {
    pdf.save(nombre)
    return false
  }
  pdf.autoPrint()
  const url = URL.createObjectURL(pdf.output('blob'))
  ventana.location.href = url
  setTimeout(() => URL.revokeObjectURL(url), 60000)
  return true
}

// "Retiro_2026-12-01_Jose_Perez.pdf"
export function nombreArchivo(destNombre) {
  const dest = (destNombre || 'destinatario').trim().replace(/[\\/:*?"<>|]/g, '').replace(/\s+/g, '_') || 'destinatario'
  return `Retiro_${hoyLocal()}_${dest}.pdf`
}

// ¿Este navegador puede mandar archivos con el botón de compartir (WhatsApp, etc.)?
export function puedeCompartirArchivos() {
  return typeof navigator !== 'undefined' && !!navigator.share && !!navigator.canShare
}
