import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import { API_DOCS, API_VERSION } from '../server/api-docs.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const pdfkitRoot = process.env.PDFKIT_ROOT || path.join(process.env.TEMP || '/tmp', 'intelfon-pdfdoc');
const require = createRequire(path.join(pdfkitRoot, 'package.json'));
const PDFDocument = require('pdfkit');

const BASE = 'https://ldda7xmuo9srl7t5wd1p0v4c.207.244.239.237.sslip.io';
const RED = '#b91c1c';
const INK = '#0f172a';
const MUTED = '#475569';

function desktopDir() {
  const folder = execFileSync(
    'powershell.exe',
    ['-NoProfile', '-Command', "[Environment]::GetFolderPath('Desktop')"],
    { encoding: 'utf8' }
  ).trim();
  return path.join(folder, 'Ventas Intelfon');
}

function h1(doc, text) {
  doc.moveDown(0.6);
  doc.fillColor(RED).font('Helvetica-Bold').fontSize(16).text(text);
  doc.moveDown(0.25);
  doc.strokeColor('#fecaca').lineWidth(1).moveTo(48, doc.y).lineTo(547, doc.y).stroke();
  doc.moveDown(0.45);
  doc.fillColor(INK);
}

function h2(doc, text) {
  doc.moveDown(0.45);
  doc.fillColor(INK).font('Helvetica-Bold').fontSize(12).text(text);
  doc.moveDown(0.2);
}

function p(doc, text) {
  doc.fillColor(INK).font('Helvetica').fontSize(10).text(text, { align: 'left', lineGap: 2 });
  doc.moveDown(0.35);
}

function bullet(doc, text) {
  doc.fillColor(INK).font('Helvetica').fontSize(10).text(`•  ${text}`, { indent: 8, lineGap: 1 });
  doc.moveDown(0.12);
}

function endpoint(doc, item) {
  if (doc.y > 700) doc.addPage();
  doc.moveDown(0.35);
  doc.save();
  const top = doc.y;
  doc.roundedRect(48, top, 499, 18, 3).fill('#fef2f2');
  doc.restore();
  doc.fillColor(RED).font('Helvetica-Bold').fontSize(9).text(`${item.method}   ${item.path}`, 56, top + 4, { width: 480 });
  doc.y = top + 24;
  doc.fillColor(INK).font('Helvetica').fontSize(10).text(item.resumen, { lineGap: 1 });
  doc.moveDown(0.15);
  doc.fillColor(MUTED).font('Helvetica').fontSize(9);
  doc.text(`Quién: ${item.roles}`);
  doc.text(`Autenticación: ${item.auth}`);
  if (item.body) doc.text(`Cuerpo: ${item.body}`);
  if (item.respuesta) doc.text(`Respuesta: ${item.respuesta}`);
  if (item.notas) {
    doc.moveDown(0.1);
    doc.fillColor(INK).font('Helvetica').fontSize(9).text(item.notas, { lineGap: 1 });
  }
  doc.moveDown(0.15);
}

const outDir = desktopDir();
fs.mkdirSync(outDir, { recursive: true });
const outFile = path.join(outDir, 'Documentacion API Intelfon Ventas.pdf');

const doc = new PDFDocument({
  size: 'A4',
  margin: 48,
  bufferPages: true,
  info: {
    Title: 'Intelfon Gestión de Ventas — API',
    Author: 'Intelfon',
    Subject: 'Documentación de la API de operación',
  },
});
const stream = fs.createWriteStream(outFile);
doc.pipe(stream);

doc.on('pageAdded', () => {
  doc.save();
  doc.rect(0, 0, doc.page.width, 32).fill(RED);
  doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(8).text('INTELFON  ·  GESTIÓN DE VENTAS  ·  API', 48, 12);
  doc.restore();
  doc.x = 48;
  doc.y = 48;
});

doc.save();
doc.rect(0, 0, doc.page.width, 220).fill(RED);
doc.restore();
doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(11).text('INTELFON', 48, 64);
doc.font('Helvetica').fontSize(11).text('Gestión de Ventas', 48, 80);
doc.font('Helvetica-Bold').fontSize(26).text('Documentación de la API', 48, 118, { width: 480 });
doc.font('Helvetica').fontSize(12).text('El Salvador y Guatemala', 48, 158);
doc.fontSize(10).text(`Versión ${API_VERSION}   ·   14 de diciembre de 2026`, 48, 180);
doc.fillColor(INK);
doc.y = 250;
p(
  doc,
  'Este documento describe cómo hacer por API cada acción que hoy existe en la plataforma. Está pensado para el equipo de Guatemala y para cualquier integración que deba registrar salidas, cerrar visitas, consultar la bitácora o armar un reintegro sin usar la pantalla.'
);
p(
  doc,
  'La aplicación web sigue funcionando igual. Estos endpoints se suman. No reemplazan el inicio de sesión de las personas en el navegador.'
);

h1(doc, '1. Dirección y acceso');
p(doc, `Dirección base de producción:`);
doc.font('Helvetica-Bold').fontSize(10).fillColor(INK).text(BASE);
doc.moveDown(0.4);
p(doc, 'Todas las rutas de operación empiezan por /api/v1. El listado actualizado, con este mismo catálogo, responde en GET /api/v1. El contrato OpenAPI responde en GET /api/v1/openapi.json.');
h2(doc, 'Inicio de sesión');
p(doc, 'Envíe el usuario (alias o correo) y la contraseña. La respuesta trae un token que dura 14 días. En las llamadas siguientes use el encabezado:');
doc.font('Courier').fontSize(9).text('Authorization: Bearer <token>');
doc.moveDown(0.35);
doc.font('Helvetica').fontSize(10);
p(doc, 'También se acepta el encabezado X-Session-Token con el mismo valor. No envíe la contraseña en ninguna otra ruta.');
bullet(doc, 'rol = admin solo acepta a un administrador.');
bullet(doc, 'rol = vendedor también acepta a un jefe y a SAC. Si omite rol, entra cualquier usuario activo.');
bullet(doc, 'POST /api/v1/auth/logout cierra solo esa sesión.');
bullet(doc, 'POST /api/v1/auth/cambiar-clave cambia la clave de quien está autenticado. La nueva debe tener al menos 6 caracteres.');

h1(doc, '2. Reglas que la API respeta');
h2(doc, 'Equipo y país');
bullet(doc, 'Un jefe ve las visitas, citas, clientes y reintegros de su equipo: vendedores y SAC cuyo correo_jefe es el correo de ese jefe.');
bullet(doc, 'Si el jefe tiene país, solo ve a las personas de ese país. El jefe de El Salvador ve solo El Salvador, aunque después cambie el correo de esa cuenta.');
bullet(doc, 'Quien tenga ve_todos_paises ve El Salvador y Guatemala. Hoy eso corresponde a Méndez. El interruptor está en el usuario y no depende del correo.');
bullet(doc, 'SAC consulta la cartera de su país. Si el usuario SAC no tiene país, ve ambos. Sus salidas siguen siendo las propias.');
bullet(doc, 'Un ejecutivo ve lo suyo. Un administrador ve la compañía.');
h2(doc, 'Visitas');
bullet(doc, 'Registrar la salida la deja pendiente. Todavía no cuenta como visita.');
bullet(doc, 'La visita cuenta cuando el ejecutivo la cierra. No hace falta la aprobación del jefe.');
bullet(doc, 'La salida mal hecha la pueden corregir o anular el ejecutivo y su jefe, mientras siga pendiente.');
bullet(doc, 'Una visita cerrada o una salida anulada no se vuelve a abrir.');
bullet(doc, 'La fecha de la salida es la de hoy en El Salvador y Guatemala (UTC−6). La hora no puede pasar de 30 minutos desde ahora.');
bullet(doc, 'Cobro es solo un tipo de salida o de visita. No lleva monto. No hay cuota de visitas por ejecutivo.');
h2(doc, 'Fotografía y kilómetros');
bullet(doc, 'La foto es obligatoria para cerrar la visita y se guarda en la plataforma. No queda solo como un sí o un no.');
bullet(doc, 'Si la ubicación salió por IP, o la precisión es de 5 km o más, la visita se guarda pero esos kilómetros no entran al reintegro. En la bitácora figura Sin GPS.');
h2(doc, 'Reintegro');
bullet(doc, 'El reintegro se calcula y se guarda en la plataforma: lista de visitas del periodo y kilómetros con GPS.');
bullet(doc, 'Después se avisa a Make. Si Make no responde, el reintegro permanece. La plataforma es la fuente.');
bullet(doc, 'Quien tiene pago Legacy Intelfon no genera reintegro, aunque el combustible global esté activo.');
h2(doc, 'Clientes');
bullet(doc, 'El alta de un cliente de cartera es solo de administración, hasta que exista SAN. Un ejecutivo no puede crear esa solicitud por API.');
bullet(doc, 'Un vendedor o un jefe sí puede crear un prospecto propio. SAC no crea prospectos.');
bullet(doc, 'Aprobar una solicitud vieja cambia su estado y avisa. No crea el cliente. El alta se hace con POST /api/v1/clientes.');
bullet(doc, 'En la importación, un país que no sea exactamente GT se guarda como SV. Reemplazar borra los clientes que no son prospectos, de ambos países, y conserva los prospectos.');

h1(doc, '3. Cómo leer las respuestas');
bullet(doc, 'Un alta correcta responde 201. Una consulta o un cambio correcto responde 200. Siempre incluyen ok: true.');
bullet(doc, '400: falta un dato o no se cumple una regla (hora, foto, estado).');
bullet(doc, '401: no hay sesión o la clave no es válida.');
bullet(doc, '403: la persona no tiene permiso para esa acción.');
bullet(doc, '404: no existe el registro, o no está dentro de lo que esa persona puede ver.');
bullet(doc, '409: usuario duplicado, o un NIT de prospecto que ya es de otra cartera del mismo país.');
bullet(doc, '502: Make no aceptó un aviso enviado a propósito por POST /api/v1/make. En salida, visita, cita y reintegro el registro sí queda guardado y el campo make.ok viene en false.');
bullet(doc, 'Las listas aceptan page y limit (máximo 500). todos=1 devuelve hasta 5000 registros.');
bullet(doc, 'Las fechas van en YYYY-MM-DD. Para no avisar a Make en una prueba, envíe avisarMake: false.');

h1(doc, '4. Ejemplos');
h2(doc, 'Entrar');
doc.font('Courier').fontSize(8).fillColor(INK).text(
  `curl -s ${BASE}/api/v1/auth/login \\\n  -H "Content-Type: application/json" \\\n  -d "{\\"usuario\\":\\"su.usuario\\",\\"password\\":\\"su-clave\\"}"`,
  { lineGap: 1 }
);
doc.moveDown(0.4);
h2(doc, 'Registrar una salida');
doc.font('Courier').fontSize(8).text(
  `curl -s ${BASE}/api/v1/salidas \\\n  -H "Authorization: Bearer TOKEN" \\\n  -H "Content-Type: application/json" \\\n  -d "{\\"cliente_registro_salida\\":\\"Cliente Norte\\",\\"tipo_registro_salida\\":\\"Cobro\\",\\"latitud_registro_salidas\\":13.69,\\"longitud_registro_salidas\\":-89.19,\\"gps_fuente_salida\\":\\"gps\\",\\"gps_accuracy_salida\\":12}"`,
  { lineGap: 1 }
);
doc.moveDown(0.4);
h2(doc, 'Cerrar la visita');
doc.font('Helvetica').fontSize(10).fillColor(INK);
p(doc, 'foto es un data URL de imagen jpeg, png o webp. El archivo ya decodificado no puede pasar de 1.5 MB. La fecha del reporte es la de hoy.');
doc.font('Courier').fontSize(8).text(
  `curl -s ${BASE}/api/v1/salidas/ID/visita \\\n  -H "Authorization: Bearer TOKEN" \\\n  -H "Content-Type: application/json" \\\n  -d "{\\"foto\\":\\"data:image/jpeg;base64,...\\",\\"latitud_reporte_visitas\\":13.70,\\"longitud_reporte_visitas\\":-89.20,\\"gps_fuente_visita\\":\\"gps\\",\\"gps_accuracy_visita\\":18,\\"tipo_visita\\":\\"Cobro\\",\\"informe_visitas\\":\\"Se entregó el estado de cuenta.\\"}"`,
  { lineGap: 1 }
);
doc.moveDown(0.4);
doc.font('Helvetica').fontSize(10);
p(doc, 'La bitácora del equipo se consulta con GET /api/v1/bitacora?desde=2026-12-01&hasta=2026-12-14. El Excel de tres hojas (Visitas, Citas, Cartera) es GET /api/v1/bitacora.xlsx con los mismos filtros.');

h1(doc, '5. Catálogo de endpoints');
p(doc, 'Los grupos siguen el orden de uso: primero quién entra, después qué consulta, y al final cada registro.');

let grupo = '';
for (const item of API_DOCS) {
  if (item.grupo !== grupo) {
    grupo = item.grupo;
    h2(doc, grupo);
  }
  endpoint(doc, item);
}

h1(doc, '6. Lo que esta API no abre');
bullet(doc, 'Un ejecutivo no solicita el alta de un cliente de cartera. Eso espera a SAN.');
bullet(doc, 'No hay meta ni cantidad mínima de visitas.');
bullet(doc, 'Cobro no tiene un campo de monto.');
bullet(doc, 'La clave de exportación /api/export/* entrega la compañía completa y solo debe usarla administración. Un jefe debe usar /api/v1, que ya viene filtrado.');
bullet(doc, 'No use PUT /api/state desde una integración. Esa ruta es la sincronización interna de la pantalla. Los recursos de /api/v1 son los que deben llamarse.');

h1(doc, '7. Make');
p(doc, 'Salida, visita, cita y reintegro avisan solos a Make con el mismo formulario que usa la pantalla: registro_salidas, reportes_visitas, programar_cita y solicitud_reintegro. La URL de Make no se entrega a quien no es administrador. Si el aviso falla, el dato queda en Intelfon y la respuesta lo indica en make.');
p(doc, 'POST /api/v1/make existe por si hace falta reenviar un formulario ya armado. No guarda nada por sí mismo.');

const range = doc.bufferedPageRange();
for (let i = range.start; i < range.start + range.count; i += 1) {
  doc.switchToPage(i);
  const bottom = doc.page.margins.bottom;
  doc.page.margins.bottom = 0;
  doc.fillColor('#94a3b8').font('Helvetica').fontSize(8).text(
    `Página ${i + 1} de ${range.count}`,
    48,
    doc.page.height - 28,
    { width: 499, align: 'right', lineBreak: false }
  );
  doc.page.margins.bottom = bottom;
}

doc.end();
await new Promise((resolve, reject) => {
  stream.on('finish', resolve);
  stream.on('error', reject);
});
console.log(outFile);
