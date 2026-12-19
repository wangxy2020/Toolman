"""Organize SketchUp entities into nested Outliner groups (max 3 levels)."""

from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass, field, replace
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Literal

from mcp_server.resources.design_model_schema import load_design_model, save_design_model
from mcp_server.resources.project_files import find_design_model_path
from mcp_server.tools.trace_executor import execute_bridge_operations

Scheme = Literal["by_category", "by_layer", "by_space"]

MAX_GROUP_DEPTH = 3

CATEGORY_L1_ZH: dict[str, str] = {
    "furniture": "03_家具",
    "fixture": "04_设备洁具",
    "appliance": "04_设备洁具",
    "lighting": "05_灯具",
    "opening": "02_门窗",
    "decor": "06_装饰",
    "other": "06_其他",
    "structure": "01_结构",
    "wall": "01_结构",
    "space": "01_结构",
}

LAYER_L1_ZH: dict[str, str] = {
    "Walls": "01_结构",
    "Doors": "02_门窗",
    "Windows": "02_门窗",
    "Furniture": "03_家具",
    "Fixtures": "04_设备洁具",
    "Lighting": "05_灯具",
    "Materials": "06_其他",
    "Other": "06_其他",
    "Layer0": "06_其他",
    "Floors": "01_结构",
    "地面": "01_结构",
    "Ceilings": "01_结构",
    "吊顶": "01_结构",
}

WET_ROOM_TOKENS: tuple[str, ...] = ("厨", "卫", "浴", "厕", "洗衣", "盥洗")

KIND_L2_ZH: dict[str, str] = {
    "wall": "墙体",
    "opening": "门窗洞口",
    "space": "空间体量",
    "component": "组件",
    "lighting": "灯具",
    "group": "群组",
}

# Generic kind labels — never create an Outliner folder named only these.
GENERIC_PATH_SEGMENTS: frozenset[str] = frozenset(
    {
        "群组",
        "组件",
        "未分类",
        "group",
        "component",
        "other",
        "Other",
        "Unassigned",
        "Layer0",
    }
)

# Part suffixes used by procedural door/window naming: D2_主卧门_把手, W_E1a_台下
ASSEMBLY_PART_SUFFIXES: frozenset[str] = frozenset(
    {
        "把手",
        "拉手",
        "锁",
        "铰链",
        "框",
        "框L",
        "框R",
        "框左",
        "框右",
        "门扇",
        "扇",
        "扇L",
        "扇R",
        "玻璃",
        "台下",
        "台上",
        "套",
        "楣",
        "槛",
        "门槛",
        "窗台",
        "过梁",
        "推拉扇",
        "固定扇",
        "亮子",
        "门头",
        "门套",
    }
)

# Wall segment suffixes from create_wall_with_openings — not door/window assemblies.
WALL_PIECE_SUFFIXES: frozenset[str] = frozenset(
    {
        "左段",
        "右段",
        "左端头",
        "右端头",
        "上段",
        "下段",
        "中段",
    }
)

# Wall pieces above, below, or beside an opening. The names contain 门/窗,
# but the solid is the wall, not a door or window leaf.
OPENING_WALL_SUFFIXES: frozenset[str] = frozenset(
    {
        "过梁",
        "窗台",
        "门槛",
    }
)

# Subfolders created by organize. A re-run must flatten these too, otherwise
# the folder group itself is classified and its contents stay in the wrong place.
ORGANIZE_BUCKET_NAMES: frozenset[str] = frozenset(
    {
        "门",
        "窗",
        "组件",
        "墙体",
        "wall",
        "cabinet",
        "furniture",
        "table",
        "sofa",
        "bed",
        "chair",
        "appliance",
        "fixture",
    }
)

# Design-model type codes. These describe a record; they are not Outliner folder names.
ENGLISH_TYPE_FOLDERS: frozenset[str] = frozenset(
    {
        "wall",
        "cabinet",
        "furniture",
        "table",
        "sofa",
        "bed",
        "chair",
        "appliance",
        "fixture",
        "component",
        "group",
        "door",
        "window",
        "opening",
        "lighting",
    }
)


@dataclass
class OrgLeaf:
    source_id: str
    entity_id: str
    path: tuple[str, ...]
    kind: str
    label: str


@dataclass
class OrganizationPlan:
    leaves: list[OrgLeaf] = field(default_factory=list)
    skipped: list[dict[str, str]] = field(default_factory=list)
    tree: dict[str, Any] = field(default_factory=dict)
    scheme: str = "by_category"
    max_depth: int = MAX_GROUP_DEPTH
    batches: list[list[dict[str, Any]]] = field(default_factory=list)


def utc_now() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


def _clean_label(value: Any, fallback: str) -> str:
    text = str(value or "").strip()
    if not text:
        return fallback
    return text.replace("/", "_").replace("\\", "_")[:80]


def parse_assembly_parts(name: str) -> tuple[str, str] | None:
    """Split ``D2_主卧门_把手`` → (``D2_主卧门``, ``把手``).

    Returns None when the name is not an assembly/part pair.
    """
    text = str(name or "").strip()
    # Procedural placeholders use definition names like TM_#187990_13ca.
    # Those are not door/window assembly parts.
    if text.startswith("TM_#"):
        return None
    if "_" not in text:
        return None
    parent, part = text.rsplit("_", 1)
    parent = parent.strip()
    part = part.strip()
    if not parent or not part:
        return None
    if part in WALL_PIECE_SUFFIXES or part.startswith("中段"):
        return None
    if part in ASSEMBLY_PART_SUFFIXES:
        return parent, part
    # Short alphanumeric part tags: 框L / L / R / A1.
    # A numeric space id such as 地面_space_002 is a floor name, not an assembly part.
    if len(part) <= 4 and parent.count("_") >= 1 and _looks_like_opening_assembly(parent):
        return parent, part
    return None


def _looks_like_opening_assembly(name: str) -> bool:
    text = str(name or "").strip()
    lowered = text.lower()
    if "门" in text or "窗" in text or "door" in lowered or "window" in lowered:
        return True
    if len(text) > 1 and text[0] in "DdWw" and (text[1].isdigit() or text[1] in "._"):
        return True
    return False


def _looks_like_floor(*, name: str, type_name: str, layer: str) -> bool:
    if layer in {"Floors", "地面", "地坪", "楼板"}:
        return True
    blob = f"{name} {type_name}"
    return any(token in blob for token in ("地面", "地坪", "楼板"))


def component_role(name: str) -> str:
    """Role is the trailing segment. A leading 门/窗 is the host, not the category.

    ``门_001_过梁`` and ``墙_门_001_过梁`` are both lintels. ``窗_002_窗台`` is a sill.
    """
    text = str(name or "").strip()
    if "_" not in text:
        return text
    return text.rsplit("_", 1)[-1].strip()


def _looks_like_wall_piece(
    *,
    kind: str,
    name: str,
    type_name: str,
    layer: str,
) -> bool:
    """True when the leaf is a wall/structure piece, not a door/window assembly."""
    lowered = name.lower()
    role = component_role(name)
    type_role = component_role(type_name)
    # Trailing role decides. The prefix may be 门, 窗, or 墙.
    if role in OPENING_WALL_SUFFIXES or role in WALL_PIECE_SUFFIXES or role.startswith("中段"):
        return True
    if type_role in OPENING_WALL_SUFFIXES or type_role in WALL_PIECE_SUFFIXES or type_role.startswith("中段"):
        return True
    if "梁下洞口" in name or name.startswith("墙_"):
        return True
    # Door and window leaves stay with 门窗. Their host prefix alone does not.
    if role in ASSEMBLY_PART_SUFFIXES and role not in OPENING_WALL_SUFFIXES:
        return False
    if (
        "门" in name
        or "窗" in name
        or "door" in lowered
        or "window" in lowered
    ):
        return False
    if kind in {"wall", "space"}:
        return True
    if layer in {"Walls", "墙", "结构"}:
        return True
    blob = f"{name} {type_name}"
    if "墙" in blob:
        return True
    return False


def assembly_family_label(assembly_name: str, leaf_name: str = "") -> str:
    """Map assembly id to Outliner L2 family: 门 / 窗 / 组件."""
    blob = f"{assembly_name} {leaf_name}"
    if (
        assembly_name.startswith(("D", "d"))
        and len(assembly_name) > 1
        and assembly_name[1].isdigit()
    ) or "门" in blob:
        return "门"
    if (
        assembly_name.startswith(("W", "w"))
        and (len(assembly_name) == 1 or assembly_name[1] in "._0123456789")
    ) or "窗" in blob:
        return "窗"
    return "组件"


def _entity_id_of(record: dict[str, Any]) -> str | None:
    raw = record.get("entity_id")
    if isinstance(raw, str) and raw.strip():
        return raw.strip()
    execution = record.get("execution")
    if isinstance(execution, dict):
        ids = execution.get("entity_ids")
        if isinstance(ids, list) and ids:
            first = ids[0]
            if isinstance(first, str) and first.strip():
                return first.strip()
            if isinstance(first, dict):
                nested = first.get("entity_ids") or first.get("entity_id")
                if isinstance(nested, list) and nested and isinstance(nested[0], str):
                    return nested[0].strip()
                if isinstance(nested, str) and nested.strip():
                    return nested.strip()
    return None


def _infer_category(kind: str, layer: str, type_name: str) -> str:
    blob = f"{layer} {type_name}"
    lowered = blob.lower()
    if kind in {"wall", "space"}:
        return "structure"
    if layer in {"Floors", "地面", "地坪", "楼板"} or any(
        token in blob for token in ("地面", "地坪", "楼板")
    ):
        return "structure"
    # Kitchen and bathroom ceilings are filed with the fixtures; other ceilings stay structure.
    if (layer in {"Ceilings", "吊顶"} or "吊顶" in blob or "天花" in blob) and any(
        token in blob for token in WET_ROOM_TOKENS
    ):
        return "fixture"
    furniture_blob = f"{blob} {type_name}"
    furniture_tokens = (
        "sofa",
        "table",
        "chair",
        "bed",
        "柜",
        "沙发",
        "桌",
        "椅",
        "床",
        "几",
        "家具",
        "furniture",
        "冰箱",
        "投影",
        "水盆",
        "消毒",
    )
    # 「双开门 冰箱」contains 门, but the object is furniture.
    if layer == "Furniture" or any(token in furniture_blob for token in furniture_tokens):
        return "furniture"
    if kind == "opening" or layer in {"Doors", "Windows"}:
        return "opening"
    if any(token in blob for token in ("门", "窗", "door", "window")) or layer in {
        "门",
        "窗",
        "门窗",
    }:
        return "opening"
    if kind == "lighting" or layer == "Lighting" or "light" in lowered or "灯" in blob:
        return "lighting"
    if layer == "Fixtures" or any(
        token in blob
        for token in (
            "sink",
            "toilet",
            "fixture",
            "appliance",
            "洗手",
            "马桶",
            "卫浴",
            "洁具",
            "厨",
            "灶",
            "烟机",
        )
    ):
        return "fixture"
    if layer in {"Walls", "Ceilings", "吊顶"} or any(
        token in blob for token in ("墙", "梁", "柱", "楼板", "天花", "吊顶")
    ):
        return "structure"
    if any(token in blob for token in ("装饰", "饰面", "踢脚", "窗帘", "画")):
        return "decor"
    return "other"


def _chinese_subtype(value: str | None, *, name: str) -> str:
    """Outliner subfolders use Chinese names. English type codes and TM_ ids are not folders."""
    text = str(value or "").strip()
    if not text or text == name or _is_generic_path_segment(text):
        return ""
    if text.startswith("TM_#") or text.lower() in ENGLISH_TYPE_FOLDERS:
        return ""
    if not any("\u4e00" <= char <= "\u9fff" for char in text):
        return ""
    return _clean_label(text, "")


def _is_generic_path_segment(value: str) -> bool:
    text = str(value or "").strip()
    if not text:
        return True
    if text in GENERIC_PATH_SEGMENTS:
        return True
    if text.isdigit():
        return True
    if text.startswith("#") and text[1:].isdigit():
        return True
    return False


def classify_path(
    *,
    kind: str,
    name: str,
    type_name: str,
    layer: str,
    category: str | None,
    subcategory: str | None,
    space_id: str | None,
    scheme: Scheme,
    max_depth: int,
) -> tuple[str, ...]:
    """Return Outliner folder path for a leaf.

    Prefer **2 levels** (category → subtype). Use 3 only for assembly families
    (e.g. 02_门窗 / 门 / D2_主卧门). Never insert a useless middle「群组/组件」folder.
    """
    depth = max(1, min(int(max_depth), MAX_GROUP_DEPTH))
    floor_piece = _looks_like_floor(name=name, type_name=type_name, layer=layer)
    wall_piece = (not floor_piece) and _looks_like_wall_piece(
        kind=kind, name=name, type_name=type_name, layer=layer
    )
    assembly = None if wall_piece or floor_piece else parse_assembly_parts(name)
    if (
        assembly is None
        and not wall_piece
        and not floor_piece
        and not str(type_name or "").startswith("TM_#")
    ):
        assembly = parse_assembly_parts(type_name)
    if assembly:
        assembly_name, _part = assembly
        family = assembly_family_label(assembly_name, name)
        # 门 / D2_主卧门  ← leaf entity keeps name D2_主卧门_把手 inside that group
        # With depth=3: 02_门窗 / 门 / D2_主卧门
        assembly_label = _clean_label(assembly_name, family)
        if depth >= 3:
            path = (CATEGORY_L1_ZH.get("opening", "02_门窗"), family, assembly_label)
        else:
            path = (CATEGORY_L1_ZH.get("opening", "02_门窗"), family)
        compact: list[str] = []
        for segment in path:
            if compact and compact[-1] == segment:
                continue
            compact.append(segment)
        return tuple(compact[:depth])

    cat = (
        "structure"
        if wall_piece or floor_piece
        else (category or _infer_category(kind, layer, type_name or name)).lower()
    )
    layer_label = _clean_label(layer or "Other", "Other")

    if scheme == "by_space":
        l1 = _clean_label(space_id or "全局场景", "全局场景")
        l2 = CATEGORY_L1_ZH.get(cat, "06_其他")
        path = (l1, l2) if l2 != l1 else (l1,)
    elif scheme == "by_layer":
        l1 = LAYER_L1_ZH.get(layer_label, LAYER_L1_ZH.get(layer, "06_其他"))
        l2 = _chinese_subtype(subcategory, name=name)
        path = (l1, l2) if l2 and l2 != l1 else (l1,)
    else:
        # Openings: usually 02_门窗 / 门|窗（二级）；部件装配才到三级
        if kind == "opening" or cat == "opening":
            opening_type = (type_name or name).lower()
            family = "门" if "door" in opening_type or "门" in (type_name + name) else "窗"
            if "window" in opening_type or "窗" in (type_name + name):
                family = "窗"
            if "door" in opening_type or (
                "门" in (type_name + name) and "窗" not in (type_name + name)
            ):
                family = "门"
            path = (CATEGORY_L1_ZH["opening"], family)
        else:
            l1 = CATEGORY_L1_ZH.get(cat, "06_其他")
            # Structure and furniture stay in one category folder.
            # English type codes (cabinet, furniture, wall) are not subfolders.
            if cat in {"structure", "furniture", "wall", "space"}:
                path = (l1,)
            else:
                l2 = _chinese_subtype(subcategory, name=name)
                path = (l1, l2) if l2 and l2 != l1 else (l1,)

    # Drop trailing duplicates while preserving order
    compact = []
    for segment in path:
        if not segment or _is_generic_path_segment(segment) and len(compact) > 0:
            # Allow L1 even if somehow generic; drop generic middle/trailing.
            if compact:
                continue
        if compact and compact[-1] == segment:
            continue
        compact.append(segment)
    # Hard cap: typically ≤2; assembly path already limited by depth.
    capped = compact[: min(depth, 3)]
    if len(capped) > 2 and not (
        capped[0].startswith("02_") and capped[1] in {"门", "窗"}
    ):
        capped = capped[:2]
    return tuple(capped)


def _bridge_entity_ids(design_model: dict[str, Any]) -> dict[str, str]:
    """Map wall and opening ids to SketchUp ids stored on the index execution log.

    Split architecture files keep walls without execution blocks. The ids remain
    on design_model.execution.bridge_operations after execute_project_model.
    """
    mapped: dict[str, str] = {}
    execution = design_model.get("execution")
    operations = execution.get("bridge_operations") if isinstance(execution, dict) else None
    if not isinstance(operations, dict):
        return mapped
    for operation_id, record in operations.items():
        if not isinstance(record, dict):
            continue
        ids = record.get("entity_ids")
        first = ids[0] if isinstance(ids, list) and ids else None
        if isinstance(first, str) and first.strip():
            text = str(operation_id)
            if text.startswith("wall_") and text.endswith("_with_openings"):
                mapped[text[len("wall_") : -len("_with_openings")]] = first.strip()
            elif text.startswith("wall_"):
                mapped[text[len("wall_") :]] = first.strip()
        for opening in record.get("opening_results") or []:
            if not isinstance(opening, dict):
                continue
            opening_id = str(opening.get("opening_id") or "").strip()
            opening_ids = opening.get("entity_ids")
            opening_first = opening_ids[0] if isinstance(opening_ids, list) and opening_ids else None
            if opening_id and isinstance(opening_first, str) and opening_first.strip():
                mapped[opening_id] = opening_first.strip()
    return mapped


def collect_leaves_from_design_model(
    design_model: dict[str, Any],
    *,
    scheme: Scheme = "by_category",
    max_depth: int = MAX_GROUP_DEPTH,
    include_structure: bool = True,
) -> tuple[list[OrgLeaf], list[dict[str, str]]]:
    leaves: list[OrgLeaf] = []
    skipped: list[dict[str, str]] = []
    bridge_ids = _bridge_entity_ids(design_model)

    spaces = design_model.get("spaces") or {}
    default_space = next(iter(spaces), None) if isinstance(spaces, dict) and spaces else None

    def add_record(
        source_id: str,
        record: dict[str, Any],
        *,
        kind: str,
        default_layer: str,
    ) -> None:
        entity_id = _entity_id_of(record) or bridge_ids.get(source_id)
        if not entity_id:
            skipped.append({"id": source_id, "reason": "missing_entity_id"})
            return
        layer = str(record.get("layer") or default_layer)
        type_name = str(record.get("type") or record.get("opening_type") or kind)
        name = str(record.get("name") or source_id)
        category = record.get("category") if isinstance(record.get("category"), str) else None
        subcategory = (
            record.get("subcategory") if isinstance(record.get("subcategory"), str) else None
        )
        space_raw = record.get("space_id") or record.get("space") or default_space
        space_id = space_raw if isinstance(space_raw, str) else None
        path = classify_path(
            kind=kind,
            name=name,
            type_name=type_name,
            layer=layer,
            category=category,
            subcategory=subcategory,
            space_id=space_id,
            scheme=scheme,
            max_depth=max_depth,
        )
        leaves.append(
            OrgLeaf(
                source_id=source_id,
                entity_id=entity_id,
                path=path,
                kind=kind,
                label=name,
            )
        )

    if include_structure and isinstance(spaces, dict):
        for space_id, space in spaces.items():
            if isinstance(space, dict):
                add_record(space_id, space, kind="space", default_layer="Walls")

    if include_structure:
        for wall_id, wall in (design_model.get("walls") or {}).items():
            if isinstance(wall, dict):
                add_record(wall_id, wall, kind="wall", default_layer="Walls")
        for opening_id, opening in (design_model.get("openings") or {}).items():
            if isinstance(opening, dict):
                opening_type = str(opening.get("opening_type") or "").lower()
                layer = "Doors" if opening_type == "door" else "Windows"
                add_record(opening_id, opening, kind="opening", default_layer=layer)

    for component_id, component in (design_model.get("components") or {}).items():
        if isinstance(component, dict):
            add_record(component_id, component, kind="component", default_layer="Furniture")

    for lighting_id, lighting in (design_model.get("lighting") or {}).items():
        if isinstance(lighting, dict):
            add_record(lighting_id, lighting, kind="lighting", default_layer="Lighting")

    return leaves, skipped


def _is_placeholder_name(value: str) -> bool:
    text = str(value or "").strip()
    if not text:
        return True
    if text.isdigit():
        return True
    if text.startswith("#") and text[1:].isdigit():
        return True
    return False


def _scene_entity_names(row: dict[str, Any], entity_id: str) -> tuple[str, str]:
    """Keep original SketchUp instance/definition names; never invent 群组_001 labels."""
    raw_name = str(row.get("name") or "").strip()
    def_name = str(row.get("definition_name") or "").strip()
    # Prefer instance name, then definition name; fall back to entity id only for path keying.
    if not _is_placeholder_name(raw_name):
        label = raw_name
    elif not _is_placeholder_name(def_name):
        label = def_name
    else:
        label = entity_id
    type_name = def_name if not _is_placeholder_name(def_name) else label
    return label, type_name


def collect_leaves_from_scene_entities(
    entities: list[dict[str, Any]],
    *,
    scheme: Scheme = "by_category",
    max_depth: int = MAX_GROUP_DEPTH,
) -> list[OrgLeaf]:
    leaves: list[OrgLeaf] = []
    for row in entities:
        if not isinstance(row, dict):
            continue
        entity_id = str(row.get("entityID") or row.get("entity_id") or "").strip()
        if not entity_id:
            continue
        kind = str(row.get("type") or "group").lower()
        if kind not in {"group", "component"}:
            continue
        name, type_name = _scene_entity_names(row, entity_id)
        if _is_organize_folder_name(name):
            continue
        layer = str(row.get("layer") or "Other")
        path = classify_path(
            kind="component" if kind == "component" else "group",
            name=name,
            type_name=type_name,
            layer=layer,
            category=_infer_category(kind, layer, f"{name} {type_name}".strip()),
            subcategory=None,
            space_id=None,
            scheme=scheme,
            max_depth=max_depth,
        )
        # No original name → only L1/L2 folders; do not create a leaf folder named with entity id.
        if _is_placeholder_name(name) or name == entity_id:
            path = path[: min(2, len(path))] or path
        leaves.append(
            OrgLeaf(
                source_id=name,
                entity_id=entity_id,
                path=path,
                kind=kind,
                label=name,
            )
        )
    return leaves


def assess_organization_quality(leaves: list[OrgLeaf]) -> dict[str, Any]:
    """Detect weak organize runs (everything dumped into 06_其他 / missing original names)."""
    total = len(leaves)
    if total == 0:
        return {"ok": False, "reason": "no_leaves", "other_ratio": 1.0, "weak_label_ratio": 1.0}
    other = sum(1 for leaf in leaves if leaf.path and str(leaf.path[0]).startswith("06_"))
    weak = sum(
        1
        for leaf in leaves
        if _is_placeholder_name(leaf.label) or leaf.label == leaf.entity_id
    )
    misfiled: list[str] = []
    for leaf in leaves:
        label = leaf.label.strip()
        top = str(leaf.path[0]) if leaf.path else ""
        role = component_role(label)
        if label in ORGANIZE_BUCKET_NAMES or label.lower() in ENGLISH_TYPE_FOLDERS:
            misfiled.append(label)
        elif role in OPENING_WALL_SUFFIXES and not top.startswith("01_"):
            misfiled.append(label)
        elif label.startswith(("门_", "窗_")) and top.startswith("06_"):
            misfiled.append(label)
        elif (
            not top.startswith("03_")
            and _infer_category("group", "", label) == "furniture"
        ):
            misfiled.append(label)
        elif _looks_like_floor(name=label, type_name=label, layer="") and not top.startswith("01_"):
            misfiled.append(label)
    other_ratio = other / total
    weak_ratio = weak / total
    ok = other_ratio < 0.85 and weak_ratio < 0.9 and not misfiled
    reason = ""
    if misfiled:
        shown = "、".join(misfiled[:8])
        reason = f"分组归属不对：{shown}。门窗上下的墙段和地面应在结构，家具不应留在其他群组。"
    elif not ok:
        reason = (
            "分类信号不足：多数实体落入「06_其他」，或场景查询未读到原有组件名。"
            "organize 不会改写组件原名，只会创建 Outliner 文件夹。"
        )
    return {
        "ok": ok,
        "reason": reason,
        "other_ratio": other_ratio,
        "weak_label_ratio": weak_ratio,
        "misfiled": misfiled,
        "total": total,
    }


def build_tree(leaves: list[OrgLeaf]) -> dict[str, Any]:
    root: dict[str, Any] = {}
    for leaf in leaves:
        cursor = root
        for index, segment in enumerate(leaf.path):
            bucket = cursor.setdefault(segment, {"children": {}, "leaves": []})
            if index == len(leaf.path) - 1:
                bucket["leaves"].append(
                    {
                        "source_id": leaf.source_id,
                        "entity_id": leaf.entity_id,
                        "label": leaf.label,
                        "kind": leaf.kind,
                    }
                )
            else:
                cursor = bucket["children"]
    return root


def _path_key(path: tuple[str, ...] | list[str]) -> str:
    return "/".join(path)


def resolve_organization_batches(leaves: list[OrgLeaf]) -> list[list[dict[str, Any]]]:
    """Deepest-first create_group batches. Child groups use $group:path placeholders."""
    working: dict[tuple[str, ...], list[str]] = defaultdict(list)
    for leaf in leaves:
        working[leaf.path].append(leaf.entity_id)

    max_depth = max((len(leaf.path) for leaf in leaves), default=0)
    planned: list[list[dict[str, Any]]] = []

    for depth in range(max_depth, 0, -1):
        buckets: dict[tuple[str, ...], list[str]] = defaultdict(list)
        for path, ids in list(working.items()):
            if len(path) == depth:
                buckets[path].extend(ids)
            elif len(path) == depth + 1:
                buckets[path[:depth]].extend(ids)

        batch: list[dict[str, Any]] = []
        created: list[tuple[str, ...]] = []
        for path, ids in sorted(buckets.items()):
            unique: list[str] = []
            seen: set[str] = set()
            for eid in ids:
                text = str(eid)
                if not text or text in seen:
                    continue
                seen.add(text)
                unique.append(text)
            if not unique:
                continue
            batch.append(
                {
                    "operation_id": f"organize_d{depth}_{_path_key(path)}"[:120],
                    "operation_type": "create_group",
                    "payload": {"entity_ids": unique, "name": path[-1]},
                    "rollback_on_failure": True,
                    "_path": list(path),
                }
            )
            created.append(path)

        if not batch:
            continue
        planned.append(batch)

        # Collapse created nodes to placeholders for parent batches
        for path in created:
            synthetic = f"$group:{_path_key(path)}"
            for key in list(working.keys()):
                if key == path or (len(key) > len(path) and key[: len(path)] == path):
                    working.pop(key, None)
            working[path] = [synthetic]

    return planned


def apply_batch_entity_ids(
    batch: list[dict[str, Any]],
    results: list[dict[str, Any]],
) -> dict[str, str]:
    mapping: dict[str, str] = {}
    by_op = {str(row.get("operation_id")): row for row in results}
    for op in batch:
        op_id = str(op.get("operation_id"))
        row = by_op.get(op_id) or {}
        result = row.get("result") if isinstance(row.get("result"), dict) else {}
        if not result and isinstance(row.get("response"), dict):
            result = row["response"].get("result") or {}
        entity_ids = result.get("entity_ids") if isinstance(result, dict) else None
        if isinstance(entity_ids, list) and entity_ids:
            mapping[op_id] = str(entity_ids[0])
    return mapping


def rewrite_batch_ids(
    batch: list[dict[str, Any]],
    group_ids_by_path: dict[str, str],
) -> list[dict[str, Any]]:
    rewritten: list[dict[str, Any]] = []
    for op in batch:
        payload = dict(op.get("payload") or {})
        entity_ids: list[str] = []
        for eid in payload.get("entity_ids") or []:
            text = str(eid)
            if text.startswith("$group:"):
                real = group_ids_by_path.get(text[len("$group:") :])
                if real:
                    entity_ids.append(real)
            else:
                entity_ids.append(text)
        if not entity_ids:
            continue
        next_op: dict[str, Any] = {
            "operation_id": op["operation_id"],
            "operation_type": "create_group",
            "payload": {"entity_ids": entity_ids, "name": payload.get("name")},
            "rollback_on_failure": op.get("rollback_on_failure", True),
        }
        if "_path" in op:
            next_op["_path"] = op["_path"]
        rewritten.append(next_op)
    return rewritten


def _remap_leaves_to_live_scene(
    leaves: list[OrgLeaf],
    scene_leaves: list[OrgLeaf],
) -> list[OrgLeaf]:
    """Prefer live Outliner entity IDs so create_group can resolve top-level parts.

    design_model entity_ids are often stale or nested; scene query IDs are top-level.
    Match by label/name, then keep scene-only leaves (e.g. D2_主卧门_框L).
    """
    if not scene_leaves:
        return leaves

    scene_by_id = {leaf.entity_id: leaf for leaf in scene_leaves}
    scene_by_label: dict[str, OrgLeaf] = {}
    for leaf in scene_leaves:
        key = leaf.label.strip()
        if key and key not in scene_by_label:
            scene_by_label[key] = leaf

    remapped: list[OrgLeaf] = []
    used_scene_ids: set[str] = set()
    for leaf in leaves:
        if leaf.entity_id in scene_by_id:
            used_scene_ids.add(leaf.entity_id)
            remapped.append(leaf)
            continue
        scene_match = scene_by_label.get(leaf.label.strip())
        if scene_match:
            used_scene_ids.add(scene_match.entity_id)
            remapped.append(
                OrgLeaf(
                    source_id=leaf.source_id,
                    entity_id=scene_match.entity_id,
                    path=leaf.path if len(leaf.path) >= len(scene_match.path) else scene_match.path,
                    kind=leaf.kind,
                    label=leaf.label,
                )
            )
            continue
        # Stale / nested design_model IDs are dropped when a live scene inventory exists.

    for leaf in scene_leaves:
        if leaf.entity_id in used_scene_ids:
            continue
        remapped.append(leaf)
        used_scene_ids.add(leaf.entity_id)

    return remapped


def build_organization_plan(
    design_model: dict[str, Any],
    *,
    scheme: Scheme = "by_category",
    max_depth: int = MAX_GROUP_DEPTH,
    include_structure: bool = True,
    scene_entities: list[dict[str, Any]] | None = None,
) -> OrganizationPlan:
    leaves, skipped = collect_leaves_from_design_model(
        design_model,
        scheme=scheme,
        max_depth=max_depth,
        include_structure=include_structure,
    )
    # Prefer live scene IDs for procedural parts (D2_主卧门_框L …) so create_group
    # can nest 02_门窗 → 门 → D2_主卧门 instead of failing on stale design_model IDs.
    if scene_entities:
        scene_leaves = collect_leaves_from_scene_entities(
            scene_entities,
            scheme=scheme,
            max_depth=max_depth,
        )
        before = len(leaves)
        if before == 0:
            leaves = scene_leaves
        else:
            leaves = _remap_leaves_to_live_scene(leaves, scene_leaves)
            if not leaves and scene_leaves:
                leaves = scene_leaves

    leaves = collapse_single_leaf_folders(leaves)
    batches = resolve_organization_batches(leaves)
    return OrganizationPlan(
        leaves=leaves,
        skipped=skipped,
        tree=build_tree(leaves),
        scheme=scheme,
        max_depth=max_depth,
        batches=batches,
    )


def collapse_single_leaf_folders(leaves: list[OrgLeaf]) -> list[OrgLeaf]:
    """A sub-folder holding just one entity only wraps it; file the entity in the parent.

    Top-level category folders (01_…06_) are kept even for one entity.
    """
    counts: dict[tuple[str, ...], int] = defaultdict(int)
    for leaf in leaves:
        for depth in range(1, len(leaf.path) + 1):
            counts[leaf.path[:depth]] += 1
    collapsed: list[OrgLeaf] = []
    for leaf in leaves:
        path = leaf.path
        while len(path) > 1 and counts[path] == 1:
            path = path[:-1]
        collapsed.append(leaf if path == leaf.path else replace(leaf, path=path))
    return collapsed


def _undo_created_groups(group_ids: list[str], execute_fn) -> dict[str, Any]:
    """Explode groups created by a failed organize, innermost first, so the scene is as before."""
    restored, failed = 0, []
    for group_id in group_ids:
        result = execute_fn(
            [
                {
                    "operation_id": f"organize_undo_{group_id}",
                    "operation_type": "explode_group",
                    "payload": {"entity_ids": [group_id]},
                    "rollback_on_failure": True,
                }
            ],
            stop_on_error=False,
        )
        if result.get("status") == "success":
            restored += 1
        else:
            failed.append(group_id)
    return {"restored": restored, "failed": failed}


def _entities_from_query_result(result: dict[str, Any]) -> list[dict[str, Any]]:
    entities: list[dict[str, Any]] = []
    for row in result.get("results") or []:
        payload = row.get("result") if isinstance(row.get("result"), dict) else {}
        found = payload.get("entities") or payload.get("results") or []
        if isinstance(found, list):
            entities.extend(item for item in found if isinstance(item, dict))
    return entities


ORGANIZE_FOLDER_PREFIXES: tuple[str, ...] = (
    "01_",
    "02_",
    "03_",
    "04_",
    "05_",
    "06_",
)


def _is_organize_folder_name(name: str) -> bool:
    text = str(name or "").strip()
    return text.startswith(ORGANIZE_FOLDER_PREFIXES) or text in ORGANIZE_BUCKET_NAMES


def query_scene_entities_for_organize(
    *,
    limit: int = 2000,
    execute_fn=execute_bridge_operations,
    recursive: bool = False,
) -> list[dict[str, Any]]:
    entities: list[dict[str, Any]] = []
    for entity_type in ("group", "component"):
        result = execute_fn(
            [
                {
                    "operation_id": f"query_{entity_type}",
                    "operation_type": "query_entities",
                    "payload": {
                        "entity_type": entity_type,
                        "limit": limit,
                        "recursive": bool(recursive),
                    },
                    "rollback_on_failure": False,
                }
            ],
            stop_on_error=False,
        )
        entities.extend(_entities_from_query_result(result))
    return entities


def explode_assembly_wrappers(*, execute_fn=execute_bridge_operations) -> dict[str, Any]:
    """Explode leftover groups that only wrap one door/window assembly.

    A failed organize can leave 「窗_001」 groups whose children are 「窗_001_窗台」.
    Those children are no longer top-level, so the next create_group cannot see them.
    """
    top = query_scene_entities_for_organize(execute_fn=execute_fn, recursive=False)
    nested = query_scene_entities_for_organize(execute_fn=execute_fn, recursive=True)
    top_ids = {
        str(row.get("entityID") or row.get("entity_id") or "").strip()
        for row in top
        if isinstance(row, dict)
    }
    nested_names = [
        str(row.get("name") or "").strip()
        for row in nested
        if isinstance(row, dict)
        and str(row.get("entityID") or row.get("entity_id") or "").strip() not in top_ids
    ]
    wrapper_ids: list[str] = []
    for row in top:
        if not isinstance(row, dict) or str(row.get("type") or "").lower() != "group":
            continue
        name = str(row.get("name") or "").strip()
        entity_id = str(row.get("entityID") or row.get("entity_id") or "").strip()
        if not name or not entity_id or _is_organize_folder_name(name):
            continue
        if entity_id not in wrapper_ids and any(
            child == name or child.startswith(f"{name}_") for child in nested_names
        ):
            wrapper_ids.append(entity_id)
    if not wrapper_ids:
        return {"status": "success", "exploded_ids": []}
    result = execute_fn(
        [
            {
                "operation_id": "explode_assembly_wrappers",
                "operation_type": "explode_group",
                "payload": {"entity_ids": wrapper_ids},
                "rollback_on_failure": True,
            }
        ],
        stop_on_error=True,
    )
    if result.get("status") != "success":
        error = result.get("error")
        detail = error.get("message") if isinstance(error, dict) else error
        return {
            "status": "failed",
            "error": f"Failed to explode leftover assembly wrappers: {detail or 'unknown error'}",
            "exploded_ids": wrapper_ids,
            "bridge": result,
        }
    return {"status": "success", "exploded_ids": wrapper_ids}


def explode_organize_folders(
    *,
    execute_fn=execute_bridge_operations,
    max_rounds: int = 4,
) -> dict[str, Any]:
    """Explode prior 01_/02_/… Outliner folders so original leaves are top-level again.

    create_group only accepts top-level members; force re-organize must flatten first.
    Does not rename any leaf component.
    """
    exploded_ids: list[str] = []
    rounds = 0
    for round_idx in range(max(1, int(max_rounds))):
        top = query_scene_entities_for_organize(
            execute_fn=execute_fn,
            recursive=False,
        )
        folder_ids = [
            str(row.get("entityID") or row.get("entity_id") or "").strip()
            for row in top
            if isinstance(row, dict)
            and str(row.get("type") or "").lower() == "group"
            and _is_organize_folder_name(str(row.get("name") or ""))
        ]
        folder_ids = [eid for eid in folder_ids if eid]
        if not folder_ids:
            break
        rounds = round_idx + 1
        result = execute_fn(
            [
                {
                    "operation_id": f"explode_organize_folders_{round_idx}",
                    "operation_type": "explode_group",
                    "payload": {"entity_ids": folder_ids},
                    "rollback_on_failure": True,
                }
            ],
            stop_on_error=True,
        )
        if result.get("status") != "success":
            remaining = [
                str(row.get("entityID") or row.get("entity_id") or "").strip()
                for row in query_scene_entities_for_organize(
                    execute_fn=execute_fn,
                    recursive=False,
                )
                if isinstance(row, dict)
                and str(row.get("type") or "").lower() == "group"
                and _is_organize_folder_name(str(row.get("name") or ""))
            ]
            remaining = [eid for eid in remaining if eid]
            if not remaining:
                break
            detail = ""
            error = result.get("error")
            if isinstance(error, dict):
                detail = str(error.get("message") or "")
            elif isinstance(error, str):
                detail = error
            message = "Failed to explode prior organize folders"
            if detail:
                message = f"{message}: {detail}"
            return {
                "status": "failed",
                "error": message,
                "bridge": result,
                "exploded_ids": exploded_ids,
                "rounds": rounds,
            }
        for row in result.get("results") or []:
            payload = row.get("result") if isinstance(row, dict) else None
            if not isinstance(payload, dict):
                continue
            for eid in payload.get("entity_ids") or []:
                if eid:
                    exploded_ids.append(str(eid))
    return {
        "status": "success",
        "exploded_ids": exploded_ids,
        "rounds": rounds,
    }


def public_organization_summary(organization: Any) -> dict[str, Any] | Any:
    """Drop the Outliner tree from tool replies — it floods the model context."""
    if not isinstance(organization, dict):
        return organization
    keep = (
        "scheme",
        "max_depth",
        "organized_at",
        "leaf_count",
        "group_ids",
        "quality",
    )
    return {key: organization[key] for key in keep if key in organization}


def organize_project_entities(
    project_path: str,
    *,
    scheme: Scheme = "by_category",
    max_depth: int = MAX_GROUP_DEPTH,
    include_structure: bool = True,
    force: bool = False,
    dry_run: bool = False,
    use_scene_fallback: bool = True,
    execute_fn=None,
) -> dict[str, Any]:
    """Build and optionally execute a max-3-level Outliner grouping plan."""
    if execute_fn is None:
        execute_fn = execute_bridge_operations
    design_model_path = find_design_model_path(project_path)
    design_model, errors = load_design_model(str(design_model_path))
    scene_only = False
    design_load_errors: list[str] = []
    # An existing model is grouped from the live scene. A design-file field that
    # fails validation must not stop that. The file stays untouched so a failed
    # load cannot wipe architecture, furniture, or elevation files.
    if errors or design_model is None:
        if not use_scene_fallback:
            return {
                "status": "failed",
                "error": f"Invalid design model: {'; '.join(errors)}",
                "design_model_errors": errors,
            }
        design_load_errors = list(errors)
        design_model = {
            "version": "1.0",
            "project_name": Path(project_path).name or "scene",
            "metadata": {},
            "spaces": {},
            "components": {},
            "walls": {},
            "openings": {},
            "lighting": {},
        }
        scene_only = True

    metadata = design_model.setdefault("metadata", {})
    existing = metadata.get("organization")
    if existing and not force and not dry_run and not scene_only:
        return {
            "status": "skipped",
            "reason": "already_organized",
            "organization": public_organization_summary(existing),
            "hint": "Pass force=true to re-organize.",
        }

    explode_result: dict[str, Any] | None = None
    if force and (use_scene_fallback or scene_only) and not dry_run:
        try:
            explode_result = explode_organize_folders(execute_fn=execute_fn)
            if explode_result.get("status") == "failed":
                return {
                    "status": "failed",
                    "error": explode_result.get("error")
                    or "Failed to flatten prior Outliner folders before re-organize.",
                    "explode": explode_result,
                }
            wrapper_result = explode_assembly_wrappers(execute_fn=execute_fn)
            if wrapper_result.get("status") == "failed":
                return {
                    "status": "failed",
                    "error": wrapper_result.get("error")
                    or "Failed to flatten leftover door/window wrappers before re-organize.",
                    "explode": explode_result,
                    "wrappers": wrapper_result,
                }
            if wrapper_result.get("exploded_ids"):
                explode_result = {
                    **explode_result,
                    "wrapper_ids": wrapper_result.get("exploded_ids"),
                }
        except Exception as exc:
            return {
                "status": "failed",
                "error": f"Failed to flatten prior Outliner folders: {exc}",
            }

    scene_entities = None
    design_leaves, _design_skipped = collect_leaves_from_design_model(
        design_model,
        scheme=scheme,
        max_depth=max_depth,
        include_structure=include_structure,
    )
    # Floors and ceilings are scene groups, not design_model records. A caller
    # that turns scene fallback off still needs the live scene when the file
    # has no entity ids, and the live scene is what carries 地面_* / 吊顶_*.
    read_scene = use_scene_fallback or scene_only or not design_leaves
    if read_scene:
        try:
            # After optional flatten, only top-level entities can be regrouped.
            scene_entities = query_scene_entities_for_organize(
                execute_fn=execute_fn,
                recursive=False,
            )
        except Exception:
            scene_entities = None

    if scene_only and not scene_entities:
        return {
            "status": "failed",
            "error": (
                "No design_model.json and scene query returned no entities. "
                "Open the model in SketchUp and ensure SuBridge is running."
            ),
            "design_model_errors": errors,
        }

    plan = build_organization_plan(
        design_model,
        scheme=scheme,
        max_depth=max_depth,
        include_structure=include_structure,
        scene_entities=scene_entities,
    )

    if not plan.leaves:
        return {
            "status": "failed",
            "error": "No entities with entity_id to organize. Run execute_project_model first.",
            "skipped": plan.skipped,
        }

    quality = assess_organization_quality(plan.leaves)
    preview = {
        "scheme": scheme,
        "max_depth": max_depth,
        "leaf_count": len(plan.leaves),
        "skipped": plan.skipped,
        "tree": plan.tree,
        "batch_count": len(plan.batches),
        "quality": quality,
        "note": (
            "organize 只按原有组件/群组名称与图层创建 Outliner 文件夹（通常二级，最多三级；"
            "不会插入无意义的「群组」中间层），绝不改写叶子组件原名。"
            "force 时会先拆开旧的 01_/02_/… 文件夹再重组。"
        ),
        "explode": (
            {
                "status": explode_result.get("status"),
                "rounds": explode_result.get("rounds", 0),
                "exploded_count": len(explode_result.get("exploded_ids") or []),
            }
            if explode_result
            else None
        ),
        "operations_preview": [
            {
                "operation_id": op["operation_id"],
                "name": op["payload"]["name"],
                "entity_ids": op["payload"]["entity_ids"],
                "path": op.get("_path"),
            }
            for batch in plan.batches
            for op in batch
        ],
    }
    if dry_run:
        return {"status": "dry_run", **preview}

    client_preview = {
        key: value
        for key, value in preview.items()
        if key not in {"tree", "operations_preview"}
    }

    if not quality.get("ok"):
        return {
            "status": "failed",
            "error": quality.get("reason") or "分组计划把组件放进了错误的群组，未改动场景。",
            **client_preview,
        }

    group_ids_by_path: dict[str, str] = {}
    created_group_ids: list[str] = []
    all_results: list[dict[str, Any]] = []
    executed = 0

    for batch in plan.batches:
        runnable = rewrite_batch_ids(batch, group_ids_by_path)
        missing: list[str] = []
        if scene_entities is not None:
            live_ids = {
                str(row.get("entityID") or row.get("entity_id") or "").strip()
                for row in query_scene_entities_for_organize(execute_fn=execute_fn, recursive=False)
                if isinstance(row, dict)
            }
            missing = [
                str(eid)
                for op in runnable
                for eid in (op.get("payload") or {}).get("entity_ids") or []
                if str(eid) not in live_ids
            ]
        if missing:
            message = (
                "Bridge batch failed while organizing: No entities found for IDs: "
                + ", ".join(missing)
            )
            undo = _undo_created_groups(created_group_ids, execute_fn)
            if undo["failed"]:
                message = f"{message}；已撤回 {undo['restored']} 个新建群组，{len(undo['failed'])} 个未能撤回"
            else:
                message = f"{message}；已撤回本次新建的 {undo['restored']} 个群组，场景恢复原状"
            return {
                "status": "failed",
                "error": message,
                "undo": undo,
                "executed_batches": executed,
                **preview,
            }
        bridge_ops = [
            {
                "operation_id": op["operation_id"],
                "operation_type": "create_group",
                "payload": op["payload"],
                "rollback_on_failure": True,
            }
            for op in runnable
        ]
        if not bridge_ops:
            continue
        result = execute_fn(bridge_ops, stop_on_error=True)
        all_results.append(result)
        mapping = apply_batch_entity_ids(runnable, result.get("results") or [])
        created_group_ids.extend(mapping[op["operation_id"]] for op in runnable if op["operation_id"] in mapping)
        if result.get("status") != "success":
            detail = ""
            error = result.get("error")
            if isinstance(error, dict):
                detail = str(error.get("message") or error.get("data") or "")
            elif isinstance(error, str):
                detail = error
            if not detail:
                for row in result.get("results") or []:
                    if not isinstance(row, dict) or row.get("ok"):
                        continue
                    payload = row.get("result") if isinstance(row.get("result"), dict) else {}
                    response = row.get("response") if isinstance(row.get("response"), dict) else {}
                    detail = str(
                        payload.get("error")
                        or (response.get("error") or {}).get("message")
                        or row.get("error")
                        or ""
                    )
                    if detail:
                        break
            message = "Bridge batch failed while organizing"
            if detail:
                message = f"{message}: {detail}"
            undo = _undo_created_groups(created_group_ids, execute_fn)
            if undo["failed"]:
                message = f"{message}；已撤回 {undo['restored']} 个新建群组，{len(undo['failed'])} 个未能撤回"
            else:
                message = f"{message}；已撤回本次新建的 {undo['restored']} 个群组，场景恢复原状"
            return {
                "status": "failed",
                "error": message,
                "undo": undo,
                "executed_batches": executed,
                "bridge": result,
                **client_preview,
            }
        for op in runnable:
            path = op.get("_path") or []
            op_id = op["operation_id"]
            if op_id in mapping:
                group_ids_by_path[_path_key(path)] = mapping[op_id]
        executed += 1

    organization = {
        "scheme": scheme,
        "max_depth": max_depth,
        "organized_at": utc_now(),
        "leaf_count": len(plan.leaves),
        "group_ids": group_ids_by_path,
        "tree": plan.tree,
        "quality": quality,
    }
    final_status = "success" if quality.get("ok") else "partial"
    metadata["organization"] = organization
    metadata["organization_sync"] = {
        "updated_at": utc_now(),
        "status": final_status,
    }
    public_org = public_organization_summary(organization)
    if scene_only and design_model_path.exists():
        result = {
            "status": final_status,
            "project_path": str(design_model_path.parent),
            "organization": public_org,
            "executed_batches": executed,
            "skipped": plan.skipped,
            "design_model_errors": design_load_errors,
            "warning": (
                "已按场景中的组件重新分组。design_model.json 未能读取，分组结果没有写回设计文件。"
                + ((" " + "; ".join(design_load_errors)) if design_load_errors else "")
            ),
            **client_preview,
        }
        return result

    saved, save_errors = save_design_model(str(design_model_path), design_model)
    if not saved:
        return {
            "status": "partial",
            "error": (
                "Organized in SketchUp but failed to save metadata: "
                + "; ".join(save_errors)
            ),
            "organization": public_org,
            "bridge_results": all_results,
            **client_preview,
        }

    result: dict[str, Any] = {
        "status": final_status,
        "project_path": str(design_model_path.parent),
        "organization": public_org,
        "executed_batches": executed,
        "skipped": plan.skipped,
        **client_preview,
    }
    if not quality.get("ok"):
        result["warning"] = quality.get("reason") or "Organization quality is weak."
    return result
