#!/usr/bin/env node
/**
 * [Fase 6 / DIST-03] Verificación de artefactos antes de publicar un release.
 *
 * Qué problema resuelve: en 1.1.0 `electron-builder` generó el instalador con
 * espacios (`KioskoApp Setup 1.1.0.exe`) pero el `latest.yml` publicado
 * apuntaba al nombre con guiones. El updater busca el nombre exacto del yml y
 * devuelve 404, así que la actualización nunca llega al cliente y no hay forma
 * de detectarlo desde la app.
 *
 * Uso:
 *   node scripts/verify-release.js             # verifica ./release
 *   node scripts/verify-release.js --dir dir   # verifica otra carpeta
 *   node scripts/verify-release.js --allow-missing
 *
 * Sale con código 1 si algo no coincide.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const rootDir = path.resolve(__dirname, '..');

function readArg(name) {
  const index = process.argv.indexOf(name);
  if (index === -1) return null;
  return process.argv[index + 1] ?? null;
}

const releaseDir = readArg('--dir')
  ? path.resolve(process.cwd(), readArg('--dir'))
  : path.join(rootDir, 'release');
const allowMissing = process.argv.includes('--allow-missing');

const errors = [];
const warnings = [];
const notes = [];

function fail(message) {
  errors.push(message);
}

function warn(message) {
  warnings.push(message);
}

/** Parser mínimo del YAML que escribe electron-builder (sin dependencias). */
function parseLatestYml(content) {
  const result = { version: null, files: [], path: null, sha512: null, releaseDate: null };
  let currentFile = null;

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;

    const version = line.match(/^version:\s*(.+)$/);
    if (version) {
      result.version = version[1].replace(/^['"]|['"]$/g, '').trim();
      continue;
    }

    const url = line.match(/^-\s*url:\s*(.+)$/);
    if (url) {
      currentFile = { url: url[1].replace(/^['"]|['"]$/g, '').trim(), sha512: null, size: null };
      result.files.push(currentFile);
      continue;
    }

    const sha512 = line.match(/^sha512:\s*(.+)$/);
    if (sha512) {
      const value = sha512[1].replace(/^['"]|['"]$/g, '').trim();
      if (currentFile && !currentFile.sha512) {
        currentFile.sha512 = value;
      } else {
        result.sha512 = value;
      }
      continue;
    }

    const size = line.match(/^size:\s*(\d+)$/);
    if (size) {
      if (currentFile) currentFile.size = Number(size[1]);
      continue;
    }

    const filePath = line.match(/^path:\s*(.+)$/);
    if (filePath) {
      result.path = filePath[1].replace(/^['"]|['"]$/g, '').trim();
      continue;
    }

    const releaseDate = line.match(/^releaseDate:\s*(.+)$/);
    if (releaseDate) {
      result.releaseDate = releaseDate[1].replace(/^['"]|['"]$/g, '').trim();
    }
  }

  return result;
}

function sha512Of(filePath) {
  return crypto.createHash('sha512').update(fs.readFileSync(filePath)).digest('base64');
}

function main() {
  const packagePath = path.join(rootDir, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(packagePath, 'utf-8'));
  const productName = pkg.build?.productName || pkg.name;
  const latestPath = path.join(releaseDir, 'latest.yml');

  notes.push(`Versión en package.json: ${pkg.version}`);
  notes.push(`Producto: ${productName}`);
  notes.push(`Carpeta verificada: ${releaseDir}`);

  if (!fs.existsSync(releaseDir)) {
    fail(`No existe la carpeta ${releaseDir}. Corré "npm run package" antes de publicar.`);
    return report();
  }

  if (!fs.existsSync(latestPath)) {
    const message = `No existe ${path.relative(rootDir, latestPath)}. Corré "npm run package" (electron-builder lo genera) antes de publicar.`;
    if (allowMissing) {
      warn(message);
      return report();
    }
    fail(message);
    return report();
  }

  const latest = parseLatestYml(fs.readFileSync(latestPath, 'utf-8'));

  if (!latest.version) {
    fail('latest.yml no tiene una línea "version:".');
  } else if (latest.version !== pkg.version) {
    fail(
      `latest.yml apunta a ${latest.version} pero package.json dice ${pkg.version}. ` +
        'Si no subís ambas, los clientes no ven la actualización (o ven una vieja).'
    );
  }

  if (latest.files.length === 0) {
    fail('latest.yml no lista ningún archivo en "files:".');
  }

  const expectedName = `${String(productName).replace(/\s+/g, '-')}-Setup-${pkg.version}.exe`;
  notes.push(`Instalador esperado: ${expectedName}`);

  for (const file of latest.files) {
    if (!file.url) continue;

    if (/\s/.test(file.url)) {
      fail(
        `El nombre "${file.url}" tiene espacios. El updater pide la URL tal cual y el ` +
          'servidor devuelve 404. Renombrá el asset con guiones (como en 1.1.0) o ' +
          'agregá "artifactName" en package.json.'
      );
      continue;
    }

    const filePath = path.join(releaseDir, file.url);

    if (!fs.existsSync(filePath)) {
      fail(`latest.yml referencia "${file.url}" pero no está en ${releaseDir}.`);
      continue;
    }

    if (file.size && fs.statSync(filePath).size !== file.size) {
      fail(
        `El tamaño de "${file.url}" no coincide: latest.yml dice ${file.size} bytes, ` +
          `el archivo tiene ${fs.statSync(filePath).size}.`
      );
    }

    if (file.sha512) {
      const actual = sha512Of(filePath);
      if (actual !== file.sha512) {
        fail(`El sha512 de "${file.url}" no coincide con latest.yml (archivo distinto al que se subió).`);
      }
    }

    const blockmapPath = `${filePath}.blockmap`;
    if (!fs.existsSync(blockmapPath)) {
      warn(`Falta "${path.basename(blockmapPath)}": la actualización funciona, pero se descarga completa.`);
    }
  }

  if (latest.path && latest.files.length > 0 && latest.path !== latest.files[0].url) {
    fail(`"path:" (${latest.path}) no coincide con el primer "url:" (${latest.files[0].url}).`);
  }

  if (!latest.releaseDate) {
    warn('latest.yml no tiene "releaseDate" (el updater lo muestra vacío).');
  }

  return report();
}

function report() {
  for (const note of notes) console.log(`· ${note}`);
  for (const message of warnings) console.warn(`ADVERTENCIA: ${message}`);

  if (errors.length > 0) {
    for (const message of errors) console.error(`ERROR: ${message}`);
    console.error(`\nVerificación fallida: ${errors.length} problema(s). No publiques este release.`);
    process.exitCode = 1;
    return;
  }

  console.log('\nVerificación OK: latest.yml coincide con package.json y con los archivos de release.');
}

main();
