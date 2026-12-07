# CAD MCP modules

Toolman CAD integrations follow one contract: **one app → one stdio MCP + Skill + host Bridge**.

## Layout

```text
vendor/cad/
  {app}/
    mcp_server/     # MCP process (Python/Node); launched via uv/node
    bridge/         # or su_bridge/, add-in sources — runs inside the host CAD
    skills/         # optional upstream designer skills
```

Packaged builds copy this tree to `process.resourcesPath/cad/` (see `apps/desktop/electron-builder.yml`).
Do not rely on a developer `.venv` inside `mcp_server/` — release uses `uv run` against the shipped sources.

## Registered apps

| App | Server id | Status |
|-----|-----------|--------|
| sketchup | `sketchup-mcp-server` | P1 (Toolman-vendored + patched harness) |
| revit | `revit-mcp-server` | placeholder |
| 3dsmax | `3dsmax-mcp-server` | placeholder |
| solidworks | `solidworks-mcp-server` | placeholder |

## Add a CAD checklist

See [docs/cad-mcp-modules.md](../../docs/cad-mcp-modules.md).
