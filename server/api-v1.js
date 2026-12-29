import { API_DOCS, API_VERSION } from './api-docs.js';
import { parseClientRows, parseWorkbookBase64 } from './client-import.js';
import {
  ApiError,
  CATALOG_KEYS,
  FORMULARIOS,
  STUB_PASSWORD,
  assertSalidaTimeWindow,
  canEditContacts,
  canSeeClient,
  canTouchSalida,
  clientMatchKey,
  combustibleActivo,
  createId,
  dayKey,
  distanceKm,
  emptyMakeEnvelope,
  fail,
  fieldNow,
  inRange,
  isCampo,
  kmContable,
  listClientContacts,
  normalizeClient,
  normalizeContactEntry,
  normalizeNit,
  pageOf,
  paisDe,
  puntoEsGps,
  rolDe,
  slicePage,
  slugLogin,
  teamIdsOf,
} from './api-rules.js';

function sinFoto(item) {
  if (!item || typeof item !== 'object') return item;
  const { evidenciaData, ...rest } = item;
  return rest;
}

function qtext(value) {
  return String(value || '').trim().toLowerCase();
}

export function mountApiV1(app, ctx) {
  const {
    pool,
    bcrypt,
    getAppPayload,
    publicUser,
    findUserByLogin,
    DEFAULT_WEBHOOK_URL,
    parseImageDataUrl,
    sessionTtlMs,
  } = ctx;

  function actorOf(req) {
    const user = publicUser(req.user);
    if (!user?.id) fail(401, 'No autenticado');
    return user;
  }

  function requireAdmin(actor) {
    if (actor.rol !== 'admin') fail(403, 'Solo administración puede hacer esto.');
  }

  async function loadState(client) {
    const { rows } = await client.query('SELECT * FROM app_state WHERE id = 1');
    const s = rows[0];
    if (!s) fail(500, 'La plataforma no está inicializada.');
    const usersRes = await client.query('SELECT * FROM users ORDER BY rol, nombre');
    return {
      combustibleGlobal: Boolean(s.combustible_global),
      catalogoClientesActivo: Boolean(s.catalogo_clientes_activo),
      webhookUrl: s.webhook_url || DEFAULT_WEBHOOK_URL || '',
      correo_ventas: s.correo_ventas || '',
      export_api_key: s.export_api_key || '',
      catalogos: s.catalogos || {},
      clients: s.clients || [],
      clientRequests: s.client_requests || [],
      notifications: s.notifications || [],
      salidas: s.salidas || [],
      contactChanges: s.contact_changes || [],
      citas: s.citas || [],
      reintegros: s.reintegros || [],
      users: usersRes.rows.map(publicUser),
    };
  }

  async function saveState(client, state) {
    await client.query(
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
        state.combustibleGlobal,
        state.catalogoClientesActivo,
        state.webhookUrl,
        state.correo_ventas,
        JSON.stringify(state.catalogos || {}),
        JSON.stringify(state.clients || []),
        JSON.stringify(state.clientRequests || []),
        JSON.stringify(state.notifications || []),
        JSON.stringify((state.salidas || []).map(sinFoto)),
        JSON.stringify(state.contactChanges || []),
        JSON.stringify(state.citas || []),
        state.export_api_key || '',
        JSON.stringify(state.reintegros || []),
      ]
    );
  }

  async function readState(fn) {
    const client = await pool.connect();
    let locked = false;
    try {
      await client.query('SELECT pg_advisory_lock(87421001)');
      locked = true;
      const state = await loadState(client);
      return await fn(state);
    } finally {
      if (locked) {
        try {
          await client.query('SELECT pg_advisory_unlock(87421001)');
        } catch {
          /* la sesión se cierra al soltar el cliente */
        }
      }
      client.release();
    }
  }

  async function withState(fn) {
    const client = await pool.connect();
    let locked = false;
    try {
      await client.query('SELECT pg_advisory_lock(87421001)');
      locked = true;
      await client.query('BEGIN');
      try {
        const state = await loadState(client);
        const result = await fn(state, client);
        await saveState(client, state);
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    } finally {
      if (locked) {
        try {
          await client.query('SELECT pg_advisory_unlock(87421001)');
        } catch {
          /* la sesión se cierra al soltar el cliente */
        }
      }
      client.release();
    }
  }

  async function notifyMake(url, body) {
    const target = String(url || '').trim();
    if (!target) return { ok: false, error: 'Webhook no configurado' };
    try {
      const upstream = await fetch(target, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!upstream.ok) return { ok: false, error: 'Make no aceptó el aviso' };
      return { ok: true };
    } catch {
      return { ok: false, error: 'No se pudo avisar a Make' };
    }
  }

  function envelope(user, state, fields) {
    return {
      ...emptyMakeEnvelope(),
      ...fields,
      usuario_id: user.id,
      usuario_login: user.usuario || '',
      nombre_vendedor: fields.nombre_vendedor || user.nombre || '',
      cargo: fields.cargo || user.cargo || '',
      sucursal: fields.sucursal || user.sucursal || '',
      pais: fields.pais || user.pais || '',
      correo_vendedor: fields.correo_vendedor || user.correo || '',
      correo_jefe: fields.correo_jefe || user.correo_jefe || '',
      combustible_activo:
        typeof fields.combustible_activo === 'boolean' ? fields.combustible_activo : combustibleActivo(user, state),
      catalogo_clientes_activo: Boolean(state.catalogoClientesActivo),
      correo_ventas: fields.correo_ventas || state.correo_ventas || '',
      timestamp: new Date().toISOString(),
      ambiente: process.env.NODE_ENV === 'production' ? 'produccion' : 'desarrollo',
    };
  }

  function campoDe(actor, users) {
    const campo = (users || []).filter(
      (u) => (u.rol === 'vendedor' || u.rol === 'sac') && u.activo !== false
    );
    if (actor.rol === 'admin') return campo;
    if (actor.rol === 'jefe') {
      const ids = teamIdsOf(actor, users);
      return campo.filter((u) => ids.has(u.id));
    }
    return (users || []).filter((u) => u.id === actor.id);
  }

  function canSeeSalida(actor, salida, users) {
    if (!salida) return false;
    if (actor.rol === 'admin') return true;
    return campoDe(actor, users).some((u) => u.id === salida.vendedorId);
  }

  function canSeeCita(actor, cita, users) {
    if (!cita) return false;
    if (actor.rol === 'admin') return true;
    if (cita.vendedorId === actor.id || cita.creadoPorId === actor.id) return true;
    if (actor.rol === 'jefe') return teamIdsOf(actor, users).has(cita.vendedorId);
    return false;
  }

  function canEditCita(actor, cita, users) {
    return canSeeCita(actor, cita, users);
  }

  async function insertUser(client, data, password) {
    const rol = rolDe(data.rol);
    const pais = paisDe(data.pais);
    const id = data.id || createId(rol === 'admin' ? 'admin' : 'usr');
    const usuario = String(data.usuario || '').trim();
    if (!usuario) fail(400, 'Indique el usuario.');
    const hash = await bcrypt.hash(String(password || STUB_PASSWORD), 10);
    const ve = rol === 'jefe' && Boolean(data.ve_todos_paises);
    try {
      await client.query(
        `INSERT INTO users (
          id, usuario, password_hash, nombre, cargo, sucursal, correo, correo_jefe, rol,
          combustible_activo, activo, tipos_salida, tipos_visita, tipos_transporte, tipos_pago,
          transporte_default, pago_combustible_default, pais, ve_todos_paises
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13::jsonb,$14::jsonb,$15::jsonb,$16,$17,$18,$19)`,
        [
          id,
          usuario,
          hash,
          String(data.nombre || '').trim(),
          String(data.cargo || '').trim(),
          String(data.sucursal || '').trim(),
          String(data.correo || '').trim(),
          String(data.correo_jefe || '').trim(),
          rol,
          data.combustible_activo !== false,
          data.activo !== false,
          JSON.stringify(data.tipos_salida || []),
          JSON.stringify(data.tipos_visita || []),
          JSON.stringify(data.tipos_transporte || []),
          JSON.stringify(data.tipos_pago || []),
          String(data.transporte_default || '').trim(),
          String(data.pago_combustible_default || '').trim(),
          pais,
          ve,
        ]
      );
    } catch (err) {
      if (err.code === '23505') fail(409, 'Ese usuario ya existe.');
      throw err;
    }
    return id;
  }

  function opcionesDe(user, catalogos) {
    const out = {};
    for (const key of CATALOG_KEYS) {
      const active = (catalogos?.[key] || []).filter((x) => x.activo !== false);
      const limit = user?.[key];
      out[key] =
        Array.isArray(limit) && limit.length ? active.filter((x) => limit.includes(x.id)) : active;
    }
    return out;
  }

  function configPublica(actor, state) {
    const base = {
      combustibleGlobal: Boolean(state.combustibleGlobal),
      catalogoClientesActivo: Boolean(state.catalogoClientesActivo),
      correo_ventas: state.correo_ventas || '',
      combustibleActivo: combustibleActivo(actor, state),
    };
    if (actor.rol !== 'admin') return base;
    return { ...base, webhookUrl: state.webhookUrl || '', export_api_key: state.export_api_key || '' };
  }

  function pushChange(state, client, user, campo, label, anterior, nuevo) {
    state.contactChanges.push({
      id: createId('chg'),
      clientId: client.id,
      codigo: client.codigo || '',
      clienteNombre: client.nombre || '',
      pais: client.pais || '',
      campo,
      campoLabel: label,
      anterior: anterior || '',
      nuevo: nuevo || '',
      vendedorId: client.vendedorId || user.id,
      vendedorNombre: client.vendedorNombre || user.nombre || '',
      correo_jefe: state.users.find((u) => u.id === client.vendedorId)?.correo_jefe || '',
      createdAt: new Date().toISOString(),
    });
  }

  function applyImport(state, rows, mode) {
    let added = 0;
    let updated = 0;
    let skipped = 0;
    let usersCreated = 0;
    const created = [];
    if (mode === 'replace') state.clients = state.clients.filter((c) => c.tipo === 'prospecto');
    for (const row of rows) {
      const nombre = String(row.nombre || '').trim();
      if (!nombre) {
        skipped += 1;
        continue;
      }
      const pais = paisDe(row.pais) || (String(row.pais || '').toUpperCase() === 'GT' ? 'GT' : row.pais ? 'SV' : '');
      const ejecutivo = String(row.ejecutivo || '').trim();
      let seller = null;
      if (ejecutivo) {
        const country = pais === 'GT' || pais === 'SV' ? pais : '';
        seller = state.users.find(
          (u) =>
            u.rol === 'vendedor' &&
            String(u.nombre || '').trim().toLowerCase() === ejecutivo.toLowerCase() &&
            (country ? paisDe(u.pais) === country : true)
        );
        if (!seller) {
          let login = slugLogin(ejecutivo, country || 'xx');
          let n = 2;
          while (state.users.some((u) => String(u.usuario).toLowerCase() === login.toLowerCase())) {
            login = `${slugLogin(ejecutivo, country || 'xx')}.${n}`;
            n += 1;
          }
          seller = {
            id: createId('vend'),
            usuario: login,
            nombre: ejecutivo,
            cargo: 'Ejecutivo de Ventas',
            sucursal: country === 'GT' ? 'Guatemala' : country === 'SV' ? 'El Salvador' : '',
            correo: '',
            correo_jefe: '',
            rol: 'vendedor',
            pais: country,
            combustible_activo: false,
            activo: true,
            transporte_default: 'Moto',
            pago_combustible_default: 'Legacy Intelfon',
            tipos_salida: [],
            tipos_visita: [],
            tipos_transporte: [],
            tipos_pago: [],
            ve_todos_paises: false,
            _nuevaClave: true,
          };
          state.users.push(seller);
          created.push(seller);
          usersCreated += 1;
        }
      }
      const contactos = [];
      for (const [cargo, role] of [
        ['GG', row.gg],
        ['GO', row.go],
        ['GF', row.gf],
      ]) {
        if (role?.nombre) {
          contactos.push({
            id: createId('ctc'),
            nombre: role.nombre,
            cargo,
            telefono: role.celular || '',
            telefono_fijo: role.tel_fijo || '',
            correo: role.correo || '',
          });
        }
      }
      const next = normalizeClient({
        codigo: row.codigo,
        nombre,
        contacto: row.contacto,
        telefono: row.telefono,
        telefono_fijo: row.telefono_fijo,
        correo_contacto: row.correo_contacto,
        contacto_rol: row.contacto_rol,
        contactos,
        gg: row.gg,
        go: row.go,
        gf: row.gf,
        pais: pais === 'GT' || pais === 'SV' ? pais : '',
        vendedorId: seller?.id || '',
        vendedorNombre: seller?.nombre || ejecutivo,
        origen: 'import',
        tipo: 'cliente',
        activo: true,
      });
      const key = clientMatchKey(next);
      const idx = state.clients.findIndex((c) => clientMatchKey(c) === key && c.activo !== false);
      if (idx >= 0) {
        const prev = state.clients[idx];
        state.clients[idx] = {
          ...prev,
          ...next,
          id: prev.id,
          createdAt: prev.createdAt,
          contactos: listClientContacts({ ...prev, contactos: next.contactos }),
        };
        updated += 1;
      } else {
        state.clients.push(next);
        added += 1;
      }
    }
    return { added, updated, skipped, usersCreated, created };
  }

  function salidaNueva(actor, body, date = new Date()) {
    const win = assertSalidaTimeWindow(body.fecha_registro_salida || fieldNow(date).fecha, body.hora_registro_salida || salidaHora(date), date);
    const cliente = String(body.cliente_registro_salida || '').trim();
    if (!cliente) fail(400, 'Indique el cliente.');
    const lat = body.latitud_registro_salidas;
    const lon = body.longitud_registro_salidas;
    if (![lat, lon].every((n) => Number.isFinite(Number(n)))) fail(400, 'Indique la ubicación de la salida.');
    return {
      id: createId('sal'),
      vendedorId: actor.id,
      vendedorNombre: actor.nombre || '',
      estado: 'pendiente',
      createdAt: new Date().toISOString(),
      visitedAt: null,
      fecha_registro_salida: win.fecha,
      hora_registro_salida: String(body.hora_registro_salida || win.minHora),
      cliente_registro_salida: cliente,
      contacto_registro_salida: String(body.contacto_registro_salida || '').trim(),
      telefono_registro_salida: String(body.telefono_registro_salida || '').trim(),
      tipo_registro_salida: String(body.tipo_registro_salida || '').trim(),
      punto_referencia: String(body.punto_referencia || '').trim(),
      objetivo_registro_salida: String(body.objetivo_registro_salida || '').trim(),
      latitud_registro_salidas: String(lat),
      longitud_registro_salidas: String(lon),
      gps_accuracy_salida: body.gps_accuracy_salida ?? null,
      gps_fuente_salida: String(body.gps_fuente_salida || ''),
      citaId: String(body.citaId || body.cita_id || '').trim(),
      tipo_destino: body.tipo_destino === 'prospecto' ? 'prospecto' : 'cliente',
    };
  }

  function salidaHora(date) {
    return assertQuietWindow(date).minHora;
  }

  function assertQuietWindow(date) {
    const now = fieldNow(date);
    const maxMins = Math.min(now.minutes + 30, 23 * 60 + 59);
    const pad = (n) => String(n).padStart(2, '0');
    return {
      fecha: now.fecha,
      minHora: `${pad(Math.floor(now.minutes / 60))}:${pad(now.minutes % 60)}`,
      maxHora: `${pad(Math.floor(maxMins / 60))}:${pad(maxMins % 60)}`,
    };
  }

  function filtrarSalidas(actor, state, query) {
    const ids = new Set(campoDe(actor, state.users).map((u) => u.id));
    const ejecutivo = String(query.ejecutivo || '').trim();
    const estado = String(query.estado || '').trim();
    const q = qtext(query.q);
    return (state.salidas || []).filter((s) => {
      if (!ids.has(s.vendedorId)) return false;
      if (ejecutivo && s.vendedorId !== ejecutivo) return false;
      if (estado && s.estado !== estado) return false;
      if (!inRange(dayKey(s.fecha_registro_salida || s.createdAt), query.desde, query.hasta)) return false;
      if (q && !qtext(s.cliente_registro_salida).includes(q) && !qtext(s.informe_visitas).includes(q)) return false;
      return true;
    });
  }

  function filaBitacora(s, users) {
    const person = users.find((u) => u.id === s.vendedorId);
    const km = kmContable(s);
    return {
      id: s.id,
      ejecutivoId: s.vendedorId,
      ejecutivo: person?.nombre || s.vendedorNombre || '',
      pais: person?.pais || '',
      rol: person?.rol || '',
      cliente: s.cliente_registro_salida || '',
      contacto: s.contacto_registro_salida || '',
      telefono: s.telefono_registro_salida || '',
      fecha: dayKey(s.fecha_registro_salida || s.createdAt),
      hora: s.hora_registro_salida || '',
      estado: s.estado || '',
      fechaReporte: dayKey(s.fecha_reporte_real || s.visitedAt),
      tipo: s.tipo_visita || s.tipo_registro_salida || '',
      objetivo: s.objetivo_registro_salida || '',
      informe: s.informe_visitas || '',
      km,
      sinGps: km == null,
      tieneFoto: Boolean(s.evidenciaId || s.tiene_evidencia),
      evidenciaId: s.evidenciaId || '',
      citaId: s.citaId || '',
      motivoAnulacion: s.motivo_anulacion || '',
    };
  }

  function resumenDashboard(actor, state, query) {
    let people = campoDe(actor, state.users);
    if (query.pais) people = people.filter((u) => paisDe(u.pais) === paisDe(query.pais));
    if (query.ejecutivo) people = people.filter((u) => u.id === query.ejecutivo);
    const ids = new Set(people.map((u) => u.id));
    const salidas = (state.salidas || []).filter(
      (s) => ids.has(s.vendedorId) && inRange(dayKey(s.fecha_registro_salida || s.createdAt), query.desde, query.hasta)
    );
    const vivas = salidas.filter((s) => s.estado !== 'anulada');
    const visitadas = vivas.filter((s) => s.estado === 'visitada');
    const pendientes = vivas.filter((s) => s.estado === 'pendiente');
    const km = Math.round(visitadas.reduce((sum, s) => sum + (kmContable(s) || 0), 0) * 100) / 100;
    const porEjecutivo = people.map((u) => {
      const propias = vivas.filter((s) => s.vendedorId === u.id);
      const vis = propias.filter((s) => s.estado === 'visitada');
      const kmU = Math.round(vis.reduce((sum, s) => sum + (kmContable(s) || 0), 0) * 100) / 100;
      return {
        id: u.id,
        nombre: u.nombre,
        pais: u.pais,
        rol: u.rol,
        salidas: propias.length,
        visitadas: vis.length,
        pendientes: propias.filter((s) => s.estado === 'pendiente').length,
        cierre: propias.length ? Math.round((vis.length / propias.length) * 100) : 0,
        km: kmU,
      };
    });
    return {
      desde: query.desde || '',
      hasta: query.hasta || '',
      totales: {
        salidas: vivas.length,
        visitadas: visitadas.length,
        pendientes: pendientes.length,
        anuladas: salidas.length - vivas.length,
        cierre: vivas.length ? Math.round((visitadas.length / vivas.length) * 100) : 0,
        km,
      },
      porEjecutivo,
    };
  }

  function visitasReintegro(state, userId, desde, hasta) {
    return (state.salidas || [])
      .filter((s) => {
        if (s.vendedorId !== userId || s.estado !== 'visitada') return false;
        return inRange(dayKey(s.fecha_registro_salida), desde, hasta);
      })
      .map((s) => ({
        salidaId: s.id,
        cliente: s.cliente_registro_salida || '',
        fecha: dayKey(s.fecha_registro_salida),
        hora: s.hora_registro_salida || '',
        tipo: s.tipo_visita || s.tipo_registro_salida || '',
        km: kmContable(s),
      }));
  }

  async function buildWorkbook(actor, state, query) {
    const mod = await import('xlsx');
    const XLSX = mod.default?.utils ? mod.default : mod;
    const visitas = filtrarSalidas(actor, state, query).map((s) => {
      const row = filaBitacora(s, state.users);
      return {
        Ejecutivo: row.ejecutivo,
        Pais: row.pais,
        Cliente: row.cliente,
        Contacto: row.contacto,
        Telefono: row.telefono,
        Fecha: row.fecha,
        Hora: row.hora,
        Estado: row.estado === 'visitada' ? 'Visitada' : row.estado === 'anulada' ? 'Anulada' : 'Pendiente',
        Tipo: row.tipo,
        Km: row.km != null ? row.km : '',
        Gps: row.km != null ? 'GPS' : 'Sin GPS',
        Foto: row.tieneFoto ? 'Sí' : 'No',
        Informe: row.informe,
      };
    });
    const team = new Set(campoDe(actor, state.users).map((u) => u.id));
    const citas = (state.citas || [])
      .filter((c) => (actor.rol === 'admin' || team.has(c.vendedorId) || c.vendedorId === actor.id || c.creadoPorId === actor.id))
      .filter((c) => inRange(c.fecha, query.desde, query.hasta))
      .map((c) => ({
        Ejecutivo: state.users.find((u) => u.id === c.vendedorId)?.nombre || c.vendedorNombre || '',
        Cliente: c.clienteNombre || '',
        Fecha: c.fecha || '',
        Hora: c.hora || '',
        Estado: c.estado || '',
        Objetivo: c.objetivo || '',
      }));
    const cartera = (state.clients || [])
      .filter((c) => canSeeClient(actor, c, state.users) && c.activo !== false && team.has(c.vendedorId))
      .map((c) => ({
        Ejecutivo: state.users.find((u) => u.id === c.vendedorId)?.nombre || c.vendedorNombre || '',
        Codigo: c.codigo || '',
        Cliente: c.nombre || '',
        Tipo: c.tipo === 'prospecto' ? 'Prospecto' : 'Cliente',
        Pais: c.pais || '',
        Contacto: c.contacto || '',
        Telefono: c.telefono || '',
      }));
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book, XLSX.utils.json_to_sheet(visitas), 'Visitas');
    XLSX.utils.book_append_sheet(book, XLSX.utils.json_to_sheet(citas), 'Citas');
    XLSX.utils.book_append_sheet(book, XLSX.utils.json_to_sheet(cartera), 'Cartera');
    return XLSX.write(book, { type: 'buffer', bookType: 'xlsx' });
  }

  function wrap(handler) {
    return async (req, res) => {
      try {
        await handler(req, res);
      } catch (err) {
        const status = err instanceof ApiError ? err.status : err.status || 500;
        if (status >= 500) console.error(err);
        if (!res.headersSent) {
          res.status(status).json({ error: status >= 500 ? 'Error interno.' : err.message });
        }
      }
    };
  }

  function session(req, res, next) {
    if (!req.user || req.user.activo === false) return res.status(401).json({ error: 'No autenticado' });
    return next();
  }

  app.get('/api/v1', (_req, res) => {
    res.json({
      ok: true,
      version: API_VERSION,
      base: '/api/v1',
      autenticacion: 'Authorization: Bearer <token>',
      nota: 'Cada acción de la plataforma tiene un endpoint. La alta de cliente de cartera sigue siendo solo de administración hasta que exista SAN. No hay cuota de visitas y Cobro es únicamente un tipo.',
      endpoints: API_DOCS,
    });
  });

  app.get('/api/v1/openapi.json', (_req, res) => {
    const paths = {};
    for (const doc of API_DOCS.filter((d) => d.path.startsWith('/api/v1'))) {
      const key = doc.path.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
      paths[key] = paths[key] || {};
      paths[key][doc.method.toLowerCase()] = {
        tags: [doc.grupo],
        summary: doc.resumen,
        description: [doc.notas, doc.body ? `Cuerpo: ${doc.body}` : '', doc.auth ? `Auth: ${doc.auth}` : '']
          .filter(Boolean)
          .join('\n'),
        responses: { 200: { description: doc.respuesta || 'OK' } },
      };
    }
    res.json({ openapi: '3.0.3', info: { title: 'Intelfon Gestión de Ventas', version: API_VERSION }, paths });
  });

  app.post('/api/v1/auth/login', wrap(async (req, res) => {
    const login = String(req.body?.usuario || req.body?.login || '').trim();
    const password = String(req.body?.password || '');
    const expectedRole = String(req.body?.rol || '').trim();
    const row = await findUserByLogin(login);
    if (!row || row.activo === false) fail(401, 'Credenciales inválidas');
    if (expectedRole) {
      const ok =
        expectedRole === 'admin'
          ? row.rol === 'admin'
          : expectedRole === 'vendedor'
            ? row.rol === 'vendedor' || row.rol === 'jefe' || row.rol === 'sac'
            : row.rol === expectedRole;
      if (!ok) fail(401, 'Sin acceso para este rol');
    }
    const matches = await bcrypt.compare(password, row.password_hash);
    if (!matches) fail(401, 'Credenciales inválidas');
    const token = (await import('crypto')).randomBytes(32).toString('hex');
    const expira = new Date(Date.now() + sessionTtlMs);
    await pool.query('INSERT INTO sessions (token, user_id, expires_at) VALUES ($1, $2, $3)', [
      token,
      row.id,
      expira.toISOString(),
    ]);
    res.json({ ok: true, token, expira: expira.toISOString(), user: publicUser(row) });
  }));

  app.post('/api/v1/auth/logout', session, wrap(async (req, res) => {
    await pool.query('DELETE FROM sessions WHERE token = $1', [req.token]);
    res.json({ ok: true });
  }));

  app.get('/api/v1/auth/yo', session, wrap(async (req, res) => {
    const actor = actorOf(req);
    const state = await getAppPayload(req.user);
    res.json({
      ok: true,
      user: state.session || actor,
      combustibleActivo: combustibleActivo(state.session || actor, state),
      opciones: opcionesDe(state.session || actor, state.catalogos),
    });
  }));

  app.post('/api/v1/auth/cambiar-clave', session, wrap(async (req, res) => {
    const actual = String(req.body?.password_actual || req.body?.currentPassword || '');
    const nueva = String(req.body?.password_nueva || req.body?.newPassword || '').trim();
    if (!actual || !nueva) fail(400, 'Indique la contraseña actual y la nueva.');
    if (nueva.length < 6) fail(400, 'La nueva contraseña debe tener al menos 6 caracteres.');
    const { rows } = await pool.query('SELECT password_hash FROM users WHERE id = $1', [req.user.id]);
    if (!rows[0]) fail(404, 'Usuario no encontrado');
    const ok = await bcrypt.compare(actual, rows[0].password_hash);
    if (!ok) fail(401, 'La contraseña actual no es correcta.');
    const hash = await bcrypt.hash(nueva, 10);
    await pool.query('UPDATE users SET password_hash = $1, updated_at = NOW() WHERE id = $2', [hash, req.user.id]);
    res.json({ ok: true, message: 'Contraseña actualizada.' });
  }));

  app.get('/api/v1/estado', session, wrap(async (req, res) => {
    res.json({ ok: true, ...(await getAppPayload(req.user)) });
  }));

  app.get('/api/v1/equipo', session, wrap(async (req, res) => {
    const actor = actorOf(req);
    const state = await getAppPayload(req.user);
    const equipo = campoDe(actor, actor.rol === 'admin' ? state.users : state.users);
    res.json({ ok: true, equipo });
  }));

  app.get('/api/v1/dashboard', session, wrap(async (req, res) => {
    const actor = actorOf(req);
    const packed = await readState(async (state) => resumenDashboard(actor, state, req.query));
    res.json({ ok: true, ...packed });
  }));

  app.get('/api/v1/bitacora', session, wrap(async (req, res) => {
    const actor = actorOf(req);
    const page = pageOf(req.query);
    const packed = await readState(async (state) => {
      const rows = filtrarSalidas(actor, state, req.query).map((s) => filaBitacora(s, state.users));
      return slicePage(rows, page);
    });
    res.json({ ok: true, ...packed });
  }));

  app.get('/api/v1/bitacora.xlsx', session, wrap(async (req, res) => {
    const actor = actorOf(req);
    const buf = await readState(async (state) => buildWorkbook(actor, state, req.query));
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="bitacora.xlsx"');
    res.send(Buffer.from(buf));
  }));

  app.get('/api/v1/usuarios', session, wrap(async (req, res) => {
    const actor = actorOf(req);
    const state = await getAppPayload(req.user);
    let list = actor.rol === 'admin' ? state.users : campoDe(actor, state.users);
    if (actor.rol !== 'admin' && actor.rol !== 'jefe') list = state.users.filter((u) => u.id === actor.id);
    if (req.query.pais) list = list.filter((u) => paisDe(u.pais) === paisDe(req.query.pais));
    if (req.query.rol) list = list.filter((u) => u.rol === req.query.rol);
    const q = qtext(req.query.q);
    if (q) {
      list = list.filter((u) =>
        [u.nombre, u.usuario, u.correo].some((v) => qtext(v).includes(q))
      );
    }
    res.json({ ok: true, usuarios: list });
  }));

  app.get('/api/v1/usuarios/:id', session, wrap(async (req, res) => {
    const actor = actorOf(req);
    const state = await getAppPayload(req.user);
    const usuario = (state.users || []).find((u) => u.id === req.params.id);
    if (!usuario) fail(404, 'No se encontró el usuario.');
    if (actor.rol !== 'admin' && usuario.id !== actor.id && !campoDe(actor, state.users).some((u) => u.id === usuario.id)) {
      fail(403, 'No puede ver este usuario.');
    }
    res.json({ ok: true, usuario });
  }));

  app.post('/api/v1/usuarios', session, wrap(async (req, res) => {
    const actor = actorOf(req);
    requireAdmin(actor);
    const body = req.body || {};
    const password = String(body.password || '').trim();
    const id = await withState(async (state, client) => {
      const nuevoId = await insertUser(client, body, password);
      const { rows } = await client.query('SELECT * FROM users WHERE id = $1', [nuevoId]);
      state.users.push(publicUser(rows[0]));
      return publicUser(rows[0]);
    });
    res.status(201).json({
      ok: true,
      usuario: id,
      claveTemporal: password ? undefined : STUB_PASSWORD,
    });
  }));

  app.patch('/api/v1/usuarios/:id', session, wrap(async (req, res) => {
    const actor = actorOf(req);
    requireAdmin(actor);
    const body = req.body || {};
    const usuario = await withState(async (state, client) => {
      const { rows } = await client.query('SELECT * FROM users WHERE id = $1', [req.params.id]);
      if (!rows[0]) fail(404, 'No se encontró el usuario.');
      const prev = publicUser(rows[0]);
      const rol = body.rol != null ? rolDe(body.rol) : prev.rol;
      const pais = body.pais != null ? paisDe(body.pais) : prev.pais;
      const next = {
        usuario: body.usuario != null ? String(body.usuario).trim() : prev.usuario,
        nombre: body.nombre != null ? String(body.nombre).trim() : prev.nombre,
        cargo: body.cargo != null ? String(body.cargo).trim() : prev.cargo,
        sucursal: body.sucursal != null ? String(body.sucursal).trim() : prev.sucursal,
        correo: body.correo != null ? String(body.correo).trim() : prev.correo,
        correo_jefe: body.correo_jefe != null ? String(body.correo_jefe).trim() : prev.correo_jefe,
        rol,
        combustible_activo: body.combustible_activo != null ? Boolean(body.combustible_activo) : prev.combustible_activo,
        activo: body.activo != null ? Boolean(body.activo) : prev.activo,
        tipos_salida: Array.isArray(body.tipos_salida) ? body.tipos_salida : prev.tipos_salida || [],
        tipos_visita: Array.isArray(body.tipos_visita) ? body.tipos_visita : prev.tipos_visita || [],
        tipos_transporte: Array.isArray(body.tipos_transporte) ? body.tipos_transporte : prev.tipos_transporte || [],
        tipos_pago: Array.isArray(body.tipos_pago) ? body.tipos_pago : prev.tipos_pago || [],
        transporte_default: body.transporte_default != null ? String(body.transporte_default).trim() : prev.transporte_default || '',
        pago_combustible_default:
          body.pago_combustible_default != null ? String(body.pago_combustible_default).trim() : prev.pago_combustible_default || '',
        pais,
        ve_todos_paises: rol === 'jefe' && (body.ve_todos_paises != null ? Boolean(body.ve_todos_paises) : Boolean(prev.ve_todos_paises)),
      };
      if (!next.usuario) fail(400, 'Indique el usuario.');
      const password = String(body.password || '').trim();
      const params = [
        next.usuario, next.nombre, next.cargo, next.sucursal, next.correo, next.correo_jefe, next.rol,
        next.combustible_activo, next.activo,
        JSON.stringify(next.tipos_salida), JSON.stringify(next.tipos_visita), JSON.stringify(next.tipos_transporte), JSON.stringify(next.tipos_pago),
        next.transporte_default, next.pago_combustible_default, next.pais, next.ve_todos_paises,
      ];
      try {
        if (password) {
          const hash = await bcrypt.hash(password, 10);
          await client.query(
            `UPDATE users SET usuario=$1, nombre=$2, cargo=$3, sucursal=$4, correo=$5, correo_jefe=$6, rol=$7,
              combustible_activo=$8, activo=$9, tipos_salida=$10::jsonb, tipos_visita=$11::jsonb, tipos_transporte=$12::jsonb, tipos_pago=$13::jsonb,
              transporte_default=$14, pago_combustible_default=$15, pais=$16, ve_todos_paises=$17, password_hash=$18, updated_at=NOW()
             WHERE id=$19`,
            [...params, hash, prev.id]
          );
        } else {
          await client.query(
            `UPDATE users SET usuario=$1, nombre=$2, cargo=$3, sucursal=$4, correo=$5, correo_jefe=$6, rol=$7,
              combustible_activo=$8, activo=$9, tipos_salida=$10::jsonb, tipos_visita=$11::jsonb, tipos_transporte=$12::jsonb, tipos_pago=$13::jsonb,
              transporte_default=$14, pago_combustible_default=$15, pais=$16, ve_todos_paises=$17, updated_at=NOW()
             WHERE id=$18`,
            [...params, prev.id]
          );
        }
      } catch (err) {
        if (err.code === '23505') fail(409, 'Ese usuario ya existe.');
        throw err;
      }
      const fresh = await client.query('SELECT * FROM users WHERE id = $1', [prev.id]);
      return publicUser(fresh.rows[0]);
    });
    res.json({ ok: true, usuario });
  }));

  app.delete('/api/v1/usuarios/:id', session, wrap(async (req, res) => {
    const actor = actorOf(req);
    requireAdmin(actor);
    if (req.params.id === actor.id) fail(400, 'No puede eliminar su propio usuario.');
    await withState(async (state, client) => {
      const result = await client.query('DELETE FROM users WHERE id = $1', [req.params.id]);
      if (!result.rowCount) fail(404, 'No se encontró el usuario.');
      state.users = state.users.filter((u) => u.id !== req.params.id);
    });
    res.json({ ok: true });
  }));

  app.get('/api/v1/configuracion', session, wrap(async (req, res) => {
    const actor = actorOf(req);
    const state = await getAppPayload(req.user);
    res.json({ ok: true, configuracion: configPublica(actor, state) });
  }));

  app.patch('/api/v1/configuracion', session, wrap(async (req, res) => {
    const actor = actorOf(req);
    requireAdmin(actor);
    const body = req.body || {};
    const configuracion = await withState(async (state) => {
      if (typeof body.combustibleGlobal === 'boolean') state.combustibleGlobal = body.combustibleGlobal;
      if (typeof body.catalogoClientesActivo === 'boolean') state.catalogoClientesActivo = body.catalogoClientesActivo;
      if (typeof body.webhookUrl === 'string') state.webhookUrl = body.webhookUrl.trim();
      if (typeof body.correo_ventas === 'string') state.correo_ventas = body.correo_ventas.trim();
      if (typeof body.export_api_key === 'string') state.export_api_key = body.export_api_key.trim();
      return configPublica(actor, state);
    });
    res.json({ ok: true, configuracion });
  }));

  app.get('/api/v1/catalogos', session, wrap(async (req, res) => {
    const actor = actorOf(req);
    const state = await getAppPayload(req.user);
    const catalogos = {};
    for (const key of CATALOG_KEYS) {
      const list = state.catalogos?.[key] || [];
      catalogos[key] = actor.rol === 'admin' ? list : list.filter((x) => x.activo !== false);
    }
    res.json({ ok: true, catalogos, opciones: opcionesDe(state.session || actor, state.catalogos) });
  }));

  app.post('/api/v1/catalogos/:clave', session, wrap(async (req, res) => {
    const actor = actorOf(req);
    requireAdmin(actor);
    const clave = req.params.clave;
    if (!CATALOG_KEYS.includes(clave)) fail(400, 'Catálogo no válido.');
    const label = String(req.body?.label || '').trim();
    if (!label) fail(400, 'Indique el nombre de la opción.');
    const item = await withState(async (state) => {
      if (!Array.isArray(state.catalogos[clave])) state.catalogos[clave] = [];
      const created = { id: createId('cat'), label, activo: req.body?.activo !== false };
      state.catalogos[clave].push(created);
      return created;
    });
    res.status(201).json({ ok: true, item });
  }));

  app.patch('/api/v1/catalogos/:clave/:id', session, wrap(async (req, res) => {
    const actor = actorOf(req);
    requireAdmin(actor);
    if (!CATALOG_KEYS.includes(req.params.clave)) fail(400, 'Catálogo no válido.');
    const item = await withState(async (state) => {
      const list = state.catalogos[req.params.clave] || [];
      const found = list.find((x) => x.id === req.params.id);
      if (!found) fail(404, 'No se encontró la opción.');
      if (req.body?.label != null) {
        const label = String(req.body.label).trim();
        if (!label) fail(400, 'Indique el nombre de la opción.');
        found.label = label;
      }
      if (req.body?.activo != null) found.activo = Boolean(req.body.activo);
      return found;
    });
    res.json({ ok: true, item });
  }));

  app.delete('/api/v1/catalogos/:clave/:id', session, wrap(async (req, res) => {
    const actor = actorOf(req);
    requireAdmin(actor);
    const clave = req.params.clave;
    if (!CATALOG_KEYS.includes(clave)) fail(400, 'Catálogo no válido.');
    await withState(async (state, client) => {
      state.catalogos[clave] = (state.catalogos[clave] || []).filter((x) => x.id !== req.params.id);
      const { rows } = await client.query('SELECT id, tipos_salida, tipos_visita, tipos_transporte, tipos_pago FROM users');
      for (const row of rows) {
        const current = Array.isArray(row[clave]) ? row[clave] : [];
        if (!current.includes(req.params.id)) continue;
        const next = current.filter((id) => id !== req.params.id);
        await client.query(`UPDATE users SET ${clave} = $1::jsonb, updated_at = NOW() WHERE id = $2`, [
          JSON.stringify(next),
          row.id,
        ]);
      }
    });
    res.json({ ok: true });
  }));

  app.get('/api/v1/clientes', session, wrap(async (req, res) => {
    const actor = actorOf(req);
    const page = pageOf(req.query);
    const packed = await readState(async (state) => {
      let list = state.clients.filter((c) => canSeeClient(actor, c, state.users));
      if (req.query.pais) list = list.filter((c) => paisDe(c.pais) === paisDe(req.query.pais));
      if (req.query.tipo) list = list.filter((c) => c.tipo === req.query.tipo);
      if (req.query.vendedorId) list = list.filter((c) => c.vendedorId === req.query.vendedorId);
      const q = qtext(req.query.q);
      if (q) {
        list = list.filter((c) =>
          [c.nombre, c.codigo, c.contacto, c.nit].some((v) => qtext(v).includes(q))
        );
      }
      return slicePage(list, page);
    });
    res.json({ ok: true, ...packed });
  }));

  app.post('/api/v1/clientes/importar', session, wrap(async (req, res) => {
    const actor = actorOf(req);
    requireAdmin(actor);
    const mode = req.body?.mode === 'replace' ? 'replace' : 'merge';
    let rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
    let omitted = 0;
    if (req.body?.archivoBase64) {
      const parsed = await parseWorkbookBase64(req.body.archivoBase64);
      rows = parsed.rows;
      omitted = parsed.omitted;
    } else if (!rows.length) {
      const parsed = parseClientRows(req.body?.filas || []);
      rows = parsed.rows;
      omitted = parsed.omitted;
    }
    if (!rows.length) fail(400, 'No hay filas para importar.');
    const result = await withState(async (state, client) => {
      const applied = applyImport(state, rows, mode);
      for (const user of applied.created) {
        await insertUser(client, user, STUB_PASSWORD);
      }
      return applied;
    });
    res.json({
      ok: true,
      mode,
      added: result.added,
      updated: result.updated,
      skipped: result.skipped + omitted,
      usersCreated: result.usersCreated,
      claveTemporal: result.usersCreated ? STUB_PASSWORD : undefined,
    });
  }));

  app.get('/api/v1/clientes/:id', session, wrap(async (req, res) => {
    const actor = actorOf(req);
    const found = await readState(async (state) => {
      const cliente = state.clients.find((c) => c.id === req.params.id);
      if (!cliente || !canSeeClient(actor, cliente, state.users)) return null;
      return { cliente, contactos: listClientContacts(cliente) };
    });
    if (!found) fail(404, 'No se encontró el cliente.');
    res.json({ ok: true, ...found });
  }));

  app.post('/api/v1/clientes', session, wrap(async (req, res) => {
    const actor = actorOf(req);
    const body = req.body || {};
    const tipo = body.tipo === 'prospecto' ? 'prospecto' : 'cliente';
    if (tipo === 'cliente' && actor.rol !== 'admin') {
      fail(403, 'El alta de cliente es solo de administración hasta que exista SAN.');
    }
    if (tipo === 'prospecto' && actor.rol === 'sac') fail(403, 'SAC no crea prospectos.');
    if (tipo === 'prospecto' && !isCampo(actor) && actor.rol !== 'admin') fail(403, 'No puede crear prospectos.');
    const nombre = String(body.nombre || '').trim();
    if (!nombre) fail(400, 'Indique el nombre.');
    const cliente = await withState(async (state) => {
      const vendedorId = actor.rol === 'admin' ? String(body.vendedorId || '').trim() : actor.id;
      const seller = state.users.find((u) => u.id === vendedorId);
      const nitRaw = String(body.nit || '').trim();
      const nitKey = normalizeNit(nitRaw);
      if (tipo === 'prospecto' && nitKey) {
        const pais = paisDe(body.pais || seller?.pais || actor.pais);
        const matches = state.clients.filter((c) => c.activo !== false && normalizeNit(c.nit || c.nitKey) === nitKey && (!pais || !c.pais || paisDe(c.pais) === pais));
        const mine = matches.find((c) => c.vendedorId === vendedorId);
        if (mine) return mine;
        if (matches.length) fail(409, 'Ese NIT ya pertenece a otra cartera de este país.');
      }
      const next = normalizeClient({
        ...body,
        nombre,
        tipo,
        pais: body.pais || seller?.pais || actor.pais,
        vendedorId,
        vendedorNombre: seller?.nombre || (actor.rol === 'admin' ? String(body.vendedorNombre || '').trim() : actor.nombre),
        origen: tipo === 'prospecto' ? 'prospecto' : 'manual',
        nit: nitRaw,
      });
      state.clients.push(next);
      return next;
    });
    res.status(201).json({ ok: true, cliente });
  }));

  app.patch('/api/v1/clientes/:id', session, wrap(async (req, res) => {
    const actor = actorOf(req);
    const cliente = await withState(async (state) => {
      const idx = state.clients.findIndex((c) => c.id === req.params.id);
      if (idx < 0 || !canSeeClient(actor, state.clients[idx], state.users)) fail(404, 'No se encontró el cliente.');
      const prev = state.clients[idx];
      if (actor.rol === 'admin') {
        const next = normalizeClient({ ...prev, ...req.body, id: prev.id, createdAt: prev.createdAt });
        state.clients[idx] = next;
        return next;
      }
      if (!canEditContacts(actor, prev)) fail(403, 'No puede editar este cliente.');
      const fields = ['contacto', 'telefono', 'telefono_fijo', 'correo_contacto', 'contacto_rol', 'ubicacion', 'notas'];
      if (prev.tipo === 'prospecto') fields.push('nombre', 'nit');
      for (const key of fields) {
        if (req.body?.[key] != null) prev[key] = String(req.body[key]).trim();
      }
      if (req.body?.nit != null) prev.nitKey = normalizeNit(prev.nit);
      return prev;
    });
    res.json({ ok: true, cliente });
  }));

  app.delete('/api/v1/clientes/:id', session, wrap(async (req, res) => {
    const actor = actorOf(req);
    requireAdmin(actor);
    await withState(async (state) => {
      const before = state.clients.length;
      state.clients = state.clients.filter((c) => c.id !== req.params.id);
      if (state.clients.length === before) fail(404, 'No se encontró el cliente.');
    });
    res.json({ ok: true });
  }));

  app.get('/api/v1/clientes/:id/contactos', session, wrap(async (req, res) => {
    const actor = actorOf(req);
    const contactos = await readState(async (state) => {
      const cliente = state.clients.find((c) => c.id === req.params.id);
      if (!cliente || !canSeeClient(actor, cliente, state.users)) fail(404, 'No se encontró el cliente.');
      return listClientContacts(cliente);
    });
    res.json({ ok: true, contactos });
  }));

  app.post('/api/v1/clientes/:id/contactos', session, wrap(async (req, res) => {
    const actor = actorOf(req);
    const contacto = await withState(async (state) => {
      const cliente = state.clients.find((c) => c.id === req.params.id);
      if (!cliente || !canSeeClient(actor, cliente, state.users)) fail(404, 'No se encontró el cliente.');
      if (!canEditContacts(actor, cliente)) fail(403, 'No puede editar los contactos de este cliente.');
      const entry = normalizeContactEntry(req.body || {});
      if (!entry) fail(400, 'Indique el nombre del contacto.');
      if (!Array.isArray(cliente.contactos)) cliente.contactos = [];
      const exists = listClientContacts(cliente).some((x) => x.nombre.toLowerCase() === entry.nombre.toLowerCase());
      if (!exists) cliente.contactos.push(entry);
      cliente.contacto = entry.nombre;
      cliente.telefono = entry.telefono || cliente.telefono;
      cliente.telefono_fijo = entry.telefono_fijo || cliente.telefono_fijo;
      cliente.correo_contacto = entry.correo || cliente.correo_contacto;
      cliente.contacto_rol = entry.cargo || cliente.contacto_rol;
      pushChange(state, cliente, actor, 'contacto_nuevo', 'Contacto nuevo', '', entry.nombre);
      return entry;
    });
    res.status(201).json({ ok: true, contacto });
  }));

  app.patch('/api/v1/clientes/:id/contactos/:contactoId', session, wrap(async (req, res) => {
    const actor = actorOf(req);
    const contacto = await withState(async (state) => {
      const cliente = state.clients.find((c) => c.id === req.params.id);
      if (!cliente || !canSeeClient(actor, cliente, state.users)) fail(404, 'No se encontró el cliente.');
      if (!canEditContacts(actor, cliente)) fail(403, 'No puede editar los contactos de este cliente.');
      if (!Array.isArray(cliente.contactos)) cliente.contactos = [];
      const idx = cliente.contactos.findIndex((x) => x.id === req.params.contactoId);
      if (idx < 0) fail(404, 'No se encontró el contacto.');
      const prev = cliente.contactos[idx];
      const next = normalizeContactEntry({ ...prev, ...req.body, id: prev.id });
      if (!next) fail(400, 'Indique el nombre del contacto.');
      cliente.contactos[idx] = next;
      if (String(cliente.contacto || '').toLowerCase() === String(prev.nombre || '').toLowerCase()) {
        cliente.contacto = next.nombre;
        cliente.telefono = next.telefono || cliente.telefono;
        cliente.telefono_fijo = next.telefono_fijo || cliente.telefono_fijo;
        cliente.correo_contacto = next.correo || cliente.correo_contacto;
        cliente.contacto_rol = next.cargo || cliente.contacto_rol;
      }
      pushChange(state, cliente, actor, 'contacto_editado', 'Contacto editado', prev.nombre, next.nombre);
      return next;
    });
    res.json({ ok: true, contacto });
  }));

  app.delete('/api/v1/clientes/:id/contactos/:contactoId', session, wrap(async (req, res) => {
    const actor = actorOf(req);
    await withState(async (state) => {
      const cliente = state.clients.find((c) => c.id === req.params.id);
      if (!cliente || !canSeeClient(actor, cliente, state.users)) fail(404, 'No se encontró el cliente.');
      if (!canEditContacts(actor, cliente)) fail(403, 'No puede editar los contactos de este cliente.');
      const before = (cliente.contactos || []).length;
      cliente.contactos = (cliente.contactos || []).filter((x) => x.id !== req.params.contactoId);
      if ((cliente.contactos || []).length === before) fail(404, 'No se encontró el contacto.');
    });
    res.json({ ok: true });
  }));

  app.patch('/api/v1/clientes/:id/contacto-principal', session, wrap(async (req, res) => {
    const actor = actorOf(req);
    const labels = [
      ['contacto', 'Contacto'],
      ['telefono', 'Teléfono'],
      ['telefono_fijo', 'Teléfono fijo'],
      ['correo_contacto', 'Correo contacto'],
    ];
    const result = await withState(async (state) => {
      const cliente = state.clients.find((c) => c.id === req.params.id);
      if (!cliente || !canSeeClient(actor, cliente, state.users)) fail(404, 'No se encontró el cliente.');
      if (!canEditContacts(actor, cliente)) fail(403, 'No puede editar los contactos de este cliente.');
      let cambios = 0;
      for (const [key, label] of labels) {
        if (!(key in (req.body || {}))) continue;
        const before = String(cliente[key] || '').trim();
        const after = String(req.body[key] || '').trim();
        if (before === after) continue;
        pushChange(state, cliente, actor, key, label, before, after);
        cliente[key] = after;
        cambios += 1;
      }
      return { cliente, cambios };
    });
    res.json({ ok: true, ...result });
  }));

  app.get('/api/v1/salidas', session, wrap(async (req, res) => {
    const actor = actorOf(req);
    const page = pageOf(req.query);
    const packed = await readState(async (state) => slicePage(filtrarSalidas(actor, state, req.query).map(sinFoto), page));
    res.json({ ok: true, ...packed });
  }));

  app.get('/api/v1/salidas/:id', session, wrap(async (req, res) => {
    const actor = actorOf(req);
    const salida = await readState(async (state) => {
      const found = (state.salidas || []).find((s) => s.id === req.params.id);
      if (!found || !canSeeSalida(actor, found, state.users)) return null;
      return sinFoto(found);
    });
    if (!salida) fail(404, 'No se encontró la salida.');
    res.json({ ok: true, salida });
  }));

  app.post('/api/v1/salidas', session, wrap(async (req, res) => {
    const actor = actorOf(req);
    if (!isCampo(actor)) fail(403, 'Solo un ejecutivo registra la salida.');
    const avisar = req.body?.avisarMake !== false;
    const packed = await withState(async (state) => {
      const salida = salidaNueva(actor, req.body || {});
      if (salida.citaId) {
        const cita = state.citas.find((c) => c.id === salida.citaId);
        if (!cita || cita.vendedorId !== actor.id) fail(403, 'Esa cita no está asignada a usted.');
        if (cita.estado !== 'programada') fail(400, 'La cita ya no está programada.');
        if (cita.fecha !== salida.fecha_registro_salida) fail(400, 'Solo se puede empezar la cita el día programado.');
        cita.estado = 'registrada';
        cita.salidaId = salida.id;
      }
      state.salidas.unshift(salida);
      const makeBody = envelope(actor, state, { formulario: 'registro_salidas', ...salida });
      return { salida: sinFoto(salida), makeBody, webhookUrl: state.webhookUrl };
    });
    const make = avisar ? await notifyMake(packed.webhookUrl, packed.makeBody) : { ok: false, omitido: true };
    res.status(201).json({ ok: true, salida: packed.salida, make });
  }));

  app.patch('/api/v1/salidas/:id', session, wrap(async (req, res) => {
    const actor = actorOf(req);
    const salida = await withState(async (state) => {
      const prev = state.salidas.find((s) => s.id === req.params.id);
      if (!prev) fail(404, 'No se encontró la salida.');
      if (prev.estado !== 'pendiente') fail(400, 'Solo se corrige una salida pendiente.');
      if (!canTouchSalida(actor, prev, state.users)) fail(403, 'No puede corregir esta salida.');
      const body = req.body || {};
      const cliente = String(body.cliente_registro_salida ?? prev.cliente_registro_salida).trim();
      if (!cliente) fail(400, 'Indique el cliente.');
      Object.assign(prev, {
        cliente_registro_salida: cliente,
        contacto_registro_salida: String(body.contacto_registro_salida ?? prev.contacto_registro_salida).trim(),
        telefono_registro_salida: String(body.telefono_registro_salida ?? prev.telefono_registro_salida).trim(),
        objetivo_registro_salida: String(body.objetivo_registro_salida ?? prev.objetivo_registro_salida).trim(),
        tipo_registro_salida: String(body.tipo_registro_salida ?? prev.tipo_registro_salida).trim(),
        hora_registro_salida: String(body.hora_registro_salida ?? prev.hora_registro_salida).trim(),
        corregidaAt: new Date().toISOString(),
        corregidaPorId: actor.id,
      });
      return sinFoto(prev);
    });
    res.json({ ok: true, salida });
  }));

  app.post('/api/v1/salidas/:id/anular', session, wrap(async (req, res) => {
    const actor = actorOf(req);
    const salida = await withState(async (state) => {
      const prev = state.salidas.find((s) => s.id === req.params.id);
      if (!prev) fail(404, 'No se encontró la salida.');
      if (prev.estado !== 'pendiente') fail(400, 'Solo se anula una salida pendiente.');
      if (!canTouchSalida(actor, prev, state.users)) fail(403, 'No puede anular esta salida.');
      Object.assign(prev, {
        estado: 'anulada',
        anuladaAt: new Date().toISOString(),
        anuladaPorId: actor.id,
        anuladaPorNombre: actor.nombre || '',
        motivo_anulacion: String(req.body?.motivo || '').trim().slice(0, 300),
      });
      return sinFoto(prev);
    });
    res.json({ ok: true, salida });
  }));

  app.post('/api/v1/salidas/:id/visita', session, wrap(async (req, res) => {
    const actor = actorOf(req);
    const body = req.body || {};
    const parsed = parseImageDataUrl(body.foto || body.image);
    if (!parsed) fail(400, 'Debe adjuntar una fotografía para cerrar la visita.');
    const avisar = body.avisarMake !== false;
    const packed = await withState(async (state, client) => {
      const prev = state.salidas.find((s) => s.id === req.params.id);
      if (!prev) fail(404, 'No se encontró la salida.');
      if (prev.vendedorId !== actor.id) fail(403, 'Solo el ejecutivo de la salida puede cerrar la visita.');
      if (prev.estado !== 'pendiente') fail(400, 'La salida ya no está pendiente.');
      const fuel = combustibleActivo(actor, state);
      const transporte = fuel ? actor.transporte_default || '' : '';
      const pago = fuel ? actor.pago_combustible_default || '' : '';
      if (fuel && (!transporte || !pago)) {
        fail(400, 'Su perfil no tiene transporte o pago asignados. Contacte al administrador.');
      }
      const lat = body.latitud_reporte_visitas;
      const lon = body.longitud_reporte_visitas;
      if (![lat, lon].every((n) => Number.isFinite(Number(n)))) fail(400, 'Indique la ubicación de la visita.');
      const hoy = fieldNow().fecha;
      const fechaSalida = dayKey(prev.fecha_registro_salida);
      const dias = fechaSalida && fechaSalida < hoy ? Math.round((Date.parse(`${hoy}T00:00:00Z`) - Date.parse(`${fechaSalida}T00:00:00Z`)) / 86400000) : 0;
      const fuente = String(body.gps_fuente_visita || '');
      const confiable =
        puntoEsGps(prev.gps_fuente_salida, prev.gps_accuracy_salida) &&
        puntoEsGps(fuente, body.gps_accuracy_visita);
      const bruto = distanceKm(prev.latitud_registro_salidas, prev.longitud_registro_salidas, lat, lon);
      const evidenciaId = `evi-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      await client.query(
        'INSERT INTO evidencias (id, salida_id, vendedor_id, mime, data) VALUES ($1,$2,$3,$4,$5)',
        [evidenciaId, prev.id, actor.id, parsed.mime, parsed.buf]
      );
      Object.assign(prev, {
        estado: 'visitada',
        visitedAt: new Date().toISOString(),
        reporte_tardio: dias > 0,
        fecha_reporte_real: hoy,
        dias_retraso: dias,
        hora_reporte_visitas: String(body.hora_reporte_visitas || assertQuietWindow().minHora),
        latitud_reporte_visitas: String(lat),
        longitud_reporte_visitas: String(lon),
        gps_accuracy_visita: body.gps_accuracy_visita ?? null,
        gps_fuente_visita: fuente,
        distancia_km: confiable && Number.isFinite(bruto) ? bruto : null,
        km_no_gps: !confiable,
        tipo_visita: String(body.tipo_visita || '').trim(),
        informe_visitas: String(body.informe_visitas || '').trim(),
        tareas_pendientes_reporte_visitas: String(body.tareas_pendientes_reporte_visitas || '').trim(),
        tipo_transporte: transporte,
        tipo_pago_combustible: pago,
        tiene_evidencia: true,
        evidenciaId,
      });
      const makeBody = envelope(actor, state, {
        formulario: 'reportes_visitas',
        fecha_registro_salida: prev.fecha_registro_salida,
        hora_registro_salida: prev.hora_registro_salida,
        cliente_registro_salida: prev.cliente_registro_salida,
        contacto_registro_salida: prev.contacto_registro_salida,
        telefono_registro_salida: prev.telefono_registro_salida || '',
        tipo_registro_salida: prev.tipo_registro_salida,
        punto_referencia: prev.punto_referencia,
        objetivo_registro_salida: prev.objetivo_registro_salida,
        latitud_registro_salidas: prev.latitud_registro_salidas,
        longitud_registro_salidas: prev.longitud_registro_salidas,
        gps_accuracy_salida: prev.gps_accuracy_salida,
        fecha_reporte_visitas: hoy,
        reporte_tardio: dias > 0,
        dias_retraso: dias,
        hora_reporte_visitas: prev.hora_reporte_visitas,
        cliente_reporte_visitas: prev.cliente_registro_salida,
        contacto_reporte_visitas: prev.contacto_registro_salida,
        telefono_reporte_visitas: prev.telefono_registro_salida || '',
        tipo_visita: prev.tipo_visita,
        punto_referencia_visitas: prev.punto_referencia,
        objetivo_visita: prev.objetivo_registro_salida,
        informe_visitas: prev.informe_visitas,
        tareas_pendientes_reporte_visitas: prev.tareas_pendientes_reporte_visitas,
        tipo_transporte: transporte,
        tipo_pago_combustible: pago,
        latitud_reporte_visitas: prev.latitud_reporte_visitas,
        longitud_reporte_visitas: prev.longitud_reporte_visitas,
        gps_accuracy_visita: prev.gps_accuracy_visita,
        distancia_km: prev.distancia_km,
        galeria_fotos_reporte_visitas: body.foto || body.image,
        tiene_evidencia: true,
      });
      return { salida: sinFoto(prev), makeBody, webhookUrl: state.webhookUrl };
    });
    const make = avisar ? await notifyMake(packed.webhookUrl, packed.makeBody) : { ok: false, omitido: true };
    res.json({ ok: true, salida: packed.salida, make });
  }));

  app.post('/api/v1/salidas/:id/evidencia', session, wrap(async (req, res) => {
    const actor = actorOf(req);
    const parsed = parseImageDataUrl(req.body?.image || req.body?.foto);
    if (!parsed) fail(400, 'La fotografía no es válida.');
    const saved = await withState(async (state, client) => {
      const salida = state.salidas.find((s) => s.id === req.params.id);
      if (!salida || !canSeeSalida(actor, salida, state.users)) fail(403, 'No puede guardar la foto de esta salida.');
      const id = `evi-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      await client.query(
        'INSERT INTO evidencias (id, salida_id, vendedor_id, mime, data) VALUES ($1,$2,$3,$4,$5)',
        [id, salida.id, salida.vendedorId, parsed.mime, parsed.buf]
      );
      salida.evidenciaId = id;
      salida.tiene_evidencia = true;
      return { id, salidaId: salida.id };
    });
    res.status(201).json(saved);
  }));

  app.get('/api/v1/evidencias/:id', session, wrap(async (req, res) => {
    const actor = actorOf(req);
    const { rows } = await pool.query('SELECT * FROM evidencias WHERE id = $1', [req.params.id]);
    const row = rows[0];
    if (!row) fail(404, 'No se encontró la fotografía.');
    const allowed = await readState(async (state) => {
      const salida = state.salidas.find((s) => s.id === row.salida_id);
      return Boolean(salida && canSeeSalida(actor, salida, state.users));
    });
    if (!allowed) fail(403, 'No puede ver esta fotografía.');
    res.setHeader('Content-Type', row.mime || 'image/jpeg');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.send(row.data);
  }));

  app.get('/api/v1/citas', session, wrap(async (req, res) => {
    const actor = actorOf(req);
    const page = pageOf(req.query);
    const packed = await readState(async (state) => {
      let list = (state.citas || []).filter((c) => canSeeCita(actor, c, state.users));
      if (req.query.estado) list = list.filter((c) => c.estado === req.query.estado);
      if (req.query.ejecutivo) list = list.filter((c) => c.vendedorId === req.query.ejecutivo);
      list = list.filter((c) => inRange(c.fecha, req.query.desde, req.query.hasta));
      return slicePage(list, page);
    });
    res.json({ ok: true, ...packed });
  }));

  app.get('/api/v1/citas/:id', session, wrap(async (req, res) => {
    const actor = actorOf(req);
    const cita = await readState(async (state) => {
      const found = state.citas.find((c) => c.id === req.params.id);
      if (!found || !canSeeCita(actor, found, state.users)) return null;
      return found;
    });
    if (!cita) fail(404, 'No se encontró la cita.');
    res.json({ ok: true, cita });
  }));

  app.post('/api/v1/citas', session, wrap(async (req, res) => {
    const actor = actorOf(req);
    if (!isCampo(actor) && actor.rol !== 'admin') fail(403, 'No puede programar citas.');
    const body = req.body || {};
    const avisar = body.avisarMake !== false;
    const clienteNombre = String(body.clienteNombre || body.cliente_nombre || '').trim();
    const fecha = String(body.fecha || '').trim();
    if (!clienteNombre) fail(400, 'Indique el cliente.');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) fail(400, 'Indique la fecha de la cita.');
    const tipoDestino = body.tipoDestino === 'prospecto' ? 'prospecto' : 'cliente';
    if (actor.rol === 'sac' && tipoDestino === 'prospecto') fail(403, 'SAC no programa prospección.');
    const packed = await withState(async (state) => {
      let vendedorId = actor.id;
      if ((actor.rol === 'jefe' || actor.rol === 'admin') && body.vendedorId) vendedorId = String(body.vendedorId);
      const seller = state.users.find((u) => u.id === vendedorId);
      if (!seller) fail(400, 'Indique el ejecutivo de la cita.');
      if (actor.rol === 'jefe' && vendedorId !== actor.id && !teamIdsOf(actor, state.users).has(vendedorId)) {
        fail(403, 'Esa persona no está en su equipo.');
      }
      if (actor.rol !== 'admin' && actor.rol !== 'jefe' && vendedorId !== actor.id) {
        fail(403, 'Solo puede programar sus propias citas.');
      }
      const cita = {
        id: createId('cit'),
        vendedorId,
        vendedorNombre: seller.nombre || '',
        creadoPorId: actor.id,
        creadoPorNombre: actor.nombre || '',
        clienteId: String(body.clienteId || '').trim(),
        clienteNombre,
        contacto: String(body.contacto || '').trim(),
        telefono: String(body.telefono || '').trim(),
        fecha,
        hora: String(body.hora || '').trim(),
        objetivo: String(body.objetivo || '').trim(),
        tipoDestino,
        estado: 'programada',
        salidaId: null,
        createdAt: new Date().toISOString(),
      };
      state.citas.unshift(cita);
      if (vendedorId !== actor.id) {
        state.notifications.unshift({
          id: createId('ntf'),
          userId: vendedorId,
          tipo: 'cita_programada',
          titulo: 'Cita programada',
          mensaje: `${actor.nombre} le programó una visita a “${clienteNombre}” el ${fecha}${cita.hora ? ` a las ${cita.hora}` : ''}.`,
          leida: false,
          createdAt: new Date().toISOString(),
          citaId: cita.id,
        });
      }
      const makeBody = envelope(seller, state, {
        formulario: 'programar_cita',
        cita_id: cita.id,
        cita_fecha: cita.fecha,
        cita_hora: cita.hora,
        cita_cliente: cita.clienteNombre,
        cita_contacto: cita.contacto,
        cita_telefono: cita.telefono,
        cita_objetivo: cita.objetivo,
        cita_tipo_destino: cita.tipoDestino,
        cita_vendedor_id: seller.id,
        cita_vendedor_nombre: seller.nombre || '',
        cita_vendedor_correo: seller.correo || '',
        correo_vendedor: seller.correo || actor.correo || '',
        nombre_vendedor: seller.nombre || actor.nombre || '',
      });
      return { cita, makeBody, webhookUrl: state.webhookUrl };
    });
    const make = avisar ? await notifyMake(packed.webhookUrl, packed.makeBody) : { ok: false, omitido: true };
    res.status(201).json({ ok: true, cita: packed.cita, make });
  }));

  function editarCita(actor, state, id, patch) {
    const cita = state.citas.find((c) => c.id === id);
    if (!cita || !canEditCita(actor, cita, state.users)) fail(404, 'No se encontró la cita.');
    if (cita.estado !== 'programada') fail(400, 'Solo se edita una cita programada.');
    const allowed = ['fecha', 'hora', 'contacto', 'telefono', 'objetivo', 'clienteNombre', 'clienteId'];
    for (const key of allowed) {
      if (patch[key] !== undefined) cita[key] = typeof patch[key] === 'string' ? patch[key].trim() : patch[key];
    }
    return cita;
  }

  app.patch('/api/v1/citas/:id', session, wrap(async (req, res) => {
    const actor = actorOf(req);
    const cita = await withState(async (state) => editarCita(actor, state, req.params.id, req.body || {}));
    res.json({ ok: true, cita });
  }));

  app.post('/api/v1/citas/:id/reprogramar', session, wrap(async (req, res) => {
    const actor = actorOf(req);
    const cita = await withState(async (state) =>
      editarCita(actor, state, req.params.id, { fecha: req.body?.fecha, hora: req.body?.hora })
    );
    res.json({ ok: true, cita });
  }));

  app.post('/api/v1/citas/:id/cancelar', session, wrap(async (req, res) => {
    const actor = actorOf(req);
    const cita = await withState(async (state) => {
      const found = state.citas.find((c) => c.id === req.params.id);
      if (!found || !canEditCita(actor, found, state.users)) fail(404, 'No se encontró la cita.');
      if (found.estado !== 'programada') fail(400, 'Solo se cancela una cita programada.');
      found.estado = 'cancelada';
      found.motivo_cancelacion = String(req.body?.motivo || '').trim().slice(0, 300);
      found.canceladaAt = new Date().toISOString();
      return found;
    });
    res.json({ ok: true, cita });
  }));

  app.post('/api/v1/citas/:id/empezar', session, wrap(async (req, res) => {
    const actor = actorOf(req);
    if (!isCampo(actor)) fail(403, 'Solo el ejecutivo asignado puede empezar la cita.');
    const avisar = req.body?.avisarMake !== false;
    const packed = await withState(async (state) => {
      const cita = state.citas.find((c) => c.id === req.params.id);
      if (!cita || !canSeeCita(actor, cita, state.users)) fail(404, 'No se encontró la cita.');
      if (cita.vendedorId !== actor.id) fail(403, 'Solo el ejecutivo asignado puede empezar la cita.');
      if (cita.estado !== 'programada') fail(400, 'La cita ya no está programada.');
      const body = { ...(req.body || {}), citaId: cita.id, cliente_registro_salida: req.body?.cliente_registro_salida || cita.clienteNombre, contacto_registro_salida: req.body?.contacto_registro_salida || cita.contacto, telefono_registro_salida: req.body?.telefono_registro_salida || cita.telefono, objetivo_registro_salida: req.body?.objetivo_registro_salida || cita.objetivo };
      const salida = salidaNueva(actor, body);
      if (cita.fecha !== salida.fecha_registro_salida) fail(400, 'Solo se puede empezar la cita el día programado.');
      cita.estado = 'registrada';
      cita.salidaId = salida.id;
      salida.citaId = cita.id;
      state.salidas.unshift(salida);
      const makeBody = envelope(actor, state, { formulario: 'registro_salidas', ...salida });
      return { salida: sinFoto(salida), cita, makeBody, webhookUrl: state.webhookUrl };
    });
    const make = avisar ? await notifyMake(packed.webhookUrl, packed.makeBody) : { ok: false, omitido: true };
    res.status(201).json({ ok: true, salida: packed.salida, cita: packed.cita, make });
  }));

  app.get('/api/v1/reintegros/preview', session, wrap(async (req, res) => {
    const actor = actorOf(req);
    const preview = await readState(async (state) => {
      let user = actor;
      if (req.query.ejecutivo && req.query.ejecutivo !== actor.id) {
        if (actor.rol !== 'admin' && !(actor.rol === 'jefe' && teamIdsOf(actor, state.users).has(req.query.ejecutivo))) {
          fail(403, 'No puede consultar el reintegro de esa persona.');
        }
        user = state.users.find((u) => u.id === req.query.ejecutivo);
        if (!user) fail(404, 'No se encontró el ejecutivo.');
      }
      if (!combustibleActivo(user, state)) fail(403, 'Reintegro de combustible desactivado.');
      const visitas = visitasReintegro(state, user.id, req.query.desde, req.query.hasta);
      const km = Math.round(visitas.reduce((sum, v) => sum + (v.km || 0), 0) * 100) / 100;
      return { visitas, km, desde: req.query.desde || '', hasta: req.query.hasta || '' };
    });
    res.json({ ok: true, ...preview });
  }));

  app.get('/api/v1/reintegros', session, wrap(async (req, res) => {
    const actor = actorOf(req);
    const items = await readState(async (state) => {
      if (actor.rol === 'admin') return state.reintegros || [];
      const ids = new Set(campoDe(actor, state.users).map((u) => u.id));
      ids.add(actor.id);
      return (state.reintegros || []).filter((r) => ids.has(r.vendedorId));
    });
    res.json({ ok: true, items });
  }));

  app.post('/api/v1/reintegros', session, wrap(async (req, res) => {
    const actor = actorOf(req);
    const avisar = req.body?.avisarMake !== false;
    const packed = await withState(async (state) => {
      if (!combustibleActivo(actor, state)) fail(403, 'Reintegro de combustible desactivado.');
      const desde = String(req.body?.desde || '').trim();
      const hasta = String(req.body?.hasta || '').trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(desde) || !/^\d{4}-\d{2}-\d{2}$/.test(hasta)) {
        fail(400, 'Indique desde y hasta con formato YYYY-MM-DD.');
      }
      const visitas = visitasReintegro(state, actor.id, desde, hasta);
      const km = Math.round(visitas.reduce((sum, v) => sum + (v.km || 0), 0) * 100) / 100;
      const reintegro = {
        id: createId('rei'),
        vendedorId: actor.id,
        vendedorNombre: actor.nombre || '',
        pais: actor.pais || '',
        desde,
        hasta,
        observaciones: String(req.body?.observaciones || '').trim(),
        km,
        visitas,
        estado: 'registrado',
        createdAt: new Date().toISOString(),
      };
      state.reintegros.unshift(reintegro);
      const makeBody = envelope(actor, state, {
        formulario: 'solicitud_reintegro',
        fecha_inicio_periodo: desde,
        fecha_fin_periodo: hasta,
        observaciones_reintegro: reintegro.observaciones,
        km_reintegro: km,
        visitas_reintegro: visitas,
        reintegro_id: reintegro.id,
        combustible_activo: true,
      });
      return { reintegro, makeBody, webhookUrl: state.webhookUrl };
    });
    const make = avisar ? await notifyMake(packed.webhookUrl, packed.makeBody) : { ok: false, omitido: true };
    res.status(201).json({ ok: true, reintegro: packed.reintegro, make });
  }));

  app.get('/api/v1/notificaciones', session, wrap(async (req, res) => {
    const actor = actorOf(req);
    const items = await readState(async (state) =>
      (state.notifications || []).filter((n) => n.userId === actor.id)
    );
    res.json({ ok: true, items });
  }));

  app.post('/api/v1/notificaciones/leidas', session, wrap(async (req, res) => {
    const actor = actorOf(req);
    await withState(async (state) => {
      state.notifications = (state.notifications || []).map((n) =>
        n.userId === actor.id ? { ...n, leida: true } : n
      );
    });
    res.json({ ok: true });
  }));

  app.get('/api/v1/solicitudes', session, wrap(async (req, res) => {
    const actor = actorOf(req);
    if (actor.rol !== 'admin' && actor.rol !== 'jefe') {
      fail(403, 'Las solicitudes de alta estarán disponibles cuando exista SAN.');
    }
    const items = await readState(async (state) => {
      const team = teamIdsOf(actor, state.users);
      return (state.clientRequests || []).filter(
        (r) => actor.rol === 'admin' || r.vendedorId === actor.id || team.has(r.vendedorId)
      );
    });
    res.json({ ok: true, items });
  }));

  app.post('/api/v1/solicitudes/:id/resolver', session, wrap(async (req, res) => {
    const actor = actorOf(req);
    const decision = req.body?.decision === 'aprobado' ? 'aprobado' : req.body?.decision === 'rechazado' ? 'rechazado' : '';
    if (!decision) fail(400, 'Indique decision: aprobado o rechazado.');
    const avisar = req.body?.avisarMake !== false;
    const packed = await withState(async (state) => {
      const solicitud = state.clientRequests.find((r) => r.id === req.params.id);
      if (!solicitud) fail(404, 'No se encontró la solicitud.');
      const team = teamIdsOf(actor, state.users);
      const puede = actor.rol === 'admin' || (actor.rol === 'jefe' && (team.has(solicitud.vendedorId) || solicitud.vendedorId === actor.id));
      if (!puede) fail(403, 'No puede resolver esta solicitud.');
      if (solicitud.estado !== 'pendiente') fail(400, 'La solicitud ya fue resuelta.');
      solicitud.estado = decision;
      solicitud.resolvedAt = new Date().toISOString();
      solicitud.adminNote = String(req.body?.motivo || '').trim();
      state.notifications.unshift({
        id: createId('ntf'),
        userId: solicitud.vendedorId,
        tipo: decision === 'aprobado' ? 'cliente_aprobado' : 'cliente_rechazado',
        titulo: decision === 'aprobado' ? 'Solicitud de cliente aprobada' : 'Solicitud de cliente rechazada',
        mensaje:
          decision === 'aprobado'
            ? `Su solicitud para registrar “${solicitud.nombre}” fue aprobada. Administración debe darla de alta en la cartera.`
            : `Su solicitud para registrar “${solicitud.nombre}” fue rechazada.${solicitud.adminNote ? ` Motivo: ${solicitud.adminNote}` : ''}`,
        leida: false,
        createdAt: new Date().toISOString(),
        requestId: solicitud.id,
      });
      const makeBody = envelope(actor, state, {
        formulario: 'solicitud_cliente',
        request_id: solicitud.id,
        nombre_cliente: solicitud.nombre,
        contacto_cliente: solicitud.contacto,
        telefono_cliente: solicitud.telefono || '',
        correo_vendedor: solicitud.vendedorCorreo || '',
        accion: decision,
        motivo: solicitud.adminNote || '',
        vendedor: solicitud.vendedorNombre || '',
      });
      return { solicitud, makeBody, webhookUrl: state.webhookUrl };
    });
    const make = avisar ? await notifyMake(packed.webhookUrl, packed.makeBody) : { ok: false, omitido: true };
    res.json({
      ok: true,
      solicitud: packed.solicitud,
      make,
      alta: 'La cartera solo la crea administración, con POST /api/v1/clientes, hasta que exista SAN.',
    });
  }));

  app.get('/api/v1/historial-contactos', session, wrap(async (req, res) => {
    const actor = actorOf(req);
    const page = pageOf(req.query);
    const packed = await readState(async (state) => {
      const ids = new Set(campoDe(actor, state.users).map((u) => u.id));
      if (actor.rol !== 'admin') ids.add(actor.id);
      let list = (state.contactChanges || []).filter((x) => actor.rol === 'admin' || ids.has(x.vendedorId));
      if (req.query.ejecutivo) list = list.filter((x) => x.vendedorId === req.query.ejecutivo);
      list = list.filter((x) => inRange(dayKey(x.createdAt), req.query.desde, req.query.hasta));
      list = [...list].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
      return slicePage(list, page);
    });
    res.json({ ok: true, ...packed });
  }));

  app.post('/api/v1/make', session, wrap(async (req, res) => {
    const actor = actorOf(req);
    const body = req.body || {};
    if (!FORMULARIOS.has(String(body.formulario || ''))) fail(400, 'Formulario no válido');
    const url = await readState(async (state) => {
      if (body.formulario === 'solicitud_reintegro' && !combustibleActivo(actor, state)) {
        fail(403, 'Reintegro de combustible desactivado');
      }
      return String(state.webhookUrl || DEFAULT_WEBHOOK_URL || '').trim();
    });
    const make = await notifyMake(url, body);
    if (!make.ok) fail(502, make.error || 'No se pudo completar la solicitud.');
    res.json({ ok: true });
  }));

  app.use('/api/v1', (_req, res) => {
    res.status(404).json({ error: 'No existe ese endpoint. Consulte GET /api/v1.' });
  });
}
