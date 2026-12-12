// Stand-in for Supabase on :54321: /rest/v1 proxies to local PostgREST,
// /auth/v1 fakes the PKCE magic-link flow and refresh. Test-only.
import http from 'node:http';
import crypto from 'node:crypto';

const SECRET = 'local-test-secret-local-test-secret-1234';
const USERS = { 'saba@example.com': '11111111-1111-1111-1111-111111111111', 'other@example.com': '22222222-2222-2222-2222-222222222222' };
const pending = new Map(); // code -> {email, challenge}
const refresh = new Map(); // refresh token -> email
let lastLink = null;
const TTL = Number(process.env.FAKE_TTL || 3600);

const b64u = (b) => Buffer.from(b).toString('base64url');
function jwt(sub, email) {
  const now = Math.floor(Date.now() / 1000);
  const h = b64u(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const p = b64u(JSON.stringify({ sub, email, role: 'authenticated', aud: 'authenticated', iat: now - 60, exp: now + TTL }));
  const s = crypto.createHmac('sha256', SECRET).update(`${h}.${p}`).digest('base64url');
  return `${h}.${p}.${s}`;
}
function session(email) {
  const rt = crypto.randomUUID();
  refresh.set(rt, email);
  return { access_token: jwt(USERS[email], email), refresh_token: rt, expires_in: TTL, expires_at: Math.floor(Date.now() / 1000) + TTL, user: { id: USERS[email], email } };
}
const send = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const chunks = []; for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks);
  if (url.pathname.startsWith('/rest/v1/')) {
    const headers = { ...req.headers }; delete headers.host; delete headers.apikey;
    const up = await fetch(`http://localhost:3000${url.pathname.slice(8)}${url.search}`, { method: req.method, headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : raw });
    res.writeHead(up.status, Object.fromEntries([...up.headers].filter(([k]) => !['content-encoding', 'transfer-encoding', 'connection'].includes(k))));
    res.end(Buffer.from(await up.arrayBuffer()));
    return;
  }
  if (!req.headers.apikey && url.pathname !== '/test/last-link') return send(res, 401, { msg: 'no apikey' });
  const body = raw.length ? JSON.parse(raw) : {};
  if (url.pathname === '/auth/v1/otp') {
    if (!USERS[body.email]) return send(res, 422, { msg: 'Signups not allowed for this instance' });
    const code = crypto.randomUUID();
    pending.set(code, { email: body.email, challenge: body.code_challenge });
    const link = new URL(url.searchParams.get('redirect_to')); link.searchParams.set('code', code);
    lastLink = link.toString();
    return send(res, 200, {});
  }
  if (url.pathname === '/test/last-link') return send(res, 200, { link: lastLink });
  if (url.pathname === '/auth/v1/token' && url.searchParams.get('grant_type') === 'pkce') {
    const p = pending.get(body.auth_code); pending.delete(body.auth_code);
    if (!p) return send(res, 400, { error_code: 'flow_state_not_found', msg: 'invalid flow state' });
    const ch = crypto.createHash('sha256').update(body.code_verifier).digest('base64url');
    if (ch !== p.challenge) return send(res, 400, { error_code: 'bad_code_verifier', msg: 'code challenge does not match' });
    return send(res, 200, session(p.email));
  }
  if (url.pathname === '/auth/v1/token' && url.searchParams.get('grant_type') === 'refresh_token') {
    const email = refresh.get(body.refresh_token); refresh.delete(body.refresh_token);
    if (!email) return send(res, 400, { error_code: 'refresh_token_not_found', msg: 'Invalid Refresh Token' });
    return send(res, 200, session(email));
  }
  send(res, 404, { msg: 'not found' });
}).listen(54321, () => console.log('fake supabase on 54321'));
