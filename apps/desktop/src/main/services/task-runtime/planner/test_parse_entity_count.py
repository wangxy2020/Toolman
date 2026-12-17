"""Generated DXF keeps more than 200 entities in the parse JSON."""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import ezdxf

ROOT = Path(__file__).resolve().parent


def test_more_than_200_entities_stay_in_json(tmp_path):
    doc = ezdxf.new()
    doc.header["$INSUNITS"] = 4
    msp = doc.modelspace()
    for index in range(220):
        y = index * 10
        msp.add_line((0, y), (4000, y), dxfattribs={"layer": "WALL"})
    drawing = tmp_path / "many.dxf"
    doc.saveas(drawing)
    out_dir = tmp_path / ".toolman" / "su"
    out_dir.mkdir(parents=True)
    env = os.environ.copy()
    env["TOOLMAN_SCRIPT_DIR"] = str(ROOT)
    env["OUT_MD"] = ".toolman/su/floorplan_parse_report.md"
    env["OUT_JSON"] = ".toolman/su/floorplan_parse.json"
    env["REQUESTED_SOURCE"] = "many.dxf"
    completed = subprocess.run(
        [sys.executable, str(ROOT / "floorplan-vector-parse.py")],
        cwd=tmp_path,
        env=env,
        capture_output=True,
        text=True,
        timeout=120,
    )
    assert completed.returncode == 0, completed.stderr or completed.stdout
    payload = json.loads((out_dir / "floorplan_parse.json").read_text(encoding="utf-8"))
    assert payload["entity_count"] >= 220
    assert payload["cad_entity_count"] >= 220
    interpretation = json.loads((out_dir / "source_interpretation.json").read_text(encoding="utf-8"))
    assert interpretation["modeling_status"] in {"partial", "review_required", "blocked", "ready"}
    assert interpretation["modeling_allowed"] is (interpretation["modeling_status"] == "ready")
