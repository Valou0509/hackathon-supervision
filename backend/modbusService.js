const cron = require('node-cron');
const ModbusRTU = require('modbus-serial');
const { pool } = require('./db');

// Stocke les tâches cron actives et l'état de connexion temps réel
const activeTasks = new Map();
const readingLocks = new Set();
const connectionStatus = new Map();

// Convertit une fréquence en secondes en expression node-cron valide
function buildCronExpression(freqSec) {
  const sec = Math.max(1, Math.floor(Number(freqSec) || 5));
  if (sec < 60) {
    return `*/${sec} * * * * *`;
  }
  const minutes = Math.min(59, Math.max(1, Math.round(sec / 60)));
  return `0 */${minutes} * * * *`;
}

// Lit un registre Holding Modbus TCP et met à jour le statut de connexion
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

// Recharge toutes les tâches périodiques depuis la BDD sans redémarrer le serveur
async function reloadTasks() {
  for (const task of activeTasks.values()) {
    task.stop();
  }
  activeTasks.clear();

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

    // Lecture immédiate pour vérifier la connexion sans attendre le prochain cycle
    pollVariable(variable);
  }

  // Nettoie le statut des variables supprimées ou mises en pause
  for (const id of connectionStatus.keys()) {
    if (!activeIds.has(id)) connectionStatus.delete(id);
  }

  console.log(`[Scheduler] ${activeTasks.size} tâche(s) de surveillance active(s).`);
}

function getConnectionStatuses() {
  return Object.fromEntries(connectionStatus);
}

module.exports = { reloadTasks, getConnectionStatuses };