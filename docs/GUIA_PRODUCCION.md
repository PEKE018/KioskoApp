# Guía de Producción - StockPOS

## Checklist para Release a Producción

### ✅ Antes de Distribuir

- [ ] **Tests pasando**: `npm run test:run`
- [ ] **Build exitoso**: `npm run build`
- [ ] **Sin errores de TypeScript** (`tsc -p tsconfig.main.json` y `tsconfig.json`)
- [ ] **Versión actualizada** en `package.json` (la misma que vas a publicar)
- [ ] **`npm run release:verify` OK** (ver más abajo: valida `latest.yml` contra el instalador real)

### ✅ Seguridad

- [ ] Las credenciales por defecto se generan aleatoriamente (`CREDENCIALES_INICIALES.txt`, no se versiona)
- [ ] Logger configurado (sin `console.log` en producción)
- [ ] Contraseñas hasheadas con bcrypt

### ✅ Backup

- [ ] Sistema de backup funcionando (copia consistente con `VACUUM INTO`, no copia del `.db` en caliente)
- [ ] Backups en `%APPDATA%/StockPOS/backups`
- [ ] Copia adicional en `Documentos/stockpos-backups`
- [ ] Se mantienen los últimos 10 backups; los `PRE-UPDATE-*` **no** se rotan

### ✅ Documentación

- [ ] Manual de usuario: `docs/MANUAL_USUARIO.md`
- [ ] Firma de código (opcional): `docs/FIRMA_DE_CODIGO.md`
- [ ] Arquitectura: `ARCHITECTURE.md`

---

## Proceso de Release

### 1. Actualizar Versión

```json
// package.json
{
  "version": "2.1.0"
}
```

Seguir [SemVer](https://semver.org/):

- **MAJOR** (2.0.0 → 3.0.0): cambios incompatibles
- **MINOR** (2.0.0 → 2.1.0): nuevas funcionalidades
- **PATCH** (2.0.0 → 2.0.1): corrección de bugs

### 2. Compilar

```bash
npm run build
```

### 3. Empaquetar Instalador

```bash
npm run package
```

Genera en `release/`: el instalador NSIS, su `.blockmap` y `latest.yml`.

### 4. Verificar los artefactos (obligatorio)

```bash
npm run release:verify
```

Comprueba que:

- la versión de `latest.yml` coincide con `package.json`;
- el nombre de archivo del yml **no tiene espacios** (si los tiene, el updater pide una URL que da 404);
- el `.exe` existe en `release/`, con el tamaño y el sha512 que declara el yml.

Si falla, **no publiques**: la actualización no va a llegar a los clientes.

### 5. Probar en una máquina limpia

1. Instalar en una VM o PC de prueba.
2. Verificar que la app inicia y las credenciales iniciales están en el archivo generado.
3. Probar: login, POS, Stock, Caja (apertura/cierre), Backup/Restore.
4. Probar una actualización desde la versión anterior publicada (ver "Actualizaciones").

### 6. Firmar (opcional)

Ver `docs/FIRMA_DE_CODIGO.md`. La app funciona sin firma; Windows muestra "editor desconocido"
en el SmartScreen. Hoy `win.signAndEditExecutable` está en `false` en `package.json`.

---

## Distribución

### Opción 1: GitHub Releases (la que usa el updater)

1. Crear el tag: `git tag v2.1.0 && git push origin v2.1.0`
2. Crear el Release en GitHub y adjuntar **exactamente** los archivos de `release/`:
   - `StockPOS-Setup-2.1.0.exe`
   - `StockPOS-Setup-2.1.0.exe.blockmap`
   - `latest.yml`
3. Verificar que `latest.yml` publicado apunte al mismo nombre de archivo que subiste.

**Requisito:** el repositorio `PEKE018/KioskoApp` tiene que ser **público**. La app en la máquina
del cliente descarga sin token; si el repo es privado, `electron-updater` no puede leer el release
y las actualizaciones fallan en silencio (queda el error en los logs).

### Opción 2: USB/Pendrive

1. Copiar `StockPOS-Setup-X.X.X.exe` al pendrive.
2. Agregar un `LEAME.txt` con instrucciones básicas (y opcionalmente el manual en PDF).

No requiere hosting, pero no recibe actualizaciones automáticas.

### Opción 3: Servidor propio

`setUpdateFeedURL('https://tu-servidor.com/updates')` en `src/main/services/autoUpdater.ts`.
Estructura:

```
/updates/
  ├── latest.yml
  └── StockPOS-Setup-2.1.0.exe
```

---

## Actualizaciones Automáticas

### Cómo funciona hoy

- `electron-updater` con `publish.provider: github` → `PEKE018/KioskoApp` (configurado en `package.json`).
- `autoDownload: false` y `autoInstallOnAppQuit: false`: el usuario decide descargar e instalar.
- Al descargarse una actualización se crea un backup `PRE-UPDATE-to-<versión>-<fecha>.db` en
  `%APPDATA%/StockPOS/backups` y en `Documentos/stockpos-backups`.
- Al instalar, el **proceso principal** (no sólo la pantalla) verifica que **no haya una caja abierta**
  y crea un **backup final** justo antes de cerrar. Si el backup falla, la instalación se cancela:
  el usuario puede reintentar sin perder nada.
- Si la versión nueva **no arranca dos veces seguidas**, al arrancar la app ofrece restaurar el backup
  previo a la actualización. Antes de reemplazar nada se guarda un backup de seguridad de los datos
  actuales (misma lógica que Restaurar Backup).
- Las migraciones de esquema son aditivas (`schemaMigrations.ts`): nunca borran tablas ni columnas.

### Limitaciones conocidas

- **No hay canal beta**: el updater sólo lee releases estables del repo. Para probar una beta, publicá
  un release de prueba en otro repo o usá `setUpdateFeedURL` contra una carpeta de prueba.
- **No hay firma de código**: Windows muestra "editor desconocido". Active Directory/SmartScreen pueden
  pedir confirmación extra al instalar.
- **`asar` está desactivado** (`"asar": false`) a propósito: el cliente de Prisma y sus binarios se
  resuelven desde disco. Activarlo requiere `asarUnpack` para esos binarios y probar el instalador
  completo; hasta entonces no se toca.
- La base de datos vive en `%APPDATA%/StockPOS/stockpos.db` y **nunca** se toca al actualizar ni al
  desinstalar (`deleteAppDataOnUninstall: false`).

---

## Licencias

> El sistema actual **no protege** (clave simétrica hardcodeada, sin firma). Está documentado como
> hallazgo **LIC-01** en `ARCHITECTURE.md`; el rediseño (tokens Ed25519, activación y revocación)
> está pendiente. No construir funcionalidad comercial que dependa del esquema actual.

### Tipos de licencia previstos

| Tipo | Características | Uso Recomendado |
|------|-----------------|-----------------|
| trial | POS, Stock, Clientes | Evaluación (15 días) |
| basic | + Backup | Kiosco pequeño |
| pro | + Reportes, Multi-usuario | Kiosco mediano |
| enterprise | + Multi-sucursal, API | Cadena de kioscos |

---

## Soporte Post-Venta

### Información útil para diagnóstico

El cliente puede proporcionar:

1. **ID de Máquina**: Configuración > Licencia > Ver ID
2. **Versión**: Configuración > Acerca de
3. **Logs**: `%APPDATA%/StockPOS/logs/`
4. **Crash log**: `%APPDATA%/StockPOS/crash-log.txt`
5. **Estado de actualización** (si la app no abre después de actualizar): `%APPDATA%/StockPOS/update-state.json`
6. **Backups**: `%APPDATA%/StockPOS/backups` y `Documentos/stockpos-backups`

### Problemas comunes

| Problema | Solución |
|----------|----------|
| No inicia | Verificar que no haya otra instancia corriendo; revisar `crash-log.txt` |
| No abre después de actualizar | Restaurar el `PRE-UPDATE-*.db` más reciente (la app lo ofrece sola al segundo intento) |
| Base de datos corrupta | Restaurar desde backup |
| Licencia no válida | Verificar machine ID, generar nueva licencia |
| Escáner no funciona | Configurar escáner en modo teclado |
| La actualización no aparece | `npm run release:verify`; confirmar repo público y `latest.yml` con el nombre exacto |

---

## Registro de Cambios

Mantener `CHANGELOG.md` con los cambios de cada versión.

```markdown
## [2.1.0] - 2026-XX-XX

### Agregado
- ...

### Corregido
- ...
```
