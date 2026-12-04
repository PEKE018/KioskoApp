import { useState, useEffect } from 'react';

interface Props {
  message: string;
  paymentWarning?: string | null;
  daysUntilDue?: number | null;
  paymentUrl?: string;
  onActivated?: () => void;
}

const DEFAULT_PAYMENT_URL = 'https://mpago.li/2adjqtH';

export default function LicenseBlockScreen({ message, paymentWarning, daysUntilDue, paymentUrl, onActivated }: Props) {
  const [loading, setLoading] = useState(false);
  const [token, setToken] = useState('');
  const [activating, setActivating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState(false);

  // Si el bloqueo persiste/cambia de mensaje tras la activación, resetear el
  // estado "Verificando..." para no quedar colgado.
  useEffect(() => {
    setSuccess(false);
  }, [message]);

  const handlePay = async () => {
    setLoading(true);
    try {
      await window.api.app.openExternal(paymentUrl || DEFAULT_PAYMENT_URL);
    } finally {
      setLoading(false);
    }
  };

  const handleCancel = async () => {
    await window.api.app.quit();
  };

  const handleActivate = async () => {
    const trimmed = token.trim();
    if (!trimmed) {
      setError('Pegá tu token de licencia.');
      return;
    }
    setActivating(true);
    setError(null);
    try {
      const result = await window.api.license.activate(trimmed) as { success: boolean; error?: string; info?: { isValid?: boolean; blocked?: boolean; message?: string } };
      if (result.success) {
        const info = result.info;
        if (info && (info.blocked || info.isValid === false)) {
          setError(info.message || 'Token inválido. Verificá que sea correcto.');
          setSuccess(false);
          return;
        }
        setSuccess(true);
        setToken('');
        // Re-verificar licencia para desbloquear si corresponde
        if (onActivated) {
          setTimeout(() => {
            try { void onActivated(); } catch { /* ignore */ }
            // Si sigue bloqueado, quitar el "Verificando..." para no colgar
            setTimeout(() => setSuccess(false), 1500);
          }, 500);
        } else {
          setTimeout(() => setSuccess(false), 1500);
        }
      } else {
        setError(result.error || 'Token inválido. Verificá que sea correcto.');
      }
    } catch {
      setError('Error al activar la licencia. Intentá de nuevo.');
    } finally {
      setActivating(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-slate-900/95 backdrop-blur-sm">
      <div className="bg-slate-800 border border-slate-700 rounded-2xl shadow-2xl p-8 max-w-md w-full mx-4 text-center space-y-6">
        <div className="text-6xl">🔒</div>
        <h1 className="text-2xl font-bold text-white">Sistema bloqueado</h1>
        <p className="text-slate-300">{message}</p>
        {paymentWarning && (
          <div className="bg-yellow-500/20 text-yellow-200 text-sm p-3 rounded-lg">
            {paymentWarning}
            {daysUntilDue !== null && daysUntilDue !== undefined && daysUntilDue > 0 && (
              <span> ({daysUntilDue} día{daysUntilDue === 1 ? '' : 's'})</span>
            )}
          </div>
        )}

        {/* Activación de licencia */}
        <div className="space-y-2 text-left">
          <label className="block text-sm text-slate-300 font-medium">
            ¿Ya tenés token? Ingresalo acá
          </label>
          <textarea
            value={token}
            onChange={(e) => setToken(e.target.value)}
            placeholder="Pegá tu token de licencia..."
            rows={3}
            className="w-full bg-slate-900 border border-slate-600 rounded-lg px-3 py-2 text-sm text-white placeholder-slate-500 focus:outline-none focus:ring-2 focus:ring-green-500 resize-none"
            disabled={activating || success}
          />
          {error && (
            <p className="text-red-400 text-xs">{error}</p>
          )}
          {success && (
            <p className="text-green-400 text-xs">Licencia activada. Verificando...</p>
          )}
          <button
            onClick={handleActivate}
            disabled={activating || success || !token.trim()}
            className="w-full bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white font-semibold py-2.5 rounded-lg transition-colors text-sm"
          >
            {activating ? 'Activando...' : success ? 'Activada' : 'Activar licencia'}
          </button>
        </div>

        <div className="flex flex-col gap-3 pt-2">
          <button
            onClick={handlePay}
            disabled={loading}
            className="w-full bg-green-600 hover:bg-green-700 disabled:opacity-50 text-white font-semibold py-3 rounded-lg transition-colors"
          >
            {loading ? 'Abriendo...' : 'Pagar / Regularizar'}
          </button>
          <button
            onClick={handleCancel}
            className="w-full bg-slate-700 hover:bg-slate-600 text-slate-200 font-medium py-3 rounded-lg transition-colors"
          >
            Cancelar / Salir
          </button>
        </div>
        <p className="text-xs text-slate-500">
          Contactá a soporte si creés que esto es un error.
        </p>
      </div>
    </div>
  );
}