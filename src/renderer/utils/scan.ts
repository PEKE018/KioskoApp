import type { Product } from '../stores/productsStore';

/**
 * [S-06] Servicio único de escaneo.
 *
 * Toda lectura de código de barras pasa por acá: POS, lector y cualquier
 * pantalla futura obtienen el mismo resultado (producto, selector de
 * duplicados, no encontrado o error) sin repetir la lógica ni consultar la
 * base dos veces por el mismo escaneo.
 */
export type ScanResult =
  | { type: 'product'; product: Product }
  | { type: 'multiple'; products: Product[] }
  | { type: 'notFound'; barcode: string }
  | { type: 'error'; error: string };

interface BarcodeLookupResponse {
  success: boolean;
  data?: Product | Product[] | null;
  notFound?: boolean;
  multiple?: boolean;
  error?: string;
}

export async function resolveScannedCode(code: string): Promise<ScanResult> {
  const barcode = code.trim();

  if (!barcode) {
    return { type: 'error', error: 'Código vacío' };
  }

  try {
    const result = await window.api.products.getByBarcode(barcode) as BarcodeLookupResponse;

    if (result.success && result.data) {
      if (result.multiple && Array.isArray(result.data)) {
        return { type: 'multiple', products: result.data };
      }

      if (Array.isArray(result.data)) {
        return result.data.length === 1
          ? { type: 'product', product: result.data[0] }
          : { type: 'multiple', products: result.data };
      }

      return { type: 'product', product: result.data };
    }

    if (result.notFound) {
      return { type: 'notFound', barcode };
    }

    return { type: 'error', error: result.error || 'No se pudo leer el código' };
  } catch (error) {
    return { type: 'error', error: 'Error de conexión al leer el código' };
  }
}
