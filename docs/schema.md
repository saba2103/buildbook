# BuildBook data model

BuildBook stores the playbook as **decisions** in Supabase Postgres. A decision is either a **standard** (shared by every product) or a **product decision** (belongs to one product, and may override a standard). Claude never edits decisions directly: it files **proposals**, and the owner approves them. Every version of every decision is kept in **decision_history**.

Migration: [`supabase/migrations/20261211120000_init_playbook_schema.sql`](../supabase/migrations/20261211120000_init_playbook_schema.sql)

## Tables at a glance

```
domains ──< decisions >── products
               │  ▲
               │  └── decision_links (depends_on, relates_to, conflicts_with, supersedes)
               ├──< decision_history   (one row per version, written by trigger)
               └──< proposals          (pending changes from Claude, approved by the owner)

product_playbook (view) = standards + product overrides, resolved per product
```

| Table | What one row is | Key columns |
| --- | --- | --- |
| `domains` | An area of the playbook, e.g. Tech stack, Token hierarchy | `slug`, `name`, `parent_id`, `owner_id` (NULL = built-in) |
| `products` | An app built with the playbook | `slug`, `name`, `archived_at` |
| `decisions` | One decision, standard or product-level | `key`, `domain_id`, `product_id`, `title`, `decision`, `rationale`, `alternatives`, `status`, `version`, `override_mode` |
| `decision_links` | A relation between two decisions | `from_id`, `to_id`, `kind`, `note` |
| `proposals` | A change waiting for approval | `action`, `decision_id`, `base_version`, `payload`, `summary`, `reason`, `status` |
| `decision_history` | A snapshot of one version of a decision | `decision_id`, `version`, `operation`, `snapshot`, `proposal_id` |

## The decision record

| Field | Meaning |
| --- | --- |
| `key` | Stable topic id, dotted: `tech-stack.backend`, `tokens.naming`. Same key = same topic across layers. |
| `domain_id` | Which domain it belongs to. |
| `product_id` | NULL for a standard; set for a product decision. |
| `title` | Short name. |
| `decision` | The decision itself, one or two sentences. |
| `rationale` | Why. |
| `details` | Optional longer markdown (examples, rules, code). |
| `alternatives` | JSON array of options rejected: `[{"option": "Firebase", "reason": "lock-in"}]`. |
| `tags` | Free tags for search. |
| `override_mode` | Product decisions only: `replace` or `exclude` (see below). |
| `status` | `draft`, `active`, `deprecated`. Only `active` shows in the product view. |
| `version` | Starts at 1, bumped automatically when content changes. |
| `decided_by`, `decided_at` | Who made the current version and when. `claude` when applied from a proposal. |

Dependencies are rows in `decision_links` rather than an array on the decision, so they can be queried both ways ("what depends on the backend choice?").

## Standards and overrides

There is no separate overrides table. A product decision **with the same `key` as a standard** is that standard's override:

- **replace**: the product uses its own decision instead. Set automatically when the key matches a standard.
- **exclude**: the standard does not apply to this product. Needs a `rationale`.
- A product decision whose key matches no standard is a **product-only** decision.

One table keeps one shape for every decision, one history mechanism, and lets a product decision be promoted to a standard later by clearing `product_id`.

### The resolved view: `product_playbook`

`select * from product_playbook where product_slug = 'cove'` returns what a builder should follow for that product:

1. every active standard, unless the product excludes it,
2. with the product's replacement swapped in where one exists,
3. plus the product-only decisions.

Each row has `source` = `standard`, `override` or `product`, and carries `standard_id` / `standard_version` so Claude can tell when a standard moved on under an override. The view runs with the caller's permissions (`security_invoker`), so RLS applies.

## Versioning

- A `BEFORE UPDATE` trigger bumps `version` whenever the content changes (no bump for touches like `updated_at`).
- An `AFTER` trigger writes the full row to `decision_history` on insert, every versioned update and delete. History rows survive deletion of the decision.
- If the change came from a proposal, the history row links to it (`proposal_id`).
- Users can read their history but cannot write it; only the trigger can.

A playbook-wide version (for example "standards v1.3") is not in this migration. It can be added later as a `releases` table that pins a set of decision versions.

## Write-back: proposals

1. Claude (through the MCP server) inserts a `proposals` row: `action` = `create`, `update` or `deprecate`; `payload` holds the proposed fields using the decision column names (`domain_slug` works in place of `domain_id`); `summary` is the one line shown in the review list.
2. For `update` and `deprecate`, `base_version` records the version Claude read.
3. The owner calls `apply_proposal(id, note)`. It applies the change in one transaction, marks the proposal `approved`, and records the history. If the decision has moved past `base_version`, it refuses, so a stale proposal never overwrites a newer decision.
4. `reject_proposal(id, note)` marks it `rejected`.

Only fields present in `payload` change on `update`; the rest stay.

## Security (RLS)

- Every table has RLS on. Rows belong to `owner_id`, which defaults to `auth.uid()`.
- `products`, `decisions`, `decision_links`, `proposals`: the owner can read and write their own rows only.
- `domains`: built-in domains (`owner_id` NULL) are readable by every signed-in user and writable by nobody through the API; users can add their own.
- `decision_history`: read-only for the owner.
- Triggers also check that a decision's product and domain, and both ends of a link, belong to the same user.
- The `anon` role gets nothing.

This is single-user today and multi-user ready: each user has a separate playbook. Shared team playbooks would add an `orgs` table and swap `owner_id` checks for membership checks.

## Built-in domains

Seeded by the migration, shaped by the Cove app build playbook:

| slug | Name |
| --- | --- |
| `product-research` | Product research |
| `positioning-voice` | Positioning, voice and copy |
| `foundations` | Foundations |
| `design-system` | Design system |
| `tokens` | Token hierarchy (child of design-system) |
| `tech-stack` | Tech stack |
| `architecture` | Architecture |
| `analytics` | Analytics |
| `quality` | Quality gates |
| `build-process` | Build process |
| `versioning` | Versioning and release |
| `launch` | Launch |

## Testing locally

`supabase/tests/playbook_smoke_test.sql` covers overrides, excludes, the resolved view, proposals (including a stale one), history, and that a second user sees none of the first user's data. It runs in a transaction and rolls back.

On plain Postgres 15+ (no Supabase):

```sh
createdb bb_test
psql -d bb_test -f supabase/tests/supabase_stub.sql
psql -d bb_test -f supabase/migrations/20261211120000_init_playbook_schema.sql
psql -d bb_test -v ON_ERROR_STOP=1 -f supabase/tests/playbook_smoke_test.sql
```

## Applying to Supabase

Not applied yet. After review:

```sh
npx supabase login
npx supabase link --project-ref qpxduizesiabltgtocoq
npx supabase db push
```

## Open questions

(Answered: the MCP server signs each user in with Supabase Auth and queries as that user with their JWT, so RLS applies; it never uses the service key. See `mcp/README.md`.)


- Whether approval happens in Claude (the user says "approve") or in a small web page. The schema supports both.
