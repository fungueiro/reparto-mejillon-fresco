-- 05 · Fotos para el recálculo EXACTO al corregir un pedido del historial.
--
-- Antes de cada pedido la app guarda una foto compacta de la lista de esa
-- calidad y las decisiones del pedido (solo los últimos 30 por calidad).
-- Sin esta migración las fotos solo viven en el navegador de la oficina
-- (localStorage) y, si se pierden, la corrección queda en "solo registro".
-- La app funciona igual con o sin ella.
--
-- Es aditiva: no toca guardar_estado ni la tabla estado, así que los socios
-- no descargan estas fotos en su refresco de cada 5 s. Solo oficina.
-- (Numerada 05 porque 03_pin_por_barco anuncia una 04 de cierre.)

create table if not exists public.fotos_pedido (
  id         text primary key,
  data       jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);
alter table public.fotos_pedido enable row level security;
revoke all on public.fotos_pedido from anon, authenticated;

create or replace function public.guardar_fotos_pedido(p_pass text, p_data jsonb)
returns boolean language plpgsql security definer set search_path to 'public' as $$
begin
  if public.rol_de_pass(p_pass) is distinct from 'oficinista' then
    raise exception 'acceso denegado' using errcode = '42501';
  end if;
  insert into public.fotos_pedido (id, data, updated_at)
  values ('principal', coalesce(p_data, '{}'::jsonb), now())
  on conflict (id) do update set data = excluded.data, updated_at = now();
  return true;
end; $$;

create or replace function public.cargar_fotos_pedido(p_pass text)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
begin
  if public.rol_de_pass(p_pass) is distinct from 'oficinista' then
    raise exception 'acceso denegado' using errcode = '42501';
  end if;
  return coalesce((select data from public.fotos_pedido where id = 'principal'), '{}'::jsonb);
end; $$;

revoke all on function public.guardar_fotos_pedido(text, jsonb) from public;
revoke all on function public.cargar_fotos_pedido(text)         from public;
grant execute on function public.guardar_fotos_pedido(text, jsonb) to anon, authenticated;
grant execute on function public.cargar_fotos_pedido(text)         to anon, authenticated;

-- Deshacer (la app sigue funcionando; las correcciones de pedidos sin foto
-- quedan en "solo registro"):
-- drop function if exists public.guardar_fotos_pedido(text, jsonb);
-- drop function if exists public.cargar_fotos_pedido(text);
-- drop table if exists public.fotos_pedido;
