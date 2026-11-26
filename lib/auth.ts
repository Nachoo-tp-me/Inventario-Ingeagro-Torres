import { cache } from "react";
import { redirect } from "next/navigation";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { isAuthorizedAccount } from "@/lib/authorized-user";

// Una sola consulta por solicitud, aunque varias funciones de datos llamen a requireAuthorizedUser().
const accountIsAuthorized = cache(async () => isAuthorizedAccount(await createSupabaseServerClient()));

export async function requireAuthorizedUser() {
  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase.auth.getClaims();
  if (error || !data?.claims) redirect("/login");
  if (!(await accountIsAuthorized())) redirect("/login?acceso=denegado");
  return supabase;
}
