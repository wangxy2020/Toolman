import json
from pathlib import Path

from mcp_server.tools.import_pipeline import remove_previous_import_entities, superseded_import_ids


def _manifest(root: Path, import_id: str, path: str, digest: str) -> dict:
    manifest = {"import_id": import_id, "source": {"original_path": path, "sha256": digest}}
    folder = root / ".toolman" / "su" / "imports" / import_id
    folder.mkdir(parents=True)
    (folder / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    return manifest


def test_reimport_supersedes_earlier_imports_of_the_same_file(tmp_path: Path) -> None:
    _manifest(tmp_path, "import_001", "/p/plan.dwg", "aaa")
    _manifest(tmp_path, "import_002", "/p/other.dwg", "bbb")
    _manifest(tmp_path, "import_003", "/p/renamed.dwg", "ccc")
    current = _manifest(tmp_path, "import_004", "/p/plan.dwg", "ccc")

    assert superseded_import_ids(tmp_path, current, "import_004") == ["import_001", "import_003"]


def test_superseded_walls_are_removed_but_other_sources_stay(tmp_path: Path) -> None:
    model = {
        "walls": {
            "wall_003": {"source": {"import_id": "import_003"}},
            "wall_009": {"source": {"import_id": "import_002"}},
        }
    }
    removed = remove_previous_import_entities(model, "import_003")
    assert removed["walls"] == ["wall_003"]
    assert list(model["walls"]) == ["wall_009"]
