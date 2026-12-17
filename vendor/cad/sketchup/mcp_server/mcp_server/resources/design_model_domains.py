"""Split design_model truth into domain files and compose it back for runtime."""

from __future__ import annotations

import copy
import json
from pathlib import Path
from typing import Any

INDEX_KIND = "design_model_index"
DOMAIN_KIND = "design_model_domain"

DOMAIN_FILES = {
    "architecture": "design_architecture.json",
    "furniture": "design_furniture.json",
    "ceiling": "design_ceiling.json",
    "mep": "design_mep.json",
    "elevations": "design_elevations.json",
    "finishes": "design_finishes.json",
    "presentation": "design_presentation.json",
}

DOMAIN_KEYS = {
    "architecture": ("walls", "openings", "spaces"),
    "furniture": ("components",),
    "ceiling": ("lighting", "ceiling_zones"),
    "mep": ("mep",),
    "elevations": ("elevations",),
    "finishes": ("finishes",),
    "presentation": ("presentation",),
}

DOMAIN_TITLES = {
    "architecture": "建筑",
    "furniture": "家具布置",
    "ceiling": "天花布置",
    "mep": "水电暖通",
    "elevations": "立面/剖面",
    "finishes": "材质",
    "presentation": "表现",
}

INDEX_KEYS = (
    "version",
    "project_name",
    "created_at",
    "updated_at",
    "metadata",
    "quality_flags",
    "semantic_anchors",
    "layers",
    "execution",
)

IMPORT_SESSIONS_RELATIVE = Path(".toolman") / "su" / "import_sessions.json"

ELEVATION_MARK_KEYS = (
    "door_height_marks",
    "window_height_marks",
    "beam_height_marks",
    "section_marks",
    "elevation_notes",
)


def domain_filename(domain: str) -> str:
    return DOMAIN_FILES[domain]


def is_design_model_index(data: dict[str, Any] | None) -> bool:
    if not isinstance(data, dict):
        return False
    if data.get("kind") == INDEX_KIND:
        return True
    domains = data.get("domains")
    if not isinstance(domains, dict):
        metadata = data.get("metadata")
        domains = metadata.get("domains") if isinstance(metadata, dict) else None
    if not isinstance(domains, dict) or not domains:
        return False
    return not any(key in data for key in ("walls", "components", "spaces", "openings"))


def _nonempty_mapping(value: Any) -> bool:
    return isinstance(value, dict) and bool(value)


def _nonempty_list(value: Any) -> bool:
    return isinstance(value, list) and bool(value)


def mep_has_content(mep: Any) -> bool:
    if not isinstance(mep, dict) or not mep:
        return False
    items = mep.get("items")
    if _nonempty_list(items):
        return True
    ignored = {"summary", "note", "items"}
    for key, value in mep.items():
        if key in ignored:
            continue
        if isinstance(value, dict) and value:
            return True
        if isinstance(value, list) and value:
            return True
        if value not in (None, "", {}, []):
            return True
    return False


def elevations_have_content(elevations: Any) -> bool:
    if not isinstance(elevations, dict) or not elevations:
        return False
    marks = elevations.get("marks")
    if isinstance(marks, dict):
        for value in marks.values():
            if _nonempty_list(value) or _nonempty_mapping(value):
                return True
    for key in ELEVATION_MARK_KEYS:
        if _nonempty_list(elevations.get(key)):
            return True
    sheets = elevations.get("sheets")
    if _nonempty_mapping(sheets) or _nonempty_list(sheets):
        return True
    return False


def domain_has_content(model: dict[str, Any], domain: str) -> bool:
    if domain == "architecture":
        return any(_nonempty_mapping(model.get(key)) for key in ("walls", "openings", "spaces"))
    if domain == "furniture":
        return _nonempty_mapping(model.get("components"))
    if domain == "ceiling":
        return _nonempty_mapping(model.get("lighting")) or _nonempty_mapping(model.get("ceiling_zones"))
    if domain == "mep":
        return mep_has_content(model.get("mep"))
    if domain == "elevations":
        return elevations_have_content(model.get("elevations"))
    if domain in {"finishes", "presentation"}:
        return _nonempty_mapping(model.get(domain))
    return False


def present_domains(model: dict[str, Any]) -> list[str]:
    return [domain for domain in DOMAIN_FILES if domain_has_content(model, domain)]


def domain_counts(model: dict[str, Any], domain: str) -> dict[str, int]:
    if domain == "architecture":
        return {
            "wall_count": len(model.get("walls") or {}) if isinstance(model.get("walls"), dict) else 0,
            "opening_count": len(model.get("openings") or {}) if isinstance(model.get("openings"), dict) else 0,
            "space_count": len(model.get("spaces") or {}) if isinstance(model.get("spaces"), dict) else 0,
        }
    if domain == "furniture":
        components = model.get("components")
        return {"component_count": len(components) if isinstance(components, dict) else 0}
    if domain == "ceiling":
        lighting = model.get("lighting")
        zones = model.get("ceiling_zones")
        return {
            "lighting_count": len(lighting) if isinstance(lighting, dict) else 0,
            "ceiling_zone_count": len(zones) if isinstance(zones, dict) else 0,
        }
    if domain == "mep":
        mep = model.get("mep") if isinstance(model.get("mep"), dict) else {}
        items = mep.get("items") if isinstance(mep.get("items"), list) else []
        points = [key for key, value in mep.items() if key not in {"summary", "note", "items"} and value]
        return {"item_count": len(items) + len(points)}
    if domain in {"finishes", "presentation"}:
        payload = model.get(domain)
        return {"item_count": len(payload) if isinstance(payload, dict) else 0}
    marks = 0
    elevations = model.get("elevations") if isinstance(model.get("elevations"), dict) else {}
    mark_map = elevations.get("marks") if isinstance(elevations.get("marks"), dict) else elevations
    if isinstance(mark_map, dict):
        for value in mark_map.values():
            if isinstance(value, list):
                marks += len(value)
    return {"mark_count": marks}


def elevations_from_interpretation(
    interpretation: dict[str, Any] | None,
    *,
    import_id: str,
    sheet_role: str = "architectural",
) -> dict[str, Any]:
    if not isinstance(interpretation, dict):
        return {}
    marks: dict[str, Any] = {}
    for key in ELEVATION_MARK_KEYS:
        items = interpretation.get(key)
        if isinstance(items, list) and items:
            marks[key] = copy.deepcopy(items)
    role = str(sheet_role or "").strip().lower()
    if not marks and role not in {"elevation", "section", "elevations"}:
        return {}
    payload: dict[str, Any] = {
        "marks": marks,
        "source": {
            "kind": "import_elevation",
            "import_id": import_id,
            "sheet_role": sheet_role,
        },
    }
    if role in {"elevation", "section", "elevations"} and not marks:
        payload["sheets"] = {
            import_id: {"sheet_role": sheet_role, "extracted": False},
        }
    return payload


def merge_elevations_into_design_model(
    design_model: dict[str, Any],
    interpretation: dict[str, Any] | None,
    *,
    import_id: str,
    sheet_role: str = "architectural",
) -> dict[str, Any]:
    incoming = elevations_from_interpretation(
        interpretation,
        import_id=import_id,
        sheet_role=sheet_role,
    )
    if not incoming:
        return {"mark_count": 0}
    current = design_model.get("elevations")
    if not isinstance(current, dict):
        current = {}
    marks = current.get("marks") if isinstance(current.get("marks"), dict) else {}
    incoming_marks = incoming.get("marks") if isinstance(incoming.get("marks"), dict) else {}
    for key, items in incoming_marks.items():
        marks[key] = items
    current["marks"] = marks
    sources = current.get("sources") if isinstance(current.get("sources"), list) else []
    sources = [
        item
        for item in sources
        if not (isinstance(item, dict) and item.get("import_id") == import_id)
    ]
    sources.append(incoming.get("source"))
    current["sources"] = sources
    if isinstance(incoming.get("sheets"), dict):
        sheets = current.get("sheets") if isinstance(current.get("sheets"), dict) else {}
        sheets.update(incoming["sheets"])
        current["sheets"] = sheets
    design_model["elevations"] = current
    return {"mark_count": domain_counts(design_model, "elevations")["mark_count"]}


def lighting_from_interpretation(interpretation: dict[str, Any] | None) -> dict[str, Any]:
    if not isinstance(interpretation, dict):
        return {}
    lighting = interpretation.get("lighting")
    if isinstance(lighting, dict) and lighting:
        return copy.deepcopy(lighting)
    items = interpretation.get("lighting_items") or interpretation.get("ceiling_lights")
    if not isinstance(items, list):
        return {}
    merged: dict[str, Any] = {}
    for index, item in enumerate(items, start=1):
        if not isinstance(item, dict):
            continue
        light_id = str(item.get("id") or f"light_{index:03d}")
        merged[light_id] = copy.deepcopy(item)
    return merged


def merge_ceiling_into_design_model(
    design_model: dict[str, Any],
    interpretation: dict[str, Any] | None,
    *,
    import_id: str,
    sheet_role: str = "architectural",
) -> dict[str, Any]:
    role = str(sheet_role or "").strip().lower()
    lighting = lighting_from_interpretation(interpretation)
    zones: dict[str, Any] = {}
    if isinstance(interpretation, dict):
        raw_zones = interpretation.get("ceiling_zones") or interpretation.get("ceiling_layout")
        if isinstance(raw_zones, dict):
            zones = copy.deepcopy(raw_zones)
        elif isinstance(raw_zones, list):
            for index, item in enumerate(raw_zones, start=1):
                if isinstance(item, dict):
                    zones[str(item.get("id") or f"ceiling_{index:03d}")] = copy.deepcopy(item)
    if not lighting and not zones:
        return {"lighting_count": 0, "ceiling_zone_count": 0}
    if lighting:
        current = design_model.get("lighting")
        if not isinstance(current, dict):
            current = {}
        for light_id, light in lighting.items():
            if isinstance(light, dict):
                source = light.setdefault("source", {})
                if isinstance(source, dict):
                    source.setdefault("import_id", import_id)
                    source.setdefault("sheet_role", sheet_role)
            current[light_id] = light
        design_model["lighting"] = current
    if zones:
        current_zones = design_model.get("ceiling_zones")
        if not isinstance(current_zones, dict):
            current_zones = {}
        current_zones.update(zones)
        design_model["ceiling_zones"] = current_zones
    if role in {"ceiling", "lighting"}:
        metadata = design_model.setdefault("metadata", {})
        sheets = metadata.setdefault("sheets", {})
        if isinstance(sheets, dict):
            sheet = sheets.setdefault(import_id, {})
            if isinstance(sheet, dict):
                sheet["ceiling_extracted"] = True
    return {
        "lighting_count": len(design_model.get("lighting") or {})
        if isinstance(design_model.get("lighting"), dict)
        else 0,
        "ceiling_zone_count": len(design_model.get("ceiling_zones") or {})
        if isinstance(design_model.get("ceiling_zones"), dict)
        else 0,
    }


def compose_design_model(index: dict[str, Any], project_root: Path) -> tuple[dict[str, Any] | None, list[str]]:
    model = copy.deepcopy(index)
    errors: list[str] = []
    metadata = model.get("metadata") if isinstance(model.get("metadata"), dict) else {}
    domains = model.get("domains")
    if not isinstance(domains, dict):
        domains = metadata.get("domains") if isinstance(metadata, dict) else {}
    if not isinstance(domains, dict):
        domains = {}
    for domain, filename in DOMAIN_FILES.items():
        pointer = domains.get(domain)
        if pointer in (None, False, {}):
            continue
        relative = filename
        if isinstance(pointer, dict) and pointer.get("file"):
            relative = str(pointer["file"])
        elif isinstance(pointer, str):
            relative = pointer
        path = project_root / relative
        if not path.exists():
            errors.append(f"Missing domain file for {domain}: {path}")
            continue
        try:
            payload = json.loads(path.read_text(encoding="utf-8"))
        except json.JSONDecodeError as error:
            errors.append(f"Invalid JSON in {path}: {error.msg}")
            continue
        if not isinstance(payload, dict):
            errors.append(f"Domain file must contain an object: {path}")
            continue
        for key in DOMAIN_KEYS[domain]:
            if key in payload:
                model[key] = payload[key]
    for key, default in (
        ("spaces", {}),
        ("components", {}),
        ("lighting", {}),
        ("walls", {}),
        ("openings", {}),
        ("mep", {}),
        ("elevations", {}),
        ("finishes", {}),
        ("presentation", {}),
    ):
        if key not in model or model.get(key) is None:
            model[key] = copy.deepcopy(default)
    model.pop("kind", None)
    return (None, errors) if errors else (model, [])


def split_design_model(model: dict[str, Any]) -> tuple[dict[str, Any], dict[str, dict[str, Any]]]:
    index = {key: copy.deepcopy(model[key]) for key in INDEX_KEYS if key in model}
    for key, value in model.items():
        if key in INDEX_KEYS or key == "kind":
            continue
        if any(key in keys for keys in DOMAIN_KEYS.values()):
            continue
        index[key] = copy.deepcopy(value)
    index["kind"] = INDEX_KIND
    domains: dict[str, Any] = {}
    payloads: dict[str, dict[str, Any]] = {}
    for domain, filename in DOMAIN_FILES.items():
        if not domain_has_content(model, domain):
            continue
        payload: dict[str, Any] = {
            "kind": DOMAIN_KIND,
            "domain": domain,
            "title": DOMAIN_TITLES[domain],
            "version": model.get("version", "1.0"),
            "project_name": model.get("project_name"),
            "updated_at": model.get("updated_at"),
        }
        for key in DOMAIN_KEYS[domain]:
            if key in model:
                payload[key] = copy.deepcopy(model[key])
        payloads[domain] = payload
        domains[domain] = {
            "file": filename,
            "title": DOMAIN_TITLES[domain],
            **domain_counts(model, domain),
        }
    metadata = index.setdefault("metadata", {})
    if not isinstance(metadata, dict):
        metadata = {}
        index["metadata"] = metadata
    metadata["domains"] = domains
    index["domains"] = domains
    return index, payloads


def write_domain_files(project_root: Path, payloads: dict[str, dict[str, Any]]) -> None:
    project_root.mkdir(parents=True, exist_ok=True)
    for domain, filename in DOMAIN_FILES.items():
        path = project_root / filename
        payload = payloads.get(domain)
        if payload is None:
            if path.exists():
                path.unlink()
            continue
        path.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def load_composed_design_model(path: str | Path) -> tuple[dict[str, Any] | None, list[str]]:
    file_path = Path(path)
    if not file_path.exists():
        return None, [f"File not found: {path}"]
    if not file_path.is_file():
        return None, [f"Path is not a file: {path}"]
    try:
        data = json.loads(file_path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as error:
        return None, [f"Invalid JSON: {error.msg} at line {error.lineno}, column {error.colno}"]
    except OSError as error:
        return None, [f"IO error reading file: {error}"]
    if not isinstance(data, dict):
        return None, ["Design model must be a dictionary"]
    index = is_design_model_index(data)
    if index:
        composed, errors = compose_design_model(data, file_path.parent)
        if composed is None:
            return None, errors
        data = composed
    return attach_import_sessions(data, file_path.parent, prefer_sidecar=index), []


def import_sessions_path(project_root: str | Path) -> Path:
    return Path(project_root) / IMPORT_SESSIONS_RELATIVE


def attach_import_sessions(
    model: dict[str, Any],
    project_root: str | Path,
    *,
    prefer_sidecar: bool = True,
) -> dict[str, Any]:
    """Import sessions live beside the parse artifacts, not inside the index."""
    inline = model.get("import_sessions")
    if not prefer_sidecar and isinstance(inline, dict) and inline:
        return model
    path = import_sessions_path(project_root)
    if not path.is_file():
        return model
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return model
    sessions = payload.get("import_sessions") if isinstance(payload, dict) else None
    if isinstance(sessions, dict):
        model["import_sessions"] = sessions
    elif isinstance(payload, dict):
        model["import_sessions"] = payload
    return model


def write_import_sessions(project_root: str | Path, sessions: Any) -> None:
    path = import_sessions_path(project_root)
    if not isinstance(sessions, dict):
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        json.dumps({"import_sessions": sessions}, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )


def save_split_design_model(path: str | Path, data: dict[str, Any]) -> tuple[bool, list[str]]:
    """Write the index plus one file per discipline that actually has content."""
    file_path = Path(path)
    try:
        file_path.parent.mkdir(parents=True, exist_ok=True)
        payload = copy.deepcopy(data)
        sessions = payload.pop("import_sessions", None)
        index, domains = split_design_model(payload)
        file_path.write_text(json.dumps(index, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        write_domain_files(file_path.parent, domains)
        if isinstance(sessions, dict):
            write_import_sessions(file_path.parent, sessions)
        return True, []
    except OSError as error:
        return False, [f"IO error writing file: {error}"]
