"""Paths and injection values shared by the parse modules."""

from __future__ import annotations

from pathlib import Path

OUT_MD = ".toolman/su/floorplan_parse_report.md"
OUT_JSON = ".toolman/su/floorplan_parse.json"
REQUESTED_SOURCE = ""
out_md = Path(OUT_MD)
out_json = Path(OUT_JSON)
root = Path(".").resolve()


def save_stage_locals(ctx: dict, local_vars: dict, names: tuple[str, ...]) -> None:
    for name in names:
        ctx[name] = local_vars[name] if name in local_vars else None


def configure(out_md_value: str, out_json_value: str, requested_source: str) -> None:
    global OUT_MD, OUT_JSON, REQUESTED_SOURCE, out_md, out_json, root
    OUT_MD = out_md_value
    OUT_JSON = out_json_value
    REQUESTED_SOURCE = requested_source
    out_md = Path(OUT_MD)
    out_json = Path(OUT_JSON)
    out_md.parent.mkdir(parents=True, exist_ok=True)
    root = Path(".").resolve()
