import { describe, expect, it } from 'vitest';
import { filasContabilidad, filtrarFilas, ordenarFilas, agruparFilas, nombreMes, totalesPorMoneda, tipoArchivo, FILTRO_CONTABILIDAD } from './contabilidad';

const registros = [
  { _origen: 'gasto', id: 1, fecha: '2026-10-05', empresa: 'AM', cuenta: 'Bancolombia', detalle: 'Arriendo octubre', tipo: 'Gasto', valor: 4500000, cantidadSoportes: 2 },
  { _origen: 'gasto', id: 2, fecha: '2026-09-20', empresa: 'PRONOVA', cuenta: 'Davivienda', detalle: 'Nómina', tipo: 'Gasto', valor: 8200000, cantidadSoportes: 0 },
  { _origen: 'gasto', id: 3, fecha: '2026-10-06', empresa: 'AM', cuentaSalida: 'Bancolombia', tipo: 'Traslado', valor: 2000000, _ladoTraslado: 'salida', cuenta: 'Bancolombia' },
  { _origen: 'gasto', id: 3, fecha: '2026-10-06', empresa: 'PRONOVA', cuenta: 'Davivienda', tipo: 'Traslado', valor: 2000000, _ladoTraslado: 'entrada' },
  { _origen: 'ingreso', id: 9, fecha: '2025-12-01', empresa: 'AM', cuenta: 'Bancolombia', detalle: 'Pago cliente', tipo: 'Ingreso', valor: 12000000, cantidadSoportes: 1, moneda: 'USD' },
];
const filas = filasContabilidad(registros);

describe('contabilidad', () => {
  it('un traslado queda una sola vez, con su cuenta de salida', () => {
    expect(filas).toHaveLength(4);
    expect(filas.find(f => f.tipo === 'Traslado')).toMatchObject({ cuenta: 'Bancolombia', empresa: 'AM', conExcel: true, soportes: 1 });
    expect(filas.find(f => f.id === 9)).toMatchObject({ entidadTipo: 'ingreso', anio: '2025', mes: '2025-12' });
  });

  it('filtra por empresa, cuenta, año, mes, texto y soportes', () => {
    const f = (patch) => filtrarFilas(filas, { ...FILTRO_CONTABILIDAD, ...patch }).map(x => x.id);
    expect(f({ empresa: 'AM' })).toEqual([1, 3, 9]);
    expect(f({ cuenta: 'Davivienda' })).toEqual([2]);
    expect(f({ anio: '2026', mes: '10' })).toEqual([1, 3]);
    expect(f({ texto: 'nomina' })).toEqual([2]);
    expect(f({ soloConSoportes: true })).toEqual([1, 3, 9]);
    expect(f({ desde: '2026-10-01', hasta: '2026-10-05' })).toEqual([1]);
  });

  it('ordena ascendente y descendente', () => {
    expect(ordenarFilas(filas, 'fecha', 'desc').map(x => x.id)).toEqual([3, 1, 2, 9]);
    expect(ordenarFilas(filas, 'fecha', 'asc').map(x => x.id)).toEqual([9, 2, 1, 3]);
    expect(ordenarFilas(filas, 'valor', 'desc').map(x => x.id)).toEqual([9, 2, 1, 3]);
  });

  it('agrupa por mes, año, empresa y cuenta', () => {
    const porMes = agruparFilas(ordenarFilas(filas), 'mes', 'desc');
    expect(porMes.map(g => g.titulo)).toEqual(['Octubre 2026', 'Septiembre 2026', 'Diciembre 2025']);
    expect(agruparFilas(filas, 'anio', 'asc').map(g => g.titulo)).toEqual(['2025', '2026']);
    expect(agruparFilas(filas, 'empresa').map(g => g.titulo)).toEqual(['AM', 'PRONOVA']);
    expect(agruparFilas(filas, 'cuenta').map(g => g.titulo)).toContain('AM · Bancolombia');
    expect(agruparFilas(filas, 'ninguno')[0].filas).toHaveLength(4);
  });

  it('el Excel de la solicitud de origen cuenta como soporte', () => {
    const conSol = filasContabilidad([{ _origen: 'gasto', id: 5, fecha: '2026-10-01', solicitudOrigenId: 's1', cantidadSoportes: 1 }], (id) => id === 's1');
    expect(conSol[0]).toMatchObject({ soportes: 2, conExcel: true });
  });

  it('utilidades', () => {
    expect(nombreMes('2026-03')).toBe('Marzo 2026');
    expect(totalesPorMoneda(filas, x => x.moneda || 'COP')).toEqual({ COP: 14700000, USD: 12000000 });
    expect(tipoArchivo('Factura.PDF')).toBe('pdf');
    expect(tipoArchivo('foto.jpeg')).toBe('imagen');
    expect(tipoArchivo('x.docx')).toBe('otro');
  });
});

describe('coherencia con Finanzas', () => {
  const getMoneda = (e) => (e === 'ARKO' ? 'USD' : 'COP');
  it('monedaDeMovimiento: moneda_pago manda; traslados por empresa de cada lado', () => {
    const { monedaDeMovimiento } = require('./contabilidad');
    expect(monedaDeMovimiento({ tipo: 'Reembolso', empresa: 'PRONOVA CAPITAL SAS', moneda: 'USD' }, getMoneda)).toBe('USD');
    expect(monedaDeMovimiento({ tipo: 'Gasto', empresa: 'ARKO' }, getMoneda)).toBe('USD');
    expect(monedaDeMovimiento({ tipo: 'Traslado', _ladoTraslado: 'entrada', empresa: 'ARKO', _empresaOrigen: 'PRONOVA CAPITAL SAS' }, getMoneda)).toBe('USD');
    expect(monedaDeMovimiento({ tipo: 'Traslado', _ladoTraslado: 'entrada', empresa: 'Empresa Externa', _empresaOrigen: 'ARKO' }, getMoneda)).toBe('USD');
    expect(monedaDeMovimiento({ tipo: 'Traslado', empresa: 'ARKO', moneda: 'COP' }, getMoneda)).toBe('USD');
  });
  it('filas llevan estado/neutro, se filtran y los totales no mezclan clases', () => {
    const { resumenPorClase } = require('./contabilidad');
    const regs = [
      { _origen: 'ingreso', id: 1, tipo: 'Ingreso', empresa: 'X', valor: 100, estado: 'Recibido' },
      { _origen: 'gasto', id: 2, tipo: 'Gasto', empresa: 'X', valor: 40, estado: 'Pagado' },
      { _origen: 'gasto', id: 3, tipo: 'Gasto', empresa: 'X', valor: 7, estado: 'Pendiente' },
      { _origen: 'gasto', id: 4, tipo: 'Pago a Tercero', empresa: 'X', valor: 9, neutro: true },
      { _origen: 'gasto', id: 5, tipo: 'Traslado', empresa: 'X', valor: 30, _ladoTraslado: 'salida' },
      { _origen: 'gasto', id: 5, tipo: 'Traslado', empresa: 'ARKO', valor: 1, _ladoTraslado: 'entrada' },
    ];
    const f = filasContabilidad(regs, () => false, getMoneda);
    expect(f).toHaveLength(5);
    expect(filtrarFilas(f, { ...FILTRO_CONTABILIDAD, estado: 'Pendiente' }).map(x => x.id)).toEqual([3]);
    expect(filtrarFilas(f, { ...FILTRO_CONTABILIDAD, estado: 'Neutro' }).map(x => x.id)).toEqual([4]);
    expect(resumenPorClase(f, x => x.moneda)).toEqual({ ingreso: { COP: 100 }, gasto: { COP: 40 }, traslado: { COP: 30 }, sinSumar: 2 });
  });
});
