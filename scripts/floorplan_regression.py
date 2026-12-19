#!/usr/bin/env python3
"""Offline floorplan regression: parse each drawing, import it through the
SketchUp MCP CLI (no SketchUp needed), and report the numbers that decide
whether modeling can proceed.

Usage:
  python3 scripts/floorplan_regression.py [--cases cases.json] [--baseline out.json] [--save]

cases.json: [{"name": "...", "source": "/abs/path.dwg", "env": {"PLAN_REGION": "..."}}]
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
PARSE_SCRIPT = REPO / "apps/desktop/src/main/services/task-runtime/planner/floorplan-vector-parse.py"
MCP_DIR = REPO / "vendor/cad/sketchup/mcp_server"
MCP_PY = MCP_DIR / ".venv/bin/python"
DEFAULT_CASES = REPO / "scripts/floorplan_regression_cases.json"


def run_case(case: dict, work_root: Path) -> dict:
    source = Path(case["source"]).expanduser()
    project = work_root / case["name"]
    if project.exists():
        shutil.rmtree(project)
    project.mkdir(parents=True)
    shutil.copy2(source, project / source.name)
    mpl_cache = work_root / ".mplconfig"
    mpl_cache.mkdir(exist_ok=True)
    env = {
        "MPLCONFIGDIR": str(mpl_cache),
        **os.environ,
        "REQUESTED_SOURCE": source.name,
        **case.get("env", {}),
    }
    parse = subprocess.run(
        [sys.executable, str(PARSE_SCRIPT)], cwd=project, env=env, capture_output=True, text=True, timeout=900
    )
    report: dict = {"name": case["name"], "parse_exit": parse.returncode}
    parse_json = project / ".toolman/su/floorplan_parse.json"
    interp = project / ".toolman/su/source_interpretation.json"
    if not parse_json.exists():
        report["error"] = (parse.stdout + parse.stderr)[-1500:]
        return report
    parsed = json.loads(parse_json.read_text(encoding="utf-8"))
    report.update(
        {
            "source_kind": parsed.get("source_kind"),
            "wall_segments": parsed.get("wall_segment_count"),
            "furniture": parsed.get("furniture_item_count"),
            "furniture_scheme": (parsed.get("selected_furniture_scheme") or {}).get("scheme_id"),
            "wall_cluster_selection": parsed.get("wall_cluster_selection"),
            "plans": [
                f"{plan.get('id')}:{plan.get('position')} walls={plan.get('wall_segment_count')}"
                f"{' same_layout' if plan.get('same_layout_as_selected') else ''}"
                f" used_for={','.join(plan.get('used_for') or []) or '-'}"
                for plan in parsed.get("plan_candidates") or []
            ],
        }
    )
    if not interp.exists():
        report["error"] = "no source_interpretation.json"
        return report
    imported = subprocess.run(
        [
            str(MCP_PY),
            "-m",
            "mcp_server.cli",
            "import-floorplan",
            str(project),
            str(project / source.name),
            "--source-interpretation",
            str(interp),
            "--force",
        ],
        cwd=MCP_DIR,
        capture_output=True,
        text=True,
        timeout=900,
    )
    try:
        result = json.loads(imported.stdout[imported.stdout.index("{") :])
    except ValueError:
        report["import_error"] = (imported.stdout + imported.stderr)[-1500:]
        return report
    qa = result.get("geometry_qa") or {}
    report.update(
        {
            "import_status": result.get("status"),
            "qa": qa.get("status"),
            "qa_blockers": qa.get("blocker_count"),
        }
    )
    for domain, keys in (("architecture", ("walls", "openings", "spaces")), ("furniture", None)):
        path = project / f"design_{domain}.json"
        if not path.exists():
            continue
        data = json.loads(path.read_text(encoding="utf-8"))
        if keys is None:
            report["model_furniture"] = sum(len(v) for v in data.values() if isinstance(v, (list, dict)))
            continue
        for key in keys:
            report[key] = len(data.get(key) or [])
    blockers = qa.get("blockers") or []
    if blockers:
        report["qa_blocker_detail"] = [
            f"{item.get('relation')} {item.get('wall_ids')}" if isinstance(item, dict) else str(item)[:160]
            for item in blockers[:5]
        ]
    return report


KEYS = ("wall_segments", "walls", "openings", "spaces", "furniture", "model_furniture", "qa", "qa_blockers")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--cases", default=str(DEFAULT_CASES))
    parser.add_argument("--baseline", default=str(REPO / ".tmp-floorplan-regression/baseline.json"))
    parser.add_argument("--save", action="store_true", help="write results as the new baseline")
    args = parser.parse_args()
    cases = json.loads(Path(args.cases).read_text(encoding="utf-8"))
    work_root = Path(tempfile.mkdtemp(prefix="tm-floorplan-regression-"))
    results = [run_case(case, work_root) for case in cases]
    baseline_path = Path(args.baseline)
    baseline = {}
    if baseline_path.exists():
        baseline = {item["name"]: item for item in json.loads(baseline_path.read_text(encoding="utf-8"))}
    for item in results:
        print(f"== {item['name']}")
        for key, value in item.items():
            if key == "name":
                continue
            before = baseline.get(item["name"], {}).get(key)
            mark = f"   (基线 {before})" if key in KEYS and before is not None and before != value else ""
            print(f"  {key}: {value}{mark}")
    if args.save:
        baseline_path.parent.mkdir(parents=True, exist_ok=True)
        baseline_path.write_text(json.dumps(results, ensure_ascii=False, indent=2), encoding="utf-8")
        print(f"baseline saved: {baseline_path}")
    print(f"work dir: {work_root}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
