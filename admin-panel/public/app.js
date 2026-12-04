'use strict';

/**
 * Panel de licencias StockPOS.
 *
 * Sin SDK de Firebase: el login usa la API REST de Identity Toolkit y las
 * llamadas al backend mandan el ID token en Authorization: Bearer. La clave
 * privada de firma vive solo en el secreto de Cloud Functions.
 */

const CONFIG = {
  apiKey: 'AIzaSyCM5xlgHsLT5kmLQmjKsdSdwFWOHDHuLOc',
  functionsBase: 'https://us-central1-stockpos-licenses.cloudfunctions.net',
};

const SESSION_KEY = 'stockpos-admin-id-token';
const EMAIL_KEY = 'stockpos-admin-email';

const $ = (id) => document.getElementById(id);

function escapeHtml(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[char]));
}

function formatDate(value) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return escapeHtml(value);
  return date.toLocaleDateString('es-AR', { day: '2-digit', month: '2-digit', year: 'numeric' });
}

function getToken() {
  return sessionStorage.getItem(SESSION_KEY);
}

async function signIn(email, password) {
  const res = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${CONFIG.apiKey}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, returnSecureToken: true }),
    }
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const message = data?.error?.message || `Error ${res.status}`;
    throw new Error(message === 'EMAIL_NOT_FOUND' || message === 'INVALID_PASSWORD'
      ? 'Email o contraseña incorrectos'
      : message);
  }
  return data;
}

async function callApi(path, { method = 'POST', body } = {}) {
  const token = getToken();
  if (!token) throw new Error('Sesión vencida');

  const res = await fetch(`${CONFIG.functionsBase}/${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  const data = await res.json().catch(() => ({}));
  if (res.status === 401) {
    logout();
    throw new Error(data.error || 'Sesión vencida. Volvé a ingresar.');
  }
  if (!res.ok) throw new Error(data.error || `Error ${res.status}`);
  return data;
}

function showSession(email) {
  $('login-view').classList.add('hidden');
  $('panel-view').classList.remove('hidden');
  $('session').classList.remove('hidden');
  $('session-email').textContent = email || '';
}

function logout() {
  sessionStorage.removeItem(SESSION_KEY);
  sessionStorage.removeItem(EMAIL_KEY);
  $('panel-view').classList.add('hidden');
  $('session').classList.add('hidden');
  $('login-view').classList.remove('hidden');
}

function renderLicenses(licenses) {
  const body = $('licenses-body');
  if (!licenses.length) {
    body.innerHTML = '<tr><td colspan="9">Todavía no hay licencias registradas.</td></tr>';
    return;
  }

  body.innerHTML = licenses.map((license) => {
    const blocked = license.blocked === true;
    const revoked = license.status === 'revoked';
    const stateBadge = revoked
      ? '<span class="badge bad">revocada</span>'
      : blocked
        ? '<span class="badge warn">bloqueada</span>'
        : '<span class="badge ok">activa</span>';
    const paymentBadge = license.paymentStatus === 'unpaid'
      ? '<span class="badge warn">pendiente</span>'
      : '<span class="badge ok">pagado</span>';

    return `<tr data-id="${escapeHtml(license.licenseId)}">
      <td>${escapeHtml(license.email)}</td>
      <td>${escapeHtml(license.type)}</td>
      <td>${license.plan === 'perpetual' ? 'Perpetua' : escapeHtml(license.plan || '—')}</td>
      <td>${stateBadge}</td>
      <td>${paymentBadge}</td>
      <td>${formatDate(license.dueDate)}</td>
      <td><code>${escapeHtml(license.machineId || 'ANY')}</code></td>
      <td>${formatDate(license.createdAt)}</td>
      <td class="actions-cell">
        <button class="btn small" data-action="toggle-block">${blocked ? 'Desbloquear' : 'Bloquear'}</button>
        <button class="btn small" data-action="toggle-pay">${license.paymentStatus === 'unpaid' ? 'Marcar pagado' : 'Marcar pendiente'}</button>
        <button class="btn small" data-action="set-due">Vence pago</button>
      </td>
    </tr>`;
  }).join('');
}

async function loadLicenses() {
  $('list-error').textContent = '';
  try {
    const data = await callApi('listLicenses', { method: 'GET' });
    renderLicenses(data.licenses || []);
  } catch (error) {
    $('list-error').textContent = error.message;
  }
}

async function updateLicense(licenseId, patch) {
  try {
    await callApi('updateLicense', { body: { licenseId, patch } });
    await loadLicenses();
  } catch (error) {
    $('list-error').textContent = error.message;
  }
}

function wireEvents() {
  $('login-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    $('login-error').textContent = '';
    try {
      const data = await signIn($('login-email').value.trim(), $('login-password').value);
      sessionStorage.setItem(SESSION_KEY, data.idToken);
      sessionStorage.setItem(EMAIL_KEY, data.email);
      showSession(data.email);
      $('login-password').value = '';
      await loadLicenses();
    } catch (error) {
      $('login-error').textContent = error.message;
    }
  });

  $('logout').addEventListener('click', logout);

  $('f-plan').addEventListener('change', () => {
    $('days-wrap').classList.toggle('hidden', $('f-plan').value !== 'subscription');
  });

  $('issue-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    $('issue-error').textContent = '';
    $('result').classList.add('hidden');

    const payload = {
      email: $('f-email').value.trim(),
      type: $('f-type').value,
      plan: $('f-plan').value,
      machineId: $('f-machine').value.trim() || 'ANY',
      dueDate: $('f-due').value || null,
    };
    if (payload.plan === 'subscription') payload.days = Number($('f-days').value);

    try {
      const data = await callApi('issueLicense', { body: payload });
      $('result').classList.remove('hidden');
      $('result-id').textContent = data.licenseId;
      $('result-token').value = data.token;
      $('f-email').value = '';
      $('f-due').value = '';
      await loadLicenses();
    } catch (error) {
      $('issue-error').textContent = error.message;
    }
  });

  $('copy-token').addEventListener('click', async () => {
    const textarea = $('result-token');
    try {
      await navigator.clipboard.writeText(textarea.value);
      $('copy-token').textContent = 'Copiado';
      setTimeout(() => { $('copy-token').textContent = 'Copiar token'; }, 1500);
    } catch {
      textarea.select();
      document.execCommand('copy');
    }
  });

  $('refresh').addEventListener('click', loadLicenses);

  $('licenses-body').addEventListener('click', (event) => {
    const button = event.target.closest('button[data-action]');
    if (!button) return;
    const row = button.closest('tr');
    const licenseId = row?.dataset.id;
    if (!licenseId) return;

    const isBlocked = button.dataset.action === 'toggle-block' && button.textContent.trim() === 'Desbloquear';
    if (button.dataset.action === 'toggle-block') {
      updateLicense(licenseId, { blocked: !isBlocked });
    } else if (button.dataset.action === 'toggle-pay') {
      updateLicense(licenseId, { paymentStatus: button.textContent.trim() === 'Marcar pagado' ? 'paid' : 'unpaid' });
    } else if (button.dataset.action === 'set-due') {
      const input = window.prompt('Fecha límite de pago (AAAA-MM-DD, vacío para quitar):');
      if (input === null) return;
      updateLicense(licenseId, { dueDate: input.trim() || null });
    }
  });
}

wireEvents();

const savedEmail = sessionStorage.getItem(EMAIL_KEY);
if (getToken()) {
  showSession(savedEmail);
  loadLicenses();
}
