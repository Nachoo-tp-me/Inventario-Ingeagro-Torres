-- Cuentas autorizadas: sustituye el UUID único «cuenta compartida» por una lista de cuentas de Supabase Auth.
-- Sin cambios de datos de negocio (productos, existencias, ubicaciones, fotos y movimientos no se tocan).
--
-- Modelo: public.cuentas_autorizadas (user_id de auth.users) + public.es_cuenta_autorizada(). Cada política RLS (tablas y
-- Storage) y cada RPC/trigger que comparaba auth.uid() con el UUID fijo pasa a llamar a esa función. Las tres cuentas tienen
-- permisos idénticos; la cuenta original queda sembrada aquí. Las cuentas nuevas se dan de alta con un INSERT administrativo
-- (ver docs/cuentas-autorizadas.md); la tabla no es accesible desde la API (RLS activa, sin grants ni políticas).
-- Los cuerpos de las tres funciones son IDÉNTICOS a los vigentes (20260930060000, 20261020010000, 20261014010000) salvo la guarda.
-- El registro público de usuarios sigue desactivado en Supabase Auth (enable_signup = false): esta migración no lo toca.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

create table public.cuentas_autorizadas (
  user_id uuid primary key,
  referencia text,
  autorizada_en timestamptz not null default now()
);
alter table public.cuentas_autorizadas enable row level security;
revoke all on table public.cuentas_autorizadas from public, anon, authenticated;

insert into public.cuentas_autorizadas (user_id, referencia)
values ('d5211ae5-39c6-4365-ad35-e6f6bdcc8058'::uuid, 'cuenta original');

create function public.es_cuenta_autorizada()
returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.cuentas_autorizadas where user_id = (select auth.uid()));
$$;
revoke all on function public.es_cuenta_autorizada() from public, anon;
grant execute on function public.es_cuenta_autorizada() to authenticated;

-- Políticas de tablas (misma operación y mismo rol; solo cambia la condición).
alter policy "Cuenta Ingeagro lee categorias" on public.categorias
  using ((select public.es_cuenta_autorizada()));
alter policy "Cuenta Ingeagro lee productos" on public.productos
  using ((select public.es_cuenta_autorizada()));
alter policy "Cuenta Ingeagro lee torres" on public.torres
  using ((select public.es_cuenta_autorizada()));
alter policy "Cuenta Ingeagro lee compartimientos" on public.compartimientos
  using ((select public.es_cuenta_autorizada()));
alter policy "Cuenta Ingeagro lee inventario" on public.inventario
  using ((select public.es_cuenta_autorizada()));
alter policy "Cuenta Ingeagro lee movimientos" on public.movimientos
  using ((select public.es_cuenta_autorizada()));
alter policy "Cuenta Ingeagro lee estantes" on public.estantes
  using ((select public.es_cuenta_autorizada()));
alter policy "Cuenta Ingeagro lee codigos de ubicacion" on public.ubicacion_codigos
  using ((select public.es_cuenta_autorizada()));
alter policy "Cuenta Ingeagro lee cambios de codigo" on public.cambios_codigo_ubicacion
  using ((select public.es_cuenta_autorizada()));
alter policy "Cuenta Ingeagro crea productos" on public.productos
  with check ((select public.es_cuenta_autorizada()));
alter policy "Cuenta Ingeagro edita productos" on public.productos
  using ((select public.es_cuenta_autorizada()))
  with check ((select public.es_cuenta_autorizada()));
alter policy "Cuenta Ingeagro crea categorias" on public.categorias
  with check ((select public.es_cuenta_autorizada()));
-- Movimientos normales: conserva la restricción de tipo.
alter policy "Cuenta Ingeagro crea movimientos normales" on public.movimientos
  with check ((select public.es_cuenta_autorizada()) and tipo in ('entrada', 'retiro', 'traslado'));

-- Storage privado de fotografías (bucket product-images).
alter policy "Cuenta Ingeagro lee fotos de productos" on storage.objects
  using (bucket_id = 'product-images' and (select public.es_cuenta_autorizada()));
alter policy "Cuenta Ingeagro sube fotos de productos" on storage.objects
  with check (bucket_id = 'product-images' and (select public.es_cuenta_autorizada()));
alter policy "Cuenta Ingeagro reemplaza fotos de productos" on storage.objects
  using (bucket_id = 'product-images' and (select public.es_cuenta_autorizada()))
  with check (bucket_id = 'product-images' and (select public.es_cuenta_autorizada()));
alter policy "Cuenta Ingeagro elimina fotos de productos" on storage.objects
  using (bucket_id = 'product-images' and (select public.es_cuenta_autorizada()));

-- Funciones con guarda de identidad (CREATE OR REPLACE conserva propietario y privilegios).
create or replace function public.registrar_ajuste_fisico(
  p_producto_id uuid,
  p_compartimiento_id bigint,
  p_cantidad_fisica integer,
  p_cantidad_esperada integer
)
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actual integer;
  v_delta bigint;
  v_movimiento_id bigint;
begin
  if not (select public.es_cuenta_autorizada()) then
    raise exception 'No autorizado' using errcode = '42501';
  end if;

  if p_producto_id is null or p_compartimiento_id is null or
     p_cantidad_fisica is null or p_cantidad_fisica < 0 or
     p_cantidad_esperada is null or p_cantidad_esperada < 0 then
    raise exception 'Datos de ajuste inválidos' using errcode = '22023';
  end if;

  perform 1 from public.productos
   where id = p_producto_id
   for no key update;
  if not found then
    raise exception 'Producto inexistente' using errcode = '23503';
  end if;

  perform 1 from public.compartimientos where id = p_compartimiento_id;
  if not found then
    raise exception 'Compartimiento inexistente' using errcode = '23503';
  end if;

  select coalesce((
    select cantidad from public.inventario
     where producto_id = p_producto_id
       and compartimiento_id = p_compartimiento_id
  ), 0) into v_actual;

  if v_actual <> p_cantidad_esperada then
    raise exception 'El stock cambió' using errcode = 'PT409';
  end if;

  v_delta := p_cantidad_fisica::bigint - v_actual::bigint;
  if v_delta = 0 then
    return null;
  end if;
  if pg_catalog.abs(v_delta) > 2147483647 then
    raise exception 'Variación demasiado grande' using errcode = '22023';
  end if;

  insert into public.movimientos (
    producto_id, tipo, cantidad, origen_compartimiento_id,
    destino_compartimiento_id
  ) values (
    p_producto_id, 'ajuste', pg_catalog.abs(v_delta)::integer,
    case when v_delta < 0 then p_compartimiento_id end,
    case when v_delta > 0 then p_compartimiento_id end
  ) returning id into v_movimiento_id;

  return v_movimiento_id;
end;
$$;

create or replace function public.renombrar_codigo_caja(
  p_ubicacion_id bigint,
  p_codigo_esperado text,
  p_codigo_nuevo text
)
returns table (ubicacion_id bigint, estante_id smallint, codigo text, sin_cambios boolean)
language plpgsql security definer set search_path = '' as $$
declare
  v_caja public.compartimientos%rowtype;
  v_esperado text;
  v_nuevo text;
begin
  if not (select public.es_cuenta_autorizada()) then
    raise exception 'No autorizado' using errcode = '42501';
  end if;
  if p_ubicacion_id is null or p_ubicacion_id <= 0 or p_codigo_esperado is null or p_codigo_nuevo is null then
    raise exception 'Datos de renombrado inválidos' using errcode = '22023';
  end if;
  -- Misma normalización ASCII y formato que la restricción aprobada del Bloque 1.
  v_esperado := pg_catalog.upper(pg_catalog.btrim(p_codigo_esperado) collate "C");
  v_nuevo := pg_catalog.upper(pg_catalog.btrim(p_codigo_nuevo) collate "C");
  if v_esperado collate "C" !~ '^[A-Z0-9][A-Z0-9_-]{0,23}$' or
     v_nuevo collate "C" !~ '^[A-Z0-9][A-Z0-9_-]{0,23}$' or
     v_nuevo collate "C" ~ '^C[0-9]+$' then
    raise exception 'Código inválido o reservado para torres' using errcode = '22023';
  end if;

  select c.* into v_caja from public.compartimientos as c
    where c.id = p_ubicacion_id for update;
  if not found then
    raise exception 'Ubicación inexistente' using errcode = '23503';
  end if;
  if v_caja.tipo <> 'caja' then
    raise exception 'Solo se pueden renombrar cajas' using errcode = '22023';
  end if;
  -- Comprobar después del bloqueo, incluso cuando el código nuevo ya coincide.
  if v_caja.codigo is distinct from v_esperado then
    raise exception 'El código cambió; actualiza la ubicación' using errcode = 'PT409';
  end if;
  if v_nuevo = v_caja.codigo then
    return query select v_caja.id, v_caja.estante_id, v_caja.codigo, true;
    return;
  end if;

  -- Reserva global, recuperación de aliases propios y auditoría: triggers existentes.
  -- Una colisión de código revierte esta actualización y cualquier fila de auditoría.
  update public.compartimientos as c set codigo = v_nuevo where c.id = v_caja.id;
  return query select v_caja.id, v_caja.estante_id, v_nuevo, false;
end;
$$;

create or replace function public.capturar_codigos_movimiento()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  -- Evitar lecturas privilegiadas antes de que RLS rechace a otra identidad.
  -- El propietario administrativo sigue pudiendo operar sin JWT.
  if current_setting('role') in ('anon', 'authenticated') and
     not (select public.es_cuenta_autorizada()) then
    raise exception 'No autorizado' using errcode = '42501';
  end if;
  -- SHARE impide cambiar el código durante la captura. Orden fijo para ambos
  -- extremos; no cambia el bloqueo por producto del motor de inventario.
  perform 1 from public.compartimientos
    where id in (new.origen_compartimiento_id, new.destino_compartimiento_id)
    order by id for share;
  new.codigo_origen := null;
  new.codigo_destino := null;
  if new.origen_compartimiento_id is not null then
    select codigo into new.codigo_origen from public.compartimientos
      where id = new.origen_compartimiento_id;
    if not found then
      raise exception 'Ubicación de origen inexistente' using errcode = '23503';
    end if;
  end if;
  if new.destino_compartimiento_id is not null then
    select codigo into new.codigo_destino from public.compartimientos
      where id = new.destino_compartimiento_id;
    if not found then
      raise exception 'Ubicación de destino inexistente' using errcode = '23503';
    end if;
  end if;
  return new;
end;
$$;

commit;
