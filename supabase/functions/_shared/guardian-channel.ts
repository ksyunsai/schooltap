// Derive a separate internal credential when the deployment has no explicit override.
export async function guardianDispatchSecret(serviceKey: string): Promise<string> {
  const configured = Deno.env.get('SCHOOLTAP_GUARDIAN_DISPATCH_SECRET');
  if (configured !== undefined) {
    if (configured.length < 32 || configured.length > 512) throw new Error('Invalid dispatch configuration');
    return configured;
  }
  if (serviceKey.length < 32) throw new Error('Missing service identity');
  const utf8 = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', utf8.encode(serviceKey),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const bytes = new Uint8Array(await crypto.subtle.sign('HMAC', key, utf8.encode('SchoolTap/guardian/server-dispatch/v1')));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}
