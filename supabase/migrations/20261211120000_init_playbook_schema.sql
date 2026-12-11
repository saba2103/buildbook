-- BuildBook: initial playbook schema
--
-- Two layers of decisions live in one table:
--   * standards: decisions.product_id IS NULL, reused by every product
--   * product decisions: decisions.product_id IS NOT NULL. If one shares a
--     `key` with a standard, it overrides that standard for that product.
--
-- Every write to `decisions` is snapshotted into `decision_history` by a
-- trigger, and Claude never edits decisions directly: it files `proposals`
-- that the owner approves with apply_proposal().
--
-- All tables are owned per user (owner_id = auth.uid()) and protected by RLS.
-- See docs/schema.md for the reasoning.

-- ---------------------------------------------------------------------------
-- Types
-- ---------------------------------------------------------------------------

create type public.decision_status as enum ('draft', 'active', 'deprecated');

-- How a product decision relates to the standard with the same key.
--   replace: the product uses its own decision instead of the standard
--   exclude: the standard does not apply to this product at all
create type public.override_mode as enum ('replace', 'exclude');

create type public.link_kind as enum ('depends_on', 'relates_to', 'conflicts_with', 'supersedes');

create type public.proposal_action as enum ('create', 'update', 'deprecate');

create type public.proposal_status as enum ('pending', 'approved', 'rejected', 'withdrawn');

-- ---------------------------------------------------------------------------
-- Shared helpers
-- ---------------------------------------------------------------------------

create or replace function public.set_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

-- ---------------------------------------------------------------------------
-- domains: the areas of the playbook (tech stack, analytics, tokens, ...)
-- owner_id NULL = built-in domain, readable by everyone, editable by no one
-- through the API. Users can add their own domains.
-- ---------------------------------------------------------------------------

create table public.domains (
  id          uuid primary key default gen_random_uuid(),
  owner_id    uuid references auth.users (id) on delete cascade,
  slug        text not null check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  name        text not null,
  description text,
  parent_id   uuid references public.domains (id) on delete set null,
  sort_order  int  not null default 100,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique nulls not distinct (owner_id, slug)
);

create trigger domains_set_updated_at
  before update on public.domains
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------------
-- products: each app built with the playbook
-- ---------------------------------------------------------------------------

create table public.products (
  id          uuid primary key default gen_random_uuid(),
  owner_id    uuid not null default auth.uid() references auth.users (id) on delete cascade,
  slug        text not null check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  name        text not null,
  description text,
  archived_at timestamptz,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (owner_id, slug)
);

create trigger products_set_updated_at
  before update on public.products
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------------
-- decisions: one record per decision, standard or product-level
-- ---------------------------------------------------------------------------

create table public.decisions (
  id            uuid primary key default gen_random_uuid(),
  owner_id      uuid not null default auth.uid() references auth.users (id) on delete cascade,
  domain_id     uuid not null references public.domains (id) on delete restrict,
  product_id    uuid references public.products (id) on delete cascade,

  -- Stable topic id, e.g. 'tech-stack.backend'. A product decision with the
  -- same key as a standard is that standard's override.
  key           text not null check (key ~ '^[a-z0-9]+(-[a-z0-9]+)*(\.[a-z0-9]+(-[a-z0-9]+)*)*$'),
  title         text not null,
  decision      text not null,            -- the decision, one or two sentences
  rationale     text,                     -- why
  details       text,                     -- optional longer markdown body
  -- [{ "option": "Firebase", "reason": "vendor lock-in" }, ...]
  alternatives  jsonb not null default '[]'::jsonb check (jsonb_typeof(alternatives) = 'array'),
  tags          text[] not null default '{}',

  -- Only meaningful on product decisions that override a standard.
  override_mode public.override_mode,

  status        public.decision_status not null default 'active',
  version       int not null default 1,
  decided_by    text,                     -- free text: a person, or 'claude'
  decided_at    timestamptz not null default now(),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),

  constraint decisions_override_only_on_products
    check (override_mode is null or product_id is not null),
  -- an 'exclude' carries no decision of its own but still needs a reason
  constraint decisions_exclude_has_rationale
    check (override_mode is distinct from 'exclude' or rationale is not null)
);

-- One live record per key per layer (standards share product_id NULL).
create unique index decisions_owner_product_key_uniq
  on public.decisions (owner_id, product_id, key) nulls not distinct;

create index decisions_domain_idx  on public.decisions (domain_id);
create index decisions_product_idx on public.decisions (product_id);
create index decisions_tags_idx    on public.decisions using gin (tags);

create trigger decisions_30_set_updated_at
  before update on public.decisions
  for each row execute function public.set_updated_at();

-- Bump version when the substance of a decision changes.
create or replace function public.decisions_bump_version()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if (new.title, new.decision, new.rationale, new.details, new.alternatives,
      new.tags, new.override_mode, new.status, new.domain_id, new.key)
     is distinct from
     (old.title, old.decision, old.rationale, old.details, old.alternatives,
      old.tags, old.override_mode, old.status, old.domain_id, old.key)
  then
    new.version := old.version + 1;
  else
    new.version := old.version;
  end if;
  return new;
end;
$$;

create trigger decisions_20_bump_version
  before update on public.decisions
  for each row execute function public.decisions_bump_version();

-- Product decisions must belong to a product owned by the same user, and an
-- override must point at a key that exists as a standard.
create or replace function public.decisions_check_scope()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.product_id is not null and not exists (
    select 1 from public.products p
    where p.id = new.product_id and p.owner_id = new.owner_id
  ) then
    raise exception 'product % does not belong to this user', new.product_id;
  end if;

  -- a product decision that shares a key with a standard is an override
  if new.product_id is not null and new.override_mode is null and exists (
    select 1 from public.decisions s
    where s.owner_id = new.owner_id and s.product_id is null and s.key = new.key
  ) then
    new.override_mode := 'replace';
  end if;

  if new.override_mode is not null and not exists (
    select 1 from public.decisions s
    where s.owner_id = new.owner_id and s.product_id is null and s.key = new.key
  ) then
    raise exception 'override for key % has no matching standard', new.key;
  end if;

  if not exists (
    select 1 from public.domains d
    where d.id = new.domain_id and (d.owner_id is null or d.owner_id = new.owner_id)
  ) then
    raise exception 'domain % is not available to this user', new.domain_id;
  end if;

  return new;
end;
$$;

-- BEFORE triggers run in name order: scope check, then version bump, then timestamp.
create trigger decisions_10_check_scope
  before insert or update on public.decisions
  for each row execute function public.decisions_check_scope();

-- ---------------------------------------------------------------------------
-- decision_links: dependencies and other relations between decisions
-- ---------------------------------------------------------------------------

create table public.decision_links (
  id          uuid primary key default gen_random_uuid(),
  owner_id    uuid not null default auth.uid() references auth.users (id) on delete cascade,
  from_id     uuid not null references public.decisions (id) on delete cascade,
  to_id       uuid not null references public.decisions (id) on delete cascade,
  kind        public.link_kind not null default 'depends_on',
  note        text,
  created_at  timestamptz not null default now(),
  unique (from_id, to_id, kind),
  check (from_id <> to_id)
);

create index decision_links_to_idx on public.decision_links (to_id);

create or replace function public.decision_links_check_owner()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if (select count(*) from public.decisions d
      where d.id in (new.from_id, new.to_id) and d.owner_id = new.owner_id) <> 2 then
    raise exception 'both decisions in a link must belong to this user';
  end if;
  return new;
end;
$$;

create trigger decision_links_check_owner
  before insert or update on public.decision_links
  for each row execute function public.decision_links_check_owner();

-- ---------------------------------------------------------------------------
-- proposals: changes suggested by Claude (or the user) awaiting approval
-- ---------------------------------------------------------------------------

create table public.proposals (
  id             uuid primary key default gen_random_uuid(),
  owner_id       uuid not null default auth.uid() references auth.users (id) on delete cascade,
  action         public.proposal_action not null,
  -- target: the decision to update or deprecate (NULL for 'create')
  decision_id    uuid references public.decisions (id) on delete set null,
  -- the version the proposer read; apply fails if the decision moved on
  base_version   int,
  -- for 'create': the product the new decision belongs to (NULL = standard)
  product_id     uuid references public.products (id) on delete cascade,
  -- the proposed fields, same names as decisions columns
  -- (key, domain_slug or domain_id, title, decision, rationale, details,
  --  alternatives, tags, override_mode, status)
  payload        jsonb not null default '{}'::jsonb check (jsonb_typeof(payload) = 'object'),
  summary        text not null,           -- one line for the review list
  reason         text,                    -- why the proposer wants it
  proposed_by    text not null default 'claude',
  status         public.proposal_status not null default 'pending',
  review_note    text,
  reviewed_at    timestamptz,
  applied_decision_id uuid references public.decisions (id) on delete set null,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  check ((action = 'create') = (decision_id is null and base_version is null))
);

create index proposals_pending_idx on public.proposals (owner_id, created_at) where status = 'pending';

create trigger proposals_set_updated_at
  before update on public.proposals
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------------
-- decision_history: append-only snapshot of every version of every decision
-- Written only by trigger. Survives deletion of the decision.
-- ---------------------------------------------------------------------------

create table public.decision_history (
  id           bigint generated always as identity primary key,
  owner_id     uuid not null references auth.users (id) on delete cascade,
  decision_id  uuid not null,             -- no FK: history outlives the row
  version      int  not null,
  operation    text not null check (operation in ('insert', 'update', 'delete')),
  snapshot     jsonb not null,            -- the full row after the change (before, for delete)
  proposal_id  uuid references public.proposals (id) on delete set null,
  changed_by   uuid,                      -- auth.uid() at the time
  changed_at   timestamptz not null default now()
);

create index decision_history_decision_idx on public.decision_history (decision_id, version);

create or replace function public.decisions_record_history()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_proposal uuid := nullif(current_setting('buildbook.proposal_id', true), '')::uuid;
begin
  if tg_op = 'DELETE' then
    insert into public.decision_history (owner_id, decision_id, version, operation, snapshot, proposal_id, changed_by)
    values (old.owner_id, old.id, old.version, 'delete', to_jsonb(old), v_proposal, auth.uid());
    return old;
  end if;

  -- skip no-op updates (e.g. only updated_at changed)
  if tg_op = 'UPDATE' and new.version = old.version then
    return new;
  end if;

  insert into public.decision_history (owner_id, decision_id, version, operation, snapshot, proposal_id, changed_by)
  values (new.owner_id, new.id, new.version, lower(tg_op), to_jsonb(new), v_proposal, auth.uid());
  return new;
end;
$$;

create trigger decisions_record_history
  after insert or update or delete on public.decisions
  for each row execute function public.decisions_record_history();

-- ---------------------------------------------------------------------------
-- product_playbook: the resolved view a product's builder reads
--   standards, minus the ones the product excludes, with the product's
--   replacements swapped in, plus decisions that exist only for the product.
-- security_invoker so RLS on the base tables applies to the caller.
-- ---------------------------------------------------------------------------

create view public.product_playbook
with (security_invoker = true)
as
-- standards, or the product's replacement of them
select
  p.id                                   as product_id,
  p.slug                                 as product_slug,
  coalesce(o.id, s.id)                   as decision_id,
  s.key,
  d.slug                                 as domain_slug,
  coalesce(o.title, s.title)             as title,
  coalesce(o.decision, s.decision)       as decision,
  coalesce(o.rationale, s.rationale)     as rationale,
  coalesce(o.details, s.details)         as details,
  coalesce(o.alternatives, s.alternatives) as alternatives,
  coalesce(o.tags, s.tags)               as tags,
  coalesce(o.version, s.version)         as version,
  case when o.id is null then 'standard' else 'override' end as source,
  s.id                                   as standard_id,
  s.version                              as standard_version
from public.products p
join public.decisions s
  on s.owner_id = p.owner_id and s.product_id is null and s.status = 'active'
join public.domains d on d.id = s.domain_id
left join public.decisions o
  on o.product_id = p.id and o.key = s.key and o.status = 'active'
where o.override_mode is distinct from 'exclude'
union all
-- decisions that exist only for this product
select
  p.id, p.slug, x.id, x.key, d.slug, x.title, x.decision, x.rationale,
  x.details, x.alternatives, x.tags, x.version, 'product', null, null
from public.products p
join public.decisions x on x.product_id = p.id and x.status = 'active'
join public.domains d on d.id = x.domain_id
where not exists (
  select 1 from public.decisions s
  where s.owner_id = x.owner_id and s.product_id is null and s.key = x.key
    and s.status = 'active'
)
and x.override_mode is distinct from 'exclude';

-- ---------------------------------------------------------------------------
-- Proposal workflow
-- ---------------------------------------------------------------------------

-- Approve and apply a pending proposal in one transaction. Runs as the
-- caller (security invoker), so RLS still decides what they may change.
create or replace function public.apply_proposal(p_id uuid, p_note text default null)
returns public.decisions
language plpgsql
security invoker
set search_path = ''
as $$
declare
  pr     public.proposals;
  cur    public.decisions;
  res    public.decisions;
  v_domain uuid;
  pl     jsonb;
begin
  select * into pr from public.proposals where id = p_id for update;
  if not found then
    raise exception 'proposal % not found', p_id;
  end if;
  if pr.status <> 'pending' then
    raise exception 'proposal % is %, not pending', p_id, pr.status;
  end if;

  pl := pr.payload;
  perform set_config('buildbook.proposal_id', pr.id::text, true);

  -- resolve domain by id or slug (user's own domain wins over built-in)
  if pl ? 'domain_id' then
    v_domain := (pl->>'domain_id')::uuid;
  elsif pl ? 'domain_slug' then
    select id into v_domain from public.domains
    where slug = pl->>'domain_slug' and (owner_id = pr.owner_id or owner_id is null)
    order by owner_id nulls last limit 1;
    if v_domain is null then
      raise exception 'unknown domain %', pl->>'domain_slug';
    end if;
  end if;

  if pr.action = 'create' then
    insert into public.decisions (
      owner_id, domain_id, product_id, key, title, decision, rationale, details,
      alternatives, tags, override_mode, status, decided_by
    ) values (
      pr.owner_id, v_domain, pr.product_id, pl->>'key', pl->>'title', pl->>'decision',
      pl->>'rationale', pl->>'details',
      coalesce(pl->'alternatives', '[]'::jsonb),
      coalesce(array(select jsonb_array_elements_text(pl->'tags')), '{}'),
      (pl->>'override_mode')::public.override_mode,
      coalesce((pl->>'status')::public.decision_status, 'active'),
      pr.proposed_by
    )
    returning * into res;

  else
    select * into cur from public.decisions where id = pr.decision_id for update;
    if not found then
      raise exception 'decision % no longer exists', pr.decision_id;
    end if;
    if pr.base_version is not null and cur.version <> pr.base_version then
      raise exception 'decision % is at version %, proposal was based on %',
        cur.id, cur.version, pr.base_version
        using hint = 'Re-read the decision and file a new proposal.';
    end if;

    if pr.action = 'deprecate' then
      update public.decisions
      set status = 'deprecated', decided_by = pr.proposed_by, decided_at = now()
      where id = cur.id
      returning * into res;
    else
      update public.decisions set
        domain_id     = coalesce(v_domain, domain_id),
        title         = coalesce(pl->>'title', title),
        decision      = coalesce(pl->>'decision', decision),
        rationale     = case when pl ? 'rationale' then pl->>'rationale' else rationale end,
        details       = case when pl ? 'details'   then pl->>'details'   else details end,
        alternatives  = coalesce(pl->'alternatives', alternatives),
        tags          = case when pl ? 'tags'
                             then array(select jsonb_array_elements_text(pl->'tags'))
                             else tags end,
        override_mode = case when pl ? 'override_mode'
                             then (pl->>'override_mode')::public.override_mode
                             else override_mode end,
        status        = coalesce((pl->>'status')::public.decision_status, status),
        decided_by    = pr.proposed_by,
        decided_at    = now()
      where id = cur.id
      returning * into res;
    end if;
  end if;

  update public.proposals
  set status = 'approved', reviewed_at = now(), review_note = p_note,
      applied_decision_id = res.id
  where id = pr.id;

  perform set_config('buildbook.proposal_id', '', true);
  return res;
end;
$$;

create or replace function public.reject_proposal(p_id uuid, p_note text default null)
returns public.proposals
language sql
security invoker
set search_path = ''
as $$
  update public.proposals
  set status = 'rejected', reviewed_at = now(), review_note = p_note
  where id = p_id and status = 'pending'
  returning *;
$$;

-- ---------------------------------------------------------------------------
-- Row level security
-- ---------------------------------------------------------------------------

alter table public.domains          enable row level security;
alter table public.products         enable row level security;
alter table public.decisions        enable row level security;
alter table public.decision_links   enable row level security;
alter table public.proposals        enable row level security;
alter table public.decision_history enable row level security;

-- domains: read built-ins and your own; write only your own
create policy domains_select on public.domains for select to authenticated
  using (owner_id is null or owner_id = (select auth.uid()));
create policy domains_insert on public.domains for insert to authenticated
  with check (owner_id = (select auth.uid()));
create policy domains_update on public.domains for update to authenticated
  using (owner_id = (select auth.uid())) with check (owner_id = (select auth.uid()));
create policy domains_delete on public.domains for delete to authenticated
  using (owner_id = (select auth.uid()));

-- products, decisions, links, proposals: owner only
create policy products_all on public.products for all to authenticated
  using (owner_id = (select auth.uid())) with check (owner_id = (select auth.uid()));
create policy decisions_all on public.decisions for all to authenticated
  using (owner_id = (select auth.uid())) with check (owner_id = (select auth.uid()));
create policy decision_links_all on public.decision_links for all to authenticated
  using (owner_id = (select auth.uid())) with check (owner_id = (select auth.uid()));
create policy proposals_all on public.proposals for all to authenticated
  using (owner_id = (select auth.uid())) with check (owner_id = (select auth.uid()));

-- history: read-only for the owner; only the trigger writes it
create policy decision_history_select on public.decision_history for select to authenticated
  using (owner_id = (select auth.uid()));

revoke insert, update, delete on public.decision_history from anon, authenticated;
revoke all on all tables in schema public from anon;
revoke execute on function public.apply_proposal(uuid, text)  from anon, public;
revoke execute on function public.reject_proposal(uuid, text) from anon, public;
grant  execute on function public.apply_proposal(uuid, text)  to authenticated;
grant  execute on function public.reject_proposal(uuid, text) to authenticated;
grant  select on public.product_playbook to authenticated;

-- ---------------------------------------------------------------------------
-- Built-in domains (shaped by the Cove app build playbook)
-- ---------------------------------------------------------------------------

insert into public.domains (slug, name, description, sort_order) values
  ('product-research',  'Product research',        'Who it is for, the problem, competitors, what to build first', 10),
  ('positioning-voice', 'Positioning, voice and copy', 'One-line positioning, voice rules, one word per concept, banned words', 20),
  ('foundations',       'Foundations',             'Principles every product starts from: accessibility, privacy, safety, offline', 30),
  ('design-system',     'Design system',           'Components, layout, type, colour, contrast, corners and spacing rules', 40),
  ('tech-stack',        'Tech stack',              'Languages, frameworks, backend, hosting, libraries and repo conventions', 60),
  ('architecture',      'Architecture',            'Data model, backend choices, privacy rules, release safety', 70),
  ('analytics',         'Analytics',               'What to measure, events, governance, tools', 80),
  ('quality',           'Quality gates',           'Checks every change must pass: tests, lint, performance, standards', 90),
  ('build-process',     'Build process',           'Plan of action, prompts, queue, review loop, trackers', 100),
  ('versioning',        'Versioning and release',  'Version scheme, nomenclature, lockstep files, release and rollout steps', 110),
  ('launch',            'Launch',                  'Website, onboarding, roadmap, store listing', 120);

insert into public.domains (slug, name, description, parent_id, sort_order)
select 'tokens', 'Token hierarchy', 'Design token tiers, naming and authoring rules', id, 50
from public.domains where slug = 'design-system' and owner_id is null;
