# End-to-end test (local, no Supabase account needed)

`e2e.mjs` acts like claude.ai: it registers an OAuth client, signs in through
`/authorize` with the email-link flow, gets and refreshes tokens, and calls
every tool. A second user checks that RLS keeps playbooks apart.

It runs against a local stand-in for Supabase:

- Postgres 15+ with the real migration
- [PostgREST](https://postgrest.org) (what Supabase's `/rest/v1` is)
- `fake-supabase.mjs` on port 54321: proxies `/rest/v1` to PostgREST and fakes
  `/auth/v1` (magic link with PKCE, token, refresh)

```sh
# database
createdb bb
psql -d bb -f ../supabase/tests/supabase_stub.sql \
           -f ../supabase/migrations/20261211120000_init_playbook_schema.sql \
           -f test/postgrest-setup.sql

# services (each in its own terminal)
postgrest test/postgrest.conf
node test/fake-supabase.mjs
printf 'SUPABASE_URL=http://localhost:54321\nSUPABASE_PUBLISHABLE_KEY=test-key\n' > .dev.vars
npm run dev

# the test (expects an empty playbook; to rerun, truncate the tables)
node test/e2e.mjs
```
