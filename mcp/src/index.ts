// BuildBook MCP server on Cloudflare Workers.
//
// One Worker plays two roles:
//  - OAuth authorization server for MCP clients (claude.ai, Claude Desktop):
//    the @cloudflare/workers-oauth-provider library handles discovery, client
//    registration and tokens, and stores them in the OAUTH_KV namespace.
//    Our /authorize page (auth.ts) signs the user in with Supabase.
//  - The MCP endpoint at /mcp, which only runs for a valid token. Each request
//    gets the user's Supabase session from the token's props, so the database
//    sees the real user and RLS applies.

import { OAuthError, OAuthProvider } from '@cloudflare/workers-oauth-provider';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { authHandler } from './auth';
import { type Env, type Props, propsFromSession, refreshSession, SupabaseAuthError, userDb } from './supabase';
import { buildServer } from './tools';

const mcpHandler = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext & { props: Props }): Promise<Response> {
    // Stateless: a fresh server and transport per request. Nothing to keep
    // between requests, so no Durable Objects are needed (free tier friendly).
    const server = buildServer(userDb(env, ctx.props.accessToken));
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    return transport.handleRequest(request);
  },
};

// Our tokens expire a minute before the Supabase session inside them does, so
// Claude refreshes ours (and we refresh Supabase's) before the database
// would reject the old one.
function ttlFor(props: Props): number {
  return Math.max(60, props.expiresAt - Math.floor(Date.now() / 1000) - 60);
}

// The provider needs this Worker's public URL. Rather than make you configure
// it, we take it from the incoming request (Cloudflare only routes your own
// hostnames here): http://localhost:8787 in dev, your workers.dev URL live.
const providers = new Map<string, OAuthProvider<Env>>();

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const origin = new URL(request.url).origin;
    let provider = providers.get(origin);
    if (!provider) {
      provider = makeProvider(origin);
      providers.set(origin, provider);
    }
    return provider.fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;

function makeProvider(origin: string): OAuthProvider<Env> {
  return new OAuthProvider<Env>({
    resourceMetadata: {
      resource: `${origin}/mcp`,
      authorization_servers: [origin],
      resource_name: 'BuildBook',
    },
    apiRoute: '/mcp',
    apiHandler: mcpHandler as never,
    defaultHandler: authHandler,
    authorizeEndpoint: '/authorize',
    tokenEndpoint: '/token',
    clientRegistrationEndpoint: '/register',
    clientIdMetadataDocumentEnabled: true,
    refreshTokenTTL: 60 * 60 * 24 * 30, // 30 days
    refreshTokenIdleTTL: 60 * 60 * 24 * 30, // kept alive while used

    async tokenExchangeCallback({ grantType, props, env }) {
      const current = props as Props;
      if (grantType === 'authorization_code') {
        return { accessTokenTTL: ttlFor(current) };
      }
      if (grantType !== 'refresh_token') return;
      try {
        const next = propsFromSession(await refreshSession(env as Env, current.refreshToken));
        return { newProps: next, accessTokenTTL: ttlFor(next) };
      } catch (e) {
        if (e instanceof SupabaseAuthError && e.status >= 400 && e.status < 500) {
          // Signed out, refresh token revoked or reused: sign in again.
          throw new OAuthError('invalid_grant', { description: 'BuildBook sign-in expired. Please reconnect.' });
        }
        throw new OAuthError('temporarily_unavailable', { description: 'Supabase is unavailable', statusCode: 503 });
      }
    },
  });
}
