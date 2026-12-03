import { useState } from 'react';

interface Props {
  message: string;
  paymentWarning?: string | null;
  daysUntilDue?: number | null;
  paymentUrl?: string;
}

const DEFAULT_PAYMENT_URL = 'https://mpago.la/stockpos';

export default function LicenseBlockScreen({ message, paymentWarning, daysUntilDue, paymentUrl }: Props) {
  const [loading, setLoading] = useState(false);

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
