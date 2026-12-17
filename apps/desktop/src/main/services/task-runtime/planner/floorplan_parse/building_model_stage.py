"""Write the D-stage building model, quality report, sync diff, and review HTML."""

from __future__ import annotations

import json
import time
from pathlib import Path

from .building_heights import collect_heights
from .building_model import build_building_model, modeling_plan
from .helpers_06 import load_json_object
from .sketchup_component_audit import audit_components
from .sketchup_model_sync import diff_models
from .sketchup_verify_model import write_verification_report

OUT_DIR = Path(".toolman/su")


def _html(model: dict, plan: dict, sync: dict) -> str:
    quality = model.get("quality") or {}
    rows = []
    for key in ("geometry_quality", "dimension_quality", "topology_quality", "source_completeness", "modeling_usability"):
        for item in quality.get(key) or []:
            rows.append(f"<li>{key}: {item.get('code')} {item.get('message') or item.get('wall_id') or item.get('opening_id') or ''}</li>")
    return (
        "<html><body><h1>建筑模型质量检查</h1>"
        f"<p>状态：{quality.get('validation_status')}</p>"
        f"<p>坐标系：{(model.get('coordinate_system') or {}).get('name')} / {(model.get('units'))}</p>"
        f"<p>SketchUp 实机验证：未执行</p>"
        f"<p>确认后才允许建模：{plan.get('confirmation_required')}</p>"
        f"<p>增量：新增 {len(sync.get('added') or [])}，修改 {len(sync.get('modified') or [])}，锁定 {len(sync.get('locked') or [])}</p>"
        "<ul>" + "".join(rows) + "</ul></body></html>"
    )


def run_building_model_stage(interpretation_path: Path | None = None) -> dict:
    started = time.perf_counter()
    from .artifact_paths import existing_interpretation

    path = interpretation_path or existing_interpretation()
    interpretation = load_json_object(path) if path.is_file() else {}
    previous_path = OUT_DIR / "building_model.json"
    previous = load_json_object(previous_path) if previous_path.is_file() else None
    model = build_building_model(interpretation)
    plan = modeling_plan(model)
    sync = diff_models(previous, model)
    heights = collect_heights(interpretation, load_json_object(OUT_DIR / "project_heights.json") if (OUT_DIR / "project_heights.json").is_file() else {})
    components = audit_components(
        [
            Path(".").resolve(),
            Path(__file__).resolve().parents[8] / "vendor" / "cad" / "sketchup",
        ]
    )
    plan["missing_components"] = components.get("missing_components") or []
    plan["execute"] = False
    verification = write_verification_report(OUT_DIR / "sketchup_verification.json")
    model["height_report"] = heights
    model["component_audit"] = components
    model["sketchup_verification"] = verification
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    version = int(previous.get("version") or 0) + 1 if isinstance(previous, dict) else 1
    model["version"] = version
    model["elapsed_ms"] = int((time.perf_counter() - started) * 1000)
    previous_path.write_text(json.dumps(model, ensure_ascii=False, indent=2), encoding="utf-8")
    (OUT_DIR / "building_model_quality.json").write_text(json.dumps(model.get("quality") or {}, ensure_ascii=False, indent=2), encoding="utf-8")
    return {"model": model, "plan": plan, "sync": sync, "version": version, "elapsed_ms": model["elapsed_ms"]}
