/**
 * Captura de pantallas automática de StockPOS.
 *
 * Uso:
 *   npm run build
 *   node scripts/capture-screenshots.cjs
 *
 * Lanza la app compilada (dist/) con el puerto de depuración de Chromium,
 * inicia sesión con el PIN rápido por defecto (0000) y recorre las vistas
 * principales guardando PNGs en capturas/.
 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'capturas');
const PORT = 9333;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForTarget(timeoutMs = 30000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json/list`);
      const targets = await res.json();
      const page = targets.find((t) => t.type === 'page');
      if (page) return page;
    } catch {
      /* todavía no levantó */
    }
    await sleep(300);
  }
  throw new Error('No se encontró la ventana de Electron (CDP)');
}

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let nextId = 1;
    const pending = new Map();

    ws.onopen = () => resolve({ send, close: () => ws.close() });
    ws.onerror = () => reject(new Error('Error de conexión CDP'));
    ws.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id && pending.has(msg.id)) {
        const { resolve: res, reject: rej } = pending.get(msg.id);
        pending.delete(msg.id);
        msg.error ? rej(new Error(msg.error.message)) : res(msg.result);
      }
    };

    function send(method, params = {}) {
      const id = nextId++;
      ws.send(JSON.stringify({ id, method, params }));
      return new Promise((res, rej) => pending.set(id, { resolve: res, reject: rej }));
    }
  });
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const electronBin = require('electron');
  const child = spawn(electronBin, ['.', `--remote-debugging-port=${PORT}`], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: false,
  });
  child.stdout.on('data', (d) => process.stdout.write(`[app] ${d}`));
  child.stderr.on('data', (d) => process.stderr.write(`[app] ${d}`));

  let cdp;
  try {
    const target = await waitForTarget();
    cdp = await connect(target.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await sleep(2500);

    const evaluate = (expression) =>
      cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });

    // Cerrar cualquier sesión persistida para capturar el login real
    await evaluate(`
      (async () => {
        try { await window.api.auth.logout(); } catch {}
        localStorage.removeItem('app-auth');
        localStorage.removeItem('stockpos_setup_completed');
        return true;
      })()
    `);
    await cdp.send('Page.reload');
    await sleep(3500);

    const shot = async (name) => {
      const { data } = await cdp.send('Page.captureScreenshot', {
        format: 'png',
        captureBeyondViewport: false,
      });
      const file = path.join(OUT_DIR, `${name}.png`);
      fs.writeFileSync(file, Buffer.from(data, 'base64'));
      console.log(`  ✓ ${path.relative(ROOT, file)}`);
    };

    // Asistente de configuración inicial (si aparece)
    const bodyText = await evaluate('document.body.innerText');
    if (/configuraci[oó]n inicial|bienvenido|comenzar/i.test(String(bodyText.result.value))) {
      await shot('01-configuracion-inicial');
    }

    // Saltar el asistente para llegar al login
    await evaluate(`localStorage.setItem('stockpos_setup_completed','true'); true`);
    await cdp.send('Page.reload');
    await sleep(3000);

    // Pantalla de login (credenciales)
    await sleep(1200);
    await shot('02-login');

    // Pantalla de login (PIN)
    await evaluate(`
      (() => {
        const btn = [...document.querySelectorAll('button')].find(b => b.textContent.trim().startsWith('PIN'));
        if (btn) btn.click();
        return !!btn;
      })()
    `);
    await sleep(800);
    await shot('03-login-pin');

    // Iniciar sesión con el PIN rápido por defecto (0000)
    for (const digit of ['0', '0', '0', '0']) {
      await evaluate(`
        (() => {
          const key = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === '${digit}');
          if (key) key.click();
          return !!key;
        })()
      `);
      await sleep(300);
    }
    await sleep(4000);

    const hash = await evaluate('location.hash');
    console.log('  ruta actual:', hash.result.value);
    if (!String(hash.result.value).includes('/pos')) {
      throw new Error('No se pudo iniciar sesión para las capturas');
    }

    // Agregar un par de productos al carrito para que el POS no se vea vacío
    for (const barcode of ['INT-LVRDH949', 'INT-LVRDH949']) {
      await evaluate(`
        (() => {
          const input = document.querySelector('form input');
          if (!input) return false;
          const setNative = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
          setNative.call(input, ${JSON.stringify(barcode)});
          input.dispatchEvent(new Event('input', { bubbles: true }));
          return true;
        })()
      `);
      await sleep(300);
      await evaluate(`document.querySelector('form').requestSubmit(); true`);
      await sleep(900);
    }
    await sleep(800);

    const pages = [
      ['pos', '04-pos'],
      ['products', '05-productos'],
      ['categories', '06-categorias'],
      ['stock', '07-stock'],
      ['cash', '08-caja'],
      ['customers', '09-clientes'],
      ['reports', '10-reportes'],
      ['users', '11-usuarios'],
      ['settings', '12-configuracion'],
    ];

    for (const [route, file] of pages) {
      await evaluate(`location.hash = '#/${route}'`);
      await sleep(2200);
      await shot(file);
    }
  } finally {
    try {
      cdp?.close();
    } catch {}
    try {
      const { execSync } = require('child_process');
      if (process.platform === 'win32') {
        execSync(`taskkill /PID ${child.pid} /T /F`, { stdio: 'ignore' });
      } else {
        child.kill();
      }
    } catch {}
  }
}

main().catch((err) => {
  console.error('Error capturando pantallas:', err.message);
  process.exitCode = 1;
});
