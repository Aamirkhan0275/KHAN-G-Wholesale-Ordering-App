/**
 * Cloudflare Pages Function: forwards /api/* to the KHAN G backend (Supabase Edge
 * Function "api"), so the screens and the API share one https address. Sign-in
 * cookies therefore stay first-party (needed inside the Android app and Safari).
 *
 * API_BASE (Pages → Settings → Variables): https://<project-ref>.supabase.co/functions/v1
 * Request /api/auth/login  ->  <API_BASE>/api/auth/login
 *
 * API_REGION (e.g. ap-northeast-1) pins the function to the database's region via the
 * x-region header. Without it Supabase runs the function near the visitor, and every
 * database query then crosses continents (measured: ~1.5 s vs ~0.3 s per request).
 */
interface Env { API_BASE?: string; API_REGION?: string }

export const onRequest = async ({ request, env }: { request: Request; env: Env }): Promise<Response> => {
  const base = (env.API_BASE ?? '').replace(/\/+$/, '');
  if (!base) {
    return new Response(JSON.stringify({ error: 'api_not_configured' }), { status: 503, headers: { 'content-type': 'application/json' } });
  }
  const url = new URL(request.url);
  const headers = new Headers(request.headers);
  headers.delete('host');
  headers.set('x-forwarded-host', url.host);
  headers.set('x-forwarded-proto', url.protocol.replace(':', ''));
  if (env.API_REGION) headers.set('x-region', env.API_REGION);
  const init: RequestInit = { method: request.method, headers, redirect: 'manual' };
  if (request.method !== 'GET' && request.method !== 'HEAD') init.body = await request.arrayBuffer();
  const res = await fetch(base + url.pathname + url.search, init);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: res.headers });
};
