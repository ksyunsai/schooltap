// Deployed with verify_jwt=false: the native client presents a per-install secret
// and a school-issued one-time code. The stop RPC scopes the requested child to the binding.
const capability = /^[A-Za-z0-9_-]{43}$/;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const maxBytes = 8192;

function response(status: number, value: Record<string, unknown>) {
  return Response.json(value, {
    status,
    headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
  });
}

async function parseBody(req: Request) {
  if (!req.body) throw new Error();
  const reader = req.body.getReader();
  const bytes = new Uint8Array(maxBytes);
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.length > maxBytes) {
        await reader.cancel();
        throw new Error();
      }
      bytes.set(value, size);
      size += value.length;
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(new TextDecoder().decode(bytes.subarray(0, size)));
}

async function digest(text: string) {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
}

export async function handle(req: Request) {
  if (req.method !== "POST") return response(405, { error: "POST required" });
  if (req.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json")
    return response(415, { error: "JSON required" });
  let body;
  try { body = await parseBody(req); } catch { return response(400, { error: "Invalid request" }); }
  if (!body || typeof body !== "object" || Array.isArray(body)) return response(400, { error: "Invalid request" });
  const { action, deviceSecret, pairCode, token, lang } = body;
  const resume = action === "resume";
  const dashboard = action === "dashboard";
  const stop = action === "stop";
  if (stop) {
    const { childId, lat, lon, label } = body;
    const clear = lat === null && lon === null;
    if (Object.keys(body).some(k => !["action","deviceSecret","childId","lat","lon","label"].includes(k)) ||
        typeof childId !== "string" || !childId.length || childId.length > 160 ||
        (!clear && (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat)>90 || Math.abs(lon)>180)) ||
        (label != null && (typeof label !== "string" || [...label].length > 60))) {
      return response(400, { error: "Invalid stop" });
    }
  }
  const needsToken = action === "pair" || action === "refresh";
  if (!["pair", "refresh", "revoke", "dashboard", "stop", "resume"].includes(action) ||
      ((dashboard || resume) && Object.keys(body).some(key => key !== "action" && key !== "deviceSecret")) ||
      typeof deviceSecret !== "string" || !capability.test(deviceSecret) ||
      (action === "pair" && (typeof pairCode !== "string" || !capability.test(pairCode) || pairCode === deviceSecret)) ||
      (needsToken && (typeof token !== "string" || !/^[\x21-\x7e]{16,4096}$/.test(token) ||
        (lang !== "en" && lang !== "ko")))) return response(400, { error: "Invalid credentials or settings" });

  const base = Deno.env.get("SUPABASE_URL");
  const service = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!base || !service) return response(503, { error: "Service unavailable" });
  try {
    const args: Record<string, unknown> = { p_secret_hash: await digest(deviceSecret) };
    if (stop) Object.assign(args, { p_child_id: body.childId, p_lat: body.lat, p_lon: body.lon, p_label: body.label?.trim() || null });
    if (needsToken) {
      args.p_token = token;
      args.p_lang = lang;
    }
    if (action === "pair") args.p_code_hash = await digest(pairCode);
    const rpc = action === "pair" ? "enroll" : action;
    const result = await fetch(new URL("/rest/v1/rpc/schooltap_guardian_" + rpc, base), {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(10000),
      headers: { apikey: service, Authorization: "Bearer " + service, "Content-Type": "application/json" },
      body: JSON.stringify(args),
    });
    if (!result.ok) {
      if (result.status === 409) return response(409, { error: "Token already linked" });
      return response(503, { error: "Service unavailable" });
    }
    if (action === "revoke") return response(200, { ok: true });
    const binding = await result.json();
    if (binding === null) return response(403, {
      error: "Pairing expired or device unrecognized",
      ...(resume || dashboard || action === "refresh" ? { code: "device_unlinked" } : {}),
    });
    if (stop) return binding.ok === true ? response(200, { ok: true }) :
      response(binding.error === "denied" ? 403 : 400, { error: "Stop unavailable" });
    if (dashboard) {
      if (!Array.isArray(binding.children)) return response(503, { error: "Service unavailable" });
      // Older apps cache the entire response, including fields they cannot display.
      // The version header is separate from device authentication and needs no server state.
      if (req.headers.get("X-SchoolTap-GPS") !== "1") {
        for (const child of binding.children) delete child.gps;
      }
      return response(200, { ok: true, children: binding.children });
    }
    if (typeof binding !== "string" || !uuid.test(binding)) return response(503, { error: "Service unavailable" });
    return response(200, { ok: true, binding_id: binding });
  } catch {
    return response(503, { error: "Service unavailable" });
  }
}

Deno.serve(handle);

