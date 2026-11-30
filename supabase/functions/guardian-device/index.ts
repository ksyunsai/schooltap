// Deployed with verify_jwt=false: the native client presents a per-install secret
// and a school-issued one-time code. No client-supplied school or child ID is accepted.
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
  const dashboard = action === "dashboard";
  const needsToken = action === "pair" || action === "refresh";
  if (!["pair", "refresh", "revoke", "dashboard"].includes(action) ||
      (dashboard && Object.keys(body).some(key => key !== "action" && key !== "deviceSecret")) ||
      typeof deviceSecret !== "string" || !capability.test(deviceSecret) ||
      (action === "pair" && (typeof pairCode !== "string" || !capability.test(pairCode) || pairCode === deviceSecret)) ||
      (needsToken && (typeof token !== "string" || !/^[\x21-\x7e]{16,4096}$/.test(token) ||
        (lang !== "en" && lang !== "ko")))) return response(400, { error: "Invalid credentials or settings" });

  const base = Deno.env.get("SUPABASE_URL");
  const service = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!base || !service) return response(503, { error: "Service unavailable" });
  try {
    const args: Record<string, string> = { p_secret_hash: await digest(deviceSecret) };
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
    if (binding === null) return response(403, { error: "Pairing expired or device unrecognized" });
    if (dashboard) {
      if (!Array.isArray(binding.children)) return response(503, { error: "Service unavailable" });
      return response(200, { ok: true, children: binding.children });
    }
    if (typeof binding !== "string" || !uuid.test(binding)) return response(503, { error: "Service unavailable" });
    return response(200, { ok: true, binding_id: binding });
  } catch {
    return response(503, { error: "Service unavailable" });
  }
}

Deno.serve(handle);
