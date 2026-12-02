# Implementación para producción — Parte 1 (Fases 0 a 4)

> Documento de cierre de las fases 0 a 4 de puesta a punto de **StockPOS 2.0.1**.
> La Parte 2 se escribirá al terminar las fases 5 a 7.
>
> Última actualización: diciembre de 2026.

## 1. Contexto y método

El punto de partida fue una auditoría técnica de la versión 2.0.1 con hallazgos identificados por
prefijo (`H-`, `S-`, `DB-`, `BAR-`, `PERF-`, `SEC-`, `LIC-`). El checklist original de 57 tareas se
trabajó en el chat y **no quedó guardado en el repositorio**, así que las fases se reconstruyeron a
partir de `ARCHITECTURE.md` y de los IDs de hallazgo:

| Fase | Área | Estado |
|---|---|---|
| 0 | Higiene y consistencia del código | ✅ terminada |
| 1 | Estabilidad y operación diaria | ✅ terminada |
| 2 | Integridad de datos y backups | ✅ terminada |
| 3 | Rendimiento | ✅ terminada |
| 4 | Seguridad (sesión/rol en IPC y CSP) | ✅ terminada |

Reglas respetadas en todo el trabajo:

- No se ejecutaron migraciones destructivas ni se borraron datos.
- No se cambiaron versiones de dependencias (sólo se quitaron `i18next` y `react-i18next`).
- No se agregaron funcionalidades que el producto no tuviera.
- La base de datos sigue en `userData` y el esquema sigue siendo aditivo.

> **Aclaración sobre la numeración:** `ARCHITECTURE.md` mencionaba un rediseño de licencias como
> “Fase 4”. Ese rediseño requiere un backend con clave privada Ed25519 y revocación, así que no se
> encaró acá; la Fase 4 se dedicó a la seguridad, que era el riesgo pendiente más alto. El sistema de
> licencias sigue como estaba (hallazgo **LIC-01**) y es candidato para las fases 5 a 7.

## 2. Fase 0 — Higiene y consistencia

| ID | Problema | Solución |
|---|---|---|
| H-01 | `ARCHITECTURE.md` describía PostgreSQL, i18n y rutas que no existían | Documento reescrito contra el código real |
| H-02 | `checkForEmptyDatabaseWithBackups()` podía disparar restauraciones/borrados al arrancar | Función eliminada; el arranque ya no decide sobre la base vacía por su cuenta |
| H-03 | Dos generadores de códigos internos (uno en `productHandlers.ts`, otro en `shared/`) | Una sola implementación en `src/shared/utils/barcodeGenerator.ts`; se borró el `.js` duplicado |
| H-04 | `console.log` dispersos en producción | Reemplazados por `logger` o eliminados |
| H-05 | `getIconPath()` probaba tres rutas en cada arranque | Una ruta por entorno (`build/` en desarrollo, `resources/` en producción) |
| H-06 | i18n a medio hacer: sólo 3 archivos lo usaban y el resto tenía textos fijos en español | Se eliminó `src/renderer/i18n/`, el selector de idioma y las dependencias |

Además se resolvieron los bloqueos de TypeScript que impedían compilar el renderer.

## 3. Fase 1 — Estabilidad y operación

| ID | Problema | Solución |
|---|---|---|
| S-01 | Restaurar un backup podía dejar la app sin base o con Prisma desconectado | Reemplazo con rollback, verificación de integridad y reconexión garantizada |
| S-02 | Se podía vender sin stock o con ítems inválidos | Validación de ítems y stock dentro de la transacción de venta |
| S-03 | Cancelar una venta no revertía caja, fiado ni stock de combos | La cancelación revierte los tres efectos |
| S-04 | Los atajos del POS se comían teclas mientras se escribía o había un modal | Guardas por foco, modal y pantalla; `F12`/`Supr` no pisan la entrada |
| S-05 | Los backups se copiaban en caliente (`.db` + `-wal` + `-shm`) | `VACUUM INTO`, también para el backup previo a una actualización |
| S-06 | El escaneo estaba duplicado entre POS y store, con carreras | `resolveScannedCode()` único; deduplicación sólo del mismo código en vuelo |
| S-07 | `clearCart()` dejaba avisos colgados | Limpia también los avisos |
| S-08 | La caja era una sola por instalación y mezclaba turnos | La caja se resuelve por `userId` de la sesión, sin cambio de esquema |
| S-09 | El cierre forzado dejaba la caja en cero | Conserva `initialAmount + generalCashTotal` y diferencia 0 |
| S-10 | “Stock bajo” usaba un mínimo global | Compara contra el `minStock` real de cada producto |
| S-11 | Una transacción lenta podía quedar colgada | Timeout de 20 s en las transacciones de venta y cancelación |

## 4. Fase 2 — Integridad de datos y backups

Esta fase se concentró en la preocupación principal del usuario: **que una actualización o una
restauración no borren productos cargados**.

- **Nuevo `src/main/database/backupValidation.ts`**: inspecciona un backup con `PRAGMA integrity_check`
  y verifica que estén todas las tablas que declara `schemaMigrations.ts` (`inspectBackup`,
  `describeInspection`). No hay lista de tablas hardcodeada: se deriva del SQL del esquema.
- **`createBackup` verifica el archivo recién creado** antes de darlo por bueno; si no pasa, lo borra
  y devuelve error.
- **`restoreBackup` valida antes de tocar nada**, reemplaza con `replaceDatabaseWith()` y, si la base
  nueva falla la verificación, hace rollback desde un `safety-backup-*` y reconecta Prisma.
- **Rotación:** se conservan 10 backups `stockpos-backup-*` y 5 `safety-backup-*`. Los
  `kioskoapp-pre-migration-*` **nunca** se podan.
- **Arranque:** sólo se ofrece restaurar un backup que pase la inspección y **únicamente si
  `stockpos.db` no existe o está en 0 bytes**. Antes, una base chica (<50 KB) podía disparar el
  diálogo de restauración y reemplazar datos reales; eso ya no ocurre.

**Por qué las actualizaciones no borran productos:** la base vive en
`%APPDATA%/StockPOS/stockpos.db`, fuera de la carpeta de instalación, y las migraciones de
`schemaMigrations.ts` son aditivas (`CREATE TABLE IF NOT EXISTS` / `ALTER TABLE ADD COLUMN`). El
instalador reemplaza el programa, no la base. Sí se pierden datos si el usuario restaura a propósito
un backup viejo; por eso la restauración automática sobre una base existente quedó cerrada.

## 5. Fase 3 — Rendimiento

Se midió contra una copia de la base con **3.008 productos** (los datos sintéticos se borraron
después).

| Cambio | Antes | Después |
|---|---|---|
| `products:search` (filtro + límite en SQLite) | 49,32 ms | **1,37 ms** (≈36×) |
| `products:getAll` al abrir el POS | 59,7 ms y **1,09 MB** de payload | **0 ms / 0 MB** (el POS ya no carga el catálogo completo) |

- `products:search` filtra con `contains` sobre nombre, código y descripción y limita a 20 resultados.
- `POS.tsx` ya no llama `fetchProducts()` al montar: escanea y busca por IPC.
- **Equivalencia verificada** con 6 términos (`coca`, `7790895006006`, `prueba 299`, `alfajor`, `zzz`,
  `Sándwich`): los IDs devueltos son los mismos que con el filtro anterior en JS.

Quedó pendiente `reports:byCategory`, que todavía trae todos los `saleItems` del período y suma en JS.

## 6. Fase 4 — Seguridad

| ID | Problema | Solución |
|---|---|---|
| SEC-01 | Sólo `users:*` validaba sesión; el resto de los ~70 canales IPC respondía sin login | Nuevo `src/main/ipc/ipcGuards.ts` que envuelve `ipcMain.handle` antes de registrar los handlers |
| SEC-03 | La CSP estaba definida en `.env.*` pero nunca se aplicaba | `<meta http-equiv="Content-Security-Policy">` en `index.html`, incluida en el build |
| SEC-01b | El renderer podía mandar `userId` en los movimientos de stock y firmarlos a nombre de otro | Los handlers usan siempre el usuario de la sesión (`currentUserId`) |
| SEC-01c | `settings:update` era invocable sin sesión | Con sesión, sólo ADMIN; sin sesión, sólo mientras el negocio siga con el nombre de fábrica (setup inicial) |

Política del guard:

- **Públicos (antes del login):** login/PIN, sesión, credenciales iniciales, `settings:get`,
  `settings:update` (con la validación de setup), licencia y updater.
- **Sólo ADMIN:** usuarios, categorías, edición/borrado de productos, stock manual, reportes,
  backups, cancelación de ventas y `stock:getAllMovements`.
- **Cualquier sesión:** POS, ventas, caja del turno, clientes, lectura de catálogo y
  `products:create` (el POS permite crear un producto al escanear un código desconocido).

Detalle de la CSP: `default-src 'self' file:`, sin scripts remotos, `object-src 'none'`,
`base-uri 'self'`, `form-action 'self'` y sólo `fonts.googleapis.com` / `fonts.gstatic.com` como
orígenes externos. `script-src` conserva `'unsafe-inline'` porque el preamble de React Refresh lo
necesita en desarrollo; no se permiten scripts remotos ni `eval`.

**Limitación conocida:** `auth:restoreSession` sigue aceptando el `userId` que manda el renderer para
reabrir la sesión guardada en `localStorage`. Cerrarlo requiere persistir la sesión en el proceso
principal (token de sesión).

## 7. Verificación ejecutada

| Comprobación | Resultado |
|---|---|
| `npx tsc -p tsconfig.main.json --noEmit` | 0 errores |
| `npx tsc -p tsconfig.json --noEmit` (renderer + tests) | 0 errores |
| `npm run build` | exit 0 |
| `npm run test:run` | 65 pasan, 1 skipped |
| Guard de IPC (prueba temporal, ya eliminada) | 4/4: público sin sesión, bloqueo sin sesión, cajero limitado, admin con argumentos |
| CSP en `dist/renderer/index.html` | presente |
| `inspectBackup` sobre copia de la base real | `integrity_check` = ok, 11 tablas detectadas |

**Lo que no se pudo verificar:** la app Electron no se pudo abrir en este entorno, así que ningún
cambio visual fue visto ni se recorrió la UI. El mapeo de canales ADMIN se derivó de las rutas
`AdminRoute` y de los usos reales en `src/renderer`.

## 8. Cómo probarlo a mano (recomendado antes de release)

1. `npm run dev` y entrar como ADMIN.
2. Crear un producto, cargar stock y reiniciar la app: el producto debe seguir.
3. Entrar como CAJERO: no debe poder abrir Productos/Stock/Reportes/Usuarios/Config, y aunque se
   fuerce la ruta, las acciones deben responder “No tenés permisos para esta acción”.
4. Vender en efectivo, cancelar la venta y verificar caja y stock.
5. Abrir y cerrar caja; probar el cierre forzado y comprobar que el monto esperado no queda en cero.
6. Crear un backup, inspeccionarlo desde Configuración y restaurarlo en una copia de la base.
7. En DevTools, revisar la consola: no debe haber violaciones de CSP.

## 9. Archivos principales

**Nuevos**

- `src/main/database/backupValidation.ts`
- `src/main/ipc/ipcGuards.ts`
- `src/renderer/utils/scan.ts`

**Eliminados**

- `src/renderer/i18n/` (`index.ts`, `locales/en.json`, `locales/es.json`)
- `src/shared/utils/barcodeGenerator.js` (duplicado del `.ts`)

**Modificados de fondo**

- `src/main/ipc/backupHandlers.ts`, `src/main/database/init.ts` (Fase 2)
- `src/main/ipc/saleHandlers.ts`, `src/main/ipc/authHandlers.ts` (Fases 1 y 4)
- `src/main/ipc/productHandlers.ts`, `src/renderer/pages/POS.tsx`, `src/renderer/stores/posStore.ts` (Fases 1 y 3)
- `src/main/index.ts`, `index.html`, `src/main/ipc/settingsHandlers.ts`, `src/main/ipc/stockHandlers.ts` (Fase 4)
- `ARCHITECTURE.md`, `docs/MANUAL_USUARIO.md`

## 10. Candidatos para las fases 5 a 7

Sin cerrar el alcance (depende del checklist original), quedan como riesgos altos:

- **LIC-01:** licencias sin firma ni protección real; el rediseño necesita backend y claves.
- **SEC-04 / distribución:** `asar` desactivado y sin firma de instaladores.
- **Rendimiento:** `reports:byCategory` con agregación SQL.
- **Sesión:** token para `auth:restoreSession`.
- **Actualizaciones:** rollback automático si la versión nueva no abre y canal beta.
- **Plataforma:** Electron 28 está EOL; migrar de versión mayor es un proyecto aparte.
- **Housekeeping:** `.gitignore` tiene una línea corrupta en UTF-16 que impide ignorar
  `CREDENCIALES_INICIALES.txt`; `.env.development` y `.env.production` están versionados.
