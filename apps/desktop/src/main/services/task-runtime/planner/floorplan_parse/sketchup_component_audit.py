"""Check mapped component files. Missing files are reported, not replaced."""

from __future__ import annotations

import json
from pathlib import Path

from .sketchup_component_registry import REGISTRY


def _match_component(component_path: str, roots: list[Path]) -> list[str]:
    needle = component_path.replace("\\", "/").split("/")[-1].lower()
    found = []
    for root in roots:
        if not root.exists():
            continue
        for path in root.rglob("*.skp"):
            if needle and needle in path.stem.lower() and path.is_file() and path.stat().st_size > 0:
                found.append(str(path))
    return found


def audit_components(search_roots: list[Path]) -> dict:
    missing = []
    found = []
    for object_type, mapping in REGISTRY.items():
        component_path = mapping.get("component_path")
        if not component_path:
            continue
        matches = _match_component(str(component_path), search_roots)
        record = {
            "object_type": object_type,
            "component_path": component_path,
            "exists": bool(matches),
            "readable": bool(matches),
            "load_tested": False,
            "definition_valid": False,
            "size_checked": False,
            "insertion_checked": False,
            "scale_rotation_checked": False,
        }
        if matches:
            found.append({**record, "files": matches[:3]})
        else:
            missing.append({**record, "reason": "skp_not_found"})
    fixture = Path(__file__).resolve().parents[8] / "vendor/cad/sketchup/mcp_server/tests/fixtures/bathroom/component_library.json"
    fixture_assets = []
    if fixture.is_file():
        document = json.loads(fixture.read_text(encoding="utf-8"))
        for item in document.get("components") or []:
            skp = str(((item.get("assets") or {}).get("skp_path")) or "")
            fixture_assets.append(
                {
                    "id": item.get("id"),
                    "skp_path": skp,
                    "exists": False,
                    "reason": "环境变量路径未解析到真实文件",
                }
            )
    return {
        "found": found,
        "missing_components": missing,
        "fixture_assets": fixture_assets,
        "mapping_checked": True,
        "component_load_verified": False,
        "note": "组件映射检查与 SketchUp 实际加载分开。缺失组件不自动替换。",
    }
