"""Lightweight visual compare (P2)."""

from __future__ import annotations

import numpy as np

from mcp_server.tools.visual_compare import compare_floorplan_images


def _box_edges(h=200, w=300, thick=4):
    img = np.ones((h, w), dtype=np.float32)
    img[:thick, :] = 0
    img[-thick:, :] = 0
    img[:, :thick] = 0
    img[:, -thick:] = 0
    return img


def test_similar_layouts_pass():
    drawing = _box_edges()
    shot = _box_edges(h=220, w=330)
    report = compare_floorplan_images(drawing, shot)
    assert report["passed"] is True
    assert report["grid_overlap"] >= 0.35


def test_blank_screenshot_fails_density():
    drawing = _box_edges()
    shot = np.ones_like(drawing)
    report = compare_floorplan_images(drawing, shot)
    assert report["passed"] is False
    assert any(b["relation"] == "edge_density_mismatch" for b in report["blockers"])
