-- Smoke test for the playbook schema. Runs inside a transaction and rolls back.
-- Needs Supabase's auth schema (or tests/supabase_stub.sql on plain Postgres).
--   psql -v ON_ERROR_STOP=1 -f supabase/tests/playbook_smoke_test.sql
begin;

insert into auth.users (id) values
  ('00000000-0000-0000-0000-00000000000a'),
  ('00000000-0000-0000-0000-00000000000b');

set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', true);

-- User A: one product and three standards
insert into public.products (slug, name) values ('cove', 'Cove');

insert into public.decisions (domain_id, key, title, decision, rationale, alternatives)
select id, 'tech-stack.backend', 'Backend', 'Use Supabase', 'Postgres + auth, free tier',
       '[{"option":"Firebase","reason":"NoSQL, lock-in"}]'
from public.domains where slug = 'tech-stack';

insert into public.decisions (domain_id, key, title, decision)
select id, 'tech-stack.mobile', 'Mobile framework', 'Use Flutter'
from public.domains where slug = 'tech-stack';

insert into public.decisions (domain_id, key, title, decision)
select id, 'analytics.tool', 'Analytics tool', 'Use PostHog'
from public.domains where slug = 'analytics';

-- Product: replace mobile (override_mode set automatically), exclude analytics, add its own
insert into public.decisions (domain_id, product_id, key, title, decision, rationale)
select d.id, p.id, 'tech-stack.mobile', 'Mobile framework', 'Use SwiftUI', 'iOS only'
from public.domains d, public.products p where d.slug = 'tech-stack' and p.slug = 'cove';

insert into public.decisions (domain_id, product_id, key, title, decision, rationale, override_mode)
select d.id, p.id, 'analytics.tool', 'Analytics tool', 'None', 'Privacy-first app, no analytics', 'exclude'
from public.domains d, public.products p where d.slug = 'analytics' and p.slug = 'cove';

insert into public.decisions (domain_id, product_id, key, title, decision)
select d.id, p.id, 'product-research.audience', 'Audience', 'Couples in long-distance relationships'
from public.domains d, public.products p where d.slug = 'product-research' and p.slug = 'cove';

insert into public.decision_links (from_id, to_id, kind)
select a.id, b.id, 'depends_on'
from public.decisions a, public.decisions b
where a.key = 'tech-stack.mobile' and a.product_id is null
  and b.key = 'tech-stack.backend' and b.product_id is null;

do $$
declare r record; n int;
begin
  select count(*) into n from public.product_playbook where product_slug = 'cove';
  assert n = 3, format('expected 3 resolved decisions, got %s', n);

  select * into r from public.product_playbook where key = 'tech-stack.mobile';
  assert r.decision = 'Use SwiftUI' and r.source = 'override', 'mobile should be overridden';

  select * into r from public.product_playbook where key = 'tech-stack.backend';
  assert r.source = 'standard', 'backend should come from the standard';

  assert not exists (select 1 from public.product_playbook where key = 'analytics.tool'),
    'analytics should be excluded';

  select * into r from public.product_playbook where key = 'product-research.audience';
  assert r.source = 'product', 'audience is product-only';

  select override_mode::text into r from public.decisions where key = 'tech-stack.mobile' and product_id is not null;
  assert r.override_mode = 'replace', 'override_mode should be set automatically';
end $$;

-- Proposal: update the backend standard, approve it
insert into public.proposals (action, decision_id, base_version, payload, summary, reason)
select 'update', id, version,
       '{"decision":"Use Supabase with RLS on every table","tags":["security"]}',
       'Require RLS on every table', 'Multi-user readiness'
from public.decisions where key = 'tech-stack.backend' and product_id is null;

select public.apply_proposal(id, 'Looks good') from public.proposals where summary = 'Require RLS on every table';

do $$
declare r record; n int;
begin
  select * into r from public.decisions where key = 'tech-stack.backend' and product_id is null;
  assert r.version = 2, format('expected version 2, got %s', r.version);
  assert r.decided_by = 'claude', 'decided_by should be the proposer';
  assert r.rationale = 'Postgres + auth, free tier', 'untouched fields stay';

  select count(*) into n from public.decision_history where decision_id = r.id;
  assert n = 2, format('expected 2 history rows, got %s', n);

  assert exists (select 1 from public.decision_history
                 where decision_id = r.id and version = 2 and proposal_id is not null),
    'history should link the proposal';

  assert (select status from public.proposals where summary = 'Require RLS on every table') = 'approved';
end $$;

-- A stale proposal (based on version 1) must be refused
insert into public.proposals (action, decision_id, base_version, payload, summary)
select 'update', id, 1, '{"decision":"Use Firebase"}', 'Stale change'
from public.decisions where key = 'tech-stack.backend' and product_id is null;

do $$
begin
  perform public.apply_proposal(id) from public.proposals where summary = 'Stale change';
  raise exception 'stale proposal was applied';
exception when others then
  assert sqlerrm like '%proposal was based on 1%', sqlerrm;
end $$;

-- Proposal: create a new standard by domain slug
insert into public.proposals (action, payload, summary)
values ('create',
        '{"key":"versioning.scheme","domain_slug":"versioning","title":"Version scheme","decision":"MAJOR.MINOR.PATCH-stage.N"}',
        'Add version scheme');
select public.apply_proposal(id) from public.proposals where summary = 'Add version scheme';

do $$
begin
  assert exists (select 1 from public.product_playbook where key = 'versioning.scheme' and product_slug = 'cove'),
    'new standard should flow into the product view';
end $$;

-- Users cannot write history directly
do $$
begin
  insert into public.decision_history (owner_id, decision_id, version, operation, snapshot)
  values ('00000000-0000-0000-0000-00000000000a', gen_random_uuid(), 1, 'insert', '{}');
  raise exception 'history insert was allowed';
exception when insufficient_privilege then null;
end $$;

-- User B sees none of A's data, but does see built-in domains
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000b', true);

do $$
begin
  assert (select count(*) from public.decisions) = 0, 'B must not see A''s decisions';
  assert (select count(*) from public.products) = 0, 'B must not see A''s products';
  assert (select count(*) from public.product_playbook) = 0, 'B must not see A''s playbook';
  assert (select count(*) from public.decision_history) = 0, 'B must not see A''s history';
  assert (select count(*) from public.domains) = 12, 'B should see the 12 built-in domains';
end $$;

-- B cannot edit built-in domains
update public.domains set name = 'hacked' where slug = 'tech-stack';
do $$
begin
  assert (select name from public.domains where slug = 'tech-stack') = 'Tech stack', 'built-in domain was changed';
end $$;

-- B cannot attach a decision to A's product
do $$
begin
  insert into public.decisions (domain_id, product_id, key, title, decision)
  select d.id, (select id from public.products limit 1), 'x.y', 'x', 'y'
  from public.domains d where d.slug = 'tech-stack';
  -- products is invisible to B, so product_id is NULL here and this is a standard
  assert (select product_id from public.decisions where key = 'x.y') is null;
end $$;

select 'ALL SMOKE TESTS PASSED' as result;
rollback;
