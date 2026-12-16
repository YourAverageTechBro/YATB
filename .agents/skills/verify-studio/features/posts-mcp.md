# Posts MCP

A signed-in operator authorizes an MCP client at `/mcp` with OAuth. The client lists posts, reads a thread with short-lived media URLs, and records posted ids.

## Sub-features

- `oauth-consent` shows the client name, redirect host, and scope checkboxes after Studio login.
- `mcp-unauthenticated` returns 401 with `WWW-Authenticate` pointing at protected resource metadata.
- `mcp-scope` returns a tool error when `mark_posted` runs without `posts:mark_posted`.
- `mcp-tools` runs `list_posts`, `get_post`, and `mark_posted` against a seeded draft.
- `mcp-revoke` from Settings Connected apps returns 401 for that grant.

## How to get to it (user POV)

- Point an MCP client at `http://localhost:3001/mcp` with no token.
- Sign in to Studio if asked, review scopes, choose Allow.
- Open **Settings** to see and revoke connected apps.

## Driving it with Codex computer control

Preconditions:

- Local D1 has migrations through `0018_drop_mcp_access_tokens.sql` and `0014_posts.sql`.
- Local KV binding `OAUTH_KV` exists.
- A verified allowlisted session exists.
- A `post_draft` row exists for the tool calls.

- **401.** `POST /mcp` without Authorization returns `401` and a `resource_metadata` challenge. A `yst_` bearer also returns `401`.
- **OAuth.** Run `.agents/skills/verify-studio/scripts/verify-mcp-oauth.mjs`.
- **Tools.** Run `.agents/skills/verify-studio/scripts/verify-mcp.mjs` with OAuth access tokens and a seeded post id.
- **Scope.** A grant with only `posts:read` gets a missing-scope tool error on `mark_posted`, not 401.
- **Revoke.** Revoke the app in Settings. The access token then returns `401`.

## Gotchas

- Auto-deploy does not apply D1 migrations. Production needs `0018` applied and an `OAUTH_KV` namespace bound before OAuth works.
- Never log or paste access tokens into evidence files.
- `mark_posted` does not publish to X or Threads. It only stores ids the operator already posted.
- CCO must reconnect with OAuth. `yst_` tokens no longer work.
