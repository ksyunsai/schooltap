const allowedOrigin = "https://ksyunsai.github.io";
const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const shortFormat = new RegExp("^(?:[" + alphabet + "]{4}|[" + alphabet + "]{8})$");
const permitted = new Map([
  ["issue_admin", "admin"], ["issue_vehicle", "vehicle"], ["issue_guardian", "guardian"],
  ["activate_admin", "admin"], ["activate_vehicle", "vehicle"], ["pair_guardian", "guardian"],
]);
const utf8 = new TextEncoder();
const cors = {
  "Access-Control-Allow-Origin": allowedOrigin, "Vary": "Origin",
  "Access-Control-Allow-Methods": "POST, OPTIONS", "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Expose-Headers": "Retry-After", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
};

function reply(status: number, body: unknown) {
  return Response.json(body, { status, headers: cors });
}

function fail(error: string, retryAfter?: unknown) {
  switch (error) {
    case "denied": return reply(403, {error});
    case "rate_limited": {
      if (typeof retryAfter !== "number" || !Number.isInteger(retryAfter) || retryAfter < 1 || retryAfter > 600)
        return reply(429, {error});
      return Response.json({error, retry_after_seconds:retryAfter},{
        status:429, headers:{...cors,"Retry-After":String(retryAfter)},
      });
    }
    case "conflict": return reply(409, {error});
    case "invalid": return reply(400, {error});
    default: return reply(503, {error:"unavailable"});
  }
}

async function readBody(req: Request) {
  if (!req.body) throw Error();
  const reader = req.body.getReader();
  const bytes = new Uint8Array(8192);
  let size = 0;
  try {
    for (;;) {
      const {value, done} = await reader.read();
      if (done) break;
      if (size + value.length > bytes.length) { await reader.cancel(); throw Error(); }
      bytes.set(value, size);
      size += value.length;
    }
    return JSON.parse(new TextDecoder().decode(bytes.subarray(0, size)));
  } finally { reader.releaseLock(); }
}

function randomCode(): string {
  const limit = 256 - 256 % alphabet.length;
  for (;;) {
    let code = "";
    while (code.length < 4) {
      for (const byte of crypto.getRandomValues(new Uint8Array(8))) {
        if (byte < limit) code += alphabet[byte % alphabet.length];
        if (code.length === 4) break;
      }
    }
    if (/[A-Z]/.test(code) && /[2-9]/.test(code)) return code;
  }
}

function hex(buffer: ArrayBuffer) {
  return Array.from(new Uint8Array(buffer), b => b.toString(16).padStart(2, "0")).join("");
}

async function digest(text: string) {
  return hex(await crypto.subtle.digest("SHA-256", utf8.encode(text)));
}

async function adminWrapKey(macKey: CryptoKey) {
  const bytes = await crypto.subtle.sign("HMAC", macKey, utf8.encode("schooltap-short-admin-wrap-key/v1"));
  return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt","decrypt"]);
}

function b64url(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,"");
}

async function wrapAdmin(macKey: CryptoKey, code: string, bearer: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt({
    name:"AES-GCM", iv, additionalData:utf8.encode("schooltap-short-admin/v1/" + code),
  }, await adminWrapKey(macKey), utf8.encode(bearer));
  const packed = new Uint8Array(iv.length + encrypted.byteLength);
  packed.set(iv); packed.set(new Uint8Array(encrypted), iv.length);
  return b64url(packed);
}

async function unwrapAdmin(macKey: CryptoKey, code: string, envelope: unknown) {
  if (typeof envelope !== "string" || !/^[A-Za-z0-9_-]{130}$/.test(envelope)) throw Error();
  const packed = Uint8Array.from(atob(envelope.replace(/-/g,"+").replace(/_/g,"/")), c => c.charCodeAt(0));
  const raw = await crypto.subtle.decrypt({
    name:"AES-GCM", iv:packed.subarray(0,12), additionalData:utf8.encode("schooltap-short-admin/v1/" + code),
  }, await adminWrapKey(macKey), packed.subarray(12));
  const bearer = new TextDecoder().decode(raw);
  if (!/^sta1_[0-9a-f]{64}$/.test(bearer)) throw Error();
  return bearer;
}

function addressBucket(req: Request) {
  // Client buckets complement the global attempt cap in the database; address headers are not identity.
  const forwarded = req.headers.get("x-forwarded-for")?.split(",").pop()?.trim();
  const source = req.headers.get("cf-connecting-ip")?.trim() || forwarded || "";
  return /^[a-f0-9:.]{2,45}$/i.test(source) ? source.toLowerCase() : "shared";
}

export async function handle(req: Request) {
  const origin = req.headers.get("origin");
  if (origin !== null && origin !== allowedOrigin) return fail("denied");
  if (req.method === "OPTIONS") return new Response(null, {status: 204, headers: cors});
  if (req.method !== "POST") return reply(405, {error:"method"});
  if (req.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json")
    return reply(415, {error:"format"});

  let b;
  try { b = await readBody(req); } catch { return fail("invalid"); }
  if (!b || typeof b !== "object" || Array.isArray(b)) return fail("invalid");
  const kind = permitted.get(b.action);
  if (!kind) return fail("invalid");
  const issuing = b.action.startsWith("issue_");
  const fields = issuing ? ["action","code_format"] : kind === "guardian" ? ["action","code","deviceSecret","token","lang"] : ["action","code","deviceSecret"];
  if (Object.keys(b).some(k => !fields.includes(k))) return fail("invalid");
  if (issuing && b.code_format !== undefined && b.code_format !== "short4") return fail("invalid");
  const admin = /^Bearer (sta1_[0-9a-f]{64})$/.exec(req.headers.get("authorization") || "")?.[1];
  if (issuing && !admin) return fail("denied");
  let canonical = "";
  if (!issuing) {
    if (typeof b.code !== "string" || b.code.length > 32 || !/^[A-Za-z0-9 -]+$/.test(b.code)) return fail("invalid");
    canonical = b.code.replace(/[ -]/g,"").toUpperCase();
    if (canonical.length === 4 && (!/[A-Z]/.test(canonical) || !/[2-9]/.test(canonical))) return fail("invalid");
    if (!shortFormat.test(canonical) || typeof b.deviceSecret !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(b.deviceSecret)) return fail("invalid");
    if (kind === "guardian" && (typeof b.token !== "string" || !/^[\x21-\x7e]{16,4096}$/.test(b.token) || !["ko","en"].includes(b.lang))) return fail("invalid");
  }

  try {
    const service = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"), base = Deno.env.get("SUPABASE_URL");
    if (!service || !base) return fail("unavailable");
    const key = await crypto.subtle.importKey("raw", utf8.encode(service), {name:"HMAC",hash:"SHA-256"}, false, ["sign"]);
    const mac = async (s: string) => hex(await crypto.subtle.sign("HMAC", key, utf8.encode(s)));
    // Store and consume one canonical alias so 0.2 clients and the four-character UI bind the same device.
    const internalCode = (s: string) => s.length === 4 ? "STAP" + s : s;
    const codeHash = (s: string) => mac("schooltap-short-code/v1/" + s);
    async function rpc(name: string, args: Record<string,unknown>) {
      const res = await fetch(new URL("/rest/v1/rpc/schooltap_pilot_short_" + name, base), {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(10000),
        headers: {apikey:service, Authorization:"Bearer " + service, "Content-Type":"application/json"},
        body: JSON.stringify(args),
      });
      if (!res.ok) throw Error();
      return await res.json();
    }
    if (issuing) {
      const adminHash = await digest(admin!);
      for (let i=0; i<3; i++) {
        const code = randomCode();
        const internal = internalCode(code);
        const wrapped = kind === "admin" ? await wrapAdmin(key, internal, admin!) : null;
        const result = await rpc("issue", {p_kind:kind,p_hash:await codeHash(internal),p_admin_hash:adminHash,p_admin_wrap:wrapped});
        if (result.error === "collision") continue;
        if (result.error) return fail(result.error);
        if (result.ok !== true || typeof result.expires_at !== "string") return fail("unavailable");
        const display = b.code_format === "short4" ? code : "STAP-" + code;
        return reply(200, {code:display,short_code:code,expires_at:result.expires_at});
      }
      return fail("unavailable");
    }
    canonical = internalCode(canonical);
    const credential = kind === "vehicle" ? "stv1_" +
      await mac("schooltap-short-credential/v1/" + kind + "/" + canonical + "/" + b.deviceSecret) : null;
    const result = await rpc("redeem", {
      p_kind:kind,p_hash:await codeHash(canonical),p_device_hash:await digest(b.deviceSecret),
      p_credential_hash:credential ? await digest(credential) : null,
      p_token:b.token ?? null,p_lang:b.lang ?? null,p_client_hash:await mac("schooltap-short-client/v1/" + addressBucket(req)),
    });
    if (result.error) return fail(result.error,result.retry_after_seconds);
    if (result.ok !== true) return fail("unavailable");
    if (kind === "admin") return reply(200, {credential:await unwrapAdmin(key, canonical, result.admin_wrap)});
    if (credential) {
      if (result.school_id === undefined) return reply(200, {credential});
      if (typeof result.credential !== "string" || !/^stv1_[0-9a-f]{64}$/.test(result.credential) ||
          typeof result.school_id !== "string" || !/^ST-HQ-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(result.school_id) ||
          typeof result.vehicle_id !== "string" || result.vehicle_id.length < 1 || result.vehicle_id.length > 100 ||
          typeof result.school_name !== "string" || result.school_name.length < 1 || result.school_name.length > 120) return fail("unavailable");
      return reply(200, {credential:result.credential,school_id:result.school_id,vehicle_id:result.vehicle_id,school_name:result.school_name});
    }
    if (typeof result.binding_id !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(result.binding_id)) return fail("unavailable");
    return reply(200, {ok:true,binding_id:result.binding_id});
  } catch { return fail("unavailable"); }
}
Deno.serve(handle);
