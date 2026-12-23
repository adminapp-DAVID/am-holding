import { describe, it, expect } from 'vitest';
import { esRutaConsentimiento, leerAuthorizationId, puedeUsarConector, describirAlcances } from './conectorClaude';

describe('conector de Claude', () => {
  it('reconoce la ruta de consentimiento', () => {
    expect(esRutaConsentimiento('/oauth/consent')).toBe(true);
    expect(esRutaConsentimiento('/oauth/consent/')).toBe(true);
    expect(esRutaConsentimiento('/')).toBe(false);
  });
  it('lee y valida authorization_id', () => {
    expect(leerAuthorizationId('?authorization_id=abc12345-XYZ')).toBe('abc12345-XYZ');
    expect(leerAuthorizationId('?authorization_id=<script>')).toBeNull();
    expect(leerAuthorizationId('')).toBeNull();
  });
  it('solo roles de gestión usan el conector', () => {
    expect(puedeUsarConector('Administrador')).toBe(true);
    expect(puedeUsarConector('Gerente')).toBe(true);
    expect(puedeUsarConector('Responsable')).toBe(false);
    expect(puedeUsarConector('Contadora')).toBe(false);
    expect(puedeUsarConector('Gerente', { asistente: 'ninguno' })).toBe(false);
    expect(puedeUsarConector('Gerente', { asistente: 'ver' })).toBe(true);
  });
  it('describe los alcances', () => {
    expect(describirAlcances('openid email custom')).toEqual(['Identificarte', 'Ver tu correo', 'custom']);
  });
});
