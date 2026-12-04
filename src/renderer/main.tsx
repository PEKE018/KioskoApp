import React from 'react';
import ReactDOM from 'react-dom/client';
import { HashRouter } from 'react-router-dom';
import App from './App';
import { ErrorBoundary } from './components/ErrorBoundary';
import './styles/globals.css';
import { useThemeStore } from './stores/themeStore';

// Inicializar tema al cargar
useThemeStore.getState().initTheme();

console.log('[StockPOS] Iniciando renderer...');
console.log('[StockPOS] window.api disponible:', typeof (window as any).api);

try {
  const root = document.getElementById('root');
  console.log('[StockPOS] Root element:', root);
  
  if (root) {
    ReactDOM.createRoot(root).render(
      <React.StrictMode>
        <HashRouter>
          <ErrorBoundary>
            <App />
          </ErrorBoundary>
        </HashRouter>
      </React.StrictMode>
    );
    console.log('[StockPOS] React montado correctamente');
  } else {
    console.error('[StockPOS] No se encontró el elemento root');
  }
} catch (error) {
  console.error('[StockPOS] Error al montar React:', error);
}
