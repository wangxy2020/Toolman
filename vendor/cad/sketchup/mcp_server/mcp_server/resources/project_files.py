"""Canonical project file names and lookup helpers."""

from pathlib import Path

DESIGN_MODEL_FILENAME = "design_model.json"
LEGACY_DESIGN_MODEL_FILENAME = ".design_model.json"
DESIGN_RULES_FILENAME = "design_rules.json"
ASSETS_LOCK_FILENAME = "assets.lock.json"
PROJECT_COMPONENT_LIBRARY_FILENAME = "component_library.json"
ASSETS_CACHE_DIR = "assets/components"
SNAPSHOTS_DIR = "snapshots"
SNAPSHOT_MANIFEST_FILENAME = "manifest.json"
IMPORTS_DIR = ".toolman/su/imports"
LEGACY_IMPORTS_DIR = "imports"
IMPORT_MANIFEST_FILENAME = "manifest.json"
WORK_DIR = ".toolman/su"


def find_design_model_path(project_path: str | Path) -> Path:
    """Return the canonical design model path, falling back to legacy hidden file.

    New projects must use ``design_model.json``. The hidden
    ``.design_model.json`` name remains readable during the migration window so
    existing demo projects do not break.
    """
    root = Path(project_path)
    canonical_path = root / DESIGN_MODEL_FILENAME
    if canonical_path.exists():
        return canonical_path

    legacy_path = root / LEGACY_DESIGN_MODEL_FILENAME
    if legacy_path.exists():
        return legacy_path

    return canonical_path


def design_rules_path(project_path: str | Path) -> Path:
    """Return the project-local design rules path."""
    return Path(project_path) / DESIGN_RULES_FILENAME


def assets_lock_path(project_path: str | Path) -> Path:
    """Return the project-local asset lock path."""
    return Path(project_path) / ASSETS_LOCK_FILENAME


def project_component_library_path(project_path: str | Path) -> Path:
    """Return the project-local component library path."""
    return Path(project_path) / PROJECT_COMPONENT_LIBRARY_FILENAME


def assets_cache_path(project_path: str | Path) -> Path:
    """Return the project-local component asset cache path."""
    return Path(project_path) / ASSETS_CACHE_DIR


def snapshots_path(project_path: str | Path) -> Path:
    """Return the project-local snapshots directory path."""
    return Path(project_path) / SNAPSHOTS_DIR


def snapshot_manifest_path(project_path: str | Path) -> Path:
    """Return the project-local snapshot manifest path."""
    return snapshots_path(project_path) / SNAPSHOT_MANIFEST_FILENAME


def imports_path(project_path: str | Path) -> Path:
    """Return the internal imports directory used for new sessions."""
    return Path(project_path) / IMPORTS_DIR


def legacy_imports_path(project_path: str | Path) -> Path:
    """Return the old project-root imports directory, still readable."""
    return Path(project_path) / LEGACY_IMPORTS_DIR


def import_session_path(project_path: str | Path, import_id: str) -> Path:
    """Return one import session directory, preferring the internal store."""
    preferred = imports_path(project_path) / import_id
    if preferred.exists():
        return preferred
    legacy = legacy_imports_path(project_path) / import_id
    if legacy.exists():
        return legacy
    return preferred


def work_file(project_path: str | Path, name: str) -> Path:
    """Return an internal working file, falling back to the old scripts folder."""
    root = Path(project_path)
    preferred = root / WORK_DIR / name
    if preferred.is_file():
        return preferred
    legacy = root / "scripts" / "su_phases" / name
    if legacy.is_file():
        return legacy
    return preferred


def import_manifest_path(project_path: str | Path, import_id: str) -> Path:
    """Return one project-local import session manifest path."""
    return import_session_path(project_path, import_id) / IMPORT_MANIFEST_FILENAME
