// Edge Function "mcp" — Conector de AM Holding para Claude (claude.ai / Claude Desktop).
//
// Servidor MCP remoto (Streamable HTTP). Etapa 1: consulta. Etapa 2: acciones (aprobar/devolver
// solicitudes, aprobar cuentas de cobro, registrar un gasto o ingreso) solo para Administrador y
// Coordinación Administrativa con el nivel "aprobar"/"editar" en Roles y permisos. Las acciones
// escriben con el token del usuario: RLS, los triggers (políticas, OFN, auditoría y
// notificaciones) aplican igual que en la app. Claude pide aprobación antes de cada acción.
//
// Cómo entra Claude: la persona agrega este conector en claude.ai → Claude la manda a iniciar
// sesión con su usuario de AM Holding (servidor OAuth 2.1 de Supabase Auth + página de
// consentimiento de la app, src/AutorizarConector.jsx) → Claude recibe un token de ESE usuario.
// Cada consulta se hace con ese token, así que RLS aplica igual que en la app: Claude nunca ve
// más de lo que ve esa persona.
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
// Roles base que pueden hacer acciones (mismos que canApprove / ROLES_ACCIONES del asistente).
export const ROLES_ACCIONES = ['Administrador', 'Coordinadora Administrativa'];
const NIVELES = ['ninguno', 'ver', 'editar', 'aprobar'];
// Nivel del rol en un módulo según la matriz; sin dato = el máximo, que para estos roles es "aprobar".
export const nivelModulo = (permisos: unknown, modulo: string) => {
  const v = (permisos as Record<string, unknown> | null)?.[modulo];
  return typeof v === 'string' && NIVELES.includes(v) ? v : 'aprobar';
};
const alcanza = (nivel: string, minimo: string) => NIVELES.indexOf(nivel) >= NIVELES.indexOf(minimo);
export type Permisos = { solicitudes: boolean; cuentasCobro: boolean; finanzas: boolean };
export const permisosAcciones = (rolBase: string, permisos: unknown): Permisos => {
  const base = ROLES_ACCIONES.includes(rolBase);
  return {
    solicitudes: base && alcanza(nivelModulo(permisos, 'solicitudes'), 'aprobar'),
    cuentasCobro: base && alcanza(nivelModulo(permisos, 'cuentasCobro'), 'aprobar'),
    finanzas: base && alcanza(nivelModulo(permisos, 'finanzas'), 'editar'),
  };
};
// Cuentas de cada empresa — mismo listado que cuentasPorEmpresa en App.js y el asistente.
const CUENTAS_POR_EMPRESA: Record<string, string[]> = {
  'AM SPORTS GROUP SAS': ['CUENTA BANCOLOMBIA', 'CUENTA BBVA'],
  'PRO INVESTMENTS GLOBAL SAS': ['CUENTA BANCOLOMBIA'],
  'PRONOVA CAPITAL SAS': ['CUENTA BANCOLOMBIA'],
  'FOR SEVEN MEDIA SAS': ['CUENTA BANCOLOMBIA'],
  'ARKO': ['JPMORGAN'],
  'CUBO': ['BANCOLOMBIA', 'ITAU', 'BTG', 'BBVA'],
};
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

const INSTRUCCIONES_BASE = `Conector de AM Holding: gestión financiera de la holding (AM SPORTS GROUP SAS, PRO INVESTMENTS GLOBAL SAS, PRONOVA CAPITAL SAS, FOR SEVEN MEDIA SAS y ARKO).
- Toda cifra sale de consultar_datos; nunca inventes datos. Para totales usa agrupar_por/sumar (sumas exactas).
- Ves exactamente lo que el usuario conectado puede ver en la app (sus permisos).
- Dinero: COP con separador de miles; ARKO maneja USD. Si moneda_pago tiene valor, esa es la moneda real del movimiento.
- En gastos, tipo 'Traslado' mueve plata entre cuentas (no es gasto real) y neutro=true no cuenta como gasto; lo que está 'Pendiente' tampoco suma (igual que el Dashboard). Exclúyelos al hablar de "gastos" salvo que los pidan.
- empresa, responsable y ceco son nombres: para filtrar por persona o empresa usa el operador "contiene".
- Fechas en AAAA-MM-DD. Usa mi_usuario para saber la fecha de hoy y quién está conectado.`;

const INSTRUCCIONES_ACCIONES = `
Acciones (según el rol; mi_usuario dice cuáles tiene):
- Antes de cualquier acción, identifica los registros exactos con consultar_datos (ids), muéstrale al usuario la lista (fecha, persona, tipo, valor, estado) y pídele que confirme en el chat. Nunca actúes por tu cuenta ni con datos inventados.
- Si falta un dato obligatorio (motivo de devolución, cuenta, CECO, valor, fecha, estado), pregúntalo.
- Después de la acción, informa exactamente lo que devolvió la herramienta (hechas y omitidas).
- Pagar, editar, eliminar, traslados y pagos a tercero no se pueden desde aquí: se hacen en la app.`;

export const instrucciones = (puedeActuar: boolean) => INSTRUCCIONES_BASE + (puedeActuar
  ? INSTRUCCIONES_ACCIONES
  : '\nSolo consulta: con este rol no se aprueba, paga, edita ni borra (eso se hace en la app).');
export const INSTRUCCIONES = instrucciones(false);

// Un servidor MCP por solicitud (modo sin sesión): las herramientas usan el cliente del usuario.
export type Yo = { id: string; nombre: string; rol: string; permisos: Permisos };
const SIN_ACCIONES: Permisos = { solicitudes: false, cuentasCobro: false, finanzas: false };

export function crearServidor(sb: SupabaseClient, yoEntrada: Omit<Yo, 'id' | 'permisos'> & Partial<Yo>) {
  const yo: Yo = { id: '', permisos: SIN_ACCIONES, ...yoEntrada };
  const puedeActuar = Object.values(yo.permisos).some(Boolean);
  const server = new McpServer({ name: 'am-holding', version: '1.1.0' }, { instructions: instrucciones(puedeActuar) });
  const soloLectura = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  const texto = (obj: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(obj) }] });
  const error = (msg: string) => ({ isError: true, content: [{ type: 'text' as const, text: msg }] });

  server.registerTool('mi_usuario', {
    title: 'Usuario conectado',
    description: 'Quién está conectado (nombre y rol), qué acciones puede hacer, la fecha de hoy en Bogotá y las tablas que se pueden consultar con sus columnas.',
    annotations: soloLectura,
  }, async () => texto({
    nombre: yo.nombre, rol: yo.rol, hoy: hoyBogota(),
    acciones: {
      aprobar_o_devolver_solicitudes: yo.permisos.solicitudes,
      aprobar_cuentas_cobro: yo.permisos.cuentasCobro,
      registrar_movimiento: yo.permisos.finanzas,
    },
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

  registrarAcciones(server, sb, yo, texto, error);
  return server;
}

// ── Etapa 2: acciones ───────────────────────────────────────────────────────────────────────
type Respuesta = ReturnType<typeof textoRespuesta>;
const textoRespuesta = (obj: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(obj) }] });

function registrarAcciones(server: McpServer, sb: SupabaseClient, yo: Yo,
  texto: (o: unknown) => Respuesta, error: (m: string) => Respuesta & { isError: boolean }) {
  const ejecutar = (fn: () => Promise<unknown>) => async () => {
    try { return texto(await fn()); } catch (e) { return error(e instanceof Error ? e.message : String(e)); }
  };
  const idsSchema = z.array(z.string()).min(1).max(50).describe('ids exactos (de consultar_datos).');

  // Aprobar (Pendiente → Aprobado) o devolver (Pendiente/Aprobado → Devuelto, con motivo):
  // los mismos campos que escribe handleChangeEstado en App.js.
  const cambiarSolicitudes = async (ids: string[], nuevo: 'Aprobado' | 'Devuelto', motivo?: string) => {
    const permitidos = nuevo === 'Aprobado' ? ['Pendiente'] : ['Pendiente', 'Aprobado'];
    const unicos = [...new Set(ids.map(String))];
    const { data, error: err } = await sb.from('solicitudes').select('id, estado, tipo, ofn, ofn_aprobacion').in('id', unicos);
    if (err) throw new Error(err.message);
    const filas = (data || []) as { id: string; estado: string; tipo: string; ofn: unknown; ofn_aprobacion: string | null }[];
    const hechas: string[] = []; const omitidas: string[] = [];
    for (const id of unicos) if (!filas.some(f => String(f.id) === id)) omitidas.push(`${id}: no existe o no tienes acceso`);
    for (const f of filas) {
      if (!permitidos.includes(f.estado)) { omitidas.push(`${f.id}: está en ${f.estado}`); continue; }
      if (nuevo === 'Aprobado' && f.ofn && f.ofn_aprobacion !== 'Aprobada') { omitidas.push(`${f.id}: es una Operación Financiera Noss sin aprobación de Gerencia Noss`); continue; }
      const ahora = new Date().toISOString();
      const patch: Record<string, unknown> = { estado: nuevo, updated_at: ahora, revisado_por_id: yo.id, revisado_at: ahora };
      if (nuevo === 'Devuelto') patch.motivo_devolucion = motivo;
      // eq('estado', …): si alguien la cambió mientras tanto, no se pisa. select('id'): detecta RLS.
      const { data: act, error: e2 } = await sb.from('solicitudes').update(patch).eq('id', f.id).eq('estado', f.estado).select('id');
      if (e2) omitidas.push(`${f.id}: ${e2.message}`);
      else if (!act?.length) omitidas.push(`${f.id}: no se pudo cambiar (sin permiso o cambió de estado)`);
      else hechas.push(String(f.id));
    }
    return { hechas: hechas.length, ids_hechos: hechas, omitidas };
  };

  if (yo.permisos.solicitudes) {
    server.registerTool('aprobar_solicitudes', {
      title: 'Aprobar solicitudes',
      description: 'Aprueba solicitudes que están Pendiente (Pendiente → Aprobado). No paga. Antes, muestra la lista al usuario y pide su confirmación en el chat.',
      inputSchema: { ids: idsSchema },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, async ({ ids }: { ids: string[] }) => ejecutar(() => cambiarSolicitudes(ids, 'Aprobado'))());

    server.registerTool('devolver_solicitudes', {
      title: 'Devolver solicitudes',
      description: 'Devuelve solicitudes Pendiente o Aprobado al colaborador (→ Devuelto) con un motivo que él verá. Antes, muestra la lista y el motivo al usuario y pide su confirmación.',
      inputSchema: { ids: idsSchema, motivo: z.string().min(3).max(1000).describe('Motivo de la devolución (lo verá el colaborador).') },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    }, async ({ ids, motivo }: { ids: string[]; motivo: string }) => ejecutar(() => cambiarSolicitudes(ids, 'Devuelto', motivo.trim()))());
  }

  if (yo.permisos.cuentasCobro) {
    server.registerTool('aprobar_cuentas_cobro', {
      title: 'Aprobar cuentas de cobro',
      description: 'Aprueba cuentas de cobro que están Pendiente (→ Aprobado). Antes, muestra la lista al usuario y pide su confirmación.',
      inputSchema: { ids: idsSchema },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, async ({ ids }: { ids: string[] }) => ejecutar(async () => {
      const unicos = [...new Set(ids.map(String))];
      const { data, error: err } = await sb.from('cuentas_cobro').update({ estado: 'Aprobado' }).in('id', unicos).eq('estado', 'Pendiente').select('id');
      if (err) throw new Error(err.message);
      const hechas = (data || []).map((f: { id: unknown }) => String(f.id));
      return { hechas: hechas.length, ids_hechos: hechas, omitidas: unicos.filter(i => !hechas.includes(i)).map(i => `${i}: no estaba Pendiente, no existe o no tienes permiso`) };
    })());
  }

  if (yo.permisos.finanzas) {
    server.registerTool('registrar_movimiento', {
      title: 'Registrar gasto o ingreso',
      description: `Registra UN Gasto o Ingreso en Finanzas, sin soportes (se adjuntan luego en la app). Empresas y cuentas: ${Object.entries(CUENTAS_POR_EMPRESA).map(([e, c]) => `${e}: ${c.join(' / ')}`).join('; ')}. El CECO debe existir y estar activo (tabla cecos; CECO-… para gastos, CEIN-… para ingresos). Antes, muestra el movimiento completo al usuario y pide su confirmación.`,
      inputSchema: {
        tipo: z.enum(['Gasto', 'Ingreso']),
        fecha: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('AAAA-MM-DD'),
        empresa: z.enum(Object.keys(CUENTAS_POR_EMPRESA) as [string, ...string[]]),
        cuenta: z.string(),
        ceco: z.string().describe('Código exacto del CECO, ej. CECO-013-GA.'),
        detalle: z.string().min(2).max(500),
        valor: z.number().positive(),
        estado: z.enum(['Pendiente', 'Pagado']),
        observaciones: z.string().max(1000).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    }, async (m: { tipo: 'Gasto' | 'Ingreso'; fecha: string; empresa: string; cuenta: string; ceco: string; detalle: string; valor: number; estado: string; observaciones?: string }) => ejecutar(async () => {
      if (Number.isNaN(Date.parse(m.fecha))) throw new Error('Fecha inválida (AAAA-MM-DD).');
      if (!CUENTAS_POR_EMPRESA[m.empresa]?.includes(m.cuenta)) throw new Error(`Cuenta inválida para ${m.empresa}. Opciones: ${(CUENTAS_POR_EMPRESA[m.empresa] || []).join(', ')}`);
      const tipoCeco = m.tipo === 'Ingreso' ? 'Ingreso' : 'Gasto';
      const [{ data: ceco }, { data: empresa }] = await Promise.all([
        sb.from('cecos').select('id, codigo, nombre, tipo, activo').eq('codigo', m.ceco).maybeSingle(),
        sb.from('empresas').select('id, nombre').eq('nombre', m.empresa).maybeSingle(),
      ]);
      if (!ceco || ceco.activo === false) throw new Error(`El CECO ${m.ceco} no existe o está inactivo.`);
      if (ceco.tipo !== tipoCeco) throw new Error(`El CECO ${m.ceco} es de tipo ${ceco.tipo}; para un ${m.tipo} usa uno de tipo ${tipoCeco}.`);
      if (!empresa) throw new Error(`No se encontró la empresa ${m.empresa}.`);
      const tabla = m.tipo === 'Ingreso' ? 'ingresos' : 'gastos';
      const { data, error: err } = await sb.from(tabla).insert({
        fecha: m.fecha, tipo: m.tipo, empresa_id: empresa.id, responsable_id: null, ceco_id: ceco.id,
        cuenta: m.cuenta, detalle: m.detalle.trim(), valor: m.valor, estado: m.estado,
        observaciones: [m.observaciones?.trim(), 'Registrado desde Claude (conector).'].filter(Boolean).join(' '),
      }).select('id').single();
      if (err) throw new Error(err.message);
      return { registrado: true, tabla, id: data?.id, resumen: `${m.tipo} ${m.estado} de ${m.valor} — ${m.detalle} (${m.empresa}, ${m.cuenta}, ${ceco.codigo})` };
    })());
  }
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
  autenticar?: (token: string) => Promise<{ sb: SupabaseClient; yo: Omit<Yo, 'id' | 'permisos'> & Partial<Yo> } | { sinPermiso: string } | null>;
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
    const { data: yo } = await sb.from('usuarios').select('id, nombre, rol').eq('auth_user_id', user.id).maybeSingle();
    const { data: rolBase } = await sb.rpc('current_rol');
    const rol = (typeof rolBase === 'string' && rolBase) || ROLES_EQUIVALENTES[yo?.rol] || yo?.rol;
    if (!yo) return { sinPermiso: 'Tu cuenta no está vinculada a un usuario de AM Holding.' };
    if (!ROLES_CONECTOR.includes(rol)) return { sinPermiso: 'Tu rol no tiene acceso al conector de Claude.' };
    // Misma regla que el menú de la app: la matriz de Roles y permisos puede quitar el Asistente
    // ("ninguno") a un rol; sin ese permiso tampoco hay conector.
    const { data: filaRol } = await sb.from('roles').select('permisos').eq('codigo', yo.rol).maybeSingle();
    if (!tieneAsistente(filaRol?.permisos)) return { sinPermiso: 'Tu rol no tiene el permiso del Asistente (Roles y permisos).' };
    return { sb, yo: { id: yo.id, nombre: yo.nombre, rol, permisos: permisosAcciones(rol, filaRol?.permisos) } };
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
