/** Reglas puras de la API. Misma lógica que la plataforma, sin base de datos. */

export function createId(prefix) {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function fail(status, message) {
  throw new ApiError(status, message);
}

export function minutesToTime(total) {
  const t = ((total % (24 * 60)) + 24 * 60) % (24 * 60);
  return `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`;
}

export function timeToMinutes(hhmm) {
  const m = String(hhmm || '').match(/^(\d{1,2}):(\d{2})/);
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

/** Hoy y la hora de campo (El Salvador y Guatemala, UTC−6, sin horario de verano). */
export function fieldNow(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Guatemala',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type)?.value || '';
  let hour = Number(get('hour'));
  if (hour === 24) hour = 0;
  return {
    fecha: `${get('year')}-${get('month')}-${get('day')}`,
    minutes: hour * 60 + Number(get('minute') || 0),
  };
}

export function salidaTimeWindow(date = new Date()) {
  const { fecha, minutes } = fieldNow(date);
  const maxMins = Math.min(minutes + 30, 23 * 60 + 59);
  return { fecha, minHora: minutesToTime(minutes), maxHora: minutesToTime(maxMins) };
}

export function assertSalidaTimeWindow(fecha, hora, date = new Date()) {
  const win = salidaTimeWindow(date);
  if (String(fecha || '') !== win.fecha) {
    fail(400, 'La fecha de salida debe ser la de hoy.');
  }
  const mins = timeToMinutes(hora);
  const minM = timeToMinutes(win.minHora);
  const maxM = timeToMinutes(win.maxHora);
  if (mins == null || mins < minM || mins > maxM) {
    fail(400, `La hora debe estar entre ${win.minHora} y ${win.maxHora} (máximo 30 minutos desde ahora).`);
  }
  return win;
}

export function distanceKm(lat1, lon1, lat2, lon2) {
  const a1 = Number(lat1);
  const o1 = Number(lon1);
  const a2 = Number(lat2);
  const o2 = Number(lon2);
  if (![a1, o1, a2, o2].every((n) => Number.isFinite(n))) return null;
  const toRad = (d) => (d * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(a2 - a1);
  const dLon = toRad(o2 - o1);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a1)) * Math.cos(toRad(a2)) * Math.sin(dLon / 2) ** 2;
  return Math.round(R * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h)) * 100) / 100;
}

export function puntoEsGps(fuente, accuracy) {
  if (fuente === 'ip') return false;
  const a = Number(accuracy);
  if (Number.isFinite(a) && a >= 5000) return false;
  return true;
}

export function kmContable(salida) {
  if (!salida || salida.estado === 'anulada') return null;
  const km = Number(salida.distancia_km);
  if (!Number.isFinite(km)) return null;
  if (salida.km_no_gps) return null;
  if (!puntoEsGps(salida.gps_fuente_salida, salida.gps_accuracy_salida)) return null;
  if (!puntoEsGps(salida.gps_fuente_visita, salida.gps_accuracy_visita)) return null;
  return km;
}

export function paisDe(value) {
  const pais = String(value || '').trim().toUpperCase();
  return pais === 'GT' || pais === 'SV' ? pais : '';
}

export function esCampo(user) {
  return user?.rol === 'vendedor' || user?.rol === 'sac';
}

export function teamIdsOf(user, allUsers) {
  const correo = String(user?.correo || '').trim().toLowerCase();
  const todos = Boolean(user?.ve_todos_paises);
  if (!correo && !todos) return new Set();
  const pais = paisDe(user?.pais);
  return new Set(
    (allUsers || [])
      .filter((u) => {
        const deSuEquipo = Boolean(correo) && String(u.correo_jefe || '').trim().toLowerCase() === correo;
        // ve_todos_paises: ve ventas y SAC de El Salvador y Guatemala, aunque reporten a otro jefe.
        if (!deSuEquipo && !(todos && esCampo(u))) return false;
        if (todos) return true;
        if (!pais) return true;
        return paisDe(u.pais) === pais;
      })
      .map((u) => u.id)
  );
}

export function isCampo(user) {
  return user?.rol === 'vendedor' || user?.rol === 'jefe' || user?.rol === 'sac';
}

export function combustibleActivo(user, state) {
  if (String(user?.pago_combustible_default || '').trim() === 'Legacy Intelfon') return false;
  if (state?.combustibleGlobal) return true;
  return Boolean(user?.combustible_activo);
}

export function canTouchSalida(actor, salida, users) {
  if (!actor || !salida) return false;
  if (actor.rol === 'admin') return true;
  if (salida.vendedorId === actor.id) return true;
  if (actor.rol !== 'jefe') return false;
  return teamIdsOf(actor, users).has(salida.vendedorId);
}

export function canSeeClient(actor, client, users) {
  if (!actor || !client) return false;
  if (actor.rol === 'admin') return true;
  if (actor.rol === 'sac') {
    if (client.activo === false) return false;
    const pais = paisDe(actor.pais);
    return !pais || paisDe(client.pais) === pais;
  }
  if (client.vendedorId === actor.id) return true;
  if (actor.rol === 'jefe') return teamIdsOf(actor, users).has(client.vendedorId);
  return false;
}

export function canEditContacts(actor, client) {
  if (!actor || !client) return false;
  if (actor.rol === 'admin') return true;
  return client.vendedorId === actor.id;
}

export function normalizeNit(raw) {
  return String(raw || '')
    .replace(/[^a-zA-Z0-9]/g, '')
    .toUpperCase();
}

export function normalizeRole(r) {
  if (!r || typeof r !== 'object') return { nombre: '', tel_fijo: '', celular: '', correo: '' };
  return {
    nombre: String(r.nombre || '').trim(),
    tel_fijo: String(r.tel_fijo || '').trim(),
    celular: String(r.celular || '').trim(),
    correo: String(r.correo || '').trim(),
  };
}

export function normalizeContactEntry(x) {
  if (!x || typeof x !== 'object') return null;
  const nombre = String(x.nombre || '').trim();
  if (!nombre) return null;
  return {
    id: x.id || createId('ctc'),
    nombre,
    cargo: String(x.cargo || '').trim(),
    telefono: String(x.telefono || '').trim(),
    telefono_fijo: String(x.telefono_fijo || '').trim(),
    correo: String(x.correo || '').trim(),
  };
}

export function listClientContacts(client) {
  if (!client) return [];
  const out = [];
  const seen = new Set();
  const push = (entry) => {
    const n = normalizeContactEntry(entry);
    if (!n) return;
    const key = n.nombre.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(n);
  };
  (Array.isArray(client.contactos) ? client.contactos : []).forEach(push);
  for (const [cargo, role] of [
    ['GG', client.gg],
    ['GO', client.go],
    ['GF', client.gf],
  ]) {
    if (role?.nombre) {
      push({
        nombre: role.nombre,
        cargo,
        telefono: role.celular || '',
        telefono_fijo: role.tel_fijo || '',
        correo: role.correo || '',
      });
    }
  }
  if (client.contacto) {
    push({
      nombre: client.contacto,
      cargo: client.contacto_rol || '',
      telefono: client.telefono || '',
      telefono_fijo: client.telefono_fijo || '',
      correo: client.correo_contacto || '',
    });
  }
  return out;
}

export function normalizeClient(c) {
  const contactos = (Array.isArray(c.contactos) ? c.contactos : [])
    .map(normalizeContactEntry)
    .filter(Boolean);
  const nitRaw = String(c.nit || '').trim();
  return {
    id: c.id || createId('cli'),
    codigo: String(c.codigo || '').trim(),
    nombre: String(c.nombre || '').trim(),
    contacto: String(c.contacto || '').trim(),
    telefono: String(c.telefono || '').trim(),
    telefono_fijo: String(c.telefono_fijo || '').trim(),
    correo_contacto: String(c.correo_contacto || '').trim(),
    contacto_rol: String(c.contacto_rol || '').trim(),
    contactos,
    nit: nitRaw,
    nitKey: normalizeNit(nitRaw || c.nitKey || ''),
    gg: normalizeRole(c.gg),
    go: normalizeRole(c.go),
    gf: normalizeRole(c.gf),
    pais: paisDe(c.pais),
    vendedorId: c.vendedorId || '',
    vendedorNombre: String(c.vendedorNombre || '').trim(),
    tipo: c.tipo === 'prospecto' ? 'prospecto' : 'cliente',
    ubicacion: String(c.ubicacion || '').trim(),
    notas: String(c.notas || '').trim(),
    origen: c.origen || 'manual',
    activo: c.activo !== false,
    createdAt: c.createdAt || new Date().toISOString(),
  };
}

export function clientMatchKey(c) {
  const pais = paisDe(c.pais);
  const codigo = String(c.codigo || '').trim().toUpperCase();
  if (codigo) return `c:${pais}:${codigo}`;
  return `n:${pais}:${String(c.nombre || '').trim().toLowerCase()}`;
}

export function slugLogin(nombre, pais) {
  const base = String(nombre || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '.')
    .replace(/^\.+|\.+$/g, '')
    .slice(0, 40);
  const tag = String(pais || 'sv').toLowerCase();
  return `${base || 'ejecutivo'}.${tag}`;
}

export function rolDe(raw) {
  if (raw === 'admin' || raw === 'jefe' || raw === 'sac' || raw === 'vendedor') return raw;
  return 'vendedor';
}

export function dayKey(value) {
  const s = String(value || '');
  const m = s.match(/\d{4}-\d{2}-\d{2}/);
  return m ? m[0] : '';
}

export function inRange(day, desde, hasta) {
  if (!day) return !desde && !hasta;
  if (desde && day < desde) return false;
  if (hasta && day > hasta) return false;
  return true;
}

export function pageOf(query, fallbackLimit = 100) {
  const todos = String(query?.todos || '') === '1';
  const page = Math.max(1, Number(query?.page) || 1);
  const limit = todos ? 5000 : Math.min(500, Math.max(1, Number(query?.limit) || fallbackLimit));
  return { page, limit, offset: (page - 1) * limit, todos };
}

export function slicePage(list, pageInfo) {
  const total = list.length;
  const items = pageInfo.todos ? list.slice(0, pageInfo.limit) : list.slice(pageInfo.offset, pageInfo.offset + pageInfo.limit);
  return {
    total,
    page: pageInfo.page,
    limit: pageInfo.limit,
    pages: Math.max(1, Math.ceil(total / pageInfo.limit)),
    items,
  };
}

export function emptyMakeEnvelope() {
  return {
    formulario: '',
    ambiente: 'produccion',
    usuario_id: '',
    usuario_login: '',
    nombre_vendedor: '',
    cargo: '',
    sucursal: '',
    pais: '',
    correo_vendedor: '',
    correo_jefe: '',
    combustible_activo: false,
    catalogo_clientes_activo: false,
    timestamp: '',
    fecha_registro_salida: '',
    hora_registro_salida: '',
    cliente_registro_salida: '',
    contacto_registro_salida: '',
    telefono_registro_salida: '',
    tipo_registro_salida: '',
    punto_referencia: '',
    objetivo_registro_salida: '',
    latitud_registro_salidas: '',
    longitud_registro_salidas: '',
    gps_accuracy_salida: null,
    fecha_reporte_visitas: '',
    reporte_tardio: false,
    dias_retraso: 0,
    hora_reporte_visitas: '',
    cliente_reporte_visitas: '',
    contacto_reporte_visitas: '',
    telefono_reporte_visitas: '',
    tipo_visita: '',
    punto_referencia_visitas: '',
    objetivo_visita: '',
    informe_visitas: '',
    tareas_pendientes_reporte_visitas: '',
    tipo_transporte: '',
    tipo_pago_combustible: '',
    latitud_reporte_visitas: '',
    longitud_reporte_visitas: '',
    gps_accuracy_visita: null,
    distancia_km: null,
    galeria_fotos_reporte_visitas: null,
    tiene_evidencia: false,
    fecha_inicio_periodo: '',
    fecha_fin_periodo: '',
    observaciones_reintegro: '',
    request_id: '',
    nombre_cliente: '',
    contacto_cliente: '',
    telefono_cliente: '',
    notas_solicitud: '',
    correo_ventas: '',
    accion: '',
    motivo: '',
    vendedor: '',
    cita_id: '',
    cita_fecha: '',
    cita_hora: '',
    cita_cliente: '',
    cita_contacto: '',
    cita_telefono: '',
    cita_objetivo: '',
    cita_tipo_destino: '',
    cita_vendedor_id: '',
    cita_vendedor_nombre: '',
    cita_vendedor_correo: '',
  };
}

export const CATALOG_KEYS = ['tipos_salida', 'tipos_visita', 'tipos_transporte', 'tipos_pago'];

export const FORMULARIOS = new Set([
  'registro_salidas',
  'reportes_visitas',
  'solicitud_reintegro',
  'solicitud_cliente',
  'programar_cita',
]);

export const STUB_PASSWORD = 'Cambiar123!';
