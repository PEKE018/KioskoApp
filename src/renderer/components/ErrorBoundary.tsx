import React from 'react';

interface ErrorBoundaryProps {
  children: React.ReactNode;
}

interface ErrorBoundaryState {
  error: Error | null;
}

/**
 * Evita que un error de renderizado (por ejemplo, un dato con forma
 * inesperada al abrir una pantalla) deje la ventana en blanco sin salida.
 */
export class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, errorInfo: React.ErrorInfo): void {
    console.error('[StockPOS] Error de renderizado:', error, errorInfo);
  }

  private handleReload = (): void => {
    window.location.reload();
  };

  render(): React.ReactNode {
    const { error } = this.state;

    if (!error) {
      return this.props.children;
    }

    return (
      <div className="min-h-screen bg-app-bg text-app-text flex items-center justify-center p-6">
        <div className="max-w-lg w-full bg-app-card border border-app-border rounded-2xl p-8 text-center">
          <h1 className="text-xl font-semibold mb-2">Algo salió mal</h1>
          <p className="text-app-muted mb-6">
            La pantalla se cerró por un error inesperado. Tus ventas guardadas no se pierden:
            reintentá abrir la aplicación.
          </p>
          <button onClick={this.handleReload} className="btn btn-primary">
            Reintentar
          </button>
          <p className="mt-6 text-xs text-app-muted break-words">
            {error.message || 'Error desconocido'}
          </p>
        </div>
      </div>
    );
  }
}

export default ErrorBoundary;
