import express from 'express';
import { mountApiV1 } from './api-v1.js';
import cors from 'cors';
import path from 'path';
import { fileURLToPath } from 'url';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import nodemailer from 'nodemailer';
import pg from 'pg';

const { Pool } = pg;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const DATABASE_URL = process.env.DATABASE_URL || process.env.POSTGRES_URL || '';
const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 14;
const APP_PUBLIC_URL = String(process.env.APP_PUBLIC_URL || '').replace(/\/+$/, '');
const SMTP_HOST = String(process.env.SMTP_HOST || '').trim();
const SMTP_PORT = Number(process.env.SMTP_PORT || 587);
const SMTP_USER = String(process.env.SMTP_USER || '').trim();
const SMTP_PASS = String(process.env.SMTP_PASS || '').trim();
const SMTP_FROM = String(process.env.SMTP_FROM || SMTP_USER || '').trim();
const SMTP_SECURE = String(process.env.SMTP_SECURE || '').toLowerCase() === 'true';

const DEFAULT_WEBHOOK_URL =
  process.env.WEBHOOK_URL ||
  'https://hook.us2.make.com/ow654uexjzi3zpullwocow1p0fbdcwvs';

const DEFAULT_CATALOGOS = {
  tipos_salida: [
    { id: 'salida-visita', label: 'Visita comercial', activo: true },
    { id: 'salida-seguimiento', label: 'Seguimiento', activo: true },
    { id: 'salida-cobro', label: 'Cobro', activo: true },
    { id: 'salida-otro', label: 'Otro', activo: true },
  ],
  tipos_visita: [
    { id: 'visita-comercial', label: 'Visita comercial', activo: true },
    { id: 'visita-seguimiento', label: 'Seguimiento', activo: true },
    { id: 'visita-cobro', label: 'Cobro', activo: true },
    { id: 'visita-otro', label: 'Otro', activo: true },
  ],
  tipos_transporte: [
    { id: 'trans-moto', label: 'Moto', activo: true },
    { id: 'trans-carro', label: 'Carro', activo: true },
  ],
  tipos_pago: [
    { id: 'pago-legacy', label: 'Legacy Intelfon', activo: true },
    { id: 'pago-conteo', label: 'Pago por conteo', activo: true },
    { id: 'pago-km', label: 'Pago por kilometraje', activo: true },
  ],
};

const SEED_USERS = [
  {
    id: 'admin-1',
    usuario: 'admin',
    password: 'VentasINTELFON12345',
    nombre: 'Administrador RED',
    cargo: 'Administración',
    sucursal: 'San Salvador',
    correo: 'admin@red.com.sv',
    correo_jefe: 'admin@red.com.sv',
    rol: 'admin',
    combustible_activo: true,
    activo: true,
    tipos_salida: [],
    tipos_visita: [],
    tipos_transporte: [],
    tipos_pago: [],
    transporte_default: '',
    pago_combustible_default: '',
  },
  {
    id: 'vend-1',
    usuario: 'vendedor',
    password: '123',
    nombre: 'Ejecutivo Demo',
    cargo: 'Ejecutivo de Ventas',
    sucursal: 'San Salvador',
    correo: 'vendedor@red.com.sv',
    correo_jefe: 'admin@red.com.sv',
    rol: 'vendedor',
    combustible_activo: true,
    activo: true,
    tipos_salida: [],
    tipos_visita: [],
    tipos_transporte: [],
    tipos_pago: [],
    transporte_default: 'Moto',
    pago_combustible_default: 'Pago por conteo',
  },
];

if (!DATABASE_URL) {
  console.error('DATABASE_URL is required');
  process.exit(1);
}

const pool = new Pool({
  connectionString: DATABASE_URL,
  // Coolify internal DNS often has no TLS
  ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : false,
});

function createId(prefix) {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

function publicUser(row) {
  const pais = String(row.pais || '').trim().toUpperCase();
  return {
    id: row.id,
    usuario: row.usuario,
    nombre: row.nombre,
    cargo: row.cargo,
    sucursal: row.sucursal,
    correo: row.correo,
    correo_jefe: row.correo_jefe,
    rol: row.rol,
    pais: pais === 'GT' || pais === 'SV' ? pais : '',
    combustible_activo: row.combustible_activo,
    activo: row.activo,
    tipos_salida: row.tipos_salida || [],
    tipos_visita: row.tipos_visita || [],
    tipos_transporte: row.tipos_transporte || [],
    tipos_pago: row.tipos_pago || [],
    transporte_default: row.transporte_default || '',
    pago_combustible_default: row.pago_combustible_default || '',
    ve_todos_paises: Boolean(row.ve_todos_paises),
  };
}

async function migrate() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      usuario TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      nombre TEXT NOT NULL DEFAULT '',
      cargo TEXT NOT NULL DEFAULT '',
      sucursal TEXT NOT NULL DEFAULT '',
      correo TEXT NOT NULL DEFAULT '',
      correo_jefe TEXT NOT NULL DEFAULT '',
      rol TEXT NOT NULL CHECK (rol IN ('admin', 'vendedor')),
      combustible_activo BOOLEAN NOT NULL DEFAULT TRUE,
      activo BOOLEAN NOT NULL DEFAULT TRUE,
      tipos_salida JSONB NOT NULL DEFAULT '[]'::jsonb,
      tipos_visita JSONB NOT NULL DEFAULT '[]'::jsonb,
      tipos_transporte JSONB NOT NULL DEFAULT '[]'::jsonb,
      tipos_pago JSONB NOT NULL DEFAULT '[]'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS app_state (
      id INT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
      combustible_global BOOLEAN NOT NULL DEFAULT TRUE,
      catalogo_clientes_activo BOOLEAN NOT NULL DEFAULT FALSE,
      webhook_url TEXT NOT NULL DEFAULT '',
      correo_ventas TEXT NOT NULL DEFAULT 'ventas@red.com.sv',
      catalogos JSONB NOT NULL DEFAULT '{}'::jsonb,
      clients JSONB NOT NULL DEFAULT '[]'::jsonb,
      client_requests JSONB NOT NULL DEFAULT '[]'::jsonb,
      notifications JSONB NOT NULL DEFAULT '[]'::jsonb,
      salidas JSONB NOT NULL DEFAULT '[]'::jsonb,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_users_correo ON users(correo);
  `);

  await pool.query(`
    ALTER TABLE app_state
    ADD COLUMN IF NOT EXISTS salidas JSONB NOT NULL DEFAULT '[]'::jsonb
  `);
  await pool.query(`
    ALTER TABLE app_state
    ADD COLUMN IF NOT EXISTS contact_changes JSONB NOT NULL DEFAULT '[]'::jsonb
  `);
  await pool.query(`
    ALTER TABLE app_state
    ADD COLUMN IF NOT EXISTS citas JSONB NOT NULL DEFAULT '[]'::jsonb
  `);
  await pool.query(`
    ALTER TABLE app_state
    ADD COLUMN IF NOT EXISTS export_api_key TEXT NOT NULL DEFAULT ''
  `);

  // Roles de campo: vendedor, jefe, servicio al cliente (sac).
  await pool.query(`
    DO $$ BEGIN
      ALTER TABLE users DROP CONSTRAINT IF EXISTS users_rol_check;
      ALTER TABLE users ADD CONSTRAINT users_rol_check
        CHECK (rol IN ('admin', 'vendedor', 'jefe', 'sac'));
    EXCEPTION WHEN others THEN NULL;
    END $$;
  `);

  await pool.query(`
    ALTER TABLE users ADD COLUMN IF NOT EXISTS transporte_default TEXT NOT NULL DEFAULT ''
  `);
  await pool.query(`
    ALTER TABLE users ADD COLUMN IF NOT EXISTS pago_combustible_default TEXT NOT NULL DEFAULT ''
  `);
  await pool.query(`
    ALTER TABLE users ADD COLUMN IF NOT EXISTS pais TEXT NOT NULL DEFAULT ''
  `);
  await pool.query(`
    ALTER TABLE users ADD COLUMN IF NOT EXISTS ve_todos_paises BOOLEAN NOT NULL DEFAULT FALSE
  `);
  await pool.query(`
    ALTER TABLE app_state ADD COLUMN IF NOT EXISTS reintegros JSONB NOT NULL DEFAULT '[]'::jsonb
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS evidencias (
      id TEXT PRIMARY KEY,
      salida_id TEXT NOT NULL,
      vendedor_id TEXT NOT NULL,
      mime TEXT NOT NULL DEFAULT 'image/jpeg',
      data BYTEA NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_evidencias_salida ON evidencias(salida_id)
  `);
  // Méndez ve SV y GT. El jefe de El Salvador (hoy Abrego, mañana otro correo) solo ve su país.
  await pool.query(`
    UPDATE users SET ve_todos_paises = TRUE
    WHERE rol = 'jefe' AND (
      lower(correo) = 'emendez@red.com.sv'
      OR lower(usuario) = 'emendez@red.com.sv'
      OR lower(translate(nombre, 'áéíóúÁÉÍÓÚ', 'aeiouAEIOU')) LIKE '%mendez%'
    )
  `);

  await pool.query(`
    UPDATE users
    SET transporte_default = 'Moto',
        pago_combustible_default = 'Pago por conteo'
    WHERE id = 'vend-1'
      AND (transporte_default = '' OR pago_combustible_default = '')
  `);

  const stateCount = await pool.query('SELECT COUNT(*)::int AS c FROM app_state');
  if (stateCount.rows[0].c === 0) {
    await pool.query(
      `INSERT INTO app_state (id, combustible_global, catalogo_clientes_activo, webhook_url, correo_ventas, catalogos, clients, client_requests, notifications)
       VALUES (1, TRUE, FALSE, $1, 'ventas@red.com.sv', $2::jsonb, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb)`,
      [DEFAULT_WEBHOOK_URL, JSON.stringify(DEFAULT_CATALOGOS)]
    );
  }

  const userCount = await pool.query('SELECT COUNT(*)::int AS c FROM users');
  if (userCount.rows[0].c === 0) {
    for (const u of SEED_USERS) {
      const hash = await bcrypt.hash(u.password, 10);
      await pool.query(
        `INSERT INTO users (
          id, usuario, password_hash, nombre, cargo, sucursal, correo, correo_jefe, rol,
          combustible_activo, activo, tipos_salida, tipos_visita, tipos_transporte, tipos_pago,
          transporte_default, pago_combustible_default
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13::jsonb,$14::jsonb,$15::jsonb,$16,$17)`,
        [
          u.id,
          u.usuario,
          hash,
          u.nombre,
          u.cargo,
          u.sucursal,
          u.correo,
          u.correo_jefe,
          u.rol,
          u.combustible_activo,
          u.activo,
          JSON.stringify(u.tipos_salida),
          JSON.stringify(u.tipos_visita),
          JSON.stringify(u.tipos_transporte),
          JSON.stringify(u.tipos_pago),
          u.transporte_default || '',
          u.pago_combustible_default || '',
        ]
      );
    }
    console.log('Seeded admin@red.com.sv and vendedor@red.com.sv');
  }
}

async function getUsers() {
  const { rows } = await pool.query('SELECT * FROM users ORDER BY rol, nombre');
  return rows.map(publicUser);
}

async function getAppPayload(sessionUser = null, full = false) {
  const { rows } = await pool.query('SELECT * FROM app_state WHERE id = 1');
  const s = rows[0];
  const allUsers = await getUsers();
  const jefeCorreos = new Set(
    allUsers.map((u) => String(u.correo_jefe || '').toLowerCase()).filter(Boolean)
  );
  const users = allUsers.map((u) => ({
    ...u,
    // Flag de UI: solo rol jefe. El mapa correo_jefe sigue usándose para equipo.
    es_jefe: u.rol === 'jefe',
  }));

  let clients = s.clients || [];
  let clientRequests = s.client_requests || [];
  let contactChanges = s.contact_changes || [];
  let notifications = s.notifications || [];
  let salidas = s.salidas || [];
  let citas = s.citas || [];
  let reintegros = s.reintegros || [];
  let visibleUsers = users;
  let webhookUrl = s.webhook_url || DEFAULT_WEBHOOK_URL;

  if (!full && sessionUser && sessionUser.rol !== 'admin') {
    const me = users.find((u) => u.id === sessionUser.id);
    const isJefe = Boolean(me?.es_jefe) || me?.rol === 'jefe';
    const isSac = me?.rol === 'sac';
    const teamIds = teamIdsOf(me, users);
    teamIds.add(sessionUser.id);
    const paisMe = String(me?.pais || '').trim().toUpperCase();
    if (isSac) {
      // SAC ve toda la cartera del país (sin cartera asignada).
      clients = clients.filter(
        (c) => c.activo !== false && (!paisMe || String(c.pais || '').toUpperCase() === paisMe)
      );
    } else {
      clients = clients.filter(
        (c) => c.vendedorId === sessionUser.id || (isJefe && teamIds.has(c.vendedorId))
      );
    }
    clientRequests = clientRequests.filter(
      (r) => r.vendedorId === sessionUser.id || (isJefe && teamIds.has(r.vendedorId))
    );
    contactChanges = contactChanges.filter((x) => teamIds.has(x.vendedorId));
    notifications = notifications.filter((n) => n.userId === sessionUser.id);
    salidas = salidas.filter((x) => (isJefe ? teamIds.has(x.vendedorId) : x.vendedorId === sessionUser.id));
    reintegros = reintegros.filter((r) =>
      isJefe ? teamIds.has(r.vendedorId) : r.vendedorId === sessionUser.id
    );
    citas = citas.filter(
      (c) =>
        c.vendedorId === sessionUser.id ||
        (isJefe && (teamIds.has(c.vendedorId) || c.creadoPorId === sessionUser.id))
    );
    visibleUsers = isJefe ? users.filter((u) => teamIds.has(u.id)) : me ? [me] : [];
    webhookUrl = '';
  }

  return {
    combustibleGlobal: s.combustible_global,
    catalogoClientesActivo: s.catalogo_clientes_activo,
    webhookUrl,
    correo_ventas: s.correo_ventas,
    catalogos: s.catalogos || DEFAULT_CATALOGOS,
    clients,
    clientRequests,
    contactChanges,
    notifications,
    salidas,
    citas,
    reintegros,
    export_api_key: sessionUser?.rol === 'admin' ? s.export_api_key || '' : '',
    users: visibleUsers,
    session: sessionUser
      ? users.find((u) => u.id === sessionUser.id) || publicUser(sessionUser)
      : null,
  };
}

async function findUserByLogin(login) {
  const key = String(login || '').trim().toLowerCase();
  if (!key) return null;
  const { rows } = await pool.query(
    `SELECT * FROM users
     WHERE lower(usuario) = $1 OR lower(correo) = $1
     LIMIT 1`,
    [key]
  );
  return rows[0] || null;
}

async function authMiddleware(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : req.headers['x-session-token'];
  if (!token) {
    req.user = null;
    req.token = null;
    return next();
  }
  const { rows } = await pool.query(
    `SELECT u.*, s.token, s.expires_at
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token = $1`,
    [token]
  );
  if (!rows[0] || new Date(rows[0].expires_at) < new Date()) {
    if (rows[0]) await pool.query('DELETE FROM sessions WHERE token = $1', [token]);
    req.user = null;
    req.token = null;
    return next();
  }
  req.user = rows[0];
  req.token = token;
  return next();
}

function requireAuth(req, res, next) {
  if (!req.user || !req.user.activo) {
    return res.status(401).json({ error: 'No autenticado' });
  }
  return next();
}

function requireAdmin(req, res, next) {
  if (!req.user || req.user.rol !== 'admin') {
    return res.status(403).json({ error: 'Solo administrador' });
  }
  return next();
}

const app = express();
app.use(cors());
app.use(express.json({ limit: '5mb' }));
app.use(authMiddleware);

app.get('/api/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const login = String(req.body?.usuario || req.body?.login || '').trim();
    const password = String(req.body?.password || '');
    const expectedRole = String(req.body?.rol || '').trim();
    const user = await findUserByLogin(login);
    if (!user || !user.activo) {
      return res.status(401).json({ error: 'Credenciales inválidas' });
    }
    if (expectedRole) {
      const ok =
        expectedRole === 'admin'
          ? user.rol === 'admin'
          : expectedRole === 'vendedor'
            ? user.rol === 'vendedor' || user.rol === 'jefe' || user.rol === 'sac'
            : user.rol === expectedRole;
      if (!ok) return res.status(401).json({ error: 'Sin acceso para este rol' });
    }
    const ok = await bcrypt.compare(password, user.password_hash);
    if (!ok) return res.status(401).json({ error: 'Credenciales inválidas' });

    const token = crypto.randomBytes(32).toString('hex');
    const expires = new Date(Date.now() + SESSION_TTL_MS);
    await pool.query(
      'INSERT INTO sessions (token, user_id, expires_at) VALUES ($1, $2, $3)',
      [token, user.id, expires.toISOString()]
    );
    const state = await getAppPayload(user);
    res.json({ token, user: publicUser(user), state });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error de autenticación' });
  }
});

app.post('/api/auth/logout', requireAuth, async (req, res) => {
  await pool.query('DELETE FROM sessions WHERE token = $1', [req.token]);
  res.json({ ok: true });
});

/** El usuario autenticado cambia su propia contraseña (actual + nueva). */
app.post('/api/auth/change-password', requireAuth, async (req, res) => {
  try {
    const currentPassword = String(req.body?.currentPassword || req.body?.password_actual || '');
    const newPassword = String(req.body?.newPassword || req.body?.password_nueva || '').trim();
    if (!currentPassword || !newPassword) {
      return res.status(400).json({ error: 'Indique la contraseña actual y la nueva.' });
    }
    if (newPassword.length < 6) {
      return res.status(400).json({ error: 'La nueva contraseña debe tener al menos 6 caracteres.' });
    }
    const { rows } = await pool.query('SELECT id, password_hash FROM users WHERE id = $1', [
      req.user.id,
    ]);
    const row = rows[0];
    if (!row) return res.status(404).json({ error: 'Usuario no encontrado' });
    const ok = await bcrypt.compare(currentPassword, row.password_hash);
    if (!ok) return res.status(401).json({ error: 'La contraseña actual no es correcta.' });
    const hash = await bcrypt.hash(newPassword, 10);
    await pool.query('UPDATE users SET password_hash = $1, updated_at = NOW() WHERE id = $2', [
      hash,
      req.user.id,
    ]);
    res.json({ ok: true, message: 'Contraseña actualizada.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'No se pudo cambiar la contraseña.' });
  }
});

app.get('/api/state', requireAuth, async (req, res) => {
  try {
    const state = await getAppPayload(req.user);
    res.json(state);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'No se pudo cargar el estado' });
  }
});

const CONTACT_KEYS = [
  'contacto',
  'telefono',
  'telefono_fijo',
  'correo_contacto',
  'contacto_rol',
  'contactos',
];

/** Vendedor: contacto de sus clientes + alta libre de prospectos propios. SAC: contactos de cartera del país. */
function mergeSellerClientContacts(currentClients, submitted, user) {
  if (!Array.isArray(submitted)) return currentClients;
  const userId = typeof user === 'string' ? user : user?.id;
  const isSac = user && typeof user === 'object' && user.rol === 'sac';
  const paisMe = String(user?.pais || '')
    .trim()
    .toUpperCase();
  const canEdit = (c) => {
    if (c.vendedorId === userId) return true;
    if (!isSac) return false;
    return !paisMe || String(c.pais || '').toUpperCase() === paisMe;
  };
  const byId = new Map(submitted.map((c) => [c?.id, c]));
  const merged = (currentClients || []).map((c) => {
    const next = byId.get(c.id);
    if (!next || !canEdit(c)) return c;
    const out = { ...c };
    for (const k of CONTACT_KEYS) {
      if (k in next) out[k] = next[k];
    }
    return out;
  });
  const known = new Set(merged.map((c) => c.id));
  for (const c of submitted) {
    if (c?.id && !known.has(c.id) && c.vendedorId === userId && c.tipo === 'prospecto' && !isSac) {
      merged.push(c);
    }
  }
  return merged;
}

/** Admin: une por id sin borrar registros que no traía en su snapshot (evita wipe al guardar). */
function mergeAdminPreserveById(current, submitted) {
  if (!Array.isArray(submitted)) return current || [];
  const byId = new Map();
  for (const item of current || []) {
    if (item?.id) byId.set(item.id, item);
  }
  for (const item of submitted) {
    if (!item?.id) continue;
    const prev = byId.get(item.id);
    byId.set(item.id, prev ? { ...prev, ...item } : item);
  }
  return [...byId.values()];
}

/** Vendedor: salidas propias (crear / marcar visitada), no toca ajenas. */
function sinFoto(item) {
  if (!item || typeof item !== 'object') return item;
  const { evidenciaData, ...rest } = item;
  return rest;
}

function mergeSellerSalidas(currentSalidas, submitted, user, allUsers) {
  if (!Array.isArray(submitted)) return currentSalidas || [];
  const userId = user?.id;
  const isBoss = user?.rol === 'jefe';
  const team = teamIdsOf(user, allUsers);
  const byId = new Map((currentSalidas || []).map((x) => [x.id, x]));
  for (const raw of submitted) {
    if (!raw?.id) continue;
    const item = sinFoto(raw);
    const existing = byId.get(item.id);
    if (!existing) {
      if (item.vendedorId === userId && item.estado !== 'visitada' && item.estado !== 'anulada') {
        byId.set(item.id, { ...item, estado: 'pendiente', vendedorId: userId });
      }
      continue;
    }
    const owns = existing.vendedorId === userId;
    const bossOf = isBoss && team.has(existing.vendedorId);
    if (!owns && !bossOf) continue;
    if (existing.estado === 'visitada' || existing.estado === 'anulada') {
      if (existing.estado === 'visitada' && owns && !existing.evidenciaId && item.evidenciaId) {
        byId.set(item.id, { ...existing, evidenciaId: item.evidenciaId, tiene_evidencia: true });
      }
      continue;
    }
    if (item.estado === 'anulada') {
      byId.set(item.id, {
        ...existing,
        estado: 'anulada',
        anuladaAt: item.anuladaAt || new Date().toISOString(),
        anuladaPorId: item.anuladaPorId || userId,
        anuladaPorNombre: item.anuladaPorNombre || '',
        motivo_anulacion: String(item.motivo_anulacion || '').slice(0, 300),
      });
      continue;
    }
    if (item.estado === 'visitada' && owns) {
      byId.set(item.id, {
        ...existing,
        ...item,
        estado: 'visitada',
        vendedorId: existing.vendedorId,
        evidenciaId: item.evidenciaId || existing.evidenciaId || '',
      });
      continue;
    }
    if (item.estado === 'pendiente' || !item.estado) {
      byId.set(item.id, { ...existing, ...item, estado: 'pendiente', vendedorId: existing.vendedorId });
    }
  }
  return [...byId.values()];
}

function mergeReintegros(current, submitted, user) {
  if (!Array.isArray(submitted)) return current || [];
  const byId = new Map((current || []).filter((x) => x?.id).map((x) => [x.id, x]));
  for (const item of submitted) {
    if (!item?.id || byId.has(item.id)) continue;
    if (user?.rol === 'admin' || item.vendedorId === user?.id) byId.set(item.id, item);
  }
  return [...byId.values()];
}

/** Vendedor crea solicitudes; jefe puede aprobar/rechazar las de su equipo. */
function mergeSellerClientRequests(currentReqs, submitted, user, allUsers) {
  if (!Array.isArray(submitted)) return currentReqs || [];
  const userId = user.id;
  const teamIds = teamIdsOf(user, allUsers);
  teamIds.add(userId);
  const isBoss = user.rol === 'jefe' || Boolean(user.es_jefe);
  const byId = new Map((currentReqs || []).map((x) => [x.id, x]));
  for (const item of submitted) {
    if (!item?.id) continue;
    const existing = byId.get(item.id);
    if (!existing) {
      if (item.vendedorId === userId) byId.set(item.id, { ...item, estado: 'pendiente' });
      continue;
    }
    if (isBoss && teamIds.has(existing.vendedorId) && item.estado && item.estado !== existing.estado) {
      byId.set(item.id, { ...existing, ...item, vendedorId: existing.vendedorId });
    }
  }
  return [...byId.values()];
}

/** Vendedor: marca leídas las suyas; el jefe además puede crear avisos para su equipo. */
function mergeSellerNotifications(currentNotes, submitted, userId, teamIds = new Set()) {
  if (!Array.isArray(submitted)) return currentNotes || [];
  const byId = new Map(submitted.map((x) => [x?.id, x]));
  const merged = (currentNotes || []).map((n) => {
    if (n.userId !== userId) return n;
    const next = byId.get(n.id);
    return next ? { ...n, leida: Boolean(next.leida) } : n;
  });
  const known = new Set(merged.map((n) => n.id));
  for (const n of submitted) {
    if (n?.id && !known.has(n.id) && teamIds.has(n.userId)) merged.unshift(n);
  }
  return merged;
}

function teamIdsOf(user, allUsers) {
  const correo = String(user?.correo || '').trim().toLowerCase();
  if (!correo) return new Set();
  const pais = String(user?.pais || '').trim().toUpperCase();
  return new Set(
    (allUsers || [])
      .filter((u) => String(u.correo_jefe || '').trim().toLowerCase() === correo)
      .filter((u) => {
        if (user?.ve_todos_paises) return true;
        if (!pais) return true;
        return String(u.pais || '').trim().toUpperCase() === pais;
      })
      .map((u) => u.id)
  );
}

/** Citas: vendedor/SAC crea las suyas; jefe crea para su equipo; dueño puede editar/reprogramar. */
function mergeCitas(currentCitas, submitted, user, allUsers) {
  if (!Array.isArray(submitted)) return currentCitas || [];
  const teamIds = teamIdsOf(user, allUsers);
  teamIds.add(user.id);
  const byId = new Map((currentCitas || []).map((x) => [x.id, x]));
  for (const item of submitted) {
    if (!item?.id) continue;
    const existing = byId.get(item.id);
    if (existing) {
      const owns =
        existing.vendedorId === user.id ||
        existing.creadoPorId === user.id ||
        (user.rol === 'jefe' && teamIds.has(existing.vendedorId));
      if (owns) {
        byId.set(item.id, {
          ...existing,
          ...item,
          id: existing.id,
          creadoPorId: existing.creadoPorId,
          vendedorId: existing.vendedorId || item.vendedorId,
        });
      }
    } else if (
      item.creadoPorId === user.id &&
      (item.vendedorId === user.id || teamIds.has(item.vendedorId))
    ) {
      byId.set(item.id, { ...item, estado: item.estado || 'programada' });
    }
  }
  return [...byId.values()];
}

/** Vendedor: solo agrega cambios suyos sobre clientes propios, no borra historial. */
function mergeSellerContactChanges(currentChanges, submitted, userId, currentClients = []) {
  if (!Array.isArray(submitted)) return currentChanges || [];
  const known = new Set((currentChanges || []).map((x) => x.id));
  const ownClients = new Set(
    (currentClients || []).filter((c) => c.vendedorId === userId).map((c) => c.id)
  );
  const fresh = submitted.filter(
    (x) => x?.id && !known.has(x.id) && x.vendedorId === userId && ownClients.has(x.clientId)
  );
  return [...(currentChanges || []), ...fresh];
}

const FORMULARIOS = new Set([
  'registro_salidas',
  'reportes_visitas',
  'solicitud_reintegro',
  'solicitud_cliente',
  'programar_cita',
]);

async function sendSolicitudClienteEmail(body) {
  const to = String(body.correo_jefe || '').trim();
  if (!to) return { sent: false, reason: 'sin_correo_jefe' };
  if (!SMTP_HOST || !SMTP_FROM) return { sent: false, reason: 'smtp_no_configurado' };

  const transporter = nodemailer.createTransport({
    host: SMTP_HOST,
    port: SMTP_PORT,
    secure: SMTP_SECURE,
    auth: SMTP_USER ? { user: SMTP_USER, pass: SMTP_PASS } : undefined,
  });

  const panelUrl = APP_PUBLIC_URL ? `${APP_PUBLIC_URL}/solicitudes` : '';
  const rows = [
    ['Cliente', body.nombre_cliente],
    ['Código', body.codigo_cliente],
    ['Contacto', body.contacto_cliente],
    ['Cargo', body.cargo_contacto],
    ['Teléfono', body.telefono_cliente],
    ['Tel. fijo', body.telefono_fijo],
    ['Correo', body.correo_contacto],
    ['Ubicación', body.ubicacion_cliente],
    ['Vendedor', body.vendedor],
    ['País', body.pais],
    ['Notas', body.notas_solicitud],
  ]
    .filter(([, v]) => String(v || '').trim())
    .map(
      ([k, v]) =>
        `<tr><td style="padding:6px 10px;color:#64748b;font-size:12px;text-transform:uppercase;">${k}</td><td style="padding:6px 10px;color:#0f172a;font-size:14px;">${String(v)}</td></tr>`
    )
    .join('');

  const html = `
    <div style="font-family:Segoe UI,Arial,sans-serif;max-width:560px;margin:0 auto;color:#0f172a;">
      <h2 style="margin:0 0 8px;font-size:20px;">Nueva solicitud de cliente</h2>
      <p style="margin:0 0 16px;color:#475569;font-size:14px;">
        ${body.vendedor || 'Un vendedor'} solicita agregar un cliente a su cartera. Revise y apruebe o rechace en la plataforma.
      </p>
      <table style="width:100%;border-collapse:collapse;background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;">${rows}</table>
      ${
        panelUrl
          ? `<p style="margin:20px 0 0;"><a href="${panelUrl}" style="display:inline-block;background:#dc2626;color:#fff;text-decoration:none;padding:12px 18px;border-radius:10px;font-weight:700;font-size:13px;">Abrir solicitudes</a></p>`
          : ''
      }
    </div>`;

  await transporter.sendMail({
    from: SMTP_FROM,
    to,
    subject: `Solicitud de cliente: ${body.nombre_cliente || 'Sin nombre'}`,
    html,
  });
  return { sent: true };
}

/** Reenvía el payload a Make desde el servidor (URL nunca llega al navegador). */
app.post('/api/make', requireAuth, async (req, res) => {
  try {
    const body = req.body || {};
    if (!FORMULARIOS.has(String(body.formulario || ''))) {
      return res.status(400).json({ error: 'Formulario no válido' });
    }
    if (body.formulario === 'solicitud_reintegro' && body.combustible_activo !== true) {
      return res.status(403).json({ error: 'Reintegro de combustible desactivado' });
    }
    const { rows } = await pool.query('SELECT webhook_url FROM app_state WHERE id = 1');
    const url = String(rows[0]?.webhook_url || DEFAULT_WEBHOOK_URL).trim();
    if (!url) return res.status(503).json({ error: 'Webhook no configurado' });
    const upstream = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!upstream.ok) return res.status(502).json({ error: 'No se pudo completar la solicitud. Inténtelo nuevamente.' });

    let email = null;
    if (body.formulario === 'solicitud_cliente' && body.accion === 'nueva_solicitud') {
      try {
        email = await sendSolicitudClienteEmail(body);
      } catch (mailErr) {
        console.error('SMTP solicitud_cliente', mailErr);
        email = { sent: false, reason: 'smtp_error' };
      }
    }
    return res.json({ ok: true, email });
  } catch (err) {
    console.error(err);
    return res.status(502).json({ error: 'No se pudo completar la solicitud. Inténtelo nuevamente.' });
  }
});

app.put('/api/state', requireAuth, async (req, res) => {
  try {
    const body = req.body || {};
    const isAdmin = req.user.rol === 'admin';

    // Serializa lecturas/escrituras del estado compartido (evita que un sync pise otro).
    await pool.query('SELECT pg_advisory_lock(87421001)');
    let next;
    try {
      const current = await getAppPayload(req.user, true);
      next = {
        combustibleGlobal: isAdmin
          ? Boolean(body.combustibleGlobal ?? current.combustibleGlobal)
          : current.combustibleGlobal,
        catalogoClientesActivo: isAdmin
          ? Boolean(body.catalogoClientesActivo ?? current.catalogoClientesActivo)
          : current.catalogoClientesActivo,
        webhookUrl: isAdmin
          ? String(body.webhookUrl ?? current.webhookUrl).trim() || DEFAULT_WEBHOOK_URL
          : current.webhookUrl,
        correo_ventas: isAdmin
          ? String(body.correo_ventas ?? current.correo_ventas).trim()
          : current.correo_ventas,
        catalogos: isAdmin ? body.catalogos || current.catalogos : current.catalogos,
        clients: isAdmin
          ? body.clients || current.clients
          : mergeSellerClientContacts(current.clients, body.clients, req.user),
        contactChanges: isAdmin
          ? mergeAdminPreserveById(current.contactChanges, body.contactChanges)
          : mergeSellerContactChanges(
              current.contactChanges,
              body.contactChanges,
              req.user.id,
              current.clients
            ),
        clientRequests: isAdmin
          ? mergeAdminPreserveById(current.clientRequests, body.clientRequests)
          : mergeSellerClientRequests(
              current.clientRequests,
              body.clientRequests,
              current.session || req.user,
              current.users
            ),
        export_api_key: isAdmin
          ? String(body.export_api_key ?? current.export_api_key ?? '').trim()
          : current.export_api_key || '',
        notifications: isAdmin
          ? mergeAdminPreserveById(current.notifications, body.notifications)
          : mergeSellerNotifications(
              current.notifications,
              body.notifications,
              req.user.id,
              teamIdsOf(current.session || req.user, current.users)
            ),
        salidas: isAdmin
          ? mergeAdminPreserveById(current.salidas, (body.salidas || []).map(sinFoto))
          : mergeSellerSalidas(current.salidas, body.salidas, current.session || req.user, current.users),
        reintegros: mergeReintegros(current.reintegros, body.reintegros, current.session || req.user),
        citas: isAdmin
          ? mergeAdminPreserveById(current.citas, body.citas)
          : mergeCitas(current.citas, body.citas, current.session || req.user, current.users),
      };

      await pool.query(
        `UPDATE app_state SET
          combustible_global = $1,
          catalogo_clientes_activo = $2,
          webhook_url = $3,
          correo_ventas = $4,
          catalogos = $5::jsonb,
          clients = $6::jsonb,
          client_requests = $7::jsonb,
          notifications = $8::jsonb,
          salidas = $9::jsonb,
          contact_changes = $10::jsonb,
          citas = $11::jsonb,
          export_api_key = $12,
          reintegros = $13::jsonb,
          updated_at = NOW()
         WHERE id = 1`,
        [
          next.combustibleGlobal,
          next.catalogoClientesActivo,
          next.webhookUrl,
          next.correo_ventas,
          JSON.stringify(next.catalogos),
          JSON.stringify(next.clients),
          JSON.stringify(next.clientRequests),
          JSON.stringify(next.notifications),
          JSON.stringify(next.salidas),
          JSON.stringify(next.contactChanges || []),
          JSON.stringify(next.citas || []),
          next.export_api_key || '',
          JSON.stringify(next.reintegros || []),
        ]
      );
    } finally {
      await pool.query('SELECT pg_advisory_unlock(87421001)');
    }

    if (isAdmin && Array.isArray(body.users)) {
      for (const u of body.users) {
        if (!u?.id) continue;
        const existing = await pool.query('SELECT id FROM users WHERE id = $1', [u.id]);
        const password = String(u.password || '').trim();
        const paisRaw = String(u.pais || '').trim().toUpperCase();
        const pais = paisRaw === 'GT' || paisRaw === 'SV' ? paisRaw : '';
        if (existing.rowCount === 0) {
          const hash = await bcrypt.hash(password || 'Cambiar123!', 10);
          await pool.query(
            `INSERT INTO users (
              id, usuario, password_hash, nombre, cargo, sucursal, correo, correo_jefe, rol,
              combustible_activo, activo, tipos_salida, tipos_visita, tipos_transporte, tipos_pago,
              transporte_default, pago_combustible_default, pais, ve_todos_paises
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13::jsonb,$14::jsonb,$15::jsonb,$16,$17,$18,$19)`,
            [
              u.id,
              u.usuario,
              hash,
              u.nombre || '',
              u.cargo || '',
              u.sucursal || '',
              u.correo || '',
              u.correo_jefe || '',
              u.rol === 'admin'
                ? 'admin'
                : u.rol === 'jefe'
                  ? 'jefe'
                  : u.rol === 'sac'
                    ? 'sac'
                    : 'vendedor',
              u.combustible_activo !== false,
              u.activo !== false,
              JSON.stringify(u.tipos_salida || []),
              JSON.stringify(u.tipos_visita || []),
              JSON.stringify(u.tipos_transporte || []),
              JSON.stringify(u.tipos_pago || []),
              String(u.transporte_default || '').trim(),
              String(u.pago_combustible_default || '').trim(),
              pais,
              Boolean(u.ve_todos_paises),
            ]
          );
        } else {
          const baseParams = [
            u.usuario,
            u.nombre || '',
            u.cargo || '',
            u.sucursal || '',
            u.correo || '',
            u.correo_jefe || '',
            u.rol === 'admin'
              ? 'admin'
              : u.rol === 'jefe'
                ? 'jefe'
                : u.rol === 'sac'
                  ? 'sac'
                  : 'vendedor',
            u.combustible_activo !== false,
            u.activo !== false,
            JSON.stringify(u.tipos_salida || []),
            JSON.stringify(u.tipos_visita || []),
            JSON.stringify(u.tipos_transporte || []),
            JSON.stringify(u.tipos_pago || []),
            String(u.transporte_default || '').trim(),
            String(u.pago_combustible_default || '').trim(),
              pais,
              Boolean(u.ve_todos_paises),
            ];
          if (password) {
            const hash = await bcrypt.hash(password, 10);
            await pool.query(
              `UPDATE users SET
                usuario=$1, nombre=$2, cargo=$3, sucursal=$4, correo=$5, correo_jefe=$6, rol=$7,
                combustible_activo=$8, activo=$9,
                tipos_salida=$10::jsonb, tipos_visita=$11::jsonb, tipos_transporte=$12::jsonb, tipos_pago=$13::jsonb,
                transporte_default=$14, pago_combustible_default=$15, pais=$16, ve_todos_paises=$17,
                password_hash=$18, updated_at=NOW()
               WHERE id=$19`,
              [...baseParams, hash, u.id]
            );
          } else {
            await pool.query(
              `UPDATE users SET
                usuario=$1, nombre=$2, cargo=$3, sucursal=$4, correo=$5, correo_jefe=$6, rol=$7,
                combustible_activo=$8, activo=$9,
                tipos_salida=$10::jsonb, tipos_visita=$11::jsonb, tipos_transporte=$12::jsonb, tipos_pago=$13::jsonb,
                transporte_default=$14, pago_combustible_default=$15, pais=$16, ve_todos_paises=$17,
                updated_at=NOW()
               WHERE id=$18`,
              [...baseParams, u.id]
            );
          }
        }
      }

      const keepIds = body.users.map((u) => u.id).filter(Boolean);
      if (keepIds.length) {
        await pool.query(
          `DELETE FROM users WHERE id <> ALL($1::text[]) AND id <> $2`,
          [keepIds, req.user.id]
        );
      }
    }

    const state = await getAppPayload(req.user);
    res.json(state);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'No se pudo guardar' });
  }
});

async function requireExportKey(req, res, next) {
  const key = String(
    req.headers['x-api-key'] ||
      (String(req.headers.authorization || '').startsWith('Bearer ')
        ? req.headers.authorization.slice(7)
        : '') ||
      ''
  ).trim();
  if (!key) return res.status(401).json({ error: 'API key requerida (header X-API-Key)' });
  const envKey = String(process.env.EXPORT_API_KEY || '').trim();
  const { rows } = await pool.query('SELECT export_api_key FROM app_state WHERE id = 1');
  const dbKey = String(rows[0]?.export_api_key || '').trim();
  if ((envKey && key === envKey) || (dbKey && key === dbKey)) return next();
  return res.status(403).json({ error: 'API key inválida' });
}

app.get('/api/export/clients', requireExportKey, async (_req, res) => {
  try {
    const { rows } = await pool.query('SELECT clients FROM app_state WHERE id = 1');
    res.json({ ok: true, clients: rows[0]?.clients || [] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/export/salidas', requireExportKey, async (_req, res) => {
  try {
    const { rows } = await pool.query('SELECT salidas FROM app_state WHERE id = 1');
    res.json({ ok: true, salidas: rows[0]?.salidas || [] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/export/citas', requireExportKey, async (_req, res) => {
  try {
    const { rows } = await pool.query('SELECT citas FROM app_state WHERE id = 1');
    res.json({ ok: true, citas: rows[0]?.citas || [] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/export/resumen', requireExportKey, async (_req, res) => {
  try {
    const payload = await getAppPayload(null, true);
    const ejecutivos = payload.users.filter((u) => u.rol === 'vendedor' || u.rol === 'jefe');
    res.json({
      ok: true,
      generatedAt: new Date().toISOString(),
      totales: {
        usuarios: payload.users.length,
        ejecutivos: ejecutivos.length,
        clientes: (payload.clients || []).filter((c) => c.tipo !== 'prospecto').length,
        prospectos: (payload.clients || []).filter((c) => c.tipo === 'prospecto').length,
        salidas: (payload.salidas || []).length,
        visitadas: (payload.salidas || []).filter((s) => s.estado === 'visitada').length,
        pendientes: (payload.salidas || []).filter((s) => s.estado === 'pendiente').length,
        citas: (payload.citas || []).length,
      },
      porEjecutivo: ejecutivos.map((u) => {
        const salidas = (payload.salidas || []).filter((s) => s.vendedorId === u.id);
        return {
          id: u.id,
          nombre: u.nombre,
          pais: u.pais,
          clientes: (payload.clients || []).filter(
            (c) => c.vendedorId === u.id && c.tipo !== 'prospecto'
          ).length,
          salidas: salidas.length,
          visitadas: salidas.filter((s) => s.estado === 'visitada').length,
          pendientes: salidas.filter((s) => s.estado === 'pendiente').length,
        };
      }),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

mountApiV1(app, {
  pool,
  bcrypt,
  getAppPayload,
  publicUser,
  findUserByLogin,
  DEFAULT_WEBHOOK_URL,
  parseImageDataUrl,
  sessionTtlMs: SESSION_TTL_MS,
});

const distPath = path.join(__dirname, '..', 'dist');
function parseImageDataUrl(image) {
  const match = String(image || '').match(/^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/i);
  if (!match) return null;
  const buf = Buffer.from(match[2].replace(/\s/g, ''), 'base64');
  if (!buf.length || buf.length > 1_500_000) return null;
  const mime = match[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : match[1].toLowerCase();
  return { mime, buf };
}

async function puedeVerEvidencia(user, salidaId) {
  const { rows } = await pool.query('SELECT salidas FROM app_state WHERE id = 1');
  const salidas = rows[0]?.salidas || [];
  const salida = salidas.find((s) => s.id === salidaId);
  if (!salida || !user) return false;
  if (user.rol === 'admin' || salida.vendedorId === user.id) return true;
  if (user.rol !== 'jefe') return false;
  const users = await getUsers();
  const me = users.find((u) => u.id === user.id) || publicUser(user);
  return teamIdsOf(me, users).has(salida.vendedorId);
}

app.post('/api/evidencias', requireAuth, async (req, res) => {
  try {
    const salidaId = String(req.body?.salidaId || '').trim();
    const parsed = parseImageDataUrl(req.body?.image);
    if (!salidaId || !parsed) {
      return res.status(400).json({ error: 'La fotografía no es válida.' });
    }
    if (!(await puedeVerEvidencia(req.user, salidaId))) {
      return res.status(403).json({ error: 'No puede guardar la foto de esta salida.' });
    }
    const id = `evi-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    await pool.query(
      `INSERT INTO evidencias (id, salida_id, vendedor_id, mime, data) VALUES ($1,$2,$3,$4,$5)`,
      [id, salidaId, req.user.id, parsed.mime, parsed.buf]
    );
    res.json({ id, salidaId });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'No se pudo guardar la fotografía.' });
  }
});

app.get('/api/evidencias/:id', requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM evidencias WHERE id = $1', [req.params.id]);
    const row = rows[0];
    if (!row) return res.status(404).json({ error: 'No se encontró la fotografía.' });
    if (!(await puedeVerEvidencia(req.user, row.salida_id))) {
      return res.status(403).json({ error: 'No puede ver esta fotografía.' });
    }
    res.setHeader('Content-Type', row.mime || 'image/jpeg');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.send(row.data);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'No se pudo abrir la fotografía.' });
  }
});

app.use(express.static(distPath));
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api/')) return next();
  res.sendFile(path.join(distPath, 'index.html'), (err) => {
    if (err) res.status(404).send('Frontend no construido');
  });
});

await migrate();
app.listen(PORT, '0.0.0.0', () => {
  console.log(`INTELFON API listening on :${PORT}`);
});
