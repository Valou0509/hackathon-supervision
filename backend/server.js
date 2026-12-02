require('dotenv').config();
const express = require('express');
const cors = require('cors');
const { pool, waitForDb } = require('./db');
const { reloadTasks, getConnectionStatuses, reloadAlarms, getActiveAlarms } = require('./modbusService');

const app = express();
app.use(cors());
app.use(express.json());

// Middleware léger de contrôle d'accès par rôle (RBAC)
function requireRole(allowedRoles) {
  return (req, res, next) => {
    const role = req.headers['x-user-role'] || req.query.role || 'operateur';
    if (!allowedRoles.includes(role)) {
      return res.status(403).json({ error: `Accès refusé pour le rôle "${role}".` });
    }
    next();
  };
}

// Vérification de l'état de l'API
app.get('/api/status', (req, res) => {
  res.json({ status: 'OK', message: 'Backend opérationnel' });
});

// Codes PIN par compte (surchargeables via .env) et durées de session en secondes
const ACCOUNT_CONFIG = {
  operateur:  { pin: process.env.PIN_OPERATEUR  || '1111', timeoutSec: null },
  technicien: { pin: process.env.PIN_TECHNICIEN || '2222', timeoutSec: 600  }, // 10 min
  ingenieur:  { pin: process.env.PIN_INGENIEUR  || '3333', timeoutSec: 300  }, // 5 min
  admin:      { pin: process.env.PIN_ADMIN      || '4444', timeoutSec: 180  }  // 3 min
};

// Authentification par code PIN lors du changement de compte
app.post('/api/auth/login', (req, res) => {
  const { role, pin } = req.body;
  const account = ACCOUNT_CONFIG[role];

  if (!account) {
    return res.status(400).json({ error: 'Compte inconnu.' });
  }
  if (String(pin || '').trim() !== String(account.pin)) {
    return res.status(401).json({ error: 'Code PIN incorrect.' });
  }

  res.json({
    ok: true,
    role,
    timeoutSec: account.timeoutSec
  });
});

// État de connexion temps réel de chaque automate (Simulateur ou API réel)
app.get('/api/modbus-status', (req, res) => {
  res.json(getConnectionStatuses());
});

// 1. Lister toutes les variables configurées
app.get('/api/variables', async (req, res) => {
  try {
    const rows = await pool.query('SELECT * FROM variables ORDER BY id ASC');
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/variables
app.post('/api/variables', requireRole(['ingenieur', 'admin']), async (req, res) => {
  const {
    nom, ip_automate, port_modbus = 502, registre,
    type_donnee = 'UINT16', frequence_sec = 5, actif = true
  } = req.body;
  if (!nom || !ip_automate || registre === undefined) {
    return res.status(400).json({ error: 'Champs nom, ip_automate et registre obligatoires.' });
  }
  const safeType = ['UINT16', 'INT16'].includes(type_donnee) ? type_donnee : 'UINT16';
  try {
    const result = await pool.query(
      'INSERT INTO variables (nom, ip_automate, port_modbus, registre, type_donnee, frequence_sec, actif) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [nom, ip_automate, Number(port_modbus), Number(registre), safeType, Number(frequence_sec), Boolean(actif)]
    );
    await reloadTasks();
    res.status(201).json({ id: result.insertId, nom, ip_automate, port_modbus, registre, type_donnee: safeType, frequence_sec, actif });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/variables/:id
app.put('/api/variables/:id', requireRole(['ingenieur', 'admin']), async (req, res) => {
  const { id } = req.params;
  const {
    nom, ip_automate, port_modbus = 502, registre,
    type_donnee = 'UINT16', frequence_sec = 5, actif = true
  } = req.body;
  const safeType = ['UINT16', 'INT16'].includes(type_donnee) ? type_donnee : 'UINT16';
  try {
    await pool.query(
      'UPDATE variables SET nom = ?, ip_automate = ?, port_modbus = ?, registre = ?, type_donnee = ?, frequence_sec = ?, actif = ? WHERE id = ?',
      [nom, ip_automate, Number(port_modbus), Number(registre), safeType, Number(frequence_sec), Boolean(actif), id]
    );
    await reloadTasks();
    res.json({ message: 'Variable mise à jour.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 4. Supprimer une variable
app.delete('/api/variables/:id', requireRole(['ingenieur', 'admin']), async (req, res) => {
  try {
    await pool.query('DELETE FROM variables WHERE id = ?', [req.params.id]);
    await reloadTasks();
    res.json({ message: 'Variable supprimée.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 5. Récupérer les dernières mesures d'une variable (pour ChartJS)
app.get('/api/variables/:id/mesures', async (req, res) => {
  const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 30));
  try {
    const rows = await pool.query(
      `SELECT id, valeur, horodatage FROM mesures
       WHERE variable_id = ?
       ORDER BY horodatage DESC
       LIMIT ?`,
      [req.params.id, limit]
    );
    res.json(rows.reverse()); // Ordre chronologique pour le graphique
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 6. Exporter les données historiques en CSV sur une plage de dates
app.get('/api/variables/:id/export', requireRole(['technicien', 'ingenieur', 'admin']), async (req, res) => {
  const { id } = req.params;
  const { debut, fin } = req.query;

  try {
    const [variable] = await pool.query('SELECT nom FROM variables WHERE id = ?', [id]);
    if (!variable) return res.status(404).json({ error: 'Variable introuvable.' });

    let sql = 'SELECT horodatage, valeur FROM mesures WHERE variable_id = ?';
    const params = [id];

    if (debut) {
      sql += ' AND horodatage >= ?';
      params.push(debut.replace('T', ' '));
    }
    if (fin) {
      sql += ' AND horodatage <= ?';
      params.push(fin.replace('T', ' '));
    }
    sql += ' ORDER BY horodatage ASC';

    const rows = await pool.query(sql, params);

    // Génération CSV compatible Excel (séparateur point-virgule + BOM UTF-8)
    const header = 'Horodatage;Variable;Valeur\n';
    const lines = rows.map((r) => {
      const dateStr = new Date(r.horodatage).toISOString().replace('T', ' ').slice(0, 19);
      return `${dateStr};"${variable.nom}";${r.valeur}`;
    });
    const csvContent = '\uFEFF' + header + lines.join('\n');

    const safeName = variable.nom.replace(/[^a-zA-Z0-9_-]/g, '_');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="export_${safeName}.csv"`);
    res.send(csvContent);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 7. Administration : recharger le scheduler Modbus à chaud
app.post('/api/admin/reload', requireRole(['admin']), async (req, res) => {
  try {
    await reloadTasks();
    res.json({ message: 'Tâches Modbus rechargées.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 8. Administration : purger l'historique des mesures
app.delete('/api/admin/mesures', requireRole(['admin']), async (req, res) => {
  try {
    await pool.query('TRUNCATE TABLE mesures');
    res.json({ message: 'Historique des mesures vidé.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- GESTION DES ALARMES ---

// Liste des alarmes actuellement déclenchées (tous comptes)
app.get('/api/alarmes/actives', (req, res) => {
  res.json(getActiveAlarms());
});

// Liste des règles d'alarmes configurées (tous comptes)
app.get('/api/alarmes', async (req, res) => {
  try {
    const rows = await pool.query(`
      SELECT a.*, v.nom AS variable_nom
      FROM alarmes a
      INNER JOIN variables v ON v.id = a.variable_id
      ORDER BY a.id ASC
    `);
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Ajouter une règle d'alarme (Technicien, Ingénieur, Admin)
app.post('/api/alarmes', requireRole(['technicien', 'ingenieur', 'admin']), async (req, res) => {
  const { variable_id, operateur = '>', seuil, actif = true } = req.body;
  const validOps = ['>', '>=', '<', '<='];
  if (!variable_id || !validOps.includes(operateur) || !Number.isFinite(Number(seuil))) {
    return res.status(400).json({ error: 'Variable, condition (>, >=, <, <=) et seuil numérique requis.' });
  }
  try {
    const result = await pool.query(
      'INSERT INTO alarmes (variable_id, operateur, seuil, actif) VALUES (?, ?, ?, ?)',
      [Number(variable_id), operateur, Number(seuil), Boolean(actif)]
    );
    await reloadAlarms();
    res.status(201).json({ id: result.insertId, variable_id, operateur, seuil: Number(seuil), actif: Boolean(actif) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Activer / désactiver ou modifier une règle (Technicien, Ingénieur, Admin)
app.put('/api/alarmes/:id', requireRole(['technicien', 'ingenieur', 'admin']), async (req, res) => {
  const { operateur, seuil, actif } = req.body;
  const validOps = ['>', '>=', '<', '<='];
  if (!validOps.includes(operateur) || !Number.isFinite(Number(seuil))) {
    return res.status(400).json({ error: 'Condition ou seuil invalide.' });
  }
  try {
    await pool.query(
      'UPDATE alarmes SET operateur = ?, seuil = ?, actif = ? WHERE id = ?',
      [operateur, Number(seuil), Boolean(actif), req.params.id]
    );
    await reloadAlarms();
    res.json({ message: 'Alarme mise à jour.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Supprimer une règle d'alarme (Technicien, Ingénieur, Admin)
app.delete('/api/alarmes/:id', requireRole(['technicien', 'ingenieur', 'admin']), async (req, res) => {
  try {
    await pool.query('DELETE FROM alarmes WHERE id = ?', [req.params.id]);
    await reloadAlarms();
    res.json({ message: 'Alarme supprimée.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const PORT = process.env.BACKEND_PORT || 3000;

waitForDb()
  .then(async () => {
    await reloadTasks();
    app.listen(PORT, '0.0.0.0', () => {
      console.log(`API REST démarrée sur le port ${PORT}`);
    });
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });