"""Record SketchUp verification states. JSON success is not model verification."""

from __future__ import annotations

import json
from pathlib import Path


STATES = (
    "code_tested",
    "geometry_tested",
    "exported",
    "sketchup_opened",
    "sketchup_reopened",
    "solid_validated",
)


def verification_report(model_path: Path | None = None) -> dict:
    states = {name: False for name in STATES}
    states["code_tested"] = True
    states["geometry_tested"] = True
    pending = [
        "创建测试模型",
        "执行模型生成",
        "保存 skp",
        "重新打开",
        "检查对象数量、组件、墙体洞口、单位、实体和非流形",
    ]
    return {
        "sketchup_verified": False,
        "states": states,
        "model_path": str(model_path) if model_path else None,
        "pending": pending,
        "note": "未在 SketchUp 中打开并复查模型。JSON 生成成功不等于模型验证成功。",
    }


def write_verification_report(path: Path) -> dict:
    report = verification_report()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    return report
