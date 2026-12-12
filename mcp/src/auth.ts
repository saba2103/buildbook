// The sign-in pages. When you add BuildBook as a connector, Claude sends you
// here. You approve the connection, sign in with Supabase (email link or
// Google), and Supabase sends you back to /callback. We then hand Claude its
// own BuildBook token, which carries your Supabase session inside it.

import {
  AuthorizationError,
  CimdFetchError,
  authorizationErrorRedirect,
  type ConsentDescription,
} from '@cloudflare/workers-oauth-provider';
import {
  type Env,
  exchangeCode,
  googleSignInUrl,
  propsFromSession,
  randomVerifier,
  s256,
  sendMagicLink,
  SupabaseAuthError,
} from './supabase';

type Data = { verifier: string };

export const authHandler: ExportedHandler<Env> = {
  async fetch(req, env) {
    const url = new URL(req.url);
    try {
      if (url.pathname === '/authorize' && req.method === 'GET') return await showConsent(req, env);
      if (url.pathname === '/authorize' && req.method === 'POST') return await submitConsent(req, env);
      if (url.pathname.startsWith('/callback/')) return await callback(req, env);
      if (url.pathname === '/' || url.pathname === '') return home(url);
      return new Response('Not found', { status: 404 });
    } catch (error) {
      if (error instanceof AuthorizationError && error.redirectTo) {
        return Response.redirect(error.redirectTo, 302);
      }
      if (error instanceof AuthorizationError || error instanceof CimdFetchError) {
        const message = error instanceof AuthorizationError ? error.description : 'This app could not be verified.';
        return page('Sign-in problem', `<p>${esc(message ?? 'Something went wrong.')}</p><p>${RESTART}</p>`, 400);
      }
      if (error instanceof SupabaseAuthError) {
        return page('Sign-in problem', `<p>Supabase said: ${esc(error.message)}</p><p>${RESTART}</p>`, 400);
      }
      throw error;
    }
  },
};

const RESTART = 'Go back to Claude and connect BuildBook again.';

async function showConsent(req: Request, env: Env): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  const request = await oauth.parseAuthRequest(req);
  const details = await oauth.describeConsent(request);
  const consent = await oauth.beginConsent(request);
  consent.headers.set('Content-Type', 'text/html; charset=utf-8');
  return new Response(consentPage(details, consent.handle), { headers: consent.headers });
}

async function submitConsent(req: Request, env: Env): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  const form = await req.formData();
  const handle = String(form.get('handle') ?? '');
  const method = String(form.get('method') ?? '');

  if (method !== 'google' && method !== 'email') {
    const denied = await oauth.denyConsent(req, handle);
    return new Response(null, { status: 302, headers: denied.headers });
  }

  const email = String(form.get('email') ?? '').trim();
  if (method === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    // The handle is still unused, so the page can simply be shown again.
    return page(
      'Check your email address',
      `<p>That doesn't look like an email address.</p><p><a href="javascript:history.back()">Go back</a></p>`,
      400,
    );
  }

  const approved = await oauth.approveConsent(req, handle);
  const verifier = randomVerifier();
  const { state, headers } = await oauth.beginUpstream(approved.request, {
    data: { verifier } satisfies Data,
    headers: approved.headers,
  });
  // The state rides in the path, not the query, so it survives Supabase's
  // redirect allow-list matching (it then adds ?code= itself).
  const callbackUrl = new URL(`/callback/${encodeURIComponent(state)}`, req.url);
  const challenge = await s256(verifier);

  if (method === 'google') {
    headers.set('Location', googleSignInUrl(env, callbackUrl.toString(), challenge));
    return new Response(null, { status: 302, headers });
  }

  await sendMagicLink(env, email, callbackUrl.toString(), challenge);
  headers.set('Content-Type', 'text/html; charset=utf-8');
  return new Response(
    layout(
      'Check your email',
      `<h1>Check your email</h1>
       <p>We sent a sign-in link to <strong>${esc(email)}</strong>.</p>
       <p>Open it <strong>in this same browser</strong> within 10 minutes. You'll land back in Claude, connected.</p>`,
    ),
    { headers },
  );
}

async function callback(req: Request, env: Env): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  const url = new URL(req.url);
  const params = url.searchParams;
  // finishUpstream() reads ?state=, so move it there from the path.
  const withState = new URL(url);
  withState.searchParams.set('state', decodeURIComponent(url.pathname.slice('/callback/'.length)));
  const { request: original, data, headers } = await oauth.finishUpstream<Data>(new Request(withState, req));

  const code = params.get('code');
  if (params.get('error') || !code) {
    headers.set('Location', authorizationErrorRedirect(original, 'access_denied'));
    return new Response(null, { status: 302, headers });
  }

  const session = await exchangeCode(env, code, data.verifier);
  const props = propsFromSession(session);
  const { redirectTo } = await oauth.completeAuthorization({
    request: original,
    userId: props.userId,
    metadata: { email: props.email },
    scope: original.scope,
    props,
  });
  headers.set('Location', redirectTo);
  return new Response(null, { status: 302, headers });
}

function home(url: URL): Response {
  const mcp = `${url.origin}/mcp`;
  return page(
    'BuildBook',
    `<p>This is the BuildBook MCP server. To use it, add a custom connector in Claude with this URL:</p>
     <p><code>${esc(mcp)}</code></p>`,
  );
}

// ---------------------------------------------------------------------------
// HTML

function esc(value: string): string {
  return value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function consentPage(d: ConsentDescription, handle: string): string {
  const name = esc(d.clientName);
  const origin = d.clientDomain
    ? `Published by <strong>${esc(d.clientDomain)}</strong>.`
    : 'This app registered itself, so its name is not verified.';
  const local = d.redirectIsLoopback
    ? `<p class="warn">This sends access to an app on your computer. Continue only if you just started connecting from it.</p>`
    : '';
  return layout(
    `Connect ${name} to BuildBook`,
    `<h1>Connect ${name} to BuildBook?</h1>
     <p>${origin} Access goes to <strong>${esc(d.redirectHost)}</strong>.</p>
     ${local}
     <p>It will be able to read your playbook, propose changes, and approve them when you ask it to.</p>
     <form method="post">
       <input type="hidden" name="handle" value="${esc(handle)}">
       <label for="email">Email</label>
       <input id="email" name="email" type="email" autocomplete="email" placeholder="you@example.com">
       <button name="method" value="email" class="primary">Email me a sign-in link</button>
       <div class="or">or</div>
       <button name="method" value="google" formnovalidate>Continue with Google</button>
       <button name="method" value="deny" class="link" formnovalidate>Cancel</button>
     </form>`,
  );
}

function page(title: string, body: string, status = 200): Response {
  return new Response(layout(title, `<h1>${esc(title)}</h1>${body}`), {
    status,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'X-Frame-Options': 'DENY' },
  });
}

function layout(title: string, body: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<style>
  body{font:16px/1.5 system-ui,-apple-system,sans-serif;background:#f7f5f0;color:#1d2433;margin:0;display:grid;place-items:center;min-height:100vh}
  main{background:#fff;border:1px solid #e4e0d6;border-radius:12px;padding:32px;max-width:420px;width:calc(100% - 48px)}
  h1{font-size:22px;margin:0 0 12px} p{margin:0 0 12px} code{font-family:ui-monospace,monospace;background:#f1eee6;padding:2px 6px;border-radius:4px;word-break:break-all}
  form{display:grid;gap:10px;margin-top:20px} label{font-size:14px;font-weight:600}
  input{font:inherit;padding:10px 12px;border:1px solid #cfc9bb;border-radius:8px}
  button{font:inherit;padding:10px 12px;border-radius:8px;border:1px solid #cfc9bb;background:#fff;cursor:pointer}
  button.primary{background:#1f3a8a;border-color:#1f3a8a;color:#fff} button.link{border:0;background:none;color:#5b6475}
  .or{text-align:center;color:#8a8f99;font-size:14px} .warn{background:#fff6e0;border:1px solid #f0d58a;padding:8px 12px;border-radius:8px}
</style></head><body><main>${body}</main></body></html>`;
}
