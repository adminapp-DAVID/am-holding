// Pruebas del conector MCP (Deno): MCP_SIN_SERVIDOR=1 deno test --allow-env --allow-net=registry.npmjs.org supabase/functions/mcp/mcp_test.ts
import { assertEquals, assert } from 'jsr:@std/assert@1';
import { crearHandler, agrupar, tieneAsistente } from './index.ts';

const URL_SB = 'https://ejemplo.supabase.co';
// Cliente falso: solo responde la tabla cecos.
// deno-lint-ignore no-explicit-any
const sbFalso: any = {
  from: () => {
    const q = { select: () => q, eq: () => q, order: () => q, range: () => Promise.resolve({ data: [{ codigo: 'CECO-002-NM', nombre: 'Nómina', activo: true }], error: null }) };
    return q;
  },
};
const handler = crearHandler({
  supabaseUrl: URL_SB, anonKey: 'x',
  autenticar: async (t) => (t === 'bueno' ? { sb: sbFalso, yo: { nombre: 'Prueba', rol: 'Administrador' } } : t === 'colab' ? { sinPermiso: 'sin acceso' } : null),
});
const rpc = (metodo: string, params: unknown, token = 'bueno', id = 1) => handler(new Request(`${URL_SB}/mcp`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-06-18' },
  body: JSON.stringify({ jsonrpc: '2.0', id, method: metodo, params }),
}));

Deno.test('metadatos del recurso protegido', async () => {
  const r = await handler(new Request(`${URL_SB}/mcp/.well-known/oauth-protected-resource`));
  assertEquals(r.status, 200);
  const j = await r.json();
  assertEquals(j.resource, `${URL_SB}/functions/v1/mcp`);
  assertEquals(j.authorization_servers, [`${URL_SB}/auth/v1`]);
});

Deno.test('sin token → 401 con WWW-Authenticate', async () => {
  const r = await handler(new Request(`${URL_SB}/mcp`, { method: 'POST', body: '{}' }));
  assertEquals(r.status, 401);
  assert(r.headers.get('WWW-Authenticate')!.includes(`resource_metadata="${URL_SB}/functions/v1/mcp/.well-known/oauth-protected-resource"`));
  await r.body?.cancel();
});

Deno.test('token inválido → 401; rol sin acceso → 403', async () => {
  const r1 = await rpc('initialize', {}, 'malo'); assertEquals(r1.status, 401); await r1.body?.cancel();
  const r2 = await rpc('initialize', {}, 'colab'); assertEquals(r2.status, 403); await r2.body?.cancel();
});

Deno.test('initialize, tools/list y tools/call', async () => {
  const ini = await (await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } })).json();
  assertEquals(ini.result.serverInfo.name, 'am-holding');
  assert(ini.result.instructions.includes('Solo consulta'));
  const lista = await (await rpc('tools/list', {}, 'bueno', 2)).json();
  const nombres = lista.result.tools.map((t: { name: string }) => t.name).sort();
  assertEquals(nombres, ['consultar_datos', 'mi_usuario']);
  assert(lista.result.tools.every((t: { annotations: { readOnlyHint: boolean } }) => t.annotations.readOnlyHint));
  const yo = await (await rpc('tools/call', { name: 'mi_usuario', arguments: {} }, 'bueno', 3)).json();
  assertEquals(JSON.parse(yo.result.content[0].text).rol, 'Administrador');
  const c = await (await rpc('tools/call', { name: 'consultar_datos', arguments: { tabla: 'cecos', columnas: ['codigo', 'nombre'] } }, 'bueno', 4)).json();
  assertEquals(JSON.parse(c.result.content[0].text).total_filas, 1);
  const malo = await (await rpc('tools/call', { name: 'consultar_datos', arguments: { tabla: 'cecos', columnas: ['clave'] } }, 'bueno', 5)).json();
  assert(malo.result.isError);
});

Deno.test('agrupar suma exacto por mes', () => {
  const g = agrupar([{ fecha: '2026-01-05', valor: 10 }, { fecha: '2026-01-20', valor: 5 }, { fecha: '2026-02-01', valor: 1 }], ['mes'], ['valor']);
  assertEquals(g, [{ mes: '2026-01', cantidad: 2, total_valor: 15 }, { mes: '2026-02', cantidad: 1, total_valor: 1 }]);
});

Deno.test('permiso Asistente de la matriz', () => {
  assertEquals(tieneAsistente(null), true);
  assertEquals(tieneAsistente({ asistente: 'ver' }), true);
  assertEquals(tieneAsistente({ asistente: 'ninguno' }), false);
});

// ── Etapa 2: acciones ──────────────────────────────────────────────────────────────────────
import { crearServidor, permisosAcciones, instrucciones } from './index.ts';
import { InMemoryTransport } from 'npm:@modelcontextprotocol/sdk@1.32.3/inMemory.js';
import { Client } from 'npm:@modelcontextprotocol/sdk@1.32.3/client/index.js';

// Base falsa mínima: tablas en memoria, filtros eq/in, update/insert con select.
function baseFalsa(tablas: Record<string, Record<string, unknown>[]>) {
  const escrituras: { tabla: string; op: string; datos: unknown }[] = [];
  const from = (tabla: string) => {
    const filtros: ((f: Record<string, unknown>) => boolean)[] = [];
    let op = 'select'; let datos: Record<string, unknown> = {};
    const filas = () => (tablas[tabla] || []).filter(f => filtros.every(fn => fn(f)));
    const resolver = () => {
      if (op === 'update') { const fs = filas(); fs.forEach(f => Object.assign(f, datos)); escrituras.push({ tabla, op, datos }); return { data: fs.map(f => ({ id: f.id })), error: null }; }
      if (op === 'insert') { const nueva = { id: `nuevo-${tabla}`, ...datos }; (tablas[tabla] ||= []).push(nueva); escrituras.push({ tabla, op, datos }); return { data: { id: nueva.id }, error: null }; }
      return { data: filas(), error: null };
    };
    // deno-lint-ignore no-explicit-any
    const q: any = {
      select: () => q, update: (d: Record<string, unknown>) => { op = 'update'; datos = d; return q; }, insert: (d: Record<string, unknown>) => { op = 'insert'; datos = d; return q; },
      eq: (c: string, v: unknown) => { filtros.push(f => String(f[c]) === String(v)); return q; },
      in: (c: string, vs: unknown[]) => { filtros.push(f => vs.map(String).includes(String(f[c]))); return q; },
      maybeSingle: () => Promise.resolve({ data: filas()[0] ?? null, error: null }),
      single: () => Promise.resolve(resolver()),
      then: (ok: (r: unknown) => unknown, ko?: (e: unknown) => unknown) => Promise.resolve(resolver()).then(ok, ko),
    };
    return q;
  };
  return { sb: { from }, escrituras };
}

async function cliente(sb: unknown, permisos = { solicitudes: true, cuentasCobro: true, finanzas: true }) {
  // deno-lint-ignore no-explicit-any
  const server = crearServidor(sb as any, { id: 'u-admin', nombre: 'Admin', rol: 'Administrador', permisos });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const c = new Client({ name: 't', version: '1' });
  await c.connect(b);
  return c;
}
const leerJson = (r: { content: { text: string }[] }) => JSON.parse(r.content[0].text);

Deno.test('permisos de acciones según rol y matriz', () => {
  assertEquals(permisosAcciones('Administrador', null), { solicitudes: true, cuentasCobro: true, finanzas: true });
  assertEquals(permisosAcciones('Gerente', null), { solicitudes: false, cuentasCobro: false, finanzas: false });
  assertEquals(permisosAcciones('Coordinadora Administrativa', { solicitudes: 'ver', finanzas: 'editar' }), { solicitudes: false, cuentasCobro: true, finanzas: true });
  assert(instrucciones(false).includes('Solo consulta'));
  assert(instrucciones(true).includes('pídele que confirme'));
});

Deno.test('sin permisos no aparecen herramientas de acción', async () => {
  const c = await cliente(baseFalsa({}).sb, { solicitudes: false, cuentasCobro: false, finanzas: false });
  const nombres = (await c.listTools()).tools.map((t: { name: string }) => t.name).sort();
  assertEquals(nombres, ['consultar_datos', 'mi_usuario']);
});

Deno.test('aprobar solicitudes: solo Pendiente, respeta OFN y guarda quién revisó', async () => {
  const { sb, escrituras } = baseFalsa({ solicitudes: [
    { id: 's1', estado: 'Pendiente', tipo: 'Reembolso', ofn: null },
    { id: 's2', estado: 'Pagado', tipo: 'Reembolso', ofn: null },
    { id: 's3', estado: 'Pendiente', tipo: 'Anticipo', ofn: { proceso: 'x' }, ofn_aprobacion: 'Pendiente' },
  ] });
  const c = await cliente(sb);
  const r = leerJson(await c.callTool({ name: 'aprobar_solicitudes', arguments: { ids: ['s1', 's2', 's3', 's9'] } }) as never);
  assertEquals(r.hechas, 1);
  assertEquals(r.ids_hechos, ['s1']);
  assertEquals(r.omitidas.length, 3);
  assertEquals(escrituras.length, 1);
  const d = escrituras[0].datos as Record<string, unknown>;
  assertEquals([d.estado, d.revisado_por_id], ['Aprobado', 'u-admin']);
});

Deno.test('devolver exige motivo y lo guarda', async () => {
  const { sb, escrituras } = baseFalsa({ solicitudes: [{ id: 's1', estado: 'Aprobado', tipo: 'Reembolso' }] });
  const c = await cliente(sb);
  const sinMotivo = await c.callTool({ name: 'devolver_solicitudes', arguments: { ids: ['s1'] } }) as { isError?: boolean };
  assert(sinMotivo.isError);
  const r = leerJson(await c.callTool({ name: 'devolver_solicitudes', arguments: { ids: ['s1'], motivo: 'Falta la factura' } }) as never);
  assertEquals(r.hechas, 1);
  assertEquals((escrituras[0].datos as Record<string, unknown>).motivo_devolucion, 'Falta la factura');
});

Deno.test('registrar movimiento valida cuenta y tipo de CECO', async () => {
  const { sb, escrituras } = baseFalsa({
    cecos: [{ id: 'c1', codigo: 'CECO-013-GA', nombre: 'Gastos Administrativos', tipo: 'Gasto', activo: true }, { id: 'c2', codigo: 'CEIN-001-ING', nombre: 'Ingresos', tipo: 'Ingreso', activo: true }],
    empresas: [{ id: 'e1', nombre: 'PRONOVA CAPITAL SAS' }],
  });
  const c = await cliente(sb);
  const base = { tipo: 'Gasto', fecha: '2026-12-01', empresa: 'PRONOVA CAPITAL SAS', cuenta: 'CUENTA BANCOLOMBIA', ceco: 'CECO-013-GA', detalle: 'Papelería', valor: 50000, estado: 'Pagado' };
  assert((await c.callTool({ name: 'registrar_movimiento', arguments: { ...base, cuenta: 'CUENTA BBVA' } }) as { isError?: boolean }).isError);
  assert((await c.callTool({ name: 'registrar_movimiento', arguments: { ...base, ceco: 'CEIN-001-ING' } }) as { isError?: boolean }).isError);
  const r = leerJson(await c.callTool({ name: 'registrar_movimiento', arguments: base }) as never);
  assertEquals(r.tabla, 'gastos');
  const d = escrituras[0].datos as Record<string, unknown>;
  assertEquals([d.empresa_id, d.ceco_id, d.valor, d.estado], ['e1', 'c1', 50000, 'Pagado']);
  assert(String(d.observaciones).includes('Claude'));
});

Deno.test('aprobar cuentas de cobro solo Pendiente', async () => {
  const { sb } = baseFalsa({ cuentas_cobro: [{ id: 'k1', estado: 'Pendiente' }, { id: 'k2', estado: 'Aprobado' }] });
  const c = await cliente(sb);
  const r = leerJson(await c.callTool({ name: 'aprobar_cuentas_cobro', arguments: { ids: ['k1', 'k2'] } }) as never);
  assertEquals([r.hechas, r.ids_hechos, r.omitidas.length], [1, ['k1'], 1]);
});
