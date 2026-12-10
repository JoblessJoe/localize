# Security

## Trust model

`localize-mcp` is a **local stdio MCP server**. It has no network listener and no authentication,
because it does not need either: the MCP client that starts it is the only caller.

The `offload` tool runs the `command` you give it through `/bin/sh -c`. This is intentional: it is
how a local model gets to read test output, builds and logs. It is the same level of access as a
shell tool in your agent, and it runs with your user's permissions.

What this means for you:

- Only connect `localize-mcp` to MCP clients you trust.
- **Do not expose it over HTTP or any network** (for example through an MCP-to-HTTP bridge)
  without your own authentication in front. Anyone who can reach it can run commands as you.
- Like any agent with shell access, a prompt-injected agent can call `offload` with a hostile
  command. Review or restrict tool approvals in your client if you process untrusted content
  (web pages, logs, files from unknown sources).
- For stronger isolation, run the server in a container or VM with no network and no secrets.

Reports that only show "`offload` executes the command it is given" are working as intended.

## Reporting a vulnerability

Found something outside that model (for example, a way to run code without calling `offload`, a
path traversal in `ask_repo`, or secrets leaking into logs)? Please report it privately:

- GitHub: use **Security → Report a vulnerability** on the repository.
- Do not open a public issue for it.

I will reply within 7 days and aim to fix confirmed issues within 30 days.

## Supported versions

Only the latest published version of `localize-mcp` gets fixes.
