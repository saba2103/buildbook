# BuildBook

A living playbook for building apps, read and updated by your own Claude through an MCP server.

- `supabase/` holds the database: migrations, config and tests.
- `docs/schema.md` explains the data model.
- `mcp/` is the MCP server (Cloudflare Worker) that connects your Claude to the playbook. Setup steps are in [`mcp/README.md`](mcp/README.md).
