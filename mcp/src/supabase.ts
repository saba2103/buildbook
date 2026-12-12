// Talking to Supabase: the Auth REST API (sign-in, token refresh) and a
// database client that runs every query as the signed-in user, so the
// Row Level Security policies in the schema decide what they can see.

import { createClient, type SupabaseClient } from '@supabase/supabase-js';

export interface Env {
  OAUTH_KV: KVNamespace;
  SUPABASE_URL: string;
  SUPABASE_PUBLISHABLE_KEY: string;
  OAUTH_PROVIDER: import('@cloudflare/workers-oauth-provider').OAuthHelpers;
}

/** What we keep (encrypted) with each MCP grant and access token. */
export interface Props {
  userId: string;
  email: string | null;
  accessToken: string; // Supabase JWT, sent to the database
  refreshToken: string; // Supabase refresh token, used when Claude refreshes
  expiresAt: number; // unix seconds when accessToken expires
}

export interface SupabaseSession {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  expires_at?: number;
  user: { id: string; email?: string | null };
}

export class SupabaseAuthError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
  }
}

function authUrl(env: Env, path: string): URL {
  return new URL(`/auth/v1/${path}`, env.SUPABASE_URL);
}

async function authFetch(env: Env, url: URL, body: unknown): Promise<any> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { apikey: env.SUPABASE_PUBLISHABLE_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  const json = text ? JSON.parse(text) : {};
  if (!res.ok) {
    const msg = json.msg ?? json.error_description ?? json.message ?? `Supabase Auth error ${res.status}`;
    throw new SupabaseAuthError(msg, res.status, json.error_code ?? json.error);
  }
  return json;
}

/** URL that starts a Google sign-in (PKCE). Google must be enabled in Supabase. */
export function googleSignInUrl(env: Env, redirectTo: string, codeChallenge: string): string {
  const url = authUrl(env, 'authorize');
  url.searchParams.set('provider', 'google');
  url.searchParams.set('redirect_to', redirectTo);
  url.searchParams.set('code_challenge', codeChallenge);
  url.searchParams.set('code_challenge_method', 's256');
  return url.toString();
}

/** Email a sign-in link (PKCE). Clicking it lands on redirectTo with ?code=. */
export async function sendMagicLink(env: Env, email: string, redirectTo: string, codeChallenge: string) {
  const url = authUrl(env, 'otp');
  url.searchParams.set('redirect_to', redirectTo);
  await authFetch(env, url, {
    email,
    create_user: true,
    code_challenge: codeChallenge,
    code_challenge_method: 's256',
  });
}

/** Swap the ?code= from the callback for a session. */
export async function exchangeCode(env: Env, authCode: string, codeVerifier: string): Promise<SupabaseSession> {
  const url = authUrl(env, 'token');
  url.searchParams.set('grant_type', 'pkce');
  return authFetch(env, url, { auth_code: authCode, code_verifier: codeVerifier });
}

/** Get a fresh session. Supabase rotates the refresh token every time. */
export async function refreshSession(env: Env, refreshToken: string): Promise<SupabaseSession> {
  const url = authUrl(env, 'token');
  url.searchParams.set('grant_type', 'refresh_token');
  return authFetch(env, url, { refresh_token: refreshToken });
}

export function propsFromSession(s: SupabaseSession): Props {
  return {
    userId: s.user.id,
    email: s.user.email ?? null,
    accessToken: s.access_token,
    refreshToken: s.refresh_token,
    expiresAt: s.expires_at ?? Math.floor(Date.now() / 1000) + s.expires_in,
  };
}

/** A database client that acts as the signed-in user (RLS applies). */
export function userDb(env: Env, accessToken: string): SupabaseClient {
  return createClient(env.SUPABASE_URL, env.SUPABASE_PUBLISHABLE_KEY, {
    global: { headers: { Authorization: `Bearer ${accessToken}` } },
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
}

// PKCE helpers
export function randomVerifier(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(48));
  return base64url(bytes);
}

export async function s256(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return base64url(new Uint8Array(digest));
}

function base64url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
