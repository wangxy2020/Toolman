"""Page-at-a-time raster infrastructure: render, preprocess, tile, OCR, calibrate."""

from __future__ import annotations

import hashlib
import json
import time
from pathlib import Path

try:
    import resource
except ImportError:  # Windows has no resource module.
    resource = None

from .pdf_pages import pdf_page_count, render_pdf_page
from .pdf_vector import extract_pdf_page, words_to_annotations
from .raster_config import load_raster_config
from .raster_dimension import calibrate_page, load_user_scale
from .raster_geometry import recognize_page
from .raster_objects import recognize_objects
from .raster_model import page_document
from .raster_ocr import available_ocr_langs, chinese_ocr_status, choose_ocr_lang, ocr_tiles, write_text_mask
from .raster_preprocess import preprocess_page
from .raster_tiles import tile_page


def _rss_mb() -> float:
    if resource is None:
        return 0.0
    usage = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    # macOS reports bytes; Linux reports kilobytes.
    if usage > 10_000_000:
        return round(usage / (1024 * 1024), 2)
    return round(usage / 1024, 2)


def _file_hash(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _cache_root(config: dict, source: Path) -> Path:
    root = Path(config["cache_dir"]) / f"{source.stem}_{_file_hash(source)[:12]}"
    root.mkdir(parents=True, exist_ok=True)
    return root


def _load_page_cache(path: Path, source_hash: str) -> dict | None:
    if not path.is_file():
        return None
    try:
        loaded = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    if not isinstance(loaded, dict) or loaded.get("source_hash") != source_hash:
        return None
    if loaded.get("parse_status") != "ok":
        return None
    return loaded


def _process_image(image_path: Path, source: Path, page_index: int, page_count: int, cache: Path, config: dict, langs: list[str], user_scale: dict) -> dict:
    started = time.perf_counter()
    page_dir = cache / f"page_{page_index:03d}"
    result_path = page_dir / "page.json"
    source_hash = cache.name.split("_")[-1]
    cached = _load_page_cache(result_path, source_hash)
    if cached:
        cached["resumed"] = True
        if not isinstance(cached.get("geometry"), dict) or cached["geometry"].get("ok") is not True:
            cached["geometry"] = recognize_page(cached, config)
            quality = cached.setdefault("quality", {})
            quality["geometry_recognition"] = bool(cached["geometry"].get("ok"))
            quality["geometry_elapsed_ms"] = cached["geometry"].get("elapsed_ms")
            result_path.write_text(json.dumps(cached, ensure_ascii=False, indent=2), encoding="utf-8")
        if not isinstance(cached.get("objects"), dict) or cached["objects"].get("ok") is not True:
            try:
                cached["objects"] = recognize_objects(cached, config)
            except Exception as error:
                cached["objects"] = {"ok": False, "error": str(error), "objects": []}
            quality = cached.setdefault("quality", {})
            quality["object_recognition"] = bool(cached["objects"].get("ok"))
            quality["object_elapsed_ms"] = cached["objects"].get("elapsed_ms")
            result_path.write_text(json.dumps(cached, ensure_ascii=False, indent=2), encoding="utf-8")
        cached["elapsed_ms"] = 0
        return cached

    page_dir.mkdir(parents=True, exist_ok=True)
    prepared = preprocess_page(image_path, page_dir, config)
    item = {
        "source": str(source),
        "source_hash": source_hash,
        "page": page_index,
        "page_count": page_count,
        "render_dpi": config.get("render_dpi"),
        "path": str(image_path),
        "output": str(result_path),
        "resumed": False,
    }
    if not prepared.get("ok"):
        item.update({"parse_status": "failed", "error": prepared.get("error"), "elapsed_ms": int((time.perf_counter() - started) * 1000)})
        result_path.write_text(json.dumps(item, ensure_ascii=False, indent=2), encoding="utf-8")
        return item

    tiles = tile_page(Path(prepared["images"]["deskewed"]), page_dir / "tiles", int(config["tile_size"]), int(config["tile_overlap"]))
    lang, lang_warning = choose_ocr_lang(str(config.get("ocr_lang") or "eng"), langs)
    pdf_vector = None
    if source.suffix.lower() == ".pdf":
        pdf_vector = extract_pdf_page(source, page_index)
    annotations, ocr_error = ocr_tiles(
        tiles,
        prepared["transform"],
        page_index,
        str(image_path),
        lang,
        "deskewed",
    )
    if pdf_vector and pdf_vector.get("kind") == "vector" and pdf_vector.get("words"):
        annotations = words_to_annotations(
            pdf_vector["words"],
            prepared.get("page_width"),
            prepared.get("page_height"),
            pdf_vector.get("page_size_pt"),
        )
        ocr_error = None
        lang_warning = "矢量 PDF 使用文件内文字，未把 OCR 当作正文来源"
    text_mask = write_text_mask((prepared["page_width"], prepared["page_height"]), annotations, page_dir / "text_mask.png")
    prepared["images"]["text_mask"] = text_mask
    scale = calibrate_page(page_index, annotations, user_scale, config.get("render_dpi"))
    item.update({"annotations": annotations, "scale": scale, "images": prepared["images"], "transform": prepared["transform"], "output": str(result_path)})
    geometry = recognize_page(item, config)
    item["geometry"] = geometry
    try:
        objects = recognize_objects(item, config)
    except Exception as error:
        objects = {"ok": False, "error": str(error), "objects": []}
    item.update(
        {
            "parse_status": "ok",
            "width": prepared["page_width"],
            "height": prepared["page_height"],
            "page_width": prepared["page_width"],
            "page_height": prepared["page_height"],
            "images": prepared["images"],
            "transform": prepared["transform"],
            "preprocessing": prepared["log"],
            "tiles": [{key: tile[key] for key in tile if key != "path"} | {"path": tile["path"]} for tile in tiles],
            "annotations": annotations,
            "scale": scale,
            "quality": {
                "ink_ratio": prepared.get("ink_ratio"),
                "ocr_count": len(annotations),
                "ocr_error": ocr_error,
                "ocr_lang": lang,
                "ocr_warning": lang_warning,
                "chinese_ocr": chinese_ocr_status(langs),
                "pdf_kind": (pdf_vector or {}).get("kind"),
                "pdf_text_source": (pdf_vector or {}).get("text_source"),
                "pdf_path_count": (pdf_vector or {}).get("path_count"),
                "calibration_status": scale["calibration_status"],
                "geometry_recognition": bool(geometry.get("ok")),
                "geometry_elapsed_ms": geometry.get("elapsed_ms"),
                "geometry_timings_ms": geometry.get("timings_ms"),
                "object_recognition": bool(objects.get("ok")),
                "object_elapsed_ms": objects.get("elapsed_ms"),
            },
            "geometry": geometry,
            "objects": objects,
            "pdf_vector": {
                "kind": (pdf_vector or {}).get("kind"),
                "path_count": (pdf_vector or {}).get("path_count"),
                "word_count": (pdf_vector or {}).get("word_count"),
                "page_size_pt": (pdf_vector or {}).get("page_size_pt"),
                "error": (pdf_vector or {}).get("error"),
                "paths": ((pdf_vector or {}).get("paths") or [])[:400],
            } if pdf_vector else None,
            "elapsed_ms": int((time.perf_counter() - started) * 1000),
            "rss_mb": _rss_mb(),
        }
    )
    if ocr_error:
        item["ocr_error"] = ocr_error
    result_path.write_text(json.dumps(item, ensure_ascii=False, indent=2), encoding="utf-8")
    return item


def process_rasters(rasters: list[Path], config: dict | None = None) -> dict:
    config = config or load_raster_config()
    langs = available_ocr_langs()
    chinese = chinese_ocr_status(langs)
    user_scale = load_user_scale(Path(config["scale_path"]))
    pages = []
    errors = []
    started = time.perf_counter()
    for source in rasters:
        cache = _cache_root(config, source)
        if source.suffix.lower() == ".pdf":
            page_count, count_error = pdf_page_count(source)
            if count_error:
                errors.append(count_error)
            if page_count is None:
                page_count = 1
                errors.append(f"{source.name} 页数未知，只尝试第 1 页")
            for page_index in range(1, page_count + 1):
                print(f"PDF 进度：{source.name} 第 {page_index}/{page_count} 页")
                rendered, render_error = render_pdf_page(source, page_index, cache)
                if render_error or rendered is None:
                    failed = {
                        "source": str(source),
                        "page": page_index,
                        "page_count": page_count,
                        "parse_status": "failed",
                        "error": render_error or "渲染失败",
                        "elapsed_ms": 0,
                    }
                    pages.append(failed)
                    errors.append(failed["error"])
                    continue
                page = _process_image(rendered, source, page_index, page_count, cache, config, langs, user_scale)
                pages.append(page)
                if page.get("parse_status") != "ok":
                    errors.append(page.get("error") or "页面处理失败")
            continue
        page = _process_image(source, source, 1, 1, cache, config, langs, user_scale)
        page["path"] = str(source)
        pages.append(page)
        if page.get("parse_status") != "ok":
            errors.append(page.get("error") or "页面处理失败")

    documents = [page_document(str(page.get("source") or ""), page) for page in pages]
    annotations = [item for page in pages for item in page.get("annotations") or []]
    scales = [page.get("scale") for page in pages if page.get("scale")]
    return {
        "pages": pages,
        "documents": documents,
        "annotations": annotations,
        "scales": scales,
        "errors": errors,
        "elapsed_ms": int((time.perf_counter() - started) * 1000),
        "rss_mb": _rss_mb(),
        "workers": config.get("workers"),
        "chinese_ocr": chinese,
        "config": {key: config[key] for key in ("strategy", "tile_size", "tile_overlap", "workers", "render_dpi")},
    }
