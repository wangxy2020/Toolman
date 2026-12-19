# Toolman floorplan vector parse. cwd is the project workspace.
# OUT_MD / OUT_JSON / REQUESTED_SOURCE are injected by Toolman after the marker.
from __future__ import annotations

import os
import sys
from pathlib import Path


def _utf8_stdio() -> None:
    """Windows pipes default to the ANSI code page; parse logs are Chinese."""
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if callable(reconfigure):
            try:
                reconfigure(encoding="utf-8")
            except (AttributeError, OSError, ValueError):
                pass


_utf8_stdio()

# === TOOLMAN_OUT_PATHS ===
if "OUT_MD" not in globals():
    OUT_MD = os.environ.get("OUT_MD", ".toolman/su/floorplan_parse_report.md")
if "OUT_JSON" not in globals():
    OUT_JSON = os.environ.get("OUT_JSON", ".toolman/su/floorplan_parse.json")
if "REQUESTED_SOURCE" not in globals():
    REQUESTED_SOURCE = os.environ.get("REQUESTED_SOURCE", "")

_SCRIPT_DIR = Path(__file__).resolve().parent if "__file__" in globals() else Path(
    os.environ.get("TOOLMAN_SCRIPT_DIR", ".")
).resolve()
if str(_SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(_SCRIPT_DIR))

from floorplan_parse import runtime

runtime.configure(str(OUT_MD), str(OUT_JSON), str(REQUESTED_SOURCE))

from floorplan_parse.constants import *  # noqa: F403
from floorplan_parse.helpers_01 import *  # noqa: F403
from floorplan_parse.helpers_02 import *  # noqa: F403
from floorplan_parse.helpers_03 import *  # noqa: F403
from floorplan_parse.helpers_04 import *  # noqa: F403
from floorplan_parse.helpers_05 import *  # noqa: F403
from floorplan_parse.helpers_06 import *  # noqa: F403
from floorplan_parse.helpers_07 import *  # noqa: F403
from floorplan_parse.helpers_08 import *  # noqa: F403
from floorplan_parse.helpers_09 import *  # noqa: F403
from floorplan_parse.helpers_10 import *  # noqa: F403
from floorplan_parse.helpers_11 import *  # noqa: F403
from floorplan_parse.helpers_12 import *  # noqa: F403
from floorplan_parse.opening_width import *  # noqa: F403
from floorplan_parse.select_source import select_sources
from floorplan_parse import raster_stage
from floorplan_parse import vector_stage_01
from floorplan_parse import vector_stage_02
from floorplan_parse import vector_stage_03
from floorplan_parse import vector_stage_04
from floorplan_parse import vector_stage_05
from floorplan_parse import vector_stage_06
from floorplan_parse import vector_stage_07
from floorplan_parse import vector_stage_08
from floorplan_parse import vector_stage_09

root = runtime.root
out_md = runtime.out_md
out_json = runtime.out_json


def main() -> None:
    vectors, rasters = select_sources()
    ctx = {
        "vectors": vectors,
        "rasters": rasters,
        "requested": str(REQUESTED_SOURCE or "").strip(),
    }
    if vectors:
        for stage in (
            vector_stage_01,
            vector_stage_02,
            vector_stage_03,
            vector_stage_04,
            vector_stage_05,
            vector_stage_06,
            vector_stage_07,
            vector_stage_08,
            vector_stage_09,
        ):
            stage.run(ctx)
        return
    raster_stage.run(ctx)


if __name__ == "__main__":
    main()
