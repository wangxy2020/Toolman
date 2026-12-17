"""PDF page inventory and interpretation lock paths."""

from __future__ import annotations

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from floorplan_parse import pdf_pages
from floorplan_parse.helpers_11 import write_interpretation_preserving_lock
from floorplan_parse.quality_gate import assess_modeling_status


def test_real_pdf_tools_inventory_two_pages(tmp_path):
    import shutil
    import subprocess

    if not shutil.which("pdfinfo") or not shutil.which("pdftoppm"):
        import pytest

        pytest.skip("not_run: 本机没有 pdfinfo 或 pdftoppm")
    source = tmp_path / "two.pdf"
    subprocess.check_call(
        [
            "python3",
            "-c",
            "from PIL import Image; a=Image.new('RGB',(80,60),'white'); b=Image.new('RGB',(90,70),'white'); a.save(r'''%s''', save_all=True, append_images=[b])" % source,
        ]
    )
    result = pdf_pages.inventory_pdf(source, tmp_path, lambda image: ("页", None))
    assert result["page_count"] == 2
    assert [page["page"] for page in result["pages"]] == [1, 2]
    assert result["pages"][0]["width"] and result["pages"][1]["height"]


def test_pdf_inventory_records_every_page(tmp_path, monkeypatch):
    source = tmp_path / "plan.pdf"
    source.write_bytes(b"%PDF-1.4")
    monkeypatch.setattr(pdf_pages, "pdf_page_count", lambda path: (2, None))

    def render(path, page, preview_dir):
        image = preview_dir / f"page{page}.png"
        image.write_bytes(b"png")
        return image, None

    monkeypatch.setattr(pdf_pages, "render_pdf_page", render)
    result = pdf_pages.inventory_pdf(source, tmp_path, lambda image: ("客厅", None))
    assert result["page_count"] == 2
    assert [page["page"] for page in result["pages"]] == [1, 2]
    assert all(page["parse_status"] == "ok" for page in result["pages"])


def test_pdf_page_failure_continues(tmp_path, monkeypatch):
    source = tmp_path / "plan.pdf"
    source.write_bytes(b"%PDF-1.4")
    monkeypatch.setattr(pdf_pages, "pdf_page_count", lambda path: (2, None))

    def render(path, page, preview_dir):
        if page == 1:
            return None, "第 1 页渲染失败"
        image = preview_dir / "page2.png"
        image.write_bytes(b"png")
        return image, None

    monkeypatch.setattr(pdf_pages, "render_pdf_page", render)
    result = pdf_pages.inventory_pdf(source, tmp_path, lambda image: ("ok", None))
    assert result["pages"][0]["parse_status"] == "failed"
    assert result["pages"][1]["parse_status"] == "ok"


def test_missing_pdf_tools_are_recorded(tmp_path, monkeypatch):
    source = tmp_path / "plan.pdf"
    source.write_bytes(b"%PDF-1.4")
    monkeypatch.setattr(pdf_pages.shutil, "which", lambda name: None)
    count, error = pdf_pages.pdf_page_count(source)
    assert count is None
    assert error


def test_locked_interpretation_is_not_overwritten(tmp_path):
    locked = tmp_path / "source_interpretation.json"
    locked.write_text(json.dumps({"locked": True, "walls": [{"wall_id": "manual"}]}), encoding="utf-8")
    written = write_interpretation_preserving_lock(locked, {"locked": False, "walls": []})
    assert written.name == "source_interpretation.reparse.json"
    original = json.loads(locked.read_text(encoding="utf-8"))
    assert original["walls"][0]["wall_id"] == "manual"
    reparsed = json.loads(written.read_text(encoding="utf-8"))
    assert reparsed["walls"] == []


def test_corrupt_lock_file_is_recorded(tmp_path):
    from floorplan_parse.helpers_06 import JSON_IO_ERRORS

    JSON_IO_ERRORS.clear()
    broken = tmp_path / "source_interpretation.json"
    broken.write_text("{", encoding="utf-8")
    write_interpretation_preserving_lock(broken, {"walls": []})
    assert JSON_IO_ERRORS
    assert broken.read_text(encoding="utf-8") == "{"


def test_incomplete_drawing_is_not_ready():
    blocked = assess_modeling_status({"walls": [{"wall_id": "a"}], "openings": [], "rooms": [], "quality_issues": []})
    assert blocked["modeling_status"] == "blocked"
    assert blocked["modeling_allowed"] is False
    review = assess_modeling_status(
        {
            "walls": [{"wall_id": f"w{i}"} for i in range(4)],
            "openings": [{"opening_id": "door_001", "needs_confirmation": True, "width": None, "host_status": "hosted"}],
            "rooms": [{"name": "客厅", "polygon": [[0, 0], [1, 0], [1, 1]]}],
            "quality_issues": [],
        }
    )
    assert review["modeling_status"] == "review_required"
    assert review["modeling_allowed"] is False
