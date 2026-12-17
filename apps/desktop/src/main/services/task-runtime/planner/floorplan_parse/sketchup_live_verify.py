"""SketchUp live verification. Do not mark success unless the model is reopened."""

from __future__ import annotations

import json
import sys
from pathlib import Path

from sketchup_verify_model import verification_report


def main() -> int:
    model = Path(sys.argv[1]) if len(sys.argv) > 1 else None
    report = verification_report(model)
    report["sketchup_installed"] = Path("/Applications/SketchUp 2024/SketchUp.app").exists()
    report["executed"] = False
    if model is None or not model.is_file():
        report["pending"].append("尚未提供可复查的 .skp 文件")
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0 if report["sketchup_verified"] else 2


if __name__ == "__main__":
    raise SystemExit(main())
