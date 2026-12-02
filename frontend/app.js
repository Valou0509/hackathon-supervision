// S'adapte automatiquement à l'IP du PC serveur sur le réseau local
const API_URL = `http://${window.location.hostname}:3000/api`;

const PALETTE = ['#0d6efd', '#198754', '#dc3545', '#fd7e14', '#6f42c1', '#0dcaf0'];

// Définition des 4 profils utilisateurs et de leurs droits
const ROLES = {
  operateur: {
    label: 'Opérateur',
    icon: 'bi-eye',
    avatarClass: 'bg-secondary text-white',
    badgeClass: 'bg-secondary',
    badgeText: 'Lecture seule',
    description: 'Compte Opérateur : consultation de la supervision en temps réel sans modification.',
    timeoutSec: null,
    canExport: false,
    canConfig: false,
    canAdmin: false,
    canAlarmConfig: false
  },
  technicien: {
    label: 'Technicien',
    icon: 'bi-tools',
    avatarClass: 'bg-info text-dark',
    badgeClass: 'bg-info text-dark',
    badgeText: 'Supervision + Export CSV',
    description: 'Compte Technicien : consultation de la supervision et export de l’historique en CSV.',
    timeoutSec: 600,
    canExport: true,
    canConfig: false,
    canAdmin: false,
    canAlarmConfig: true
  },
  ingenieur: {
    label: 'Ingénieur',
    icon: 'bi-cpu',
    avatarClass: 'bg-primary text-white',
    badgeClass: 'bg-primary',
    badgeText: 'Accès complet',
    description: 'Compte Ingénieur : accès total à la supervision, au paramétrage des automates et à l’export CSV.',
    timeoutSec: 300,
    canExport: true,
    canConfig: true,
    canAdmin: false,
    canAlarmConfig: true
  },
  admin: {
    label: 'Administrateur',
    icon: 'bi-shield-lock',
    avatarClass: 'bg-danger text-white',
    badgeClass: 'bg-danger',
    badgeText: 'Administration totale',
    description: 'Compte Administrateur : droits complets incluant la maintenance système et la purge BDD.',
    timeoutSec: 180,
    canExport: true,
    canConfig: true,
    canAdmin: true,
    canAlarmConfig: true
  }
};

let currentRole = 'operateur';
let sessionExpiresAt = null;
let sessionInterval = null;
let pendingRole = null;
let pinModalInstance = null;

let variablesList = [];
let latestStatuses = {};
let alarmsList = [];
let activeAlarmsList = [];
const charts = new Map();
const pollingTimers = new Map();

// --- Gestion des rôles, PIN et timeout d'inactivité ---

function getRoleHeaders(extra = {}) {
  return { ...extra, 'X-User-Role': currentRole };
}

window.switchTab = function (tabId) {
  const btn = document.querySelector(`[data-bs-target="#${tabId}"]`);
  if (btn && !btn.closest('li').classList.contains('d-none')) {
    bootstrap.Tab.getOrCreateInstance(btn).show();
  }
};

function formatCountdown(totalSec) {
  const sec = Math.max(0, Math.ceil(totalSec));
  const m = String(Math.floor(sec / 60)).padStart(2, '0');
  const s = String(sec % 60).padStart(2, '0');
  return `${m}:${s}`;
}

function stopSessionTimer() {
  if (sessionInterval) {
    clearInterval(sessionInterval);
    sessionInterval = null;
  }
  sessionExpiresAt = null;
  localStorage.removeItem('supervision_expires_at');
  document.getElementById('session-timer-badge').classList.add('d-none');
}

function updateSessionTimerUI() {
  const badge = document.getElementById('session-timer-badge');
  const text = document.getElementById('session-timer-text');

  if (!sessionExpiresAt) {
    badge.classList.add('d-none');
    return;
  }

  const remainingSec = (sessionExpiresAt - Date.now()) / 1000;
  if (remainingSec <= 0) {
    const expiredLabel = ROLES[currentRole].label;
    applyRole('operateur', { notify: false });
    showAlert(`Session <strong>${expiredLabel}</strong> expirée par inactivité : retour automatique au compte Opérateur.`, 'warning');
    return;
  }

  badge.classList.remove('d-none');
  text.textContent = formatCountdown(remainingSec);

  if (remainingSec <= 30) {
    badge.className = 'badge bg-danger text-white py-2 px-3 rounded-pill';
  } else {
    badge.className = 'badge bg-warning text-dark py-2 px-3 rounded-pill';
  }
}

function startSessionTimer(timeoutSec, existingExpiresAt = null) {
  stopSessionTimer();
  if (!timeoutSec) return;

  sessionExpiresAt = existingExpiresAt || (Date.now() + timeoutSec * 1000);
  localStorage.setItem('supervision_expires_at', String(sessionExpiresAt));
  updateSessionTimerUI();
  sessionInterval = setInterval(updateSessionTimerUI, 1000);
}

// Réinitialise le compteur à chaque activité utilisateur (throttlé à 1 fois/sec)
let lastActivityReset = 0;
function resetInactivityTimer() {
  const cfg = ROLES[currentRole];
  if (!cfg || !cfg.timeoutSec || !sessionExpiresAt) return;

  const now = Date.now();
  if (now - lastActivityReset < 1000) return;
  lastActivityReset = now;

  sessionExpiresAt = now + cfg.timeoutSec * 1000;
  localStorage.setItem('supervision_expires_at', String(sessionExpiresAt));
  updateSessionTimerUI();
}

['mousemove', 'mousedown', 'keydown', 'touchstart', 'scroll'].forEach((evt) => {
  window.addEventListener(evt, resetInactivityTimer, { passive: true });
});

function applyRole(roleKey, { notify = false, timeoutSec = undefined, existingExpiresAt = null } = {}) {
  if (!ROLES[roleKey]) roleKey = 'operateur';
  currentRole = roleKey;
  localStorage.setItem('supervision_role', roleKey);

  const cfg = ROLES[roleKey];
  const effectiveTimeout = timeoutSec !== undefined ? timeoutSec : cfg.timeoutSec;
  if (effectiveTimeout) {
    ROLES[roleKey].timeoutSec = effectiveTimeout;
    startSessionTimer(effectiveTimeout, existingExpiresAt);
  } else {
    stopSessionTimer();
  }

  // Mise à jour du bouton compte dans le bandeau
  document.getElementById('current-role-label').textContent = cfg.label;
  const lockBtn = document.getElementById('btn-lock-session');
  if (lockBtn) {
    lockBtn.classList.toggle('d-none', roleKey === 'operateur');
  }
  const alarmBtn = document.getElementById('btn-open-alarms');
  if (alarmBtn) {
    alarmBtn.classList.toggle('d-none', !cfg.canAlarmConfig);
  }
  if (!cfg.canAlarmConfig) {
    const alarmModalEl = document.getElementById('alarmModal');
    const modal = alarmModalEl && bootstrap.Modal.getInstance(alarmModalEl);
    if (modal) modal.hide();
  }
  const avatar = document.getElementById('current-role-avatar');
  avatar.className = `role-avatar ${cfg.avatarClass}`;
  avatar.innerHTML = `<i class="bi ${cfg.icon}"></i>`;

  document.querySelectorAll('.role-option').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.role === roleKey);
  });

  // Bandeau d'information sous le header
  document.getElementById('role-banner-text').textContent = cfg.description;
  const bannerBadge = document.getElementById('role-banner-badge');
  bannerBadge.className = `badge ${cfg.badgeClass}`;
  bannerBadge.textContent = cfg.badgeText;

  // Affichage / masquage des onglets selon le rôle
  let activeTabHidden = false;
  document.querySelectorAll('#main-nav-tabs li[data-roles]').forEach((li) => {
    const allowed = li.dataset.roles.split(',');
    const isAllowed = allowed.includes(roleKey);
    li.classList.toggle('d-none', !isAllowed);

    const btn = li.querySelector('.nav-link');
    if (!isAllowed && btn && btn.classList.contains('active')) {
      activeTabHidden = true;
    }
  });

  if (activeTabHidden) {
    switchTab('tab-dashboard');
  }

  if (notify) {
    const timeoutInfo = effectiveTimeout ? ` — déconnexion auto après ${Math.round(effectiveTimeout / 60)} min d'inactivité` : '';
    showAlert(`Connecté en tant que <strong>${cfg.label}</strong> (${cfg.badgeText}${timeoutInfo}).`, 'info');
  }
}

function openPinModal(roleKey) {
  if (roleKey === currentRole) return;
  const cfg = ROLES[roleKey];
  if (!cfg) return;

  pendingRole = roleKey;
  document.getElementById('pinModalTitle').innerHTML = `<i class="bi ${cfg.icon} me-2"></i>Compte ${cfg.label}`;
  document.getElementById('pinModalSubtitle').textContent = `Saisissez le code PIN pour ouvrir la session ${cfg.label}.`;

  const input = document.getElementById('pin-input');
  const errEl = document.getElementById('pin-error');
  input.value = '';
  errEl.textContent = '';
  errEl.classList.add('d-none');

  if (!pinModalInstance) {
    pinModalInstance = new bootstrap.Modal(document.getElementById('pinModal'));
  }
  pinModalInstance.show();
}

document.getElementById('pinModal').addEventListener('shown.bs.modal', () => {
  document.getElementById('pin-input').focus();
});

document.getElementById('pin-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!pendingRole) return;

  const pin = document.getElementById('pin-input').value.trim();
  const errEl = document.getElementById('pin-error');

  try {
    const res = await fetch(`${API_URL}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: pendingRole, pin })
    });
    const data = await res.json();

    if (!res.ok) {
      errEl.textContent = data.error || 'Code PIN incorrect.';
      errEl.classList.remove('d-none');
      document.getElementById('pin-input').select();
      return;
    }

    pinModalInstance.hide();
    applyRole(data.role, { notify: true, timeoutSec: data.timeoutSec });
    pendingRole = null;
  } catch {
    errEl.textContent = 'Impossible de joindre le serveur pour vérifier le PIN.';
    errEl.classList.remove('d-none');
  }
});

// Restaure une session existante si elle n'a pas expiré, sinon démarre en Opérateur
function initSession() {
  const savedRole = localStorage.getItem('supervision_role');
  const savedExpires = Number(localStorage.getItem('supervision_expires_at'));

  if (savedRole && ROLES[savedRole]) {
    const cfg = ROLES[savedRole];
    if (!cfg.timeoutSec) {
      applyRole(savedRole, { notify: false });
      return;
    }
    if (savedExpires && savedExpires > Date.now()) {
      applyRole(savedRole, { notify: false, existingExpiresAt: savedExpires });
      return;
    }
  }
  applyRole('operateur', { notify: false });
}

// --- Utilitaires UI ---

function showAlert(message, type = 'success') {
  const zone = document.getElementById('alert-zone');
  zone.innerHTML = `
    <div class="alert alert-${type} alert-dismissible fade show shadow-sm" role="alert">
      ${message}
      <button type="button" class="btn-close" data-bs-dismiss="alert"></button>
    </div>
  `;
  setTimeout(() => {
    const alertEl = zone.querySelector('.alert');
    if (alertEl) bootstrap.Alert.getOrCreateInstance(alertEl).close();
  }, 4500);
}

function isSimulator(ip) {
  return String(ip || '').toLowerCase().includes('sim');
}

function getSourceBadge(ip) {
  if (isSimulator(ip)) {
    return '<span class="badge bg-info text-dark"><i class="bi bi-cpu me-1"></i>Simulateur</span>';
  }
  return '<span class="badge bg-primary"><i class="bi bi-hdd-rack me-1"></i>API Réel</span>';
}

function getConnBadge(varId, actif) {
  if (!actif) {
    return '<span class="badge bg-secondary">En pause</span>';
  }
  const st = latestStatuses[varId];
  if (!st || st.connected === null) {
    return '<span class="badge bg-warning text-dark"><span class="status-dot bg-dark"></span>Test...</span>';
  }
  if (st.connected) {
    return '<span class="badge bg-success"><span class="status-dot bg-light"></span>Connecté</span>';
  }
  const errMsg = String(st.error || 'Injoignable').replace(/"/g, '&quot;');
  return `<span class="badge bg-danger" title="${errMsg}"><span class="status-dot bg-light"></span>Déconnecté</span>`;
}

async function checkApiStatus() {
  const badge = document.getElementById('api-status');
  try {
    const res = await fetch(`${API_URL}/status`);
    if (!res.ok) throw new Error();
    badge.className = 'badge bg-success py-2 px-3 rounded-pill';
    badge.innerHTML = '<span class="status-dot bg-light"></span>API Connectée';
  } catch {
    badge.className = 'badge bg-danger py-2 px-3 rounded-pill';
    badge.innerHTML = '<span class="status-dot bg-light"></span>API Hors ligne';
  }
}

async function refreshConnectionStatuses() {
  try {
    const res = await fetch(`${API_URL}/modbus-status`);
    if (!res.ok) return;
    latestStatuses = await res.json();

    variablesList.forEach((v) => {
      const actif = Boolean(v.actif);
      const badgeHtml = getConnBadge(v.id, actif);

      const dashBadge = document.getElementById(`dash-conn-${v.id}`);
      if (dashBadge) dashBadge.innerHTML = badgeHtml;

      const tableBadge = document.getElementById(`table-conn-${v.id}`);
      if (tableBadge) tableBadge.innerHTML = badgeHtml;

      const errBox = document.getElementById(`dash-err-${v.id}`);
      const st = latestStatuses[v.id];
      if (errBox) {
        if (actif && st && st.connected === false) {
          errBox.innerHTML = `<i class="bi bi-exclamation-triangle-fill me-1"></i>Automate injoignable : <code>${st.error || 'Erreur de connexion'}</code>`;
          errBox.classList.remove('d-none');
        } else {
          errBox.classList.add('d-none');
        }
      }
    });
  } catch (err) {
    console.error('Erreur récupération statuts Modbus :', err);
  }
}

function updateAdminStats() {
  const el = document.getElementById('admin-stats');
  if (!el) return;
  const total = variablesList.length;
  const actifs = variablesList.filter((v) => Boolean(v.actif)).length;
  const simCount = variablesList.filter((v) => isSimulator(v.ip_automate)).length;
  const realCount = total - simCount;
  el.textContent = `${total} variable(s) (${actifs} active(s)) — ${realCount} API réel(s) / ${simCount} simulateur(s)`;
}

// --- Chargement global ---

async function loadAll() {
  try {
    const res = await fetch(`${API_URL}/variables`);
    variablesList = await res.json();
    renderVariablesTable();
    renderExportSelect();
    renderAlarmVarSelect();
    await loadAlarms();
    await refreshActiveAlarms();
    renderDashboard();
    updateAdminStats();
    await refreshConnectionStatuses();
  } catch (err) {
    showAlert('Impossible de joindre le serveur backend.', 'danger');
  }
}

// --- Onglet 1 : Graphiques ChartJS temps réel ---

function clearDashboardTimersAndCharts() {
  for (const timerId of pollingTimers.values()) clearInterval(timerId);
  pollingTimers.clear();
  for (const chart of charts.values()) chart.destroy();
  charts.clear();
}

function renderDashboard() {
  clearDashboardTimersAndCharts();
  const container = document.getElementById('charts-container');
  const emptyMsg = document.getElementById('empty-dashboard');
  container.innerHTML = '';

  const activeVars = variablesList.filter((v) => Boolean(v.actif));
  if (activeVars.length === 0) {
    emptyMsg.classList.remove('d-none');
    return;
  }
  emptyMsg.classList.add('d-none');

  activeVars.forEach((v, index) => {
    const color = PALETTE[index % PALETTE.length];
    const sim = isSimulator(v.ip_automate);
    const borderClass = sim ? 'border-info' : 'border-primary';

    const col = document.createElement('div');
    col.className = 'col-12 col-xl-6';
    col.innerHTML = `
      <div class="card shadow-sm h-100 border-start border-4 ${borderClass}">
        <div class="card-header bg-white d-flex justify-content-between align-items-start gap-2 py-3">
          <div>
            <div class="d-flex flex-wrap align-items-center gap-2 mb-1">
              <h5 class="mb-0 fw-semibold">${v.nom}</h5>
              ${getSourceBadge(v.ip_automate)}
              <span id="dash-conn-${v.id}">${getConnBadge(v.id, true)}</span>
            </div>
            <small class="text-muted">
              <i class="bi bi-hdd-network me-1"></i>${v.ip_automate}:${v.port_modbus}
              &bull; Registre ${v.registre} (${v.type_donnee || 'UINT16'})
              &bull; Rafraîchissement : ${v.frequence_sec}s
            </small>
          </div>
          <span class="badge bg-light text-dark border value-badge" id="val-${v.id}">--</span>
        </div>
        <div class="card-body">
          <div id="dash-err-${v.id}" class="alert alert-danger py-1 px-2 small mb-2 d-none"></div>
          <div class="chart-wrapper">
            <canvas id="chart-${v.id}"></canvas>
          </div>
        </div>
      </div>
    `;
    container.appendChild(col);

    const ctx = document.getElementById(`chart-${v.id}`).getContext('2d');
    const chart = new Chart(ctx, {
      type: 'line',
      data: {
        labels: [],
        datasets: [{
          label: v.nom,
          data: [],
          borderColor: color,
          backgroundColor: `${color}22`,
          borderWidth: 2,
          fill: true,
          tension: 0.25,
          pointRadius: 3
        }]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: false,
        plugins: { legend: { display: false } },
        scales: {
          x: { ticks: { maxTicksLimit: window.innerWidth < 576 ? 4 : 8 } },
          y: { beginAtZero: false }
        }
      }
    });

    charts.set(v.id, chart);

    updateChart(v.id);
    const intervalMs = Math.max(1, Number(v.frequence_sec)) * 1000;
    pollingTimers.set(v.id, setInterval(() => updateChart(v.id), intervalMs));
  });
}

async function updateChart(varId) {
  const chart = charts.get(varId);
  if (!chart) return;

  try {
    const res = await fetch(`${API_URL}/variables/${varId}/mesures?limit=30`);
    const mesures = await res.json();

    chart.data.labels = mesures.map((m) =>
      new Date(m.horodatage).toLocaleTimeString('fr-FR')
    );
    chart.data.datasets[0].data = mesures.map((m) => m.valeur);
    chart.update();

    const badge = document.getElementById(`val-${varId}`);
    if (badge && mesures.length > 0) {
      badge.textContent = mesures[mesures.length - 1].valeur;
    }
  } catch (err) {
    console.error(`Erreur rafraîchissement variable ${varId}:`, err);
  }
}

// --- Onglet 2 : Configuration (CRUD — Ingénieur / Admin) ---

function renderVariablesTable() {
  const tbody = document.getElementById('variables-tbody');
  if (variablesList.length === 0) {
    tbody.innerHTML = '<tr><td colspan="6" class="text-center text-muted py-4">Aucune variable enregistrée.</td></tr>';
    return;
  }

  tbody.innerHTML = variablesList.map((v) => `
    <tr>
      <td class="fw-semibold">${v.nom}</td>
      <td>
        <div><code>${v.ip_automate}:${v.port_modbus}</code></div>
        <div class="mt-1">${getSourceBadge(v.ip_automate)}</div>
      </td>
      <td>${v.registre} <small class="text-muted">(${v.type_donnee || 'UINT16'})</small></td>
      <td>${v.frequence_sec} s</td>
      <td>
        <span id="table-conn-${v.id}">${getConnBadge(v.id, Boolean(v.actif))}</span>
      </td>
      <td class="text-end text-nowrap">
        <button class="btn btn-sm btn-outline-primary me-1" onclick="editVariable(${v.id})" title="Modifier">
          <i class="bi bi-pencil"></i>
        </button>
        <button class="btn btn-sm btn-outline-danger" onclick="deleteVariable(${v.id})" title="Supprimer">
          <i class="bi bi-trash"></i>
        </button>
      </td>
    </tr>
  `).join('');
}

window.editVariable = function (id) {
  if (!ROLES[currentRole].canConfig) {
    showAlert('Action non autorisée pour ce compte.', 'danger');
    return;
  }
  const v = variablesList.find((item) => item.id === id);
  if (!v) return;

  document.getElementById('var-id').value = v.id;
  document.getElementById('var-nom').value = v.nom;
  document.getElementById('var-ip').value = v.ip_automate;
  document.getElementById('var-port').value = v.port_modbus;
  document.getElementById('var-registre').value = v.registre;
  document.getElementById('var-freq').value = v.frequence_sec;
  document.getElementById('var-type').value = v.type_donnee || 'UINT16';
  document.getElementById('var-actif').checked = Boolean(v.actif);

  document.getElementById('form-title').innerHTML = '<i class="bi bi-pencil-square me-1 text-warning"></i>Modifier la variable';
  document.getElementById('btn-cancel-edit').classList.remove('d-none');
};

function resetForm() {
  document.getElementById('variable-form').reset();
  document.getElementById('var-id').value = '';
  document.getElementById('var-port').value = 502;
  document.getElementById('var-freq').value = 5;
  document.getElementById('var-type').value = 'UINT16';
  document.getElementById('var-actif').checked = true;
  document.getElementById('form-title').innerHTML = '<i class="bi bi-plus-circle me-1 text-primary"></i>Ajouter une variable';
  document.getElementById('btn-cancel-edit').classList.add('d-none');
}

document.getElementById('btn-cancel-edit').addEventListener('click', resetForm);

document.getElementById('variable-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!ROLES[currentRole].canConfig) {
    showAlert('Droits insuffisants pour modifier les automates.', 'danger');
    return;
  }

  const id = document.getElementById('var-id').value;
  const payload = {
    nom: document.getElementById('var-nom').value.trim(),
    ip_automate: document.getElementById('var-ip').value.trim(),
    port_modbus: Number(document.getElementById('var-port').value),
    registre: Number(document.getElementById('var-registre').value),
    frequence_sec: Number(document.getElementById('var-freq').value),
    type_donnee: document.getElementById('var-type').value,
    actif: document.getElementById('var-actif').checked
  };

  const url = id ? `${API_URL}/variables/${id}` : `${API_URL}/variables`;
  const method = id ? 'PUT' : 'POST';

  try {
    const res = await fetch(url, {
      method,
      headers: getRoleHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(payload)
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Erreur serveur');
    showAlert(id ? 'Variable mise à jour et surveillance rechargée.' : 'Variable ajoutée et surveillance démarrée.');
    resetForm();
    await loadAll();
  } catch (err) {
    showAlert(`Erreur d'enregistrement : ${err.message}`, 'danger');
  }
});

window.deleteVariable = async function (id) {
  if (!ROLES[currentRole].canConfig) {
    showAlert('Droits insuffisants pour supprimer une variable.', 'danger');
    return;
  }
  if (!confirm('Supprimer cette variable et tout son historique de mesures ?')) return;
  try {
    const res = await fetch(`${API_URL}/variables/${id}`, {
      method: 'DELETE',
      headers: getRoleHeaders()
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Erreur serveur');
    showAlert('Variable supprimée.', 'warning');
    await loadAll();
  } catch (err) {
    showAlert(`Erreur lors de la suppression : ${err.message}`, 'danger');
  }
};

// --- Onglet 3 : Export CSV (Technicien / Ingénieur / Admin) ---

function renderExportSelect() {
  const select = document.getElementById('export-var-id');
  select.innerHTML = variablesList
    .map((v) => `<option value="${v.id}">${v.nom} (${v.ip_automate} - Reg. ${v.registre})</option>`)
    .join('');
}

document.getElementById('export-form').addEventListener('submit', (e) => {
  e.preventDefault();
  if (!ROLES[currentRole].canExport) {
    showAlert('Droits insuffisants pour exporter en CSV.', 'danger');
    return;
  }
  const varId = document.getElementById('export-var-id').value;
  if (!varId) return;

  const debutVal = document.getElementById('export-debut').value;
  const finVal = document.getElementById('export-fin').value;

  const params = new URLSearchParams();
  params.append('role', currentRole);
  if (debutVal) params.append('debut', new Date(debutVal).toISOString().slice(0, 19));
  if (finVal) params.append('fin', new Date(finVal).toISOString().slice(0, 19));

  window.location.href = `${API_URL}/variables/${varId}/export?${params.toString()}`;
});

// --- Onglet 4 : Actions Administrateur ---

document.getElementById('btn-admin-reload').addEventListener('click', async () => {
  if (!ROLES[currentRole].canAdmin) return;
  try {
    const res = await fetch(`${API_URL}/admin/reload`, {
      method: 'POST',
      headers: getRoleHeaders()
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Erreur serveur');
    showAlert('Tâches Modbus rechargées avec succès.', 'success');
    await refreshConnectionStatuses();
  } catch (err) {
    showAlert(`Erreur rechargement : ${err.message}`, 'danger');
  }
});

document.getElementById('btn-admin-purge').addEventListener('click', async () => {
  if (!ROLES[currentRole].canAdmin) return;
  if (!confirm("Vider TOUT l'historique des mesures ? La configuration des automates sera conservée.")) return;
  try {
    const res = await fetch(`${API_URL}/admin/mesures`, {
      method: 'DELETE',
      headers: getRoleHeaders()
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Erreur serveur');
    showAlert('Historique des mesures purgé.', 'warning');
    await loadAll();
  } catch (err) {
    showAlert(`Erreur purge : ${err.message}`, 'danger');
  }
});

// --- Événements du sélecteur de compte et menu mobile ---

document.querySelectorAll('.role-option').forEach((btn) => {
  btn.addEventListener('click', () => openPinModal(btn.dataset.role));
});

document.getElementById('btn-lock-session').addEventListener('click', () => {
  if (currentRole === 'operateur') return;
  const previousLabel = ROLES[currentRole].label;
  applyRole('operateur', { notify: false });
  showAlert(`Session <strong>${previousLabel}</strong> verrouillée : retour en mode Opérateur (lecture seule).`, 'secondary');
});

document.querySelectorAll('#main-nav-tabs .nav-link').forEach((link) => {
  link.addEventListener('click', () => {
    const navCollapse = document.getElementById('mainNavbar');
    if (navCollapse.classList.contains('show')) {
      bootstrap.Collapse.getOrCreateInstance(navCollapse).hide();
    }
  });
});
// --- Bandeau et configuration des alarmes (Technicien et +) ---

function renderAlarmVarSelect() {
  const select = document.getElementById('alarm-var-id');
  if (!select) return;
  select.innerHTML = variablesList
    .map((v) => `<option value="${v.id}">${v.nom} (${v.ip_automate} - Reg. ${v.registre})</option>`)
    .join('');
}

async function loadAlarms() {
  try {
    const res = await fetch(`${API_URL}/alarmes`);
    if (!res.ok) return;
    alarmsList = await res.json();
    renderAlarmsTable();
  } catch (err) {
    console.error('Erreur chargement règles alarmes :', err);
  }
}

function renderAlarmsTable() {
  const tbody = document.getElementById('alarms-tbody');
  if (!tbody) return;
  if (alarmsList.length === 0) {
    tbody.innerHTML = '<tr><td colspan="4" class="text-center text-muted py-3">Aucune règle d\'alarme configurée.</td></tr>';
    return;
  }

  tbody.innerHTML = alarmsList.map((a) => `
    <tr>
      <td class="fw-semibold">${a.variable_nom}</td>
      <td><span class="badge bg-light text-dark border">Valeur ${a.operateur} ${a.seuil}</span></td>
      <td>
        ${a.actif
          ? '<span class="badge bg-success">Active</span>'
          : '<span class="badge bg-secondary">Désactivée</span>'}
      </td>
      <td class="text-end text-nowrap">
        <button class="btn btn-sm btn-outline-secondary me-1" onclick="toggleAlarm(${a.id})" title="Activer / Désactiver">
          <i class="bi ${a.actif ? 'bi-pause-fill' : 'bi-play-fill'}"></i>
        </button>
        <button class="btn btn-sm btn-outline-danger" onclick="deleteAlarm(${a.id})" title="Supprimer">
          <i class="bi bi-trash"></i>
        </button>
      </td>
    </tr>
  `).join('');
}

async function refreshActiveAlarms() {
  try {
    const res = await fetch(`${API_URL}/alarmes/actives`);
    if (!res.ok) return;
    activeAlarmsList = await res.json();
    renderAlarmBanner();
  } catch (err) {
    console.error('Erreur récupération alarmes actives :', err);
  }
}

function renderAlarmBanner() {
  const banner = document.getElementById('alarm-banner');
  const content = document.getElementById('alarm-banner-content');
  if (!banner || !content) return;

  if (activeAlarmsList.length === 0) {
    banner.className = 'rounded-3 shadow-sm py-2 px-3 mb-3 d-flex justify-content-between align-items-center flex-wrap gap-2 alarm-banner-ok';
    content.innerHTML = `
      <i class="bi bi-check-circle-fill"></i>
      <span class="fw-semibold small">Aucune alarme active</span>
      <span class="small opacity-75">— ${alarmsList.filter((a) => a.actif).length} seuil(s) surveillé(s)</span>
    `;
    return;
  }

  banner.className = 'rounded-3 shadow-sm py-2 px-3 mb-3 d-flex justify-content-between align-items-center flex-wrap gap-2 alarm-banner-alert';
  const chips = activeAlarmsList.map((a) => `
    <span class="badge bg-danger text-white py-2 px-2">
      <i class="bi bi-exclamation-triangle-fill me-1"></i>
      ${a.variable_nom} : <strong>${a.valeur_actuelle}</strong> (seuil ${a.operateur} ${a.seuil})
    </span>
  `).join('');

  content.innerHTML = `
    <span class="fw-bold small text-uppercase">
      <i class="bi bi-bell-fill me-1"></i>${activeAlarmsList.length} Alarme(s) active(s) :
    </span>
    ${chips}
  `;
}

document.getElementById('alarm-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!ROLES[currentRole].canAlarmConfig) {
    showAlert('Droits insuffisants pour configurer une alarme.', 'danger');
    return;
  }

  const payload = {
    variable_id: Number(document.getElementById('alarm-var-id').value),
    operateur: document.getElementById('alarm-op').value,
    seuil: Number(document.getElementById('alarm-seuil').value),
    actif: true
  };

  try {
    const res = await fetch(`${API_URL}/alarmes`, {
      method: 'POST',
      headers: getRoleHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(payload)
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Erreur serveur');
    document.getElementById('alarm-seuil').value = '';
    await loadAlarms();
    await refreshActiveAlarms();
    showAlert("Seuil d'alarme ajouté.", 'success');
  } catch (err) {
    showAlert(`Erreur ajout alarme : ${err.message}`, 'danger');
  }
});

window.toggleAlarm = async function (id) {
  if (!ROLES[currentRole].canAlarmConfig) return;
  const a = alarmsList.find((item) => item.id === id);
  if (!a) return;

  try {
    const res = await fetch(`${API_URL}/alarmes/${id}`, {
      method: 'PUT',
      headers: getRoleHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        operateur: a.operateur,
        seuil: a.seuil,
        actif: !Boolean(a.actif)
      })
    });
    if (!res.ok) throw new Error();
    await loadAlarms();
    await refreshActiveAlarms();
  } catch {
    showAlert("Impossible de modifier l'état de l'alarme.", 'danger');
  }
};

window.deleteAlarm = async function (id) {
  if (!ROLES[currentRole].canAlarmConfig) return;
  try {
    const res = await fetch(`${API_URL}/alarmes/${id}`, {
      method: 'DELETE',
      headers: getRoleHeaders()
    });
    if (!res.ok) throw new Error();
    await loadAlarms();
    await refreshActiveAlarms();
    showAlert("Règle d'alarme supprimée.", 'warning');
  } catch {
    showAlert("Erreur lors de la suppression de l'alarme.", 'danger');
  }
};

// --- Initialisation ---
initSession();
checkApiStatus();
setInterval(checkApiStatus, 10000);
setInterval(refreshConnectionStatuses, 3000);
setInterval(refreshActiveAlarms, 2000);
loadAll();