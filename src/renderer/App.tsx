import { useEffect, useState } from 'react';
import { Routes, Route, Navigate } from 'react-router-dom';
import LicenseBlockScreen from './components/LicenseBlockScreen';
import { useAuthStore } from './stores/authStore';
import Layout from './components/layout/Layout';
import LoginPage from './pages/Login';
import SetupPage from './pages/Setup';
import POSPage from './pages/POS';
import ProductsPage from './pages/Products';
import CategoriesPage from './pages/Categories';
import StockPage from './pages/Stock';
import CashRegisterPage from './pages/CashRegister';
import CustomersPage from './pages/Customers';
import ReportsPage from './pages/Reports';
import SettingsPage from './pages/Settings';
import UsersPage from './pages/Users';

function PrivateRoute({ children }: { children: React.ReactNode }) {
  const user = useAuthStore((state) => state.user);
  
  if (!user) {
    return <Navigate to="/login" replace />;
  }
  
  return <>{children}</>;
}

function AdminRoute({ children }: { children: React.ReactNode }) {
  const user = useAuthStore((state) => state.user);
  
  if (!user) {
    return <Navigate to="/login" replace />;
  }
  
  if (user.role !== 'ADMIN') {
    return <Navigate to="/pos" replace />;
  }
  
  return <>{children}</>;
}

export default function App() {
  const checkSession = useAuthStore((state) => state.checkSession);
  const [needsSetup, setNeedsSetup] = useState<boolean | null>(null);
  const [licenseBlocked, setLicenseBlocked] = useState<{ message: string; paymentWarning?: string | null; daysUntilDue?: number | null; paymentUrl?: string | null } | null>(null);
  const [licenseWarning, setLicenseWarning] = useState<string | null>(null);

  // Verificar si necesita setup inicial
  useEffect(() => {
    const checkSetup = async () => {
      // Si ya se completó el setup, no mostrar
      const setupCompleted = localStorage.getItem('stockpos_setup_completed');
      if (setupCompleted === 'true') {
        setNeedsSetup(false);
        return;
      }

      // Verificar si el nombre del negocio es el default
      try {
        const result = await window.api.settings.get() as {
          success: boolean;
          data?: { businessName?: string };
        };
        
        if (result.success && result.data) {
          // Si el nombre es el default, mostrar setup
          const isDefault = !result.data.businessName || 
                           result.data.businessName === 'Mi Negocio' ||
                           result.data.businessName === 'Mi Kiosko';
          setNeedsSetup(isDefault);
        } else {
          // Si no hay config, mostrar setup
          setNeedsSetup(true);
        }
      } catch {
        // En caso de error, continuar sin setup
        setNeedsSetup(false);
      }
    };
    
    checkSetup();
  }, []);

  // Restaurar sesión en backend al iniciar la app
  useEffect(() => {
    checkSession();
  }, [checkSession]);

  // Verificar licencia (bloqueo por pago / aviso)
  const runLicenseCheck = async (force: boolean = false) => {
    try {
      const result = await window.api.license.getInfo(force) as {
        success: boolean;
        data?: {
          isValid: boolean;
          blocked: boolean;
          message: string;
          paymentWarning: string | null;
          daysUntilDue: number | null;
          dueDate: string | null;
          paymentUrl: string | null;
        };
      };
      if (result.success && result.data) {
        const d = result.data;
        const isDueExpired = d.dueDate ? new Date(d.dueDate).getTime() < Date.now() : false;
        if (d.blocked || isDueExpired || !d.isValid) {
          setLicenseBlocked({
            message: d.message || 'Sistema bloqueado. Regularice su situación.',
            paymentWarning: d.paymentWarning,
            daysUntilDue: d.daysUntilDue,
            paymentUrl: d.paymentUrl,
          });
        } else {
          setLicenseBlocked(null);
          if (d.paymentWarning) {
            setLicenseWarning(d.paymentWarning);
          }
        }
      }
    } catch {
      // No bloquear si falla la verificación
    }
  };

  useEffect(() => {
    runLicenseCheck();
    // Polling cada 5 minutos para detectar bloqueo instantáneo del admin
    const interval = setInterval(() => runLicenseCheck(true), 5 * 60 * 1000);
    // Verificar también al recuperar el foco de la ventana (throttled)
    let lastFocusCheck = 0;
    const onFocus = () => {
      const now = Date.now();
      if (now - lastFocusCheck > 60 * 1000) {
        lastFocusCheck = now;
        runLicenseCheck(true);
      }
    };
    window.addEventListener('focus', onFocus);
    return () => {
      clearInterval(interval);
      window.removeEventListener('focus', onFocus);
    };
  }, []);

  // Mostrar loading mientras verifica
  if (needsSetup === null) {
    return (
      <div className="min-h-screen bg-app-bg flex items-center justify-center">
        <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-primary-500"></div>
      </div>
    );
  }

    // Mostrar Setup si es necesario
  if (needsSetup) {
    return <SetupPage onComplete={() => setNeedsSetup(false)} />;
  }

  // Bloqueo por licencia/pago
  if (licenseBlocked) {
    return (
      <LicenseBlockScreen
        message={licenseBlocked.message}
        paymentWarning={licenseBlocked.paymentWarning}
        daysUntilDue={licenseBlocked.daysUntilDue}
        paymentUrl={licenseBlocked.paymentUrl ?? undefined}
        onActivated={() => runLicenseCheck()}
      />
    );
  }

  return (
    <>
      {licenseWarning && (
        <div className="fixed top-0 left-0 right-0 z-[9998] bg-yellow-500/90 text-yellow-900 text-sm font-medium px-4 py-2 text-center">
          {licenseWarning}
          <button
            onClick={() => setLicenseWarning(null)}
            className="ml-4 underline hover:no-underline"
          >
            Cerrar
          </button>
        </div>
      )}
    <Routes>
      {/* Página de login */}
      <Route path="/login" element={<LoginPage />} />
      
      {/* Rutas protegidas */}
      <Route
        path="/"
        element={
          <PrivateRoute>
            <Layout />
          </PrivateRoute>
        }
      >
        {/* Redirigir / a /pos */}
        <Route index element={<Navigate to="/pos" replace />} />
        
        {/* Punto de Venta - acceso para todos */}
        <Route path="pos" element={<POSPage />} />
        
        {/* Productos - solo admin */}
        <Route
          path="products"
          element={
            <AdminRoute>
              <ProductsPage />
            </AdminRoute>
          }
        />
        
        {/* Redirigir antigua ruta de carga de stock */}
        <Route path="stock/load" element={<Navigate to="/products" replace />} />
        
        {/* Categorías - solo admin */}
        <Route
          path="categories"
          element={
            <AdminRoute>
              <CategoriesPage />
            </AdminRoute>
          }
        />
        
        {/* Control de Stock - solo admin */}
        <Route
          path="stock"
          element={
            <AdminRoute>
              <StockPage />
            </AdminRoute>
          }
        />
        
        {/* Caja Registradora - acceso para todos */}
        <Route path="cash" element={<CashRegisterPage />} />
        
        {/* Clientes / Fiado */}
        <Route path="customers" element={<CustomersPage />} />
        
        {/* Reportes - solo admin */}
        <Route
          path="reports"
          element={
            <AdminRoute>
              <ReportsPage />
            </AdminRoute>
          }
        />
        
        {/* Usuarios - solo admin */}
        <Route
          path="users"
          element={
            <AdminRoute>
              <UsersPage />
            </AdminRoute>
          }
        />
        
        {/* Configuración - solo admin */}
        <Route
          path="settings"
          element={
            <AdminRoute>
              <SettingsPage />
            </AdminRoute>
          }
        />
      </Route>
      
      {/* 404 - redirigir a POS */}
      <Route path="*" element={<Navigate to="/pos" replace />} />
    </Routes>
    </>
  );
}
