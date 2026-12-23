// Conector de Claude (Edge Function "mcp"): lógica pura de la página de consentimiento OAuth
// (src/AutorizarConector.jsx). Supabase Auth manda a la persona a /oauth/consent?authorization_id=…
// cuando agrega el conector en claude.ai.

// Ruta configurada en Supabase → Authentication → OAuth Server → Authorization path.
export const RUTA_CONSENTIMIENTO = '/oauth/consent';

// Mismos roles base que ROLES_CONECTOR en supabase/functions/mcp/index.ts.
export const ROLES_CONECTOR = ['Administrador', 'Coordinadora Administrativa', 'Gerente'];

export const esRutaConsentimiento = (pathname) => String(pathname || '').replace(/\/+$/, '') === RUTA_CONSENTIMIENTO;

export const leerAuthorizationId = (search) => {
  const id = new URLSearchParams(search || '').get('authorization_id');
  return id && /^[A-Za-z0-9_-]{8,200}$/.test(id) ? id : null;
};

// Igual que el Asistente: rol base permitido y la matriz de Roles y permisos no le quitó el
// módulo "asistente" (nivel "ninguno").
export const puedeUsarConector = (rolBase, permisos) => ROLES_CONECTOR.includes(rolBase) && permisos?.asistente !== 'ninguno';

// Permisos (scopes) pedidos por el cliente, en palabras.
export const describirAlcances = (scope) => {
  const nombres = { openid: 'Identificarte', email: 'Ver tu correo', profile: 'Ver tu nombre' };
  return String(scope || '').split(/\s+/).filter(Boolean).map(s => nombres[s] || s);
};
