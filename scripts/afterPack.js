const path = require('path');
const fs = require('fs');

// Se ejecuta después de empaquetar la app y antes de construir el instalador.
module.exports = async function afterPack(context) {
  ensurePrisma(context);
  applyWindowsBranding(context);
};

function ensurePrisma(context) {
  const appOutDir = context.appOutDir;
  const resourcesDir = path.join(appOutDir, 'resources');
  const appDir = path.join(resourcesDir, 'app');

  console.log('[afterPack] Configurando Prisma para produccion...');
  console.log('[afterPack] App dir:', appDir);

  // Verificar y copiar .prisma si no existe
  const prismaDestDir = path.join(appDir, 'node_modules', '.prisma');
  const prismaSourceDir = path.join(__dirname, '..', 'node_modules', '.prisma');

  if (!fs.existsSync(prismaDestDir)) {
    console.log('[afterPack] Copiando .prisma manualmente...');
    console.log('[afterPack] Desde:', prismaSourceDir);
    console.log('[afterPack] Hacia:', prismaDestDir);

    if (fs.existsSync(prismaSourceDir)) {
      copyRecursive(prismaSourceDir, prismaDestDir);
      console.log('[afterPack] .prisma copiado correctamente');
    } else {
      console.error('[afterPack] ERROR: No se encontro .prisma en node_modules del proyecto');
    }
  } else {
    console.log('[afterPack] .prisma ya existe en destino');
  }

  // Verificar query engine
  const clientDir = path.join(prismaDestDir, 'client');
  if (fs.existsSync(clientDir)) {
    const files = fs.readdirSync(clientDir);
    const engineFile = files.find((f) => f.includes('query_engine'));
    if (engineFile) {
      console.log('[afterPack] Query engine encontrado:', engineFile);
    } else {
      console.log('[afterPack] WARN: Query engine no encontrado. Archivos:', files.join(', '));
    }
  } else {
    console.log('[afterPack] ERROR: Directorio client no existe en:', prismaDestDir);
  }
}

// [build] electron-builder no puede editar el .exe en este Windows: al descargar
// su caché de firma (winCodeSign) falla porque intenta crear symlinks de macOS
// sin privilegios, y el binario queda con el icono y los metadatos de Electron.
// Esto hace la misma edición con `resedit` (JS puro).
function applyWindowsBranding(context) {
  if (context.electronPlatformName !== 'win32') return;

  const ResEdit = require('resedit');
  const appInfo = context.packager.appInfo;
  const exeName = `${appInfo.productFilename}.exe`;
  const exePath = path.join(context.appOutDir, exeName);
  const iconPath = path.join(context.packager.projectDir, 'build', 'icon.ico');

  if (!fs.existsSync(exePath)) {
    throw new Error(`[afterPack] No se encontró el ejecutable: ${exePath}`);
  }

  if (!fs.existsSync(iconPath)) {
    throw new Error(`[afterPack] No se encontró el icono: ${iconPath}`);
  }

  const exe = ResEdit.NtExecutable.from(fs.readFileSync(exePath), { ignoreCert: true });
  const resources = ResEdit.NtExecutableResource.from(exe);

  const iconFile = ResEdit.Data.IconFile.from(fs.readFileSync(iconPath));
  const iconGroups = ResEdit.Resource.IconGroupEntry.fromEntries(resources.entries);
  const iconGroupId = iconGroups[0] ? iconGroups[0].id : 1;
  const iconLang = iconGroups[0] ? iconGroups[0].lang : 1033;

  ResEdit.Resource.IconGroupEntry.replaceIconsForResource(
    resources.entries,
    iconGroupId,
    iconLang,
    iconFile.icons.map((icon) => icon.data)
  );

  const [major, minor, patch, revision] = toVersionParts(appInfo.version);
  const versionInfo = ResEdit.Resource.VersionInfo.fromEntries(resources.entries)[0];

  if (versionInfo) {
    versionInfo.fixedInfo.fileVersionMS = (major << 16) | minor;
    versionInfo.fixedInfo.fileVersionLS = (patch << 16) | revision;
    versionInfo.fixedInfo.productVersionMS = (major << 16) | minor;
    versionInfo.fixedInfo.productVersionLS = (patch << 16) | revision;

    const language = versionInfo.getAllLanguagesForStringValues()[0] || {
      lang: 1033,
      codepage: 1200,
    };

    versionInfo.setStringValues(language, {
      CompanyName: 'StockPOS',
      FileDescription: 'StockPOS - Sistema de gestión',
      FileVersion: `${major}.${minor}.${patch}.${revision}`,
      InternalName: 'StockPOS',
      OriginalFilename: exeName,
      ProductName: 'StockPOS',
      ProductVersion: `${major}.${minor}.${patch}`,
    });

    versionInfo.outputToResourceEntries(resources.entries);
  }

  resources.outputResource(exe);
  fs.writeFileSync(exePath, Buffer.from(exe.generate()));

  console.log(`[afterPack] Icono y metadatos aplicados a ${exeName}`);
}

function toVersionParts(version) {
  const parts = String(version)
    .split('.')
    .map((part) => parseInt(part, 10));

  while (parts.length < 4) parts.push(0);

  return parts.slice(0, 4).map((value) => (Number.isFinite(value) ? value : 0));
}

function copyRecursive(src, dest) {
  if (!fs.existsSync(src)) return;

  const stats = fs.statSync(src);

  if (stats.isDirectory()) {
    if (!fs.existsSync(dest)) {
      fs.mkdirSync(dest, { recursive: true });
    }
    fs.readdirSync(src).forEach((childItemName) => {
      copyRecursive(
        path.join(src, childItemName),
        path.join(dest, childItemName)
      );
    });
  } else {
    fs.copyFileSync(src, dest);
  }
}
