# BuildBook MCP server

The bridge between your Claude and your playbook in Supabase. It runs on
Cloudflare Workers (free tier) and you add it to Claude as a custom connector.

## How it works

```
claude.ai / Claude Desktop
   │  1. "Add connector" → Claude registers itself and opens /authorize
   ▼
BuildBook Worker  (this folder, on Cloudflare)
   │  2. You approve and sign in with Supabase (email link or Google)
   │  3. The Worker gives Claude its own token, with your Supabase session sealed inside
   │  4. Each tool call: Worker unseals the session and queries Supabase as you
   ▼
Supabase Postgres  (RLS: you only ever see your own rows)
```

- **No secrets to manage.** The Worker uses Supabase's *publishable* key (safe
  to commit) plus your own sign-in. It never has the service-role key, so it
  can't read anyone's data except the signed-in user's.
- **Tokens** live in Cloudflare KV (hashed; the Supabase session inside is
  encrypted). Claude refreshes them automatically; you stay connected for 30
  days after you last used it.

### Cloudflare bits, briefly

| Thing | What it is here |
| --- | --- |
| **Worker** | A small program Cloudflare runs on its edge, started per request. Ours is `src/index.ts`. Free tier: 100,000 requests/day. |
| **Wrangler** | Cloudflare's command-line tool (`npx wrangler ...`). Runs the Worker locally (`npm run dev`) and deploys it (`npm run deploy`). |
| **`wrangler.jsonc`** | The Worker's config: its name, settings (`vars`) and bindings. |
| **KV namespace** | A simple key-value store. `OAUTH_KV` holds OAuth clients and tokens. Wrangler creates it for you on first deploy. |
| **workers.dev** | Your free Cloudflare subdomain. The server will live at `https://buildbook-mcp.<your-subdomain>.workers.dev`. |

## Tools

| Tool | What it does |
| --- | --- |
| `get_playbook` | Standards grouped by domain, or with `product`, the merged view that product follows (standards − exclusions + overrides + product-only). Also lists your products and domains. |
| `get_decision` | One decision in full: rationale, rejected alternatives, details, links, recent versions; with `product`, its override side by side with the standard. |
| `search` | Words across key, title, decision, rationale, details; or a tag. |
| `list_proposals` | Proposed changes, pending by default. Flags stale ones. |
| `propose_update` | Claude files a change (create / update / deprecate). Nothing changes until approved. |
| `review_proposal` | Approve or reject a proposal. Claude is told to call it only when you say so in the chat. |
| `start_new_product` | Create a product; it inherits every active standard at once. |

## Set it up (about 15 minutes)

You need Node.js (you already have it, since `npx supabase` worked).

### 1. Supabase: two settings

In the [Supabase dashboard](https://supabase.com/dashboard/project/qpxduizesiabltgtocoq):

1. **Project Settings → API Keys**: copy the **Publishable key** (starts with
   `sb_publishable_`). Put it in `wrangler.jsonc` in place of
   `REPLACE_WITH_YOUR_PUBLISHABLE_KEY`, or paste it in the chat and Claude will
   commit it. It is designed to be public.
2. **Authentication → URL Configuration → Redirect URLs → Add URL**:
   `http://localhost:8787/callback/**`
   (you'll add the live one after step 4).

Email sign-in is on by default. Supabase's built-in mailer sends only a few
emails an hour, which is fine for one person.

### 2. Get the code

```sh
cd ~/Documents/Personal/Antigravity/BuildBook
git pull
cd mcp
npm install
```

### 3. Try it locally (optional)

```sh
npm run dev
```

Leave that running. In a second Terminal window:

```sh
npx @modelcontextprotocol/inspector
```

A browser tab opens. Set **Transport** to *Streamable HTTP*, **URL** to
`http://localhost:8787/mcp`, click **Connect**, approve, enter your email,
click the link in the email **in the same browser**, then try the tools under
**Tools**. Stop both with `Ctrl+C`.

### 4. Deploy

```sh
npx wrangler login      # opens Cloudflare in the browser; click Allow
npm run deploy          # first deploy also creates the KV namespace
```

The last lines print your URL, like
`https://buildbook-mcp.<your-subdomain>.workers.dev`.

Back in Supabase → **Redirect URLs**, add
`https://buildbook-mcp.<your-subdomain>.workers.dev/callback/**`.

### 5. Connect Claude

claude.ai → **Settings → Connectors → Add custom connector**. Name it
BuildBook, URL `https://buildbook-mcp.<your-subdomain>.workers.dev/mcp`. Click
**Connect**, sign in, done. It shows up in Claude Desktop and mobile too.

Ask Claude: *"What's in my BuildBook playbook?"*

## Optional: Google sign-in

Needs a Google Cloud OAuth client (free). In Supabase: **Authentication →
Sign In / Providers → Google**, and follow the steps shown there. The "Continue
with Google" button works once that's on.

## Updating

```sh
git pull && npm install && npm run deploy
```

Logs: `npx wrangler tail`, or the Worker's **Observability** tab in the
Cloudflare dashboard.

## Development

- `npm run typecheck`
- End-to-end test against a local Postgres + PostgREST: see [test/README.md](test/README.md).
