-- =====================================================================================
-- Traslados con dos CECOs: el de SALIDA (ceco_id, como siempre) y el de ENTRADA (ceco_destino).
--
-- Correr COMPLETO en Supabase → SQL Editor ANTES de hacer merge del PR. Idempotente.
-- ceco_destino guarda el CÓDIGO del CECO (texto, sin llave foránea a propósito: una segunda
-- relación gastos→cecos volvería ambiguo el "cecos ( codigo )" que usa la app). Vacío = la
-- entrada usa el mismo CECO de la salida (todos los traslados que ya existen quedan igual).
-- =====================================================================================

alter table public.gastos add column if not exists ceco_destino text;

comment on column public.gastos.ceco_destino is
  'Solo Traslados: código del CECO del lado de entrada. NULL = el mismo de ceco_id.';

-- Verificación (solo lectura)
select column_name, data_type from information_schema.columns
where table_schema = 'public' and table_name = 'gastos' and column_name = 'ceco_destino';
