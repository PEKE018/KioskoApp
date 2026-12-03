# StockPOS — Arquitectura real del sistema

> Este documento describe **lo que el código hace hoy**, no lo que se planea hacer.
> Si encontrás una diferencia entre este archivo y `src/`, el código tiene razón: corregí el documento.
>
> Última revisión: auditoría técnica de la versión 2.0.1. Los problemas conocidos y el plan de
> corrección están al final, referenciados por ID de hallazgo.

## 1. Stack

| Componente | Tecnología | Notas |
|---|---|---|
| Desktop | Electron 28 | `nodeIntegration: false`, `contextIsolation: true` |
| UI | React 18 + TypeScript | Vite como bundler |
| Estado | Zustand | Un store por dominio, no un store global |
| Estilos | Tailwind CSS | Tema oscuro por defecto |
| Base de datos | **SQLite** | Archivo local, sin servidor |
| ORM | **Prisma 5** | `PrismaClient` singleton en el proceso principal |
| Logging | electron-log | `src/main/utils/logger.ts` |
| Actualizaciones | electron-updater | GitHub Releases (`PEKE018/KioskoApp`) |
| Pruebas | Vitest | `src/tests/**` |

> **No hay PostgreSQL.** Versiones anteriores de este documento lo mencionaban por error.
> Tampoco hay backend remoto: la aplicación es 100 % local.

## 2. Estructura de carpetas (real)

```
src/
├── main/                          # Proceso principal de Electron
│   ├── index.ts                   # Entry point: ventana, ciclo de vida, errores globales
│   ├── preload.ts                 # contextBridge → window.api
│   ├── database/
│   │   ├── dbPaths.ts             # ÚNICA fuente de verdad de rutas (DB y backups)
│   │   ├── init.ts                # Conexión, migración legacy, seed inicial
│   │   ├── schemaMigrations.ts    # DDL y migraciones aditivas (fuente de verdad del esquema)
│   │   └── legacyMigration.ts     # Importación desde KioskoApp 1.0.19
│   ├── ipc/
│   │   ├── authHandlers.ts        # Login/PIN/sesión + usuarios + CAJA REGISTRADORA
│   │   ├── productHandlers.ts     # Productos, búsqueda, combos
│   │   ├── categoryHandlers.ts
│   │   ├── saleHandlers.ts        # Ventas + descuento de stock + caja + fiado
│   │   ├── stockHandlers.ts       # Movimientos de stock
│   │   ├── customerHandlers.ts    # Clientes y pagos de deuda
│   │   ├── reportHandlers.ts      # Reportes (filtran status COMPLETED)
│   │   ├── settingsHandlers.ts    # AppConfig
│   │   ├── backupHandlers.ts      # Crear/restaurar/exportar/importar backups
│   │   ├── ipcGuards.ts           # Sesión/rol obligatorios en todos los canales
│   │   └── licenseHandlers.ts     # Licencias (ver §7)
│   ├── services/
│   │   ├── autoUpdater.ts         # Updates + backup pre-actualización
│   │   ├── updateRollback.ts      # Rollback de datos si la versión nueva no arranca
│   │   └── updateRollbackDecision.ts # Decisión pura (testeada)
│   └── utils/
│       └── logger.ts
│
├── renderer/                      # Interfaz React
│   ├── App.tsx                    # Rutas + PrivateRoute/AdminRoute
│   ├── main.tsx
│   ├── components/
│   │   ├── layout/Layout.tsx
│   │   └── UpdateNotification.tsx
│   ├── pages/
│   │   ├── POS.tsx                # Punto de venta (captura de escaneo, carrito, pago)
│   │   ├── Products.tsx  Categories.tsx  Stock.tsx
│   │   ├── CashRegister.tsx  Customers.tsx  Reports.tsx
│   │   ├── Settings.tsx  Users.tsx  Login.tsx  Setup.tsx
│   ├── stores/
│   │   ├── posStore.ts            # Carrito y creación de venta
│   │   ├── productsStore.ts       # Catálogo + categorías
│   │   ├── authStore.ts  settingsStore.ts  themeStore.ts
│   │   └── posUIStore.ts          # Fullscreen, panel de atajos, voz
│   ├── styles/globals.css
│   ├── types/global.d.ts          # Tipos de window.api
│   └── utils/updateState.ts
│
├── shared/
│   └── utils/barcodeGenerator.ts  # Generador de códigos internos (main + renderer)
│
└── tests/
    ├── database/  stores/  utils/
    └── setup.ts
```

> El proceso de **caja** vive en `authHandlers.ts`, no en un módulo propio. Es deuda técnica conocida.

## 3. Capas y comunicación

```mermaid
flowchart LR
  UI[Renderer React] -->|window.api.<dominio>.<método>| PRE[preload.ts]
  PRE -->|ipcRenderer.invoke| IPC[ipcMain.handle]
  IPC --> PR[PrismaClient]
  PR --> DB[(stockpos.db)]
```

- El **renderer nunca toca Node ni la base**: solo `window.api` (expuesto por `contextBridge`).
- El **proceso principal** concentra toda la lógica de negocio y el acceso a datos.
- **Consecuencia importante:** todo el I/O corre en el hilo del main, que es único. Una consulta
  lenta bloquea el resto de los `invoke` (ver hallazgo PERF-01).

### Canales IPC

| Dominio | Canales |
|---|---|
| `products` | `getAll`, `getByBarcode`, `getByCategory`, `create`, `update`, `delete`, `search`, `getLowStock`, `getSimple`, `getCombos`, `getComboComponents`, `checkComboStock` |
| `categories` | `getAll`, `create`, `update`, `delete`, `reorder` |
| `sales` | `create`, `getToday`, `getByDateRange`, `getById`, `cancel`, `getDailySummary` |
| `stock` | `add`, `remove`, `getMovements`, `getAllMovements`, `adjust` |
| `auth` | `login`, `loginWithPin`, `logout`, `getCurrentUser`, `restoreSession`, `changePassword`, `getInitialCredentials` |
| `users` | `getAll`, `create`, `update`, `delete` (solo ADMIN) |
| `cashRegister` | `open`, `close`, `getCurrent`, `getHistory`, `getById`, `forceClose` |
| `reports` | `salesByDay`, `topProducts`, `profit`, `byCategory`, `byCashier`, `cashierHistory` |
| `settings` | `get`, `update` |
| `customers` | `getAll`, `getById`, `search`, `create`, `update`, `delete`, `registerPayment`, `getWithDebt` |
| `backup` | `create`, `restore`, `list`, `delete`, `export`, `import`, `getDir` |
| `license` | `validate`, `activate`, `getInfo`, `hasFeature`, `getMachineId` |
| `updater` | `check`, `download`, `install`, `getCurrentVersion` + eventos `update-*` |

## 4. Persistencia

### Rutas (una sola fuente de verdad: `dbPaths.ts`)

| Dato | Desarrollo | Producción |
|---|---|---|
| Base de datos | `prisma/stockpos.db` | `%APPDATA%/StockPOS/stockpos.db` (`app.getPath('userData')`) |
| Backups | `backups/` | `userData/backups/` |
| Copia extra | — | `Documentos/stockpos-backups/` |
| Sesión | `userData/session.json` | `userData/session.json` (sólo el `userId`; ver §6) |
| Estado de actualización | `userData/update-state.json` | Sólo mientras hay una actualización sin confirmar (ver §8) |

> La ruta de producción **no debe cambiar**: `legacyMigration.ts` la usa para detectar instalaciones previas.
> Si cambiás `productName` en `package.json`, cambia `userData`; el nombre de archivo `stockpos.db` se mantiene fijo.

### Modelo de datos

```mermaid
erDiagram
  Category ||--o{ Product : categoriza
  Product ||--o{ SaleItem : vendido_en
  Product ||--o{ StockMovement : mueve
  Product ||--o{ ComboComponent : compone
  Sale ||--o{ SaleItem : contiene
  User ||--o{ Sale : registra
  User ||--o{ StockMovement : autoriza
  User ||--o{ CashRegister : abre
  Customer ||--o{ Sale : debe
  Customer ||--o{ CreditPayment : paga
  CashRegister ||--o{ Sale : agrupa
```

| Modelo | Rol | Detalle a tener en cuenta |
|---|---|---|
| `User` | Usuarios | `role`: `ADMIN` \| `CASHIER`; `pin` único; `requirePasswordChange` |
| `Category` | Categorías | `color`, `icon`, `order` |
| `Product` | Productos | **`barcode` NO es único a propósito** (mismo código, productos distintos); `isCombo`, `separateCash`, `isCigarette` |
| `ComboComponent` | Combos | Un combo no tiene stock propio: descuenta el de sus componentes |
| `Sale` / `SaleItem` | Ventas | `paymentMethod`: CASH \| DEBIT \| CREDIT \| MIXED \| TRANSFER \| FIADO \| OTHER; `status`: COMPLETED \| CANCELLED \| PENDING |
| `StockMovement` | Historial de stock | Guarda `stockBefore`/`stockAfter` y el `userId` |
| `CashRegister` | Caja | **Una caja abierta por usuario/turno**: cada `userId` tiene la suya (S-08) |
| `Customer` / `CreditPayment` | Fiado | `balance` positivo = debe |
| `AppConfig` | Configuración | Registro único con `id = 'config'` |

### Migraciones

- **No hay carpeta `prisma/migrations/`.** El esquema se aplica con SQL en `schemaMigrations.ts`
  (`CREATE TABLE IF NOT EXISTS` + `ALTER TABLE ADD COLUMN`).
- Todas las migraciones deben ser **aditivas**. Nunca `DROP`, `DELETE` ni `migrate reset`.
- **Las migraciones corren antes de cualquier consulta de Prisma** en `initDatabase()`: Prisma espera
  todas las columnas declaradas en `schema.prisma`.
- Si la base no existe, se intenta primero **migrar una instalación de KioskoApp** (`legacyMigration.ts`)
  con validación y backup previo. Si la migración falla, **no se reemplaza por una base vacía**.

### Backups

- Manual desde Configuración y automático al cerrar la app (`window-all-closed`).
- Se conservan los últimos **10** backups de usuario y los últimos **5** de seguridad.
- Snapshot consistente con `VACUUM INTO` (sin copiar `.db` en caliente).
- Un backup se inspecciona antes de restaurarlo: `PRAGMA integrity_check` + todas las tablas de
  `schemaMigrations.ts` (módulo `backupValidation.ts`). Si no sirve, la base activa no se toca.
- La restauración automática del arranque sólo ofrece backups que pasen esa inspección, y
  únicamente cuando `stockpos.db` no existe (o está en 0 bytes): nunca reemplaza una base
  existente, ni siquiera si pesa menos de 50 KB.
- La rotación nunca borra `kioskoapp-pre-migration-*` (backup de la migración legacy).
- Antes de cada actualización se crea un `PRE-UPDATE-to-<versión>-<fecha>.db`.
- **Limitación conocida:** es una copia de archivo, no un snapshot consistente (hallazgo DB-05), y la
  restauración no desconecta Prisma (hallazgo DB-01). Ver §9 antes de tocar este módulo.

## 5. Flujos principales

### Venta en el POS

1. El cajero escanea (el lector es un **HID de teclado** que escribe en el input y envía `Enter`).
2. `POS.handleScan` → `products:getByBarcode`.
3. Si existe un producto → `posStore.addItem`. Si hay varios con el mismo código → selector.
4. Si no existe el código → busca por nombre; si tampoco → ofrece crear el producto.
5. `F2` abre el pago. Métodos: efectivo, débito, crédito, mixto, transferencia, fiado.
6. `sales:create` ejecuta **una transacción**: crea `Sale` + `SaleItem`, descuenta stock (o componentes
   del combo), registra `StockMovement`, incrementa la caja si entró efectivo y suma la deuda si es fiado.

### Atajos del POS (los que existen realmente)

| Tecla | Acción |
|---|---|
| `F1` | Panel de ayuda de atajos |
| `F2` | Abrir pago |
| `F4` | Buscar producto |
| `F11` | Pantalla completa |
| `F12` | Vaciar carrito |
| `↑` `↓` | Navegar carrito / resultados |
| `+` `-` | Cambiar cantidad del ítem seleccionado |
| `Supr` | Eliminar ítem seleccionado |
| `Esc` | Cerrar modal / salir de pantalla completa |

> Estos atajos se capturan a nivel `window`, pero se ignoran cuando el foco está en el campo de
escaneo/búsqueda o hay un modal abierto (S-04). El lector escribe en un `<input>` real, así que los
> códigos con `-` (por ejemplo `ART-XXXX`) no se comen. Mantener esa guarda al agregar atajos.

### Arranque

1. `requestSingleInstanceLock()` (una sola instancia).
2. `checkLicense()` — **solo escribe un log**, no bloquea (ver §7).
3. `initDatabase()`: ruta → migración legacy si hace falta → `$connect` → crear tablas → migraciones → seed.
4. `createWindow()` → registra todos los handlers IPC.
5. En producción: chequeo de actualizaciones a los 10 s.

## 6. Seguridad (estado actual)

| Control | Estado |
|---|---|
| `contextIsolation` | ✅ activo |
| `nodeIntegration` | ✅ desactivado |
| `window.api` acotada | ✅ solo los métodos declarados en `preload.ts` |
| Contraseñas | ✅ bcrypt (10 rondas) |
| PIN | ✅ único por usuario |
| CSP | ✅ aplicada con `<meta http-equiv="Content-Security-Policy">` en `index.html` (SEC-03). `script-src` admite `'unsafe-inline'` porque lo exige el preamble de React Refresh en desarrollo; no se permiten scripts remotos |
| Validación de sesión/rol en IPC | ✅ `ipcGuards.ts` envuelve `ipcMain.handle` antes de registrar los handlers: exige sesión en todos los canales salvo la lista pública (login, setup, licencia y updater) y rol ADMIN en usuarios, categorías/edición de productos, stock manual, reportes, backups y cancelación de ventas (SEC-01) |
| Sesión autoritativa en el proceso principal | ✅ tras un login válido se guarda el `userId` en `userData/session.json`; `auth:restoreSession` **no recibe parámetros** y sólo reabre esa sesión (SEC-05) |
| Navegación de la ventana | ✅ `will-navigate` sólo permite la URL de la app y `setWindowOpenHandler` deniega ventanas nuevas (SEC-06) |
| `asar` | ❌ desactivado: el código se distribuye legible (SEC-04) |
| Firma de instaladores | ❌ no configurada |

> **Limitación conocida:** `session.json` guarda sólo el `userId` y no está cifrado: alguien con
> acceso de escritura a `userData` puede reemplazarlo. Lo que se cerró es el camino por IPC (antes
> cualquier renderer podía abrir una sesión de ADMIN mandando un `userId`). El renderer ya no elige
> el usuario: al arrancar se reabre la sesión guardada por el proceso principal y `checkSession()`
> reconcilia el `localStorage` con lo que responde el backend.
> Los movimientos de stock usan el usuario de la sesión, no el `userId` que manda el renderer.

## 7. Licencias (fase 7 — LIC-01 resuelto)

Diseño híbrido Ed25519 + Firebase:

- **Validación local con Ed25519.** La clave pública va embebida en la app; la privada vive
  fuera del repo (`.license-keys/private.pem`, gitignored) y se usa con
  `scripts/generate-license.js`. Un token es `base64url(payload).base64url(firma)`.
  Sin firma válida no se acepta: no se puede generar licencias aunque se decompile la app.
- **Phone-home a Firestore cada 7 días** sólo para revocación/no-pago, con gracia offline de
  30 días. La validación principal es local: la app funciona sin internet (crítico para POS).
- **Trial de 15 días** generado localmente (best effort, no es el foco de seguridad).
- **Revocación:** cambiar `status` a `revoked` en la consola de Firebase. El cliente lo
  detecta en el siguiente phone-home (≤7 días) y la app se bloquea.
- **Panel de gestión:** la consola de Firebase (gratis) o una app web separada que consulte
  Firestore. No se construyó UI dentro de StockPOS.
- **Configuración requerida:** `FIREBASE_PROJECT_ID` y `FIREBASE_API_KEY` en
  `src/main/ipc/licenseHandlers.ts` (reemplazar los placeholders `REPLACE_WITH_...`).
  Reglas de seguridad en `firestore.rules`.
- `checkLicense()` en `index.ts` sigue siendo informativo (solo loguea); la app no se cierra
  por licencia inválida, pero `license:validate` refleja el estado real.

**Limitaciones conocidas:**
- El trial sigue siendo renovable borrando el archivo de licencia (es gratis, no es el foco).
- La revocación tarda hasta 7 días en aplicarse (intervalo de phone-home).
- El machineId se deriva de hostname + plataforma + CPU (débil, pero suficiente).

## 8. Actualizaciones

- `electron-updater` con `publish.provider: github` → `PEKE018/KioskoApp`. El repo debe ser
  **público**: la app del cliente no manda token y `electron-updater` no lee releases privados.
- `autoDownload: false` y `autoInstallOnAppQuit: false`: el usuario decide cuándo descargar e instalar.
- Antes de instalar, se crea un backup `PRE-UPDATE-*` en `userData/backups` y en Documentos.
- El canal `updater:install` dejó de ser público: requiere sesión iniciada y el proceso principal
  exige **caja cerrada** y un **backup fresco** antes de `quitAndInstall`. La comprobación del
  renderer (`UpdateNotification`, `Settings`) es sólo informativa; la guarda real está en
  `autoUpdater.ts`.
- **Rollback (DIST-02):** instalar escribe `userData/update-state.json`. Si la versión nueva arranca
  bien, el archivo se borra al crear la ventana. Si no llega a arrancar **dos veces seguidas**, el
  arranque siguiente ofrece restaurar el `PRE-UPDATE-*` más reciente (con backup de seguridad previo)
  y se relanza. Un cierre de golpe aislado (corte de luz) no dispara el diálogo.
- `scripts/verify-release.js` (`npm run release:verify`) valida que `latest.yml` coincida con
  `package.json`, que el nombre del asset no tenga espacios (bug de 1.1.0) y que el `.exe` exista con
  el tamaño/sha512 declarados. `release/latest.yml` ya no se versiona: es un artefacto.

## 9. Problemas conocidos que afectan a este diseño

Consulta el informe de auditoría para el detalle completo. Los que **no** hay que olvidar al tocar código:

| ID | Riesgo | Dónde |
|---|---|---|
| **DB-06** | No hay migraciones versionadas; el esquema se mantiene con SQL crudo | `schemaMigrations.ts` |
| **PERF-01** | Todo el I/O en el proceso principal: una consulta lenta congela la UI | `index.ts` |
| **LIC-01** | El sistema de licencias no protege | `licenseHandlers.ts` |

## 10. Comandos

```bash
npm run dev            # vite + tsc --watch + electron
npm run build          # renderer (vite) + main (tsc)
npm run package        # build + electron-builder (NSIS)
npm run release:verify # valida latest.yml + instalador antes de publicar
npm run test:run       # vitest, una pasada
npm run db:generate    # prisma generate
npm run db:studio      # prisma studio
```

## 11. Convenciones

- **Rutas de DB y backups:** siempre importar de `dbPaths.ts`. Nunca recalcularlas.
- **Esquema:** todo cambio va en `schemaMigrations.ts` **y** en `schema.prisma`, y debe ser aditivo.
- **Errores de IPC:** los handlers devuelven `{ success, data }` o `{ success: false, error }`; no lanzan.
- **Estado del renderer:** un store de Zustand por dominio en `src/renderer/stores/`.
- **Migraciones legacy:** cualquier cambio de esquema debe seguir funcionando sobre una base migrada de
  KioskoApp; `legacyMigration.ts` reusa `schemaMigrations.ts` justamente para eso.
