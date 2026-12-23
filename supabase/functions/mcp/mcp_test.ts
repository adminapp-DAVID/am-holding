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
