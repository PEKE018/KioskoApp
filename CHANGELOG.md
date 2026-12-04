# Changelog

Cambios relevantes de StockPOS. El formato sigue [Keep a Changelog](https://keepachangelog.com/es-ES/1.1.0/)
y el versionado es [SemVer](https://semver.org/lang/es/).

## [2.2.18] - 2026-12-04

### Nueva funcionalidad

- **Venta con stock negativo (backorder)**: ahora se pueden vender productos incluso cuando el stock es 0 o negativo.
  El stock negativo se acumula y se compensa automáticamente cuando se cargan nuevas unidades.
  Por ejemplo: vender 4 unidades con stock 0 deja stock en -4; al cargar 10 unidades, el stock pasa
  a 6 (se consumen las 4 negativas primero).

### Mejoras

- **Eliminadas validaciones de stock en ventas**: removidas las restricciones `if (product.stock < quantity)`
  en `saleHandlers.ts` y `stockHandlers.ts`, permitiendo ventas sobre pedido.
- **Mejoras en la UI del badge de stock**: se añadió visualización de stock negativo como "Stock neg." en la tarjeta de productos.

## [2.2.17] - 2026-12-04

### Seguridad

- **Bloqueo por intentos fallidos**: el login con contraseña y el login con PIN se bloquean 5 minutos
  después de 5 intentos incorrectos. El registro se guarda en `login-attempts.json` dentro del
  userData, así que reiniciar la app no borra el bloqueo.
- **Ventas atadas a la sesión**: `sales:create` ahora toma el usuario de la sesión del proceso
  principal e ignora el `userId` que manda el renderer. Antes un renderer comprometido podía
  atribuir ventas a otro usuario y usar su caja.
- **ErrorBoundary**: un error de renderizado muestra una pantalla de recuperación con botón para
  reintentar, en lugar de dejar la ventana en blanco.

### Documentación

- README y `docs/GUIA_PRODUCCION.md` actualizados: versión, rutas reales del userData
  (`%APPDATA%/stock-pos`) y estado real del sistema de licencias. Se quitaron las menciones a
  impresión de tickets, que todavía no está implementada.

## [2.2.16] - 2026-12-04

### Corregido

- **Licencias que no activaban**: una licencia válida cuyo documento no existe en Firestore (404) se
  mostraba como revocada y bloqueada. Ahora un 404 significa "licencia no registrada" y la app
  arranca normalmente; sólo se revoca con `status: 'revoked'` o `blocked: true`.
- **Recuperación de licencias**: si el estado local quedó revocado, se fuerza una nueva consulta en
  lugar de quedar bloqueado sin llamar al servidor.
- **Segundo usuario sin PIN**: crear o editar un usuario con el PIN vacío guardaba `''`, que chocaba
  con el índice único de la columna. Ahora el PIN vacío se guarda como `NULL`.
