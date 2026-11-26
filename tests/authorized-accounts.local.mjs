// Cuentas autorizadas (tabla + es_cuenta_autorizada) en PostgreSQL REAL desechable, con TODAS las migraciones.
// Requisitos: Node >=22 y binarios PostgreSQL (PG_LOCAL_BIN). node --test tests/authorized-accounts.local.mjs
// Comprueba que las tres cuentas tienen permisos idénticos y que anónimos, ajenos y cuentas retiradas siguen rechazados.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { startCluster } from "./helpers/pg-local.mjs";

const ORIGINAL = "d5211ae5-39c6-4365-ad35-e6f6bdcc8058";
const NUEVA_1 = "11111111-aaaa-4aaa-8aaa-111111111111";
const NUEVA_2 = "22222222-bbbb-4bbb-8bbb-222222222222";
const AJENA = "99999999-cccc-4ccc-8ccc-999999999999";
const RETIRADA = "88888888-dddd-4ddd-8ddd-888888888888";
const labels = JSON.stringify([..."AB"].flatMap(g => Array.from({ length: 12 }, (_, i) => `${g}${i + 1}`)));

// Cada operación se ejecuta en su propio subbloque: se registra «ok» o el SQLSTATE y el escenario continúa.
function escenario(role, uid) {
  const claim = uid ? `set local "request.jwt.claim.sub"='${uid}';` : "";
  return `
begin;
create temp table r(k text, v text); grant all on r to anon, authenticated;
set local role ${role}; ${claim}
do $$
declare
  caja bigint; torre bigint; prod uuid := gen_random_uuid(); cat uuid; cod text; n bigint; ok boolean;
begin
  -- Los identificadores se preparan como propietario (RLS no aplica); las operaciones medidas van como el rol del caso.
  reset role;
  select id, codigo into caja, cod from public.compartimientos where tipo='caja' order by id limit 1;
  select id into torre from public.compartimientos where codigo='C111';
  select id into cat from public.categorias where nombre='Otros';
  insert into public.productos(id,nombre,categoria_id) values (prod,'PRODUCTO DE PRUEBA '||prod::text,cat);
  insert into public.inventario(producto_id,compartimiento_id,cantidad) values (prod,torre,10);
  set local role ${role};

  begin select count(*) into n from public.productos; insert into r values ('lee productos', n::text);
  exception when others then insert into r values ('lee productos', sqlstate); end;
  begin select count(*) into n from public.inventario; insert into r values ('lee inventario', n::text);
  exception when others then insert into r values ('lee inventario', sqlstate); end;
  begin select count(*) into n from public.movimientos; insert into r values ('lee movimientos', n::text);
  exception when others then insert into r values ('lee movimientos', sqlstate); end;
  begin select count(*) into n from public.estantes; insert into r values ('lee estantes', n::text);
  exception when others then insert into r values ('lee estantes', sqlstate); end;
  begin select count(*) into n from public.categorias; insert into r values ('lee categorias', n::text);
  exception when others then insert into r values ('lee categorias', sqlstate); end;
  begin insert into public.categorias(nombre) values ('Cat '||gen_random_uuid()::text); insert into r values ('crea categoria','ok');
  exception when others then insert into r values ('crea categoria', sqlstate); end;
  begin insert into public.productos(id,nombre,categoria_id) values (gen_random_uuid(),'NUEVO '||gen_random_uuid()::text,cat); insert into r values ('crea producto','ok');
  exception when others then insert into r values ('crea producto', sqlstate); end;
  begin update public.productos set nombre = nombre || ' (ed)' where id = prod;
    get diagnostics n = row_count; insert into r values ('edita producto', case when n = 1 then 'ok' else 'sin-filas' end);
  exception when others then insert into r values ('edita producto', sqlstate); end;
  begin insert into public.movimientos(solicitud_id,producto_id,tipo,cantidad,destino_compartimiento_id) values (gen_random_uuid(),prod,'entrada',5,caja); insert into r values ('entrada','ok');
  exception when others then insert into r values ('entrada', sqlstate); end;
  begin insert into public.movimientos(solicitud_id,producto_id,tipo,cantidad,origen_compartimiento_id,destino_compartimiento_id) values (gen_random_uuid(),prod,'traslado',2,torre,caja); insert into r values ('traslado','ok');
  exception when others then insert into r values ('traslado', sqlstate); end;
  begin insert into public.movimientos(solicitud_id,producto_id,tipo,cantidad,origen_compartimiento_id) values (gen_random_uuid(),prod,'retiro',1,caja); insert into r values ('retiro','ok');
  exception when others then insert into r values ('retiro', sqlstate); end;
  begin perform public.registrar_ajuste_fisico(prod, caja, 20, (select coalesce(sum(cantidad),0)::int from public.inventario where producto_id=prod and compartimiento_id=caja)); insert into r values ('ajuste fisico','ok');
  exception when others then insert into r values ('ajuste fisico', sqlstate); end;
  begin perform * from public.renombrar_codigo_caja(caja, cod, 'ZZ'||(random()*1000)::int::text); insert into r values ('renombra caja','ok');
  exception when others then insert into r values ('renombra caja', sqlstate); end;
  begin insert into public.inventario(producto_id,compartimiento_id,cantidad) values (prod,torre,1); insert into r values ('inventario directo','ok');
  exception when others then insert into r values ('inventario directo', sqlstate); end;
  begin insert into storage.objects(bucket_id,name) values ('product-images','x/'||gen_random_uuid()::text||'.webp'); insert into r values ('foto sube','ok');
  exception when others then insert into r values ('foto sube', sqlstate); end;
  begin select count(*) into n from storage.objects where bucket_id='product-images'; insert into r values ('foto lee', n::text);
  exception when others then insert into r values ('foto lee', sqlstate); end;
  begin delete from storage.objects where bucket_id='product-images'; get diagnostics n = row_count; insert into r values ('foto elimina', n::text);
  exception when others then insert into r values ('foto elimina', sqlstate); end;
  begin select count(*) into n from public.cuentas_autorizadas; insert into r values ('lee cuentas_autorizadas', n::text);
  exception when others then insert into r values ('lee cuentas_autorizadas', sqlstate); end;
  begin insert into public.cuentas_autorizadas(user_id) values (gen_random_uuid()); insert into r values ('se autoasigna acceso','ok');
  exception when others then insert into r values ('se autoasigna acceso', sqlstate); end;
  begin insert into r values ('es_cuenta_autorizada', public.es_cuenta_autorizada()::text);
  exception when others then insert into r values ('es_cuenta_autorizada', sqlstate); end;
end $$;
select json_object_agg(k, v) from r;
rollback;`;
}

test("tres cuentas con permisos idénticos; anónimos, ajenos y cuentas retiradas rechazados", async t => {
  const cluster = await startCluster(t, "cuentas");
  try {
    await cluster.migrate("cuentas");
    cluster.psqlFile("cuentas", "supabase/provisioning/provision_estantes_cajas.sql", { confirmo: "APROVISIONAR_24_CAJAS", etiquetas: labels });
    const db = "cuentas";
    cluster.sql(db, `grant usage on schema storage to authenticated, anon; grant all on storage.objects to authenticated, anon;
      insert into public.cuentas_autorizadas(user_id, referencia) values ('${NUEVA_1}','nueva 1'),('${NUEVA_2}','nueva 2'),('${RETIRADA}','a retirar');
      delete from public.cuentas_autorizadas where user_id = '${RETIRADA}';`);
    const correr = (role, uid) => JSON.parse(cluster.sql(db, escenario(role, uid)).split("\n").filter(l => l.startsWith("{")).pop());

    await t.test("la cuenta original y las dos nuevas pueden hacer exactamente lo mismo", () => {
      const esperado = {
        "lee productos": "1", "lee inventario": "1", "lee estantes": "6", "crea categoria": "ok", "crea producto": "ok", "edita producto": "ok",
        entrada: "ok", traslado: "ok", retiro: "ok", "ajuste fisico": "ok", "renombra caja": "ok", "foto sube": "ok", "foto lee": "1", "foto elimina": "1",
        es_cuenta_autorizada: "true",
      };
      for (const uid of [ORIGINAL, NUEVA_1, NUEVA_2]) {
        const r = correr("authenticated", uid);
        for (const [k, v] of Object.entries(esperado)) assert.equal(r[k], v, `${uid}: ${k}`);
        assert.ok(Number(r["lee movimientos"]) >= 0 && r["lee categorias"] !== "42501");
        // Nada se amplió: ninguna cuenta escribe inventario directamente, ni toca la tabla de cuentas.
        assert.equal(r["inventario directo"], "42501", `${uid}: inventario directo`);
        assert.equal(r["lee cuentas_autorizadas"], "42501");
        assert.equal(r["se autoasigna acceso"], "42501");
      }
    });

    await t.test("ajeno autenticado y cuenta retirada: sin lecturas, sin escrituras, sin RPC, sin fotos", () => {
      for (const uid of [AJENA, RETIRADA]) {
        const r = correr("authenticated", uid);
        for (const k of ["lee productos", "lee inventario", "lee movimientos", "lee estantes", "lee categorias", "foto lee", "foto elimina"]) assert.equal(r[k], "0", `${uid}: ${k}`);
        for (const k of ["crea categoria", "crea producto", "entrada", "traslado", "retiro", "ajuste fisico", "renombra caja", "inventario directo", "foto sube", "lee cuentas_autorizadas", "se autoasigna acceso"])
          assert.equal(r[k], "42501", `${uid}: ${k} -> ${r[k]}`);
        assert.equal(r["edita producto"], "sin-filas", `${uid}: edita`);
        assert.equal(r.es_cuenta_autorizada, "false");
      }
    });

    await t.test("anónimo o sin sesión: denegado en todo", () => {
      const r = correr("anon", null);
      for (const [k, v] of Object.entries(r)) {
        if (k === "foto lee" || k === "foto elimina") assert.match(v, /^(0|42501)$/, `anon: ${k} -> ${v}`); // RLS filtra o no hay grant
        else if (k !== "es_cuenta_autorizada") assert.equal(v, "42501", `anon: ${k} -> ${v}`);
      }
      assert.equal(r.es_cuenta_autorizada, "42501"); // anon ni siquiera puede ejecutar la función
    });

    await t.test("ninguna política ni función conserva el UUID fijo; la lista solo contiene las cuentas dadas de alta", () => {
      assert.equal(cluster.sql(db, `select count(*) from pg_policies where qual like '%d5211ae5%' or with_check like '%d5211ae5%'`), "0");
      assert.equal(cluster.sql(db, `select count(*) from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname in ('public','storage') and p.prosrc like '%d5211ae5%'`), "0");
      assert.equal(cluster.sql(db, `select string_agg(user_id::text, ',' order by user_id) from public.cuentas_autorizadas`), [ORIGINAL, NUEVA_1, NUEVA_2].sort().join(","));
    });

    await t.test("la función: solo auth.uid(), SECURITY DEFINER con search_path vacío, sin argumentos y sin escalamiento", () => {
      const f = JSON.parse(cluster.sql(db, `select json_build_object('definer', prosecdef, 'config', proconfig, 'args', pronargs, 'src', prosrc,
        'owner_super', (select rolsuper from pg_roles where oid = proowner)) from pg_proc where proname = 'es_cuenta_autorizada'`));
      assert.equal(f.definer, true); assert.deepEqual(f.config, ["search_path=\"\""]); assert.equal(f.args, 0);
      assert.match(f.src, /auth\.uid\(\)/); assert.doesNotMatch(f.src, /request\.jwt|current_setting|session_user/);
      const priv = (sqlText) => cluster.sql(db, sqlText);
      assert.equal(priv(`select has_function_privilege('anon','public.es_cuenta_autorizada()','execute')`), "f");
      assert.equal(priv(`select has_function_privilege('authenticated','public.es_cuenta_autorizada()','execute')`), "t");
      for (const op of ["select", "insert", "update", "delete", "truncate", "references"])
        for (const role of ["anon", "authenticated"]) assert.equal(priv(`select has_table_privilege('${role}','public.cuentas_autorizadas','${op}')`), "f", `${role} ${op}`);
      assert.equal(priv(`select relrowsecurity from pg_class where oid='public.cuentas_autorizadas'::regclass`), "t");
      assert.equal(priv(`select count(*) from pg_policies where tablename='cuentas_autorizadas'`), "0");
      assert.equal(priv(`select count(*) from information_schema.column_privileges where table_name='cuentas_autorizadas' and grantee in ('anon','authenticated','PUBLIC')`), "0");
    });

    await t.test("la migración no contiene DML sobre datos de negocio (solo el alta de la cuenta original)", async () => {
      const sqlText = (await readFile(new URL("../supabase/migrations/20261126000000_authorized_accounts.sql", import.meta.url), "utf8")).replace(/--.*$/gm, "").replace(/\$\$[\s\S]*?\$\$/g, "$$$$"); // sin comentarios ni cuerpos de función (esos son idénticos a los vigentes)
      assert.doesNotMatch(sqlText, /\b(delete\s+from|truncate|drop\s+table|update\s+public\.)/i);
      assert.deepEqual(sqlText.match(/insert\s+into\s+[\w.]+/gi), ["insert into public.cuentas_autorizadas"]);
    });
  } finally { cluster.stop(); }
});
