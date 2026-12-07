# SketchUp CAD vendor notice

This tree is based on [sketchup-agent-harness](https://github.com/marlinBian/sketchup-agent-harness)
and is **vendored into Toolman** (no longer a live git submodule pin).

Toolman maintains local patches here (socket keep-alive, room macros, extension
auto-start loader, planner-facing tools, etc.). Upstream upgrades should be
merged carefully and re-validated against Toolman MCP packaging + SuBridge install.
