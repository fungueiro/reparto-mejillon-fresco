-- 06 · El socio solo recibe SUS datos del historial. (Aplicada en producción.)
--
-- Antes cargar_estado_patron devolvía el estado completo: cualquier socio
-- recibía en su navegador el historial (bolsas, correcciones, rechazos) de
-- todos los barcos. Ahora, en cada calidad:
--   · historial: solo los pedidos en los que aparece su barco, y de cada uno
--     solo SUS líneas y SUS rechazos (las líneas antiguas sin barcoId se
--     reconocen por el nombre del barco);
--   · rechazos (contadores "calidad:barco"): solo los suyos;
--   · se marca con _soloBarco para que la app nunca lo guarde como estado completo.
-- Lista (slots), flota, cierres y exclusiones siguen completos: la vista del
-- socio los necesita para calcular cuántas bolsas salen antes que él.
--
-- guardar_estado rechaza además cualquier estado marcado con _soloBarco, para
-- que un estado parcial nunca pueda sobrescribir el completo.

create or replace function public.estado_para_patron(p_data jsonb, p_barco_id text)
returns jsonb language sql stable set search_path to 'public' as $$
  with b as (
    select (select x->>'nombre' from jsonb_array_elements(coalesce(p_data->'barcos','[]'::jsonb)) x
             where x->>'id' = p_barco_id limit 1) as nombre
  )
  select case when p_data is null then null else
    p_data || jsonb_build_object(
      'listas', coalesce((
        select jsonb_object_agg(q.key, q.value || jsonb_build_object('historial', coalesce((
          select jsonb_agg(ped || jsonb_build_object('lineas', coalesce(l.ls, '[]'::jsonb),
                                                     'rechazados', coalesce(r.rs, '[]'::jsonb)) order by ord)
            from jsonb_array_elements(coalesce(q.value->'historial', '[]'::jsonb)) with ordinality h(ped, ord)
            cross join lateral (
              select jsonb_agg(x) ls from jsonb_array_elements(coalesce(ped->'lineas', '[]'::jsonb)) x, b
               where x->>'barcoId' = p_barco_id
                  or (x->>'barcoId' is null and b.nombre is not null and x->>'barcoNombre' = b.nombre)) l
            cross join lateral (
              select jsonb_agg(x) rs from jsonb_array_elements(coalesce(ped->'rechazados', '[]'::jsonb)) x
               where x->>'barcoId' = p_barco_id) r
           where l.ls is not null or r.rs is not null
        ), '[]'::jsonb)))
          from jsonb_each(coalesce(p_data->'listas', '{}'::jsonb)) q
      ), '{}'::jsonb),
      'rechazos', coalesce((
        select jsonb_object_agg(k, v) from jsonb_each(coalesce(p_data->'rechazos', '{}'::jsonb)) t(k, v)
         where split_part(k, ':', 2) = p_barco_id
      ), '{}'::jsonb),
      '_soloBarco', to_jsonb(p_barco_id))
  end;
$$;
revoke all on function public.estado_para_patron(jsonb, text) from public, anon, authenticated;

create or replace function public.cargar_estado_patron(p_barco_id text, p_pin text)
returns jsonb language plpgsql security definer set search_path to 'public' as $$
begin
  if not public.pin_valido(p_barco_id, p_pin) then
    raise exception 'acceso denegado' using errcode = '42501';
  end if;
  return public.estado_para_patron(
    public.estado_para_cliente((select data from public.estado where id = 'principal')), p_barco_id);
end; $$;

create or replace function public.guardar_estado(p_pass text, p_data jsonb)
returns boolean language plpgsql security definer set search_path to 'public', 'extensions' as $$
declare limpio jsonb;
begin
  if public.rol_de_pass(p_pass) is distinct from 'oficinista' then
    raise exception 'acceso denegado' using errcode = '42501';
  end if;
  -- Nuevo (06): nunca guardar el estado parcial de un socio.
  if p_data ? '_soloBarco' then
    raise exception 'estado parcial de socio: no se guarda' using errcode = '22023';
  end if;

  insert into public.pines_barco (barco_id, pin_hash, updated_at)
  select b->>'id', crypt(b->>'pin', gen_salt('bf')), now()
    from jsonb_array_elements(p_data->'barcos') b
   where coalesce(b->>'pin','') ~ '^\d{4}$'
  on conflict (barco_id) do update
       set pin_hash = excluded.pin_hash, updated_at = excluded.updated_at;

  limpio := jsonb_set(p_data, '{barcos}',
    coalesce((select jsonb_agg((b - 'pin' - 'tienePin') order by ord)
                from jsonb_array_elements(p_data->'barcos') with ordinality t(b, ord)),
             '[]'::jsonb));

  insert into public.estado (id, data, updated_at)
       values ('principal', limpio, now())
  on conflict (id) do update set data = excluded.data, updated_at = excluded.updated_at;
  return true;
end; $$;

-- Deshacer (vuelve a enviar el estado completo al socio):
-- create or replace function public.cargar_estado_patron(p_barco_id text, p_pin text)
-- returns jsonb language plpgsql security definer set search_path to 'public' as $$
-- begin
--   if not public.pin_valido(p_barco_id, p_pin) then
--     raise exception 'acceso denegado' using errcode = '42501';
--   end if;
--   return public.estado_para_cliente((select data from public.estado where id = 'principal'));
-- end; $$;
-- drop function if exists public.estado_para_patron(jsonb, text);
-- (la comprobación de _soloBarco en guardar_estado puede quedarse: no afecta a la oficina)
