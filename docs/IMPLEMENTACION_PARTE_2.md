# Implementación para producción — Parte 2 (Fases 5 a 7)

> Documento de cierre de las fases 5 a 7 de puesta a punto de **StockPOS 2.0.1**.
> Continúa `docs/IMPLEMENTACION_PARTE_1.md` (fases 0 a 4).
>
> Última actualización: diciembre de 2026.

## 1. Contexto y método

Mismas reglas que la Parte 1: sin migraciones destructivas, sin cambio de versiones de
dependencias, sin funcionalidades inventadas, base de datos intacta.

| Fase | Área | Estado |
|---|---|---|
| 5 | Seguridad (sesión persistida, navegación) + rendimiento (reportes) + higiene (gitignore) | ✅ terminada |
| 6 | Distribución y actualizaciones (backup pre-update, rollback, verificación de release) | ✅ terminada |
| 7 | Licencias (LIC-01): rediseño con Ed25519 + Firebase híbrido | ✅ terminada |

## 2. Fase 5 — Seguridad, rendimiento y higiene

| ID | Problema | Solución |
|---|---|---|
| SEC-05 | La sesión se reabre con un `userId` que manda el renderer (cualquiera podía abrir sesión de ADMIN) | El proceso principal guarda `userData/session.json` (sólo `userId`) tras un login válido; `auth:restoreSession` no recibe parámetros y reabre esa sesión; el renderer reconcilia su `localStorage` con lo que responde el backend |
| SEC-06 | `will-navigate` y `setWindowOpenHandler` no estaban configurados: un enlace podía navegar dentro de la ventana que tiene `window.api` | `will-navigate` sólo permite la URL de la app y `setWindowOpenHandler` deniega ventanas nuevas |
| PERF-02 | `reports:byCategory` traía todos los `saleItems` del período y sumaba en JS | Agregación con `groupBy` en SQLite: 134,61 ms → 24,47 ms |
| HK-01 | `.gitignore` estaba en UTF-16 y no ignoraba `CREDENCIALES_INICIALES.txt`; `.env.*` versionados | `.gitignore` reescrito en UTF-8; credenciales fuera del índice |

## 3. Fase 6 — Distribución y actualizaciones

### DIST-01 — Instalación segura de actualizaciones

- `src/main/services/autoUpdater.ts`: guarda `pendingUpdateVersion`; `updater:install` exige
  caja cerrada (`prisma.cashRegister.findFirst` con `status: 'OPEN'`) y backup **fresco** vía
  `createPreUpdateBackup`; si el backup falla no instala; escribe `markUpdateInstalling()` antes de
  `quitAndInstall`.
- `updater:install` salió de `PUBLIC_CHANNELS` en `ipcGuards.ts` (requiere sesión).

### DIST-02 — Rollback automático si la versión nueva no arranca

- Nuevos `src/main/services/updateRollbackDecision.ts` (puro, testeado: `parseUpdateState`,
  `decideRollback`, `MAX_POST_UPDATE_BOOT_ATTEMPTS = 2`) y `src/main/services/updateRollback.ts`
  (`markUpdateInstalling`, `beginStartupAfterUpdate`, `markStartupComplete`,
  `findLatestPreUpdateBackup`).
- Enganchado en `src/main/index.ts`: `beginStartupAfterUpdate()` antes de `checkLicense()` (si
  devuelve `true`, corta el arranque) y `markStartupComplete()` tras `createWindow()`.
- Si la versión nueva no arranca dos veces seguidas, el arranque siguiente ofrece restaurar el
  `PRE-UPDATE-*` más reciente (con backup de seguridad previo) y se relanza. Un cierre aislado
  (corte de luz) no dispara el diálogo.

### DIST-03 — Verificación de release

- `scripts/verify-release.js` + script npm `release:verify`: valida versión de `latest.yml` vs
  `package.json`, nombres sin espacios, existencia del `.exe`, tamaño, sha512, `.blockmap` y
  coherencia de `path`.
- `release/latest.yml` salió del índice y quedó en `.gitignore` (junto con `release/.icon-ico/`).

### DIST-04 — Documentación

- `docs/GUIA_PRODUCCION.md` reescrita (StockPOS, rutas reales, repo público, flujo de release,
  rollback, límites).
- `ARCHITECTURE.md` §8/árbol/comandos actualizados.

**Limitación deliberada:** no se activó `asar` ni firma de código. Activar asar exige `asarUnpack`
para los binarios de Prisma y probar el instalador completo; sin poder ejecutar la app el riesgo es
alto. Documentado como limitación.

## 4. Fase 7 — Licencias (LIC-01)

### Decisión de diseño

Se eligió el enfoque **híbrido Ed25519 + Firebase**:

- Validación local con Ed25519 (clave pública embebida). Funciona sin internet (crítico para POS).
- Phone-home a Firestore cada 7 días sólo para revocación/no-pago, con gracia offline de 30 días.
- Trial de 10 días generado localmente (best effort).
- Panel de gestión = consola de Firebase (gratis) o app web separada.

Costo: $0 con el free tier de Firebase (validación local + phone-home infrecuente = <0,3% del
free tier para 1.000 clientes).

### Cambios

| Archivo | Cambio |
|---|---|
| `src/main/services/licenseDecision.ts` | **Nuevo.** Lógica pura testeable: `parseToken`, `isExpired`, `isMachineMatch`, `needsPhoneHome`, `isWithinGrace`, `decideLicenseStatus` |
| `src/main/ipc/licenseHandlers.ts` | Reescrito: Ed25519 para licencias pagas, trial AES (best effort), phone-home a Firestore, gracia offline |
| `scripts/generate-license.js` | **Nuevo.** CLI para generar tokens firmados y registrar en Firestore (`--register`) |
| `firestore.rules` | **Nuevo.** Reglas de seguridad: lectura pública por ID, escritura solo desde consola/script |
| `.gitignore` | Agregado `.license-keys/` (clave privada nunca se commitea) |
| `ARCHITECTURE.md` §7 | Actualizado con el nuevo diseño |
| `src/tests/services/licenseDecision.test.ts` | **Nuevo.** 23 tests |

### Claves

- Generadas con `crypto.generateKeyPairSync('ed25519')`.
- Privada: `.license-keys/private.pem` (gitignored).
- Pública: embebida en `licenseHandlers.ts`.

### Configuración requerida (manual, por el usuario)

1. Crear proyecto en Firebase Console → Firestore.
2. Aplicar `firestore.rules`.
3. Reemplazar en `src/main/ipc/licenseHandlers.ts`:
   - `FIREBASE_PROJECT_ID = 'REPLACE_WITH_YOUR_PROJECT_ID'`
   - `FIREBASE_API_KEY = 'REPLACE_WITH_YOUR_API_KEY'`
4. Generar licencias con:
   ```
   node scripts/generate-license.js --email cliente@x.com --type pro --machine ANY --days 365
   ```
   Agregar `--register` y env `FIREBASE_PROJECT_ID`/`FIREBASE_API_KEY` para registrar en Firestore.
5. Revocar: cambiar `status` a `revoked` en la consola de Firebase.

### Dashboard de clientes

Sí es posible: una app web separada (o la consola de Firebase para empezar) que consulte la
colección `licenses`. No se construyó dentro de StockPOS para mantener el alcance mínimo. Es un
proyecto independiente que puede arrancarse cuando lo necesites.

### Limitaciones conocidas

- Trial renovable borrando el archivo de licencia (gratis, no es el foco).
- Revocación tarda hasta 7 días (intervalo de phone-home).
- `machineId` derivado de hostname + plataforma + CPU (débil pero suficiente).
- Firebase no configurado por defecto: con placeholders, phone-home devuelve `unreachable` y la
  gracia offline mantiene la app funcionando.

## 5. Verificación ejecutada

| Comprobación | Resultado |
|---|---|
| `npx tsc -p tsconfig.main.json --noEmit` | 0 errores |
| `npx tsc -p tsconfig.json --noEmit` | 0 errores |
| `npm run test:run` | 96 pasan, 1 skipped (23 nuevos en licenseDecision) |
| `node scripts/generate-license.js` | genera token válido |
| `npm run build` | no ejecutado en esta fase (sin cambios de build config) |

**Lo que no se pudo verificar:** la app Electron no se pudo abrir; el phone-home, la revocación y
el trial no se probaron en ejecución. La lógica pura (decisión) sí está testeada.

## 6. Archivos principales (fases 5-7)

**Nuevos**
- `src/main/services/updateRollbackDecision.ts`, `src/main/services/updateRollback.ts`
- `src/main/services/licenseDecision.ts`
- `scripts/verify-release.js`, `scripts/generate-license.js`
- `firestore.rules`
- `src/tests/services/updateRollback.test.ts`, `src/tests/services/licenseDecision.test.ts`

**Modificados de fondo**
- `src/main/services/autoUpdater.ts`, `src/main/index.ts`
- `src/main/ipc/ipcGuards.ts`, `src/main/ipc/licenseHandlers.ts`
- `package.json` (script `release:verify`)
- `ARCHITECTURE.md`, `docs/GUIA_PRODUCCION.md`

## 8. Integración de pagos (MercadoPago) — Ruta 1 manual

### Objetivo

Cobrar la licencia mensual sin backend propio: el cliente paga en MercadoPago, el admin
recibe la notificación, genera el token de licencia manualmente y se lo envía al cliente,
quien lo pega en la pantalla de bloqueo de la app.

### Flujo operativo (manual)

1. El cliente abre la app y ve la pantalla de bloqueo (`LicenseBlockScreen`) con el botón
   "Pagar / Regularizar".
2. El botón abre el link de pago configurado (`DEFAULT_PAYMENT_URL` en
   `src/renderer/components/LicenseBlockScreen.tsx`, ahora con el link real de MercadoPago).
3. El cliente completa el pago en MercadoPago (tarjeta, transferencia, etc.).
4. MercadoPago notifica al admin por email/panel ("Tu venta").
5. El admin genera el token de licencia:
   ```bash
   # Con gracia de pago (recomendado: 30 días de licencia por mes pagado)
   node scripts/generate-license.js --email cliente@x.com --type basic --machine ANY --days 30 --due 2026-01-31 --plan subscription --register
   ```
   (requiere env `FIREBASE_PROJECT_ID` y `FIREBASE_API_KEY`, y login admin vía `--register`).
6. El admin copia el token impreso y se lo envía al cliente (email/WhatsApp).
7. El cliente pega el token en la pantalla de bloqueo y presiona "Activar licencia".
   La app valida la firma Ed25519 localmente y desbloquea.
8. El admin marca el pago como pagado en el panel (`paymentStatus = paid`, `dueDate`
   actualizada) y, si corresponde, desbloquea (`blocked = false`).

### Configuración del link de pago

- En el código: constante `DEFAULT_PAYMENT_URL` en `LicenseBlockScreen.tsx`.
- En el panel admin (`StockPOS-Admin`): sección "Link de pago (MercadoPago)" guarda la URL en
  Firestore (`config/payment`, campo `url`). Sirve de referencia centralizada y para copiar.
- Para crear el link: MercadoPago → Cobrar → Link de pago → monto mensual → sin vencimiento.
  (Opción avanzada: Suscripciones/Preapproval para cobro recurrente automático.)

### Consideraciones

- Ruta 1 es manual: el envío del token depende del admin. Aceptable para los primeros clientes.
- Ruta 2 (futura): Cloud Function + webhook de MercadoPago + envío automático de token por email.
  Requiere backend (Firebase Functions) y servicio de email. Evaluar cuando el volumen lo justifique.
- El bloqueo por falta de pago se detecta en el próximo phone-home (≤5 min con polling activo,
  o al reiniciar la app). Para probar inmediatamente: borrar `license-check.json` en
  `%APPDATA%/StockPOS/` y reiniciar.
- `DEFAULT_PAYMENT_URL` debe mantenerse actualizado si se regenera el link de pago.

## 7. Candidatos para el futuro

- Activar `asar` + firma de código (requiere probar instalador completo).
- Dashboard web de clientes sobre Firestore.
- Migración a Electron versión mayor (28 está EOL).
- Token de sesión para `auth:restoreSession` (SEC-05 pendiente parcial).
- Backend propio si se necesita analytics de activación o revocación instantánea.
