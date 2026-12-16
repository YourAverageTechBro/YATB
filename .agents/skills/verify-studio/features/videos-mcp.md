# Videos MCP

A signed-in operator authorizes an MCP client with `videos:read` and `videos:write`. The client lists, reads, creates, and updates Studio videos.

## Sub-features

- `oauth-scopes` lists `videos:read` and `videos:write` as checkboxes on the consent screen next to the posts scopes.
- `mcp-tools` runs `list_videos`, `get_video`, `create_video`, and `update_video` against local Studio.
- `mcp-scope` returns a tool error when a write tool runs with only `videos:read`.
- `mcp-create-link` creates a short and a long-form integration linked to an organic long-form video.

## How to get to it (user POV)

- Point an MCP client at `http://localhost:3001/mcp`.
- On the consent screen, leave `videos:read` and `videos:write` checked, choose Allow.

## Driving it with Codex computer control

Preconditions:

- Local D1 has migrations through `0018_drop_mcp_access_tokens.sql`.
- A verified allowlisted session exists.

- **OAuth.** Run `.agents/skills/verify-studio/scripts/verify-mcp-oauth.mjs`.
- **Tools.** Run `.agents/skills/verify-studio/scripts/verify-videos-mcp.mjs`.
- **Scope.** A read-only videos grant gets a missing-scope tool error on `create_video`, not HTTP 401.
- **UI.** Open the created short and integration in `/videos/<id>` and confirm the Script field after `update_video`.

## Gotchas

- Create defaults status to `not-started`. An optional `status` uses the same enum and the existing update path after insert.
- PR #39 occupancy is picker-only. Shared organic links still save on main.
- Never log or paste access tokens into evidence files.
