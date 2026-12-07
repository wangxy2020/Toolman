---
name: cad-template
description: Template for CAD/DCC skills. Copy to skills/{app}/SKILL.md and bind SKILL_DEFAULT_MCP_SERVER_IDS.
---

# CAD skill template

## Preconditions

1. Host CAD app is installed and running.
2. Bridge / add-in is installed (prefer auto-start on host launch).
3. Matching MCP server (`{app}-mcp-server`) is **enabled globally** and attached to the assistant.
   Enabling this skill alone does not connect tools if the MCP preset stays disabled.

## Bridge failure modes (report clearly)

- Host app not running
- Bridge not loaded
- Transport unavailable (socket / port)

## Workflow

1. Confirm connection once (scene / units / bridge health).
2. Prefer batch / project / composite tools over many primitive mutations.
3. Prefer semantic placement over raw coordinates when the MCP supports it.
4. Confirm with a query **after the batch**, not after every small step.
5. Do not invent geometry APIs that are not in the tool list.

## Units

Document the app’s coordinate system and units here (e.g. mm, Z-up).
