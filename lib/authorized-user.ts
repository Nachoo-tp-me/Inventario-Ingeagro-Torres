import type { SupabaseClient } from "@supabase/supabase-js";

// La autoridad es la base de datos: public.es_cuenta_autorizada() consulta la tabla cuentas_autorizadas con la sesión del
// usuario. Las políticas RLS, Storage y RPC usan esa misma función; esta comprobación solo evita mostrar pantallas vacías.
// Si la consulta falla (red, función ausente) NO se interpreta como «no autorizado»: se lanza un error.
export async function isAuthorizedAccount(supabase: Pick<SupabaseClient, "rpc">): Promise<boolean> {
  const { data, error } = await supabase.rpc("es_cuenta_autorizada");
  if (error) throw new Error("No se pudo comprobar la autorización de la cuenta.");
  return data === true;
}
