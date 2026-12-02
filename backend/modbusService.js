const cron = require('node-cron');
const ModbusRTU = require('modbus-serial');
const { pool } = require('./db');

const activeTasks = new Map();
const readingLocks = new Set();
const connectionStatus = new Map();
let alarmRules = [];
const activeAlarms = new Map();

function buildCronExpression(freqSec) {
  const sec = Math.max(1, Math.floor(Number(freqSec) || 5));
  if (sec < 60) {
    return `*/${sec} * * * * *`;
  }
  const minutes = Math.min(59, Math.max(1, Math.round(sec / 60)));
  return `0 */${minutes} * * * *`;
}

// Compare la valeur lue aux seuils configurés pour cette variable
function checkAlarmsForVariable(variable, valeur) {
  const rules = alarmRules.filter((r) => r.variable_id === variable.id);

  for (const rule of rules) {
    let triggered = false;
    if (rule.operateur === '>') triggered = valeur > rule.seuil;
    else if (rule.operateur === '>=') triggered = valeur >= rule.seuil;
    else if (rule.operateur === '<') triggered = valeur < rule.seuil;
    else if (rule.operateur === '<=') triggered = valeur <= rule.seuil;

    if (triggered) {
      const existing = activeAlarms.get(rule.id);
      activeAlarms.set(rule.id, {
        alarme_id: rule.id,
        variable_id: variable.id,
        variable_nom: variable.nom,
        operateur: rule.operateur,
        seuil: rule.seuil,
        valeur_actuelle: valeur,
        declenchee_depuis: existing ? existing.declenchee_depuis : new Date().toISOString()
      });
    } else {
      activeAlarms.delete(rule.id);
    }
  }
}

async function pollVariable(variable) {
  if (readingLocks.has(variable.id)) return;
  readingLocks.add(variable.id);

  const client = new ModbusRTU();
  try {
    client.setTimeout(1500);
    await client.connectTCP(variable.ip_automate, {
      port: Number(variable.port_modbus) || 502
    });
    client.setID(1);

    const data = await client.readHoldingRegisters(Number(variable.registre), 1);
    const raw = data.data[0];
    const valeur = (variable.type_donnee === 'INT16' && raw > 32767)
      ? raw - 65536
      : raw;

    await pool.query(
      'INSERT INTO mesures (variable_id, valeur) VALUES (?, ?)',
      [variable.id, valeur]
    );

    connectionStatus.set(variable.id, {
      connected: true,
      lastSeen: new Date().toISOString(),
      error: null
    });

    checkAlarmsForVariable(variable, valeur);

    console.log(`[Modbus] ${variable.nom} (${variable.ip_automate}:${variable.registre}) = ${valeur}`);
  } catch (err) {
    const prev = connectionStatus.get(variable.id);
    connectionStatus.set(variable.id, {
      connected: false,
      lastSeen: prev ? prev.lastSeen : null,
      error: err.message
    });
    console.error(`[Erreur Modbus] ${variable.nom} (${variable.ip_automate}) : ${err.message}`);
  } finally {
    try {
      client.close(() => {});
    } catch (_) {}
    readingLocks.delete(variable.id);
  }
}

// Recharge les règles d'alarmes actives depuis MariaDB
async function reloadAlarms() {
  const rows = await pool.query(`
    SELECT a.id, a.variable_id, a.operateur, a.seuil
    FROM alarmes a
    INNER JOIN variables v ON v.id = a.variable_id
    WHERE a.actif = TRUE AND v.actif = TRUE
  `);
  alarmRules = rows;

  const validIds = new Set(rows.map((r) => r.id));
  for (const id of activeAlarms.keys()) {
    if (!validIds.has(id)) activeAlarms.delete(id);
  }
  console.log(`[Alarmes] ${alarmRules.length} règle(s) de surveillance active(s).`);
}

async function reloadTasks() {
  for (const task of activeTasks.values()) {
    task.stop();
  }
  activeTasks.clear();

  await reloadAlarms();

  const activeIds = new Set();
  const variables = await pool.query('SELECT * FROM variables WHERE actif = TRUE');

  for (const variable of variables) {
    activeIds.add(variable.id);
    if (!connectionStatus.has(variable.id)) {
      connectionStatus.set(variable.id, { connected: null, lastSeen: null, error: null });
    }
    const expr = buildCronExpression(variable.frequence_sec);
    const task = cron.schedule(expr, () => pollVariable(variable));
    activeTasks.set(variable.id, task);

    pollVariable(variable);
  }

  for (const id of connectionStatus.keys()) {
    if (!activeIds.has(id)) connectionStatus.delete(id);
  }

  console.log(`[Scheduler] ${activeTasks.size} tâche(s) de surveillance active(s).`);
}

function getConnectionStatuses() {
  return Object.fromEntries(connectionStatus);
}

function getActiveAlarms() {
  return Array.from(activeAlarms.values());
}

module.exports = { reloadTasks, getConnectionStatuses, reloadAlarms, getActiveAlarms };