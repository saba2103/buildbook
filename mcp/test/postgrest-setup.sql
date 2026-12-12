-- Local-test only: lets PostgREST log in and read the user id from its JWT claims.
create role authenticator login password 'auth' noinherit;
grant anon, authenticated to authenticator;
create or replace function auth.uid() returns uuid language sql stable as
$$ select nullif(coalesce(current_setting('request.jwt.claims', true)::json->>'sub', current_setting('request.jwt.claim.sub', true)), '')::uuid $$;
insert into auth.users values ('11111111-1111-1111-1111-111111111111'), ('22222222-2222-2222-2222-222222222222');
