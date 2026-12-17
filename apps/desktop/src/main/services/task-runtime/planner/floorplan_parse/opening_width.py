"""Keep measured opening widths and record which source was used."""

from __future__ import annotations

WIDTH_AGREE_MM = 50.0


def _number(value) -> float | None:
    if isinstance(value, (int, float)) and value > 0:
        return float(value)
    return None


def resolve_opening_width(
    measured: float | None,
    gap_width: float | None = None,
    mark_width: float | None = None,
    symbol_kind: str = "opening_geometry",
) -> dict:
    measured_mm = _number(measured)
    gap_mm = _number(gap_width)
    mark_mm = _number(mark_width)
    needs_confirmation = False
    source = "opening_geometry"
    width = measured_mm

    if gap_mm is not None:
        width = gap_mm
        source = "wall_gap"
        # A door block records the clear opening. A shorter wall gap is usually
        # the host being trimmed or paired to a fixture line, so keep the block.
        if (
            measured_mm is not None
            and symbol_kind in {"opening_geometry", "door_leaf"}
            and measured_mm > gap_mm + 1.0
            and measured_mm - gap_mm <= 120.0
        ):
            width = measured_mm
            source = "opening_geometry"
            needs_confirmation = True
        elif mark_mm is not None and abs(mark_mm - gap_mm) > WIDTH_AGREE_MM:
            needs_confirmation = True
            source = "wall_gap_mark_conflict"
        elif measured_mm is not None and symbol_kind == "door_leaf" and abs(measured_mm - gap_mm) > WIDTH_AGREE_MM:
            needs_confirmation = True
    elif mark_mm is not None:
        width = mark_mm
        source = "dimension_mark"
        if measured_mm is not None and abs(mark_mm - measured_mm) > WIDTH_AGREE_MM:
            needs_confirmation = True
            source = "dimension_mark_conflict"
            width = measured_mm
        elif symbol_kind == "door_leaf":
            needs_confirmation = True
    elif symbol_kind == "door_leaf":
        width = measured_mm
        source = "door_leaf"
        needs_confirmation = True
    elif measured_mm is None:
        source = "unknown"
        needs_confirmation = True

    return {
        "width": None if width is None else round(width, 1),
        "width_source": source,
        "measured_width": None if measured_mm is None else round(measured_mm, 1),
        "gap_width": None if gap_mm is None else round(gap_mm, 1),
        "mark_width": None if mark_mm is None else round(mark_mm, 1),
        "needs_confirmation": needs_confirmation or width is None,
    }
