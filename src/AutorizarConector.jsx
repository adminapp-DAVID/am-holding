// Página de consentimiento del conector de Claude (servidor OAuth 2.1 de Supabase Auth).
// Claude manda aquí a la persona con ?authorization_id=…; si no ha iniciado sesión, entra con su
// usuario de AM Holding y luego decide Permitir o Cancelar. Al permitir, Supabase devuelve a
// Claude un token de ESE usuario: el conector (Edge Function "mcp") consulta con sus permisos.
import React, { useCallback, useEffect, useState } from 'react';
import { ShieldCheck, Loader2 } from 'lucide-react';
import { supabase } from './supabaseClient';
import { leerAuthorizationId, puedeUsarConector, describirAlcances } from './conectorClaude';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Card, CardHeader, CardTitle, CardDescription, CardContent, CardFooter } from '@/components/ui/card';
import logoAmHolding from './assets/logos/logo-am-holding.png';

const AutorizarConector = () => {
  const authorizationId = leerAuthorizationId(window.location.search);
  const [estado, setEstado] = useState('cargando'); // cargando | login | decidir | sinRol | redirigiendo | error
  const [detalle, setDetalle] = useState(null);
  const [perfil, setPerfil] = useState(null);
  const [error, setError] = useState('');
  const [email, setEmail] = useState('');
  const [clave, setClave] = useState('');
  const [trabajando, setTrabajando] = useState(false);

  const cargar = useCallback(async () => {
    if (!authorizationId) { setEstado('error'); setError('El enlace de autorización no es válido. Vuelve a conectar desde Claude.'); return; }
    const { data: { session } } = await supabase.auth.getSession();
    if (!session) { setEstado('login'); return; }
    const [{ data: yo }, { data: rolBase }] = await Promise.all([
      supabase.from('usuarios').select('nombre, rol').eq('auth_user_id', session.user.id).maybeSingle(),
      supabase.rpc('current_rol'),
    ]);
    const { data: filaRol } = yo ? await supabase.from('roles').select('permisos').eq('codigo', yo.rol).maybeSingle() : { data: null };
    setPerfil({ nombre: yo?.nombre || session.user.email, correo: session.user.email });
    const { data, error: err } = await supabase.auth.oauth.getAuthorizationDetails(authorizationId);
    if (err) { setEstado('error'); setError('No se pudo leer la solicitud de Claude: ' + err.message); return; }
    if (data && 'redirect_url' in data && !('authorization_id' in data)) { setEstado('redirigiendo'); window.location.href = data.redirect_url; return; }
    setDetalle(data);
    setEstado(yo && puedeUsarConector(rolBase, filaRol?.permisos) ? 'decidir' : 'sinRol');
  }, [authorizationId]);

  useEffect(() => { cargar(); }, [cargar]);

  const entrarConClave = async (e) => {
    e.preventDefault();
    setTrabajando(true); setError('');
    const { error: err } = await supabase.auth.signInWithPassword({ email: email.trim(), password: clave });
    setTrabajando(false);
    if (err) { setError('Correo o contraseña incorrectos.'); return; }
    setEstado('cargando'); cargar();
  };
  const entrarConGoogle = async () => {
    setError('');
    const { error: err } = await supabase.auth.signInWithOAuth({ provider: 'google', options: { redirectTo: window.location.href, queryParams: { prompt: 'select_account' } } });
    if (err) setError('No se pudo iniciar sesión con Google: ' + err.message);
  };
  const decidir = async (permitir) => {
    setTrabajando(true); setError('');
    const fn = permitir ? supabase.auth.oauth.approveAuthorization : supabase.auth.oauth.denyAuthorization;
    const { data, error: err } = await fn.call(supabase.auth.oauth, authorizationId, { skipBrowserRedirect: true });
    if (err) { setTrabajando(false); setError('No se pudo completar: ' + err.message); return; }
    setEstado('redirigiendo');
    window.location.href = data.redirect_url;
  };
  const otraCuenta = async () => { await supabase.auth.signOut(); setPerfil(null); setEstado('login'); };

  return (
    <div className="flex min-h-screen items-center justify-center bg-background px-4 py-10">
      <Card className="w-full max-w-md">
        <CardHeader>
          <img src={logoAmHolding} alt="AM Holding" className="mb-2 h-10 w-auto self-start" />
          <CardTitle className="flex items-center gap-2"><ShieldCheck size={18} className="text-primary" /> Conectar con Claude</CardTitle>
          <CardDescription>Claude podrá consultar la información de AM Holding que tu usuario puede ver y, si tu rol lo permite, aprobar o devolver solicitudes, aprobar cuentas de cobro y registrar gastos o ingresos. Antes de cada acción te pide confirmación. No paga, edita ni borra.</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {(estado === 'cargando' || estado === 'redirigiendo') && (
            <p className="m-0 flex items-center gap-2 text-sm text-muted-foreground"><Loader2 size={16} className="animate-spin" /> {estado === 'cargando' ? 'Cargando…' : 'Volviendo a Claude…'}</p>
          )}
          {estado === 'login' && (
            <form onSubmit={entrarConClave} className="flex flex-col gap-3">
              <p className="m-0 text-sm">Inicia sesión con tu usuario de AM Holding.</p>
              <Button type="button" variant="outline" onClick={entrarConGoogle}>Continuar con Google</Button>
              <div className="flex flex-col gap-1"><Label htmlFor="ac-email">Correo</Label><Input id="ac-email" type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} required /></div>
              <div className="flex flex-col gap-1"><Label htmlFor="ac-clave">Contraseña</Label><Input id="ac-clave" type="password" autoComplete="current-password" value={clave} onChange={(e) => setClave(e.target.value)} required /></div>
              <Button type="submit" disabled={trabajando}>{trabajando ? 'Entrando…' : 'Entrar'}</Button>
            </form>
          )}
          {(estado === 'decidir' || estado === 'sinRol') && detalle && (
            <div className="flex flex-col gap-2 text-sm">
              <p className="m-0"><strong>{detalle.client?.name || 'Claude'}</strong> quiere acceder como <strong>{perfil?.nombre}</strong> ({perfil?.correo}).</p>
              {describirAlcances(detalle.scope).length > 0 && (
                <ul className="m-0 pl-5 text-muted-foreground">{describirAlcances(detalle.scope).map(a => <li key={a}>{a}</li>)}</ul>
              )}
              {estado === 'sinRol' && <p className="m-0 font-semibold text-destructive">Tu rol no tiene acceso al conector de Claude: es para quienes tienen permiso de usar el Asistente.</p>}
            </div>
          )}
          {error && <p className="m-0 text-sm font-semibold text-destructive">{error}</p>}
        </CardContent>
        {(estado === 'decidir' || estado === 'sinRol') && (
          <CardFooter className="flex-wrap">
            {estado === 'decidir' && <Button onClick={() => decidir(true)} disabled={trabajando}>Permitir</Button>}
            <Button variant="outline" onClick={() => decidir(false)} disabled={trabajando}>Cancelar</Button>
            <Button variant="ghost" onClick={otraCuenta} disabled={trabajando}>Usar otra cuenta</Button>
          </CardFooter>
        )}
      </Card>
    </div>
  );
};

export default AutorizarConector;
