// Ingreso con Google (y luego otros proveedores) a través de Diwilo — versión de Pedidos (usuarios por negocio, correo único).
//  · Diwilo llama por el service binding a POST /api/platform/ingreso-externo { proveedor, sub, email, email_verificado, asociar }
//    y recibe { token }: pase de un solo uso (2 min). Luego el navegador llega a GET /api/auth/externo?t=… → sesión → «/».
//  · Asociar: POST /api/auth/externo/asociar (con sesión) → { url } a Diwilo con &asociar=<pase>.
// Tablas: ingreso_pases, usuarios_proveedores (migraciones/0004_ingreso_externo.sql, también en schema.sql).
const PROVEEDORES = { google: "Google" };
const hex = (n) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, "0")).join("");
const sha = async (t) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t)))].map((b) => b.toString(16).padStart(2, "0")).join("");
const jr = (d, s = 200, h = {}) => new Response(JSON.stringify(d), { status: s, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...h } });

async function crearPase(env, userId, tipo, minutos = 2) {
  const token = hex(24);
  await env.DB.prepare("DELETE FROM ingreso_pases WHERE expira < ?").bind(Date.now()).run();
  await env.DB.prepare("INSERT INTO ingreso_pases (hash, user_id, tipo, expira) VALUES (?, ?, ?, ?)").bind(await sha(token), userId, tipo, Date.now() + minutos * 60000).run();
  return token;
}
async function usarPase(env, token, tipo) {
  if (!/^[a-f0-9]{40,64}$/.test(String(token || ""))) return null;
  const h = await sha(token), p = await env.DB.prepare("SELECT * FROM ingreso_pases WHERE hash = ? AND tipo = ?").bind(h, tipo).first();
  if (!p) return null;
  await env.DB.prepare("DELETE FROM ingreso_pases WHERE hash = ?").bind(h).run();
  return p.expira >= Date.now() ? p.user_id : null;
}
const diwilo = (env) => env.DIWILO_URL || "https://diwilo.com";

// Devuelve una Response si la ruta es del ingreso externo; si no, null. h = { crearSesion, setCookie, usuarioActual, isPlatformCall }
export async function manejarIngreso(path, request, env, url, h) {
  const m = request.method;
  if (path === "/api/platform/ingreso-externo" && m === "POST") {
    if (!h.isPlatformCall(request)) return jr({ error: "no autorizado" }, 401);
    const b = await request.json().catch(() => ({}));
    const prov = String(b.proveedor || ""), sub = String(b.sub || "").slice(0, 200), email = String(b.email || "").trim().toLowerCase();
    if (!PROVEEDORES[prov] || !sub) return jr({ error: "Datos de ingreso incompletos" }, 400);
    let userId = null;
    if (b.asociar) {
      userId = await usarPase(env, b.asociar, "asociar");
      if (!userId) return jr({ error: "El enlace para asociar venció. Vuelve a la app y toca otra vez «Asociar Google»." }, 400);
      const otro = await env.DB.prepare("SELECT user_id FROM usuarios_proveedores WHERE proveedor = ? AND sub = ?").bind(prov, sub).first();
      if (otro && otro.user_id !== userId) return jr({ error: `Esa cuenta de ${PROVEEDORES[prov]} ya está asociada a otro usuario.` }, 409);
    } else {
      userId = (await env.DB.prepare("SELECT user_id FROM usuarios_proveedores WHERE proveedor = ? AND sub = ?").bind(prov, sub).first())?.user_id || null;
      if (!userId && email && b.email_verificado) userId = (await env.DB.prepare("SELECT u.id FROM users u JOIN organizations o ON o.id = u.org_id AND o.archivado_en IS NULL WHERE u.email = ?").bind(email).first())?.id || null;
      if (!userId) return jr({ error: `No hay una cuenta en esta app con ${email || "ese correo"}. Entra con tu correo y contraseña y asocia Google desde el menú de tu usuario, o pide que te inviten.` }, 404);
    }
    const u = await env.DB.prepare("SELECT id, pin_hash, estado FROM users WHERE id = ?").bind(userId).first();
    if (!u) return jr({ error: "Usuario no encontrado" }, 404);
    if (u.estado !== "activo") return jr({ error: "Tu usuario está inactivo. Habla con el administrador." }, 403);
    if (!u.pin_hash) return jr({ error: "Primero abre el enlace de invitación que te enviaron y crea tu contraseña; después ya puedes entrar con Google." }, 409);
    await env.DB.prepare(`INSERT INTO usuarios_proveedores (proveedor, sub, user_id, email, created_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(proveedor, sub) DO UPDATE SET user_id = excluded.user_id, email = excluded.email`).bind(prov, sub, userId, email || null, Date.now()).run();
    return jr({ token: await crearPase(env, userId, "entrar") });
  }
  if (path === "/api/auth/externo" && m === "GET") {
    const userId = await usarPase(env, url.searchParams.get("t"), "entrar");
    const u = userId && await env.DB.prepare("SELECT u.id FROM users u JOIN organizations o ON o.id = u.org_id AND o.archivado_en IS NULL WHERE u.id = ? AND u.estado = 'activo'").bind(userId).first();
    if (!u) return new Response(null, { status: 302, headers: { location: "/#ingreso=vencido", "cache-control": "no-store" } });
    const tok = await h.crearSesion(env, u.id);
    return new Response(null, { status: 302, headers: { location: "/", "set-cookie": h.setCookie(tok), "cache-control": "no-store" } });
  }
  if (!path.startsWith("/api/auth/externo/")) return null;
  const yo = await h.usuarioActual(request, env);
  if (!yo) return jr({ error: "no-auth" }, 401);
  if (path === "/api/auth/externo/asociar" && m === "POST") {
    const prov = String((await request.json().catch(() => ({}))).proveedor || "google");
    if (!PROVEEDORES[prov]) return jr({ error: "Proveedor no válido" }, 400);
    return jr({ url: `${diwilo(env)}/ingreso/${prov}?app=${encodeURIComponent(env.DIWILO_APP || "")}&asociar=${await crearPase(env, yo.id, "asociar", 10)}` });
  }
  if (path === "/api/auth/externo/cuentas" && m === "GET") {
    const { results } = await env.DB.prepare("SELECT proveedor, email, created_at FROM usuarios_proveedores WHERE user_id = ? ORDER BY created_at").bind(yo.id).all();
    return jr({ rows: results || [], entrar: env.DIWILO_APP ? `${diwilo(env)}/ingreso/google?app=${encodeURIComponent(env.DIWILO_APP)}` : null });
  }
  const mm = /^\/api\/auth\/externo\/cuentas\/([a-z]+)$/.exec(path);
  if (mm && m === "DELETE") {
    await env.DB.prepare("DELETE FROM usuarios_proveedores WHERE user_id = ? AND proveedor = ?").bind(yo.id, mm[1]).run();
    return jr({ ok: true });
  }
  return jr({ error: "ruta no encontrada" }, 404);
}
