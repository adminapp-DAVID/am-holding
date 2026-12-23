// Edge Function "mcp" — Conector de AM Holding para Claude (claude.ai / Claude Desktop).
//
// Servidor MCP remoto (Streamable HTTP). Etapa 1: SOLO CONSULTA.
//
// Cómo entra Claude: la persona agrega este conector en claude.ai → Claude la manda a iniciar
// sesión con su usuario de AM Holding (servidor OAuth 2.1 de Supabase Auth + página de
// consentimiento de la app, src/AutorizarConector.jsx) → Claude recibe un token de ESE usuario.
// Cada consulta se hace con ese token, así que RLS aplica igual que en la app: Claude nunca ve
// más de lo que ve esa persona. Esta función nunca escribe en la base.
//
// Despliegue: Edge Functions → nueva función "mcp" con este código → Verify JWT DESACTIVADO
// (la función valida el token ella misma y debe responder 401 con la dirección de los metadatos
// OAuth para que Claude sepa dónde iniciar sesión). No necesita secretos propios.
//
// Las tablas, columnas y la forma de consultar son las mismas del asistente
// (supabase/functions/asistente/index.ts): si cambian allá, cámbialas aquí también.

import { createClient, type SupabaseClient } from 'npm:@supabase/supabase-js@2.45.4';
import { McpServer } from 'npm:@modelcontextprotocol/sdk@1.32.3/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from 'npm:@modelcontextprotocol/sdk@1.32.3/server/webStandardStreamableHttp.js';
import { z } from 'npm:zod@3.25.76';

// Roles (base, de current_rol()) que pueden usar el conector — los mismos del asistente.
export const ROLES_CONECTOR = ['Administrador', 'Coordinadora Administrativa', 'Gerente'];
// Permiso "Asistente" de la matriz de Roles y permisos (public.roles.permisos). Sin dato = el
// máximo del rol base, que para estos roles siempre lo incluye; solo "ninguno" lo quita.
export const tieneAsistente = (permisos: unknown) => (permisos as Record<string, unknown> | null)?.asistente !== 'ninguno';
const ROLES_EQUIVALENTES: Record<string, string> = { 'Gerente Financiero': 'Coordinadora Administrativa', 'Coordinador Administrativo': 'Coordinadora Administrativa' };
const MAX_FILAS_CONSULTA = 5000;   // filas que se leen de la base por consulta
const MAX_FILAS_RESPUESTA = 200;   // filas que se devuelven a Claude (el resto se resume con agrupar_por)

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, content-type, mcp-protocol-version, mcp-session-id, last-event-id',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Expose-Headers': 'WWW-Authenticate, Mcp-Session-Id',
};
const json = (body: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json', ...extra } });

// ── Catálogo de lo que se puede leer (igual al del asistente) ───────────────────────────────
type Rel = { alias: string; select: string; campo: string };
const REL = {
  empresa: { alias: 'empresa', select: 'empresas', campo: 'nombre' },
  responsable: { alias: 'responsable', select: 'usuarios!responsable_id', campo: 'nombre' },
  ceco: { alias: 'ceco', select: 'cecos', campo: 'codigo' },
} satisfies Record<string, Rel>;

export const TABLAS: Record<string, { columnas: string[]; rel: Rel[]; fecha?: string; desc: string }> = {
  gastos: {
    desc: 'Finanzas · salidas de dinero (gastos, pagos, traslados entre cuentas, préstamos).',
    columnas: ['id', 'fecha', 'created_at', 'tipo', 'cuenta', 'cuenta_salida', 'cuenta_destino', 'detalle', 'valor', 'valor_destino', 'valor_bruto', 'categoria', 'estado', 'observaciones', 'moneda_pago', 'neutro', 'ceco_destino', 'presupuesto_item_id', 'solicitud_origen_id'],
    rel: [REL.empresa, REL.responsable, REL.ceco], fecha: 'fecha',
  },
  ingresos: {
    desc: 'Finanzas · entradas de dinero.',
    columnas: ['id', 'fecha', 'created_at', 'tipo', 'cuenta', 'detalle', 'valor', 'categoria', 'estado', 'observaciones', 'solicitud_origen_id'],
    rel: [REL.empresa, REL.responsable, REL.ceco], fecha: 'fecha',
  },
  solicitudes: {
    desc: 'Solicitudes de colaboradores (Reembolso, Anticipo, Legalización, Legalización T. Pro, Comisión, Pago a Tercero, Préstamo).',
    columnas: ['id', 'fecha', 'created_at', 'tipo', 'valor', 'total_calculado', 'estado', 'detalle', 'moneda_pago', 'tipo_anticipo', 'fecha_requerida', 'requiere_confirmacion_gerencia', 'fecha_pago_estimada', 'extemporanea', 'devuelta_limite', 'devuelta_vencida', 'legalizar_antes', 'excepcion_politica', 'excepcion_motivo', 'motivo_devolucion', 'revisado_at', 'aprobado_at', 'gasto_generado_id', 'ingreso_generado_id'],
    rel: [REL.empresa, REL.responsable], fecha: 'fecha',
  },
  cuentas_cobro: {
    desc: 'Cuentas de cobro de prestadores de servicio (mes/anio = periodo cobrado).',
    columnas: ['id', 'fecha', 'numero', 'vencimiento', 'ciudad', 'mes', 'anio', 'monto', 'funciones', 'estado'],
    rel: [REL.empresa, REL.responsable], fecha: 'fecha',
  },
  presupuesto_items: {
    desc: 'Presupuesto · conceptos mensuales (nómina, prestación de servicio, proveedores). Lo pagado de un concepto son los gastos con presupuesto_item_id = id de ese concepto.',
    columnas: ['id', 'nombre', 'tipo', 'valor_mensual', 'dia_limite_pago', 'activo', 'forma_pago'],
    rel: [REL.empresa, REL.responsable, REL.ceco],
  },
  presupuesto_overrides: {
    desc: 'Presupuesto · valor distinto para un concepto en un mes puntual (reemplaza valor_mensual ese mes).',
    columnas: ['id', 'presupuesto_item_id', 'anio', 'mes', 'valor'], rel: [],
  },
  presupuesto_anual: {
    desc: 'Presupuesto anual por empresa y CECO.',
    columnas: ['id', 'anio', 'valor_anual'], rel: [REL.empresa, REL.ceco],
  },
  cecos: { desc: 'Catálogo de centros de costo/ingreso.', columnas: ['id', 'codigo', 'nombre', 'tipo', 'activo'], rel: [] },
};

export const OPERADORES = ['igual', 'distinto', 'mayor', 'mayor_igual', 'menor', 'menor_igual', 'contiene', 'en_lista', 'vacio'] as const;
type Filtro = { columna: string; operador: (typeof OPERADORES)[number]; valor?: unknown };
export type ConsultaInput = {
  tabla: string; columnas?: string[]; filtros?: Filtro[];
  orden?: { columna: string; descendente?: boolean }; limite?: number;
  agrupar_por?: string[]; sumar?: string[];
};

const relDe = (tabla: string, col: string) => TABLAS[tabla].rel.find(r => r.alias === col);
const columnaValida = (tabla: string, col: string) => TABLAS[tabla].columnas.includes(col) || !!relDe(tabla, col);

// Lee filas con los permisos del usuario (RLS). Devuelve filas planas (empresa/responsable/ceco como texto).
export async function leer(sb: SupabaseClient, q: ConsultaInput) {
  const t = TABLAS[q.tabla];
  if (!t) throw new Error(`Tabla no permitida: ${q.tabla}. Usa una de: ${Object.keys(TABLAS).join(', ')}`);
  const filtros = q.filtros || [];
  const pedidas = new Set([...(q.columnas?.length ? q.columnas : [...t.columnas, ...t.rel.map(r => r.alias)]), ...(q.agrupar_por || []).filter(c => c !== 'mes'), ...(q.sumar || [])]);
  if (q.agrupar_por?.includes('mes')) pedidas.add(t.fecha || 'fecha');
  for (const c of [...pedidas, ...filtros.map(f => f.columna), ...(q.orden ? [q.orden.columna] : [])]) {
    if (!columnaValida(q.tabla, c)) throw new Error(`Columna no permitida en ${q.tabla}: ${c}`);
  }
  const filtradasRel = new Set(filtros.map(f => f.columna).filter(c => relDe(q.tabla, c)));
  const partes = [...pedidas].filter(c => !relDe(q.tabla, c));
  for (const r of t.rel) {
    if (pedidas.has(r.alias) || filtradasRel.has(r.alias) || q.orden?.columna === r.alias) partes.push(`${r.alias}:${r.select}${filtradasRel.has(r.alias) ? '!inner' : ''}(${r.campo})`);
  }

  const tope = Math.min(q.limite || MAX_FILAS_CONSULTA, MAX_FILAS_CONSULTA);
  const filas: Record<string, unknown>[] = [];
  for (let desde = 0; desde < tope; desde += 1000) {
    let consulta = sb.from(q.tabla).select(partes.join(', '));
    for (const f of filtros) {
      const rel = relDe(q.tabla, f.columna);
      const col = rel ? `${rel.alias}.${rel.campo}` : f.columna;
      const v = f.valor as string;
      switch (f.operador) {
        case 'igual': consulta = consulta.eq(col, v); break;
        case 'distinto': consulta = consulta.neq(col, v); break;
        case 'mayor': consulta = consulta.gt(col, v); break;
        case 'mayor_igual': consulta = consulta.gte(col, v); break;
        case 'menor': consulta = consulta.lt(col, v); break;
        case 'menor_igual': consulta = consulta.lte(col, v); break;
        case 'contiene': consulta = consulta.ilike(col, `%${String(v ?? '').replace(/[%_]/g, '')}%`); break;
        case 'en_lista': consulta = consulta.in(col, Array.isArray(f.valor) ? f.valor : [f.valor]); break;
        case 'vacio': consulta = f.valor === false ? consulta.not(col, 'is', null) : consulta.is(col, null); break;
        default: throw new Error(`Operador no permitido: ${f.operador}`);
      }
    }
    if (q.orden && !relDe(q.tabla, q.orden.columna)) consulta = consulta.order(q.orden.columna, { ascending: !q.orden.descendente });
    const { data, error } = await consulta.range(desde, Math.min(desde + 1000, tope) - 1);
    if (error) throw new Error(error.message);
    filas.push(...(data as unknown as Record<string, unknown>[]));
    if (!data || data.length < 1000) break;
  }
  if (q.orden && relDe(q.tabla, q.orden.columna)) {
    const r = relDe(q.tabla, q.orden.columna)!; const signo = q.orden.descendente ? -1 : 1;
    const v = (f: Record<string, unknown>) => String((f[r.alias] as Record<string, unknown> | null)?.[r.campo] ?? '');
    filas.sort((a, b) => signo * v(a).localeCompare(v(b), 'es'));
  }
  return filas.map(f => {
    const plana: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(f)) {
      const rel = relDe(q.tabla, k);
      if (rel) { if (pedidas.has(k)) plana[k] = (v as Record<string, unknown> | null)?.[rel.campo] ?? null; }
      else plana[k] = v !== null && typeof v === 'object' ? JSON.stringify(v).slice(0, 400) : v;
    }
    return plana;
  });
}

// Agrupa y suma en la función (cifras exactas).
export function agrupar(filas: Record<string, unknown>[], por: string[], sumar: string[], colFecha = 'fecha') {
  const grupos = new Map<string, Record<string, unknown>>();
  for (const f of filas) {
    const llave = por.map(c => c === 'mes' ? String(f[colFecha] ?? '').slice(0, 7) : f[c] ?? '(vacío)');
    const k = JSON.stringify(llave);
    if (!grupos.has(k)) grupos.set(k, { ...Object.fromEntries(por.map((c, i) => [c, llave[i]])), cantidad: 0, ...Object.fromEntries(sumar.map(c => [`total_${c}`, 0])) });
    const g = grupos.get(k)!;
    g.cantidad = (g.cantidad as number) + 1;
    for (const c of sumar) g[`total_${c}`] = (g[`total_${c}`] as number) + (Number(f[c]) || 0);
  }
  return [...grupos.values()];
}

const hoyBogota = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Bogota' });

export const INSTRUCCIONES = `Conector de AM Holding: gestión financiera de la holding (AM SPORTS GROUP SAS, PRO INVESTMENTS GLOBAL SAS, PRONOVA CAPITAL SAS, FOR SEVEN MEDIA SAS y ARKO). Solo consulta: no aprueba, paga, edita ni borra (eso se hace en la app).
- Toda cifra sale de consultar_datos; nunca inventes datos. Para totales usa agrupar_por/sumar (sumas exactas).
- Ves exactamente lo que el usuario conectado puede ver en la app (sus permisos).
- Dinero: COP con separador de miles; ARKO maneja USD. Si moneda_pago tiene valor, esa es la moneda real del movimiento.
- En gastos, tipo 'Traslado' mueve plata entre cuentas (no es gasto real) y neutro=true no cuenta como gasto; lo que está 'Pendiente' tampoco suma (igual que el Dashboard). Exclúyelos al hablar de "gastos" salvo que los pidan.
- empresa, responsable y ceco son nombres: para filtrar por persona o empresa usa el operador "contiene".
- Fechas en AAAA-MM-DD. Usa mi_usuario para saber la fecha de hoy y quién está conectado.`;

// Un servidor MCP por solicitud (modo sin sesión): las herramientas usan el cliente del usuario.
export function crearServidor(sb: SupabaseClient, yo: { nombre: string; rol: string }) {
  const server = new McpServer({ name: 'am-holding', version: '1.0.0' }, { instructions: INSTRUCCIONES });
  const soloLectura = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  const texto = (obj: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(obj) }] });
  const error = (msg: string) => ({ isError: true, content: [{ type: 'text' as const, text: msg }] });

  server.registerTool('mi_usuario', {
    title: 'Usuario conectado',
    description: 'Quién está conectado (nombre y rol), la fecha de hoy en Bogotá y las tablas que se pueden consultar con sus columnas.',
    annotations: soloLectura,
  }, async () => texto({
    nombre: yo.nombre, rol: yo.rol, hoy: hoyBogota(),
    tablas: Object.fromEntries(Object.entries(TABLAS).map(([k, t]) => [k, { descripcion: t.desc, columnas: [...t.columnas, ...t.rel.map(r => r.alias)] }])),
  }));

  server.registerTool('consultar_datos', {
    title: 'Consultar datos de AM Holding',
    description: `Lee datos del sistema (solo lectura, con los permisos del usuario). Tablas: ${Object.entries(TABLAS).map(([k, t]) => `${k} (${t.desc})`).join('; ')}. Devuelve el total de filas y hasta ${MAX_FILAS_RESPUESTA} filas, o los grupos si se usa agrupar_por. "mes" en agrupar_por agrupa por AAAA-MM de la fecha.`,
    inputSchema: {
      tabla: z.enum(Object.keys(TABLAS) as [string, ...string[]]),
      columnas: z.array(z.string()).optional().describe('Columnas a traer. Vacío = todas las permitidas (ver mi_usuario).'),
      filtros: z.array(z.object({
        columna: z.string(),
        operador: z.enum(OPERADORES),
        valor: z.any().optional().describe('Texto, número, booleano o lista (para en_lista). Fechas en AAAA-MM-DD. Para "vacio": true = es vacío, false = no es vacío.'),
      })).optional(),
      orden: z.object({ columna: z.string(), descendente: z.boolean().optional() }).optional(),
      limite: z.number().int().positive().optional().describe(`Máximo de filas a leer (hasta ${MAX_FILAS_CONSULTA}).`),
      agrupar_por: z.array(z.string()).optional().describe('Columnas para agrupar (puede incluir "mes").'),
      sumar: z.array(z.string()).optional().describe('Columnas numéricas a sumar por grupo.'),
    },
    annotations: soloLectura,
  }, async (q: Record<string, unknown>) => {
    try {
      const consulta = q as unknown as ConsultaInput;
      let filas = await leer(sb, consulta);
      const agrupado = !!consulta.agrupar_por?.length;
      if (agrupado) filas = agrupar(filas, consulta.agrupar_por!, consulta.sumar || [], TABLAS[consulta.tabla].fecha);
      return texto({
        total_filas: filas.length, agrupado, filas: filas.slice(0, MAX_FILAS_RESPUESTA),
        ...(filas.length > MAX_FILAS_RESPUESTA ? { nota: `Solo se muestran ${MAX_FILAS_RESPUESTA} de ${filas.length}: acota con filtros o usa agrupar_por/sumar para totales.` } : {}),
      });
    } catch (e) {
      return error(e instanceof Error ? e.message : String(e));
    }
  });
  return server;
}

// Dirección pública de esta función y de sus metadatos OAuth (RFC 9728).
export function direcciones(supabaseUrl: string) {
  const base = supabaseUrl.replace(/\/$/, '');
  const recurso = `${base}/functions/v1/mcp`;
  return { recurso, metadatos: `${recurso}/.well-known/oauth-protected-resource`, autorizacion: `${base}/auth/v1` };
}

type Deps = {
  supabaseUrl: string;
  anonKey: string;
  // Valida el token y devuelve el cliente con los permisos del usuario, o null si no es válido.
  autenticar?: (token: string) => Promise<{ sb: SupabaseClient; yo: { nombre: string; rol: string } } | { sinPermiso: string } | null>;
};

export function crearHandler(deps: Deps) {
  const dir = direcciones(deps.supabaseUrl);
  const noAutorizado = (msg: string) => json({ error: 'invalid_token', error_description: msg }, 401, {
    'WWW-Authenticate': `Bearer resource_metadata="${dir.metadatos}"`,
  });

  const autenticar = deps.autenticar ?? (async (token: string) => {
    const sb = createClient(deps.supabaseUrl, deps.anonKey, {
      global: { headers: { Authorization: `Bearer ${token}` } }, auth: { persistSession: false },
    });
    const { data: { user } } = await sb.auth.getUser(token);
    if (!user) return null;
    const { data: yo } = await sb.from('usuarios').select('nombre, rol').eq('auth_user_id', user.id).maybeSingle();
    const { data: rolBase } = await sb.rpc('current_rol');
    const rol = (typeof rolBase === 'string' && rolBase) || ROLES_EQUIVALENTES[yo?.rol] || yo?.rol;
    if (!yo) return { sinPermiso: 'Tu cuenta no está vinculada a un usuario de AM Holding.' };
    if (!ROLES_CONECTOR.includes(rol)) return { sinPermiso: 'Tu rol no tiene acceso al conector de Claude.' };
    // Misma regla que el menú de la app: la matriz de Roles y permisos puede quitar el Asistente
    // ("ninguno") a un rol; sin ese permiso tampoco hay conector.
    const { data: filaRol } = await sb.from('roles').select('permisos').eq('codigo', yo.rol).maybeSingle();
    if (!tieneAsistente(filaRol?.permisos)) return { sinPermiso: 'Tu rol no tiene el permiso del Asistente (Roles y permisos).' };
    return { sb, yo: { nombre: yo.nombre, rol } };
  });

  return async (req: Request): Promise<Response> => {
    if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
    const ruta = new URL(req.url).pathname;
    // Metadatos del recurso protegido: le dicen a Claude dónde iniciar sesión (Supabase Auth).
    if (ruta.endsWith('/.well-known/oauth-protected-resource')) {
      return json({
        resource: dir.recurso,
        authorization_servers: [dir.autorizacion],
        bearer_methods_supported: ['header'],
        resource_name: 'AM Holding',
      });
    }

    const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim();
    if (!token) return noAutorizado('Inicia sesión con tu usuario de AM Holding.');
    let sesion;
    try { sesion = await autenticar(token); } catch (e) { console.error('mcp auth:', e); sesion = null; }
    if (!sesion) return noAutorizado('La sesión no es válida o venció.');
    if ('sinPermiso' in sesion) return json({ error: 'insufficient_scope', error_description: sesion.sinPermiso }, 403);

    try {
      const server = crearServidor(sesion.sb, sesion.yo);
      const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      await server.connect(transport);
      const resp = await transport.handleRequest(req);
      const headers = new Headers(resp.headers);
      for (const [k, v] of Object.entries(cors)) headers.set(k, v);
      return new Response(resp.body, { status: resp.status, headers });
    } catch (e) {
      console.error('mcp:', e);
      return json({ jsonrpc: '2.0', error: { code: -32603, message: 'Error interno del conector' }, id: null }, 500);
    }
  };
}

// En las pruebas (mcp_test.ts) se importa sin levantar el servidor.
if (!Deno.env.get('MCP_SIN_SERVIDOR')) {
  Deno.serve(crearHandler({ supabaseUrl: Deno.env.get('SUPABASE_URL')!, anonKey: Deno.env.get('SUPABASE_ANON_KEY')! }));
}
