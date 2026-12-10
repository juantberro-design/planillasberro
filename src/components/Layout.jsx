import { Outlet, useNavigate, useLocation } from 'react-router-dom'
import { signOut } from 'firebase/auth'
import { useState, useEffect } from 'react'
import { collection, onSnapshot, query, where } from 'firebase/firestore'
import { auth, db } from '../firebase'
import { useAuth } from '../hooks/useAuth.jsx'

export default function Layout() {
  const { usuario } = useAuth()
  const navigate = useNavigate()
  const location = useLocation()
  const [menuAbierto, setMenuAbierto] = useState(false)
  const [pendientesRetiros, setPendientesRetiros] = useState(0)

  // Globito rojo de "Retiros puntuales": cuenta en vivo las órdenes sin marcar "Ya se hizo".
  // Admin y coordinador cuentan todas; la sucursal (ej. Salto) cuenta solo las que cargó ella.
  useEffect(() => {
    if (!['admin', 'coordinador', 'sucursal'].includes(usuario?.rol)) {
      setPendientesRetiros(0)
      return
    }
    const q = usuario.rol === 'sucursal'
      ? query(collection(db, 'ordenesRetiro'), where('hecho', '==', false), where('creadoPor', '==', usuario.uid))
      : query(collection(db, 'ordenesRetiro'), where('hecho', '==', false))
    const desuscribir = onSnapshot(q,
      snap => setPendientesRetiros(snap.size),
      () => setPendientesRetiros(0) // si falla, simplemente no se muestra el globito
    )
    return () => desuscribir()
  }, [usuario?.rol, usuario?.uid])

  async function cerrarSesion() {
    await signOut(auth)
    navigate('/login')
  }

  const navItems = [
    { path: '/', label: '🚚 Planillas', roles: ['admin', 'operador', 'coordinador', 'chofer'] },
    { path: '/seguimiento', label: '👀 Seguimiento', roles: ['supervisor', 'admin', 'operador', 'coordinador'] },
    { path: '/cargar-entregas', label: '📦 Cargar entregas', roles: ['supervisor', 'admin'] },
    { path: '/pallets', label: '📦 Pallets a desarmar', roles: ['admin', 'operador', 'coordinador'] },
    { path: '/retiros-precargados', label: '📋 Retiros precargados', roles: ['admin', 'operador', 'coordinador'] },
    { path: '/retiros-puntuales', label: '📄 Retiros puntuales', roles: ['admin', 'coordinador', 'sucursal'] },
    { path: '/informes', label: '📊 Informes', roles: ['admin', 'operador', 'coordinador'] },
    { path: '/vehiculos', label: '🚐 Camionetas', roles: ['admin', 'coordinador', 'mantenimiento'] },
    { path: '/admin', label: '⚙️ Admin', roles: ['admin'] },
    { path: '/configuracion', label: '🔧 Configuración' },
  ].filter(item => !item.roles || item.roles.includes(usuario?.rol))

  function ir(path) {
    navigate(path)
    setMenuAbierto(false)
  }

  return (
    <div style={{ minHeight: '100vh', background: '#f0f2f5' }}>
      <div className="berro-header-no-print" style={{
        background: '#1a1a2e', color: 'white', padding: '6px 16px',
        display: 'flex', alignItems: 'center', justifyContent: 'space-between',
        minHeight: '56px', boxSizing: 'border-box', boxShadow: '0 2px 8px rgba(0,0,0,0.2)', position: 'relative', zIndex: 100
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px', minWidth: 0 }}>
          {/* Botón hamburguesa — solo visible en mobile vía CSS */}
          <button
            className="berro-menu-toggle"
            onClick={() => setMenuAbierto(!menuAbierto)}
            style={{
              display: 'none', background: 'none', border: 'none', color: 'white',
              fontSize: '22px', cursor: 'pointer', padding: '4px 8px', lineHeight: 1
            }}
          >
            {menuAbierto ? '✕' : '☰'}
          </button>
          {/* Logo de Berro sobre una placa blanca (el logo tiene letras negras y no se verían sobre el fondo oscuro) */}
          <div style={{
            background: 'white', borderRadius: '8px', padding: '3px 8px',
            display: 'flex', alignItems: 'center', flexShrink: 0
          }}>
            <img src="/logo-berro.png" alt="Transportes Berro" style={{ height: '38px', width: 'auto', display: 'block' }} />
          </div>
          {/* Nav horizontal — se oculta en mobile vía CSS, reemplazado por el menú desplegable.
              Si en la pantalla no entran todos los botones, pasan a una segunda fila (en vez de taparse con "Salir"). */}
          <nav className="berro-nav-desktop" style={{ display: 'flex', flexWrap: 'wrap', gap: '2px 4px', marginLeft: '20px' }}>
            {navItems.map(item => (
              <button key={item.path} onClick={() => ir(item.path)}
                style={{
                  background: location.pathname === item.path ? 'rgba(255,255,255,0.15)' : 'transparent',
                  color: 'white', border: 'none', padding: '8px 14px', borderRadius: '6px',
                  cursor: 'pointer', fontSize: '14px', whiteSpace: 'nowrap',
                  fontWeight: location.pathname === item.path ? '600' : '400'
                }}>
                {item.label}
                {item.path === '/retiros-puntuales' && <Globito cantidad={pendientesRetiros} />}
              </button>
            ))}
          </nav>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexShrink: 0 }}>
          <span className="berro-user-name" style={{ fontSize: '13px', opacity: 0.85, whiteSpace: 'nowrap' }}>
            {usuario?.nombre}
            <span style={{ marginLeft: '6px', background: 'rgba(255,255,255,0.2)', padding: '2px 7px', borderRadius: '10px', fontSize: '11px' }}>
              {usuario?.rol}
            </span>
          </span>
          <button onClick={cerrarSesion}
            style={{ background: 'rgba(255,255,255,0.1)', color: 'white', border: '1px solid rgba(255,255,255,0.2)', padding: '6px 12px', borderRadius: '6px', cursor: 'pointer', fontSize: '13px', whiteSpace: 'nowrap' }}>
            Salir
          </button>
        </div>
      </div>

      {/* Menú desplegable mobile */}
      {menuAbierto && (
        <div className="berro-nav-mobile berro-header-no-print" style={{
          background: '#1a1a2e', position: 'sticky', top: '56px', zIndex: 99,
          boxShadow: '0 4px 8px rgba(0,0,0,0.15)', display: 'none'
        }}>
          {navItems.map(item => (
            <button key={item.path} onClick={() => ir(item.path)}
              style={{
                display: 'block', width: '100%', textAlign: 'left',
                background: location.pathname === item.path ? 'rgba(255,255,255,0.12)' : 'transparent',
                color: 'white', border: 'none', borderTop: '1px solid rgba(255,255,255,0.08)',
                padding: '14px 20px', cursor: 'pointer', fontSize: '15px',
                fontWeight: location.pathname === item.path ? '600' : '400'
              }}>
              {item.label}
              {item.path === '/retiros-puntuales' && <Globito cantidad={pendientesRetiros} />}
            </button>
          ))}
        </div>
      )}

      <main><Outlet /></main>

      <style>{`
        @media (max-width: 720px) {
          .berro-menu-toggle { display: block !important; }
          .berro-nav-desktop { display: none !important; }
          .berro-nav-mobile { display: block !important; }
          .berro-user-name { display: none !important; }
        }
        @media print {
          .berro-header-no-print { display: none !important; }
        }
      `}</style>
    </div>
  )
}

// Círculo rojo con el número de pendientes. Si no hay ninguna, no se muestra.
function Globito({ cantidad }) {
  if (!cantidad) return null
  return (
    <span style={{
      display: 'inline-block', marginLeft: '6px', minWidth: '18px', height: '18px',
      padding: '0 5px', boxSizing: 'border-box', borderRadius: '9px',
      background: '#e53e3e', color: 'white', fontSize: '11px', fontWeight: '700',
      lineHeight: '18px', textAlign: 'center', verticalAlign: 'middle'
    }}>
      {cantidad > 99 ? '99+' : cantidad}
    </span>
  )
}
