import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertSalidaTimeWindow,
  combustibleActivo,
  kmContable,
  puntoEsGps,
  salidaTimeWindow,
  teamIdsOf,
} from './api-rules.js';

test('la hora de salida solo cabe en los próximos 30 minutos', () => {
  const now = new Date('2026-12-14T18:00:00Z');
  const win = salidaTimeWindow(now);
  assert.equal(win.fecha, '2026-12-14');
  assert.equal(win.minHora, '12:00');
  assert.equal(win.maxHora, '12:30');
  assert.throws(() => assertSalidaTimeWindow('2026-12-13', '12:10', now));
  assert.throws(() => assertSalidaTimeWindow('2026-12-14', '13:00', now));
  assert.equal(assertSalidaTimeWindow('2026-12-14', '12:10', now).fecha, '2026-12-14');
});

test('los kilómetros por IP o con poca precisión no cuentan', () => {
  assert.equal(puntoEsGps('ip', 20), false);
  assert.equal(puntoEsGps('gps', 5000), false);
  assert.equal(puntoEsGps('gps', 30), true);
  assert.equal(
    kmContable({
      estado: 'visitada',
      distancia_km: 4.2,
      gps_fuente_salida: 'gps',
      gps_accuracy_salida: 15,
      gps_fuente_visita: 'ip',
      gps_accuracy_visita: 25000,
    }),
    null
  );
  assert.equal(
    kmContable({
      estado: 'visitada',
      distancia_km: 4.2,
      gps_fuente_salida: 'gps',
      gps_accuracy_salida: 15,
      gps_fuente_visita: 'gps',
      gps_accuracy_visita: 20,
    }),
    4.2
  );
});

test('Méndez ve ambos países y el jefe de El Salvador solo el suyo', () => {
  const users = [
    { id: 'sv', correo_jefe: 'jefe.sv@red.com', pais: 'SV', rol: 'vendedor' },
    { id: 'gt', correo_jefe: 'jefe.sv@red.com', pais: 'GT', rol: 'sac' },
    { id: 'otro', correo_jefe: 'otro@red.com', pais: 'SV', rol: 'vendedor' },
    { id: 'jefe-sv', correo: 'jefe.sv@red.com', pais: 'SV', rol: 'jefe', correo_jefe: '' },
  ];
  const sv = teamIdsOf({ correo: 'jefe.sv@red.com', pais: 'SV', ve_todos_paises: false }, users);
  assert.deepEqual([...sv], ['sv']);
  const ambos = teamIdsOf({ correo: 'mendez@red.com.sv', pais: 'GT', ve_todos_paises: true }, users);
  assert.deepEqual([...ambos].sort(), ['gt', 'otro', 'sv']);
});

test('Legacy Intelfon no genera reintegro aunque el combustible global esté activo', () => {
  assert.equal(
    combustibleActivo({ pago_combustible_default: 'Legacy Intelfon', combustible_activo: true }, { combustibleGlobal: true }),
    false
  );
  assert.equal(combustibleActivo({ combustible_activo: false }, { combustibleGlobal: true }), true);
});
