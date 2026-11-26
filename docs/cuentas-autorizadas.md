# Cuentas autorizadas

El acceso al inventario lo decide una sola fuente: la tabla `public.cuentas_autorizadas` (columna `user_id` = UUID de Supabase Auth) y la
función `public.es_cuenta_autorizada()`. La usan las políticas RLS de todas las tablas, las políticas de Storage del bucket
`product-images`, las RPC `registrar_ajuste_fisico` y `renombrar_codigo_caja`, el trigger `capturar_codigos_movimiento` y la aplicación
(`lib/authorized-user.ts`, una consulta por solicitud). Todas las cuentas de la lista tienen los mismos permisos; no hay roles.

- La tabla no es accesible desde la API (RLS activa, sin grants): solo se modifica con una conexión administrativa.
- El registro público está desactivado (`enable_signup = false`; en Supabase Cloud: Authentication › Sign In / Providers › «Allow new
  users to sign up» apagado). Los usuarios se crean a mano en Authentication › Users.
- `movimientos` no guarda quién hizo cada movimiento; el Historial no distingue entre cuentas.

## Alta de una cuenta
1. Authentication › Users › Add user (correo + contraseña, «Auto Confirm User»). La contraseña la escribe la propia persona.
2. Con conexión administrativa: `insert into public.cuentas_autorizadas (user_id, referencia) select id, email from auth.users where email = '<correo>';`

## Baja de una cuenta
`delete from public.cuentas_autorizadas where user_id = '<uuid>';` (efecto inmediato en RLS, Storage y RPC) y, además, borrar o bloquear el
usuario en Authentication › Users para cerrar su sesión.

## Orden de despliegue
Migración `20261126000000_authorized_accounts.sql` **antes** que la aplicación: la app nueva llama a `es_cuenta_autorizada()`.
La app anterior sigue funcionando con la base migrada (la cuenta original queda sembrada).
