// The MCP tools Claude sees. Every query runs as the signed-in user through
// Supabase's REST API, so RLS keeps each person's playbook to themselves.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CfWorkerJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/cfworker';
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';

type Db = SupabaseClient;
type Text = { content: { type: 'text'; text: string }[]; isError?: boolean };

const INSTRUCTIONS = `BuildBook is the user's playbook: the decisions they reuse across every product they build (tech stack, design system, tokens, analytics, versioning and more).
- Standards apply to every product. A product can override a standard (same key) or exclude it, and can have product-only decisions.
- Before making a choice the playbook might cover, read it: get_playbook (pass product for the merged view a product should follow), search, get_decision.
- Never change decisions directly. When the user makes or changes a decision while building, call propose_update. The user reviews proposals in the BuildBook app or in chat.
- Only call review_proposal when the user has explicitly told you, in this conversation, to approve or reject that proposal.`;

export function buildServer(db: Db): McpServer {
  const server = new McpServer(
    { name: 'buildbook', version: '0.1.0' },
    { instructions: INSTRUCTIONS, jsonSchemaValidator: new CfWorkerJsonSchemaValidator() },
  );

  const read = { readOnlyHint: true, openWorldHint: false } as const;

  server.registerTool(
    'get_playbook',
    {
      title: 'Get playbook',
      description:
        "List the playbook's decisions, grouped by domain. Without `product`: the standards. With `product` (a slug): the merged view that product should follow, meaning standards, minus exclusions, with the product's overrides swapped in, plus product-only decisions. Also lists the user's products and the domains.",
      inputSchema: {
        product: z.string().optional().describe('Product slug, e.g. "atlas". Omit for standards only.'),
        domain: z.string().optional().describe('Only this domain slug, e.g. "tech-stack".'),
      },
      annotations: read,
    },
    ({ product, domain }) => run(() => getPlaybook(db, product, domain)),
  );

  server.registerTool(
    'get_decision',
    {
      title: 'Get decision',
      description:
        'Full detail of one decision by key: the decision, rationale, rejected alternatives, details, links to other decisions, and recent versions. With `product`, also shows whether that product overrides or excludes it.',
      inputSchema: {
        key: z.string().describe('Decision key, e.g. "tech-stack.backend".'),
        product: z.string().optional().describe('Product slug, to see its override.'),
      },
      annotations: read,
    },
    ({ key, product }) => run(() => getDecision(db, key, product)),
  );

  server.registerTool(
    'search',
    {
      title: 'Search playbook',
      description: 'Search decisions by words in their key, title, decision, rationale or details, or by tag.',
      inputSchema: {
        query: z.string().min(2).describe('Words to look for.'),
        product: z.string().optional().describe("Limit to standards plus this product's decisions."),
        include_deprecated: z.boolean().optional().describe('Also return deprecated decisions.'),
      },
      annotations: read,
    },
    ({ query, product, include_deprecated }) => run(() => search(db, query, product, include_deprecated ?? false)),
  );

  server.registerTool(
    'list_proposals',
    {
      title: 'List proposals',
      description: 'List proposed playbook changes. Defaults to the ones waiting for review.',
      inputSchema: {
        status: z.enum(['pending', 'approved', 'rejected', 'withdrawn']).optional(),
      },
      annotations: read,
    },
    ({ status }) => run(() => listProposals(db, status ?? 'pending')),
  );

  server.registerTool(
    'start_new_product',
    {
      title: 'Start new product',
      description:
        'Create a product. It inherits every active standard immediately; product decisions (overrides, exclusions, product-only) are then added through propose_update.',
      inputSchema: {
        name: z.string().min(1).describe('Display name, e.g. "Atlas".'),
        slug: z
          .string()
          .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/)
          .optional()
          .describe('Lowercase id; derived from the name if omitted.'),
        description: z.string().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    (args) => run(() => startProduct(db, args)),
  );

  server.registerTool(
    'propose_update',
    {
      title: 'Propose playbook change',
      description: `File a proposal to change the playbook. Nothing changes until the user approves it.
- action "create": a new decision. Give key, domain, title, decision (and ideally rationale, alternatives). With product and a key that matches a standard, it becomes that product's override; set override_mode "exclude" (with rationale) to drop the standard for that product.
- action "update": change an existing decision (identified by key, plus product for a product decision). Only the fields you pass change.
- action "deprecate": retire a decision.
Always write a one-line summary the user can approve from a list, and say why in reason.`,
      inputSchema: {
        action: z.enum(['create', 'update', 'deprecate']),
        key: z
          .string()
          .regex(/^[a-z0-9]+(-[a-z0-9]+)*(\.[a-z0-9]+(-[a-z0-9]+)*)*$/)
          .describe('Dotted topic key, e.g. "tech-stack.backend".'),
        product: z.string().optional().describe('Product slug for a product decision. Omit for a standard.'),
        domain: z.string().optional().describe('Domain slug, e.g. "tech-stack". Needed for a new decision.'),
        title: z.string().optional(),
        decision: z.string().optional().describe('The decision itself, one or two sentences.'),
        rationale: z.string().optional().describe('Why.'),
        details: z.string().optional().describe('Longer markdown: rules, examples, code.'),
        alternatives: z
          .array(z.object({ option: z.string(), reason: z.string() }))
          .optional()
          .describe('Options considered and rejected.'),
        tags: z.array(z.string()).optional(),
        override_mode: z.enum(['replace', 'exclude']).optional(),
        status: z.enum(['draft', 'active']).optional(),
        summary: z.string().min(3).describe('One line for the review list.'),
        reason: z.string().optional().describe('What prompted this, e.g. the conversation it came from.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    (args) => run(() => propose(db, args)),
  );

  server.registerTool(
    'review_proposal',
    {
      title: 'Approve or reject proposal',
      description:
        'Approve (apply) or reject a pending proposal. Only call this when the user has explicitly said, in this conversation, to approve or reject this specific proposal. Approving writes a new version of the decision; history keeps every old version.',
      inputSchema: {
        proposal_id: z.string().uuid(),
        approve: z.boolean().describe('true applies the change, false rejects it.'),
        note: z.string().optional().describe('Optional review note.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    ({ proposal_id, approve, note }) => run(() => review(db, proposal_id, approve, note)),
  );

  return server;
}

// ---------------------------------------------------------------------------
// Implementations

class UserError extends Error {}

async function run(fn: () => Promise<string>): Promise<Text> {
  try {
    return { content: [{ type: 'text', text: await fn() }] };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { content: [{ type: 'text', text: msg }], isError: true };
  }
}

function check<T>(res: { data: T | null; error: { message: string; code?: string; hint?: string | null } | null }): T {
  if (res.error) {
    if (res.error.code === 'PGRST301' || /jwt expired/i.test(res.error.message)) {
      throw new UserError('Your BuildBook session expired. Reconnect the BuildBook connector.');
    }
    throw new UserError(res.error.hint ? `${res.error.message} (${res.error.hint})` : res.error.message);
  }
  return res.data as T;
}

interface DecisionRow {
  id: string;
  key: string;
  title: string;
  decision: string;
  rationale: string | null;
  details: string | null;
  alternatives: { option: string; reason: string }[];
  tags: string[];
  status: string;
  version: number;
  product_id: string | null;
  override_mode: string | null;
  decided_by: string | null;
  decided_at: string;
  domains?: { slug: string; name: string } | null;
  products?: { slug: string } | null;
}

const DECISION_COLS =
  'id,key,title,decision,rationale,details,alternatives,tags,status,version,product_id,override_mode,decided_by,decided_at,domains(slug,name),products(slug)';

async function productBySlug(db: Db, slug: string): Promise<{ id: string; slug: string; name: string }> {
  const rows = check(await db.from('products').select('id,slug,name').eq('slug', slug).limit(1));
  if (!rows.length) throw new UserError(`No product "${slug}". Call get_playbook to see your products.`);
  return rows[0];
}

async function getPlaybook(db: Db, product?: string, domain?: string): Promise<string> {
  const [products, domains] = await Promise.all([
    db.from('products').select('slug,name').is('archived_at', null).order('name'),
    db.from('domains').select('slug,name,sort_order').order('sort_order'),
  ]);
  const productList = check(products);
  const domainList = check(domains);
  const domainName = new Map(domainList.map((d) => [d.slug, d.name]));
  const order = new Map(domainList.map((d, i) => [d.slug, i]));

  type Item = { key: string; domain: string; title: string; decision: string; version: number; source?: string };
  let items: Item[];
  let heading: string;

  if (product) {
    const p = await productBySlug(db, product);
    let q = db.from('product_playbook').select('key,domain_slug,title,decision,version,source').eq('product_id', p.id);
    if (domain) q = q.eq('domain_slug', domain);
    const rows = check(await q);
    items = rows.map((r) => ({ ...r, domain: r.domain_slug }));
    heading = `# ${p.name} playbook (standards + ${p.name} overrides)`;
  } else {
    let q = db
      .from('decisions')
      .select('key,title,decision,version,domains!inner(slug)')
      .is('product_id', null)
      .eq('status', 'active');
    if (domain) q = q.eq('domains.slug', domain);
    const rows = check(await q) as unknown as {
      key: string;
      title: string;
      decision: string;
      version: number;
      domains: { slug: string };
    }[];
    items = rows.map((r) => ({ key: r.key, domain: r.domains.slug, title: r.title, decision: r.decision, version: r.version }));
    heading = '# Standards';
  }

  items.sort((a, b) => (order.get(a.domain) ?? 999) - (order.get(b.domain) ?? 999) || a.key.localeCompare(b.key));

  const lines = [heading];
  if (!items.length) lines.push('', '_No active decisions yet._');
  let current = '';
  for (const it of items) {
    if (it.domain !== current) {
      current = it.domain;
      lines.push('', `## ${domainName.get(it.domain) ?? it.domain} (\`${it.domain}\`)`);
    }
    const tag = it.source && it.source !== 'standard' ? ` [${it.source}]` : '';
    lines.push(`- **${it.key}** v${it.version}${tag}: ${it.title}. ${it.decision}`);
  }
  lines.push(
    '',
    `Products: ${productList.length ? productList.map((p) => `${p.name} (\`${p.slug}\`)`).join(', ') : 'none yet'}`,
    `Domains: ${domainList.map((d) => `\`${d.slug}\``).join(', ')}`,
  );
  return lines.join('\n');
}

function formatDecision(d: DecisionRow): string {
  const out = [
    `### ${d.title} (\`${d.key}\`)`,
    `Layer: ${d.product_id ? `product \`${d.products?.slug}\`${d.override_mode ? `, ${d.override_mode}s the standard` : ''}` : 'standard'} · Domain: \`${d.domains?.slug}\` · Status: ${d.status} · v${d.version} · decided ${d.decided_at.slice(0, 10)}${d.decided_by ? ` by ${d.decided_by}` : ''}`,
    '',
    `**Decision:** ${d.decision}`,
  ];
  if (d.rationale) out.push(`**Why:** ${d.rationale}`);
  if (d.alternatives?.length) {
    out.push('**Rejected alternatives:**', ...d.alternatives.map((a) => `- ${a.option}: ${a.reason}`));
  }
  if (d.tags?.length) out.push(`**Tags:** ${d.tags.join(', ')}`);
  if (d.details) out.push('', d.details);
  return out.join('\n');
}

async function getDecision(db: Db, key: string, product?: string): Promise<string> {
  const p = product ? await productBySlug(db, product) : null;
  let q = db.from('decisions').select(DECISION_COLS).eq('key', key);
  q = p ? q.or(`product_id.is.null,product_id.eq.${p.id}`) : q.is('product_id', null);
  const rows = check(await q) as unknown as DecisionRow[];
  if (!rows.length) {
    throw new UserError(
      `No decision with key "${key}"${p ? ` in the standards or ${p.name}` : ' in the standards'}. Try search.`,
    );
  }
  const standard = rows.find((r) => !r.product_id);
  const own = rows.find((r) => r.product_id);
  const ids = rows.map((r) => r.id);

  const [links, history] = await Promise.all([
    db
      .from('decision_links')
      .select('kind,note,from:decisions!decision_links_from_id_fkey(key),to:decisions!decision_links_to_id_fkey(key),from_id')
      .or(`from_id.in.(${ids.join(',')}),to_id.in.(${ids.join(',')})`),
    db
      .from('decision_history')
      .select('decision_id,version,operation,changed_at,snapshot->>decided_by')
      .in('decision_id', ids)
      .order('changed_at', { ascending: false })
      .limit(6),
  ]);

  const out: string[] = [];
  if (p && own && standard) {
    out.push(
      own.override_mode === 'exclude'
        ? `**${p.name} excludes this standard.** ${own.rationale ?? ''}`
        : `**${p.name} overrides this standard.**`,
      '',
      formatDecision(own),
      '',
      '---',
      own.override_mode === 'exclude' ? 'The standard it excludes:' : 'The standard it overrides:',
      formatDecision(standard),
    );
  } else {
    if (p && standard && !own) out.push(`${p.name} follows this standard as is.`, '');
    out.push(formatDecision((own ?? standard)!));
  }

  const linkRows = check(links) as unknown as {
    kind: string;
    note: string | null;
    from: { key: string };
    to: { key: string };
    from_id: string;
  }[];
  if (linkRows.length) {
    out.push('', '**Links:**');
    for (const l of linkRows) {
      out.push(
        ids.includes(l.from_id)
          ? `- ${l.kind.replace('_', ' ')} \`${l.to.key}\``
          : `- \`${l.from.key}\` ${l.kind.replace('_', ' ')} this`,
      );
      if (l.note) out[out.length - 1] += ` (${l.note})`;
    }
  }
  const hist = check(history) as unknown as {
    decision_id: string;
    version: number;
    operation: string;
    changed_at: string;
    decided_by: string | null;
  }[];
  if (hist.length) {
    out.push(
      '',
      '**Recent versions:**',
      ...hist.map(
        (h) =>
          `- ${rows.length > 1 ? (h.decision_id === own?.id ? `${p?.slug} ` : 'standard ') : ''}v${h.version} ${h.operation} ${h.changed_at.slice(0, 10)}${h.decided_by ? ` by ${h.decided_by}` : ''}`,
      ),
    );
  }
  return out.join('\n');
}

async function search(db: Db, query: string, product: string | undefined, includeDeprecated: boolean): Promise<string> {
  // PostgREST filter syntax uses , ( ) as separators, so drop them from the text.
  const words = query
    .replace(/[,(){}%*\\"]/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (!words.length) throw new UserError('Give some words to search for.');
  const p = product ? await productBySlug(db, product) : null;

  // Every word must match somewhere; all conditions go in one and(...) filter.
  const conds = words.map(
    (w) =>
      `or(${['key', 'title', 'decision', 'rationale', 'details'].map((c) => `${c}.ilike.*${w}*`).join(',')},tags.cs.{${w.toLowerCase()}})`,
  );
  if (p) conds.push(`or(product_id.is.null,product_id.eq.${p.id})`);
  let q = db
    .from('decisions')
    .select(DECISION_COLS)
    .or(`and(${conds.join(',')})`)
    .limit(25);
  if (!includeDeprecated) q = q.neq('status', 'deprecated');
  const rows = check(await q) as unknown as DecisionRow[];
  if (!rows.length) return `Nothing matches "${query}".`;
  return [
    `${rows.length} match${rows.length === 1 ? '' : 'es'} for "${query}":`,
    ...rows.map(
      (d) =>
        `- **${d.key}**${d.product_id ? ` [${d.products?.slug}]` : ''} (${d.domains?.slug}, v${d.version}${d.status !== 'active' ? `, ${d.status}` : ''}): ${d.title}. ${d.decision}`,
    ),
  ].join('\n');
}

async function startProduct(db: Db, args: { name: string; slug?: string; description?: string }): Promise<string> {
  const slug =
    args.slug ??
    args.name
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
  if (!slug) throw new UserError('Give the product a slug made of lowercase letters and numbers.');
  const res = await db
    .from('products')
    .insert({ name: args.name, slug, description: args.description ?? null })
    .select('id,slug,name')
    .single();
  if (res.error?.code === '23505') throw new UserError(`You already have a product with slug "${slug}".`);
  const p = check(res);
  const { count } = await db.from('product_playbook').select('key', { count: 'exact', head: true }).eq('product_id', p.id);
  return `Created **${p.name}** (\`${p.slug}\`). It inherits ${count ?? 0} active standard${count === 1 ? '' : 's'}. Call get_playbook with product "${p.slug}" to see them, and propose_update with this product to add overrides.`;
}

interface ProposeArgs {
  action: 'create' | 'update' | 'deprecate';
  key: string;
  product?: string;
  domain?: string;
  title?: string;
  decision?: string;
  rationale?: string;
  details?: string;
  alternatives?: { option: string; reason: string }[];
  tags?: string[];
  override_mode?: 'replace' | 'exclude';
  status?: 'draft' | 'active';
  summary: string;
  reason?: string;
}

async function propose(db: Db, a: ProposeArgs): Promise<string> {
  const p = a.product ? await productBySlug(db, a.product) : null;
  const payload: Record<string, unknown> = {};
  for (const f of ['title', 'decision', 'rationale', 'details', 'alternatives', 'tags', 'override_mode', 'status'] as const) {
    if (a[f] !== undefined) payload[f] = a[f];
  }
  if (a.domain) payload.domain_slug = a.domain;

  let decisionId: string | null = null;
  let baseVersion: number | null = null;
  let note = '';

  let existingQ = db.from('decisions').select('id,version,status,domains(slug)').eq('key', a.key);
  existingQ = p ? existingQ.eq('product_id', p.id) : existingQ.is('product_id', null);
  const existing = check(await existingQ.limit(1)) as unknown as {
    id: string;
    version: number;
    status: string;
    domains: { slug: string };
  }[];

  if (a.action === 'create') {
    if (existing.length) {
      throw new UserError(
        `"${a.key}" already exists${p ? ` in ${p.name}` : ' as a standard'} (v${existing[0].version}). Use action "update".`,
      );
    }
    if (p) {
      const std = check(
        await db.from('decisions').select('id,domains(slug)').eq('key', a.key).is('product_id', null).limit(1),
      ) as unknown as {
        domains: { slug: string };
      }[];
      if (std.length) {
        if (!payload.domain_slug) payload.domain_slug = std[0].domains.slug;
        note =
          a.override_mode === 'exclude'
            ? ` It excludes the standard for ${p.name}.`
            : ` It overrides the standard for ${p.name}.`;
      }
    }
    if (!payload.domain_slug) throw new UserError('A new decision needs a domain. Call get_playbook to see the domain slugs.');
    if (a.override_mode !== 'exclude' && (!a.title || !a.decision))
      throw new UserError('A new decision needs a title and a decision.');
    if (a.override_mode === 'exclude' && !a.rationale) throw new UserError('Excluding a standard needs a rationale.');
    if (a.override_mode === 'exclude') {
      payload.title ??= `Not used in ${p?.name ?? 'this product'}`;
      payload.decision ??= `${a.key} does not apply to ${p?.name ?? 'this product'}.`;
    }
    payload.key = a.key;
  } else {
    if (!existing.length) {
      throw new UserError(
        `No decision "${a.key}"${p ? ` in ${p.name}` : ' in the standards'} to ${a.action}. To override a standard for a product, use action "create" with product.`,
      );
    }
    decisionId = existing[0].id;
    baseVersion = existing[0].version;
    if (a.action === 'update' && !Object.keys(payload).length) throw new UserError('Pass at least one field to change.');
  }

  const row = check(
    await db
      .from('proposals')
      .insert({
        action: a.action,
        decision_id: decisionId,
        base_version: baseVersion,
        product_id: p?.id ?? null,
        payload,
        summary: a.summary,
        reason: a.reason ?? null,
        proposed_by: 'claude',
      })
      .select('id')
      .single(),
  ) as { id: string };
  return `Proposal filed (id \`${row.id}\`): ${a.summary}.${note} It is waiting for the user's review. They can approve it in the BuildBook app, or tell you to approve it here.`;
}

async function listProposals(db: Db, status: string): Promise<string> {
  const rows = check(
    await db
      .from('proposals')
      .select(
        'id,action,summary,reason,payload,base_version,created_at,review_note,decisions!proposals_decision_id_fkey(key,version),products(slug)',
      )
      .eq('status', status)
      .order('created_at', { ascending: false })
      .limit(30),
  ) as unknown as {
    id: string;
    action: string;
    summary: string;
    reason: string | null;
    payload: Record<string, unknown>;
    base_version: number | null;
    created_at: string;
    review_note: string | null;
    decisions: { key: string; version: number } | null;
    products: { slug: string } | null;
  }[];
  if (!rows.length) return `No ${status} proposals.`;
  return rows
    .map((r) => {
      const key = r.decisions?.key ?? (r.payload.key as string | undefined) ?? '?';
      const stale =
        r.decisions && r.base_version !== null && r.decisions.version !== r.base_version
          ? ' **(stale: the decision changed since)**'
          : '';
      const fields = Object.entries(r.payload)
        .filter(([k]) => k !== 'key')
        .map(([k, v]) => `  - ${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`);
      return [
        `- \`${r.id}\` **${r.action}** \`${key}\`${r.products ? ` [${r.products.slug}]` : ''}, ${r.created_at.slice(0, 10)}${stale}`,
        `  ${r.summary}${r.reason ? ` (why: ${r.reason})` : ''}`,
        ...fields,
        ...(r.review_note ? [`  review note: ${r.review_note}`] : []),
      ].join('\n');
    })
    .join('\n');
}

async function review(db: Db, id: string, approve: boolean, note?: string): Promise<string> {
  if (approve) {
    const d = check(await db.rpc('apply_proposal', { p_id: id, p_note: note ?? null }).single()) as DecisionRow;
    return `Approved. \`${d.key}\` is now v${d.version} (${d.status}).`;
  }
  const res = check(await db.rpc('reject_proposal', { p_id: id, p_note: note ?? null }));
  if (!res || (Array.isArray(res) && !res.length)) throw new UserError('That proposal is not pending (or does not exist).');
  return 'Rejected.';
}
