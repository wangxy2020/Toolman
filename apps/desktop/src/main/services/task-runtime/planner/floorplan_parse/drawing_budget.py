"""Stop oversized drawings before block expansion becomes the parse result."""

from __future__ import annotations

import json
from pathlib import Path

from .constants import PARSE_ENTITY_LIMIT
from .helpers_01 import write_report
from .runtime import out_json, out_md


def modelspace_over_budget(doc, limit: int = PARSE_ENTITY_LIMIT) -> dict:
    count = len(list(doc.modelspace()))
    return {
        "over_budget": count > limit,
        "modelspace_count": count,
        "limit": limit,
        "reason": "图幅过大，需先分图幅后再解析" if count > limit else None,
    }


def write_budget_block(source: Path, budget: dict, layouts: list[str], texts: list[str]) -> None:
    interpretation = {
        "version": "1.1",
        "strategy": "vector_budget_block",
        "parse_level": "inventory_only",
        "modeling_allowed": False,
        "modeling_status": "blocked",
        "source": {"source_type": source.suffix.lower().lstrip("."), "files": [str(source)]},
        "walls": [],
        "openings": [],
        "rooms": [],
        "sheet_budget": budget,
        "sheet_inventory": {"layouts": layouts, "title_texts": texts[:20]},
        "quality_issues": [
            {
                "code": "drawing_over_budget",
                "severity": "blocker",
                "message": budget.get("reason") or "图纸超过解析规模上限",
            }
        ],
    }
    out = Path(".toolman/su/source_interpretation.json")
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(interpretation, ensure_ascii=False, indent=2), encoding="utf-8")
    payload = {
        "source_kind": "vector",
        "source_file": source.name,
        "parse_level": "inventory_only",
        "modeling_allowed": False,
        "modeling_status": "blocked",
        "entity_count": budget.get("modelspace_count"),
        "sheet_budget": budget,
        "needs_vision": False,
    }
    lines = [
        "# 平面图识别报告（矢量）",
        "",
        f"- 源文件：`{source.name}`",
        f"- 模型空间图元：{budget.get('modelspace_count')}",
        f"- 规模上限：{budget.get('limit')}",
        "- 状态：blocked",
        f"- 原因：{budget.get('reason')}",
        "- 未展开块，也未生成墙段。请先分图幅再解析。",
    ]
    write_report(payload, lines)
    if not out_md.exists() or not out_json.exists():
        raise SystemExit(5)
