from __future__ import annotations

import re
import shutil
from pathlib import Path
from .constants import *
from .runtime import root, REQUESTED_SOURCE
from .helpers_01 import rel
from .helpers_07 import apply_interpretation_corrections
from .helpers_07 import ensure_raster_space_candidates
from .helpers_11 import existing_vector_interpretation
from .helpers_06 import load_corrections
from .helpers_06 import load_json_object
from .helpers_01 import rel
from .helpers_06 import vision_geometry_corrections
from .helpers_11 import write_interpretation_preserving_lock
from .helpers_01 import write_report
from .helpers_06 import load_json_object
from .raster_geometry import fuse_with_cad, promote_calibrated_geometry
from .raster_model import attach_compatibility, empty_interpretation
from .raster_pipeline import process_rasters

def run(ctx: dict) -> None:
    rasters = ctx['rasters']
    if not rasters:
        print("ERROR: 工作区未找到 DWG/DXF/图片/PDF 图纸")
        raise SystemExit(2)
    pipeline = process_rasters(rasters)
    img_meta = []
    ocr_texts = []
    pdf_pages = []
    page_errors = list(pipeline["errors"])
    tesseract = shutil.which("tesseract")
    for page in pipeline["pages"]:
        source = Path(page.get("source") or "")
        item = {
            "path": rel(source) if source.suffix.lower() != ".pdf" else (page.get("path") or rel(source)),
            "source": rel(source) if str(source) else "",
            "page": page.get("page"),
            "page_count": page.get("page_count"),
            "width": page.get("width"),
            "height": page.get("height"),
            "render_dpi": page.get("render_dpi"),
            "parse_status": page.get("parse_status"),
            "elapsed_ms": page.get("elapsed_ms"),
            "resumed": page.get("resumed"),
            "output": page.get("output"),
            "ocr_chars": sum(len(str(entry.get("text") or "")) for entry in page.get("annotations") or []),
        }
        if source.suffix.lower() != ".pdf" and source.exists():
            item["bytes"] = source.stat().st_size
            item["path"] = rel(source)
        if page.get("error"):
            item["error"] = page["error"]
        img_meta.append(item)
        ocr_texts.extend(str(entry.get("text") or "") for entry in page.get("annotations") or [])
    grouped = {}
    for page in pipeline["pages"]:
        grouped.setdefault(page.get("source"), []).append(page)
    for source, pages in grouped.items():
        if str(source).lower().endswith(".pdf"):
            pdf_pages.append({"source": rel(Path(source)), "page_count": pages[0].get("page_count"), "pages": pages, "errors": [page.get("error") for page in pages if page.get("error")]})
    joined = "\n".join(ocr_texts)
    areas = sorted({m.group(0) for m in re.finditer(r".{0,8}(?:面积|㎡|m2).{0,12}", joined)})
    rooms = sorted(
        {
            m.group(0)
            for m in re.finditer(
                r"(主卧|次卧\d*|次卧|餐厅|厨房|卫生间|客厅|阳台|玄关|书房)", joined
            )
        }
    )
    heights = sorted({m.group(0) for m in re.finditer(r".{0,6}净高\s*\d+(?:\.\d+)?\s*(?:mm|m|米)?.{0,6}", joined, re.I)})
    furniture_ocr = sorted(
        {
            m.group(0).strip()
            for m in re.finditer(
                r".{0,4}(?:床|沙发|柜|桌|冰箱|洗衣机|水盆|消毒柜|马桶|淋浴).{0,12}", joined
            )
        }
    )
    mep_ocr = sorted(
        {
            m.group(0).strip()
            for m in re.finditer(r".{0,4}(?:开关|插座|灯|地漏|给水|排水|空调).{0,12}", joined)
        }
    )
    from .artifact_paths import CUBICASA, INTERPRETATION, RASTER_FUSION, existing_interpretation

    interp_path = existing_interpretation() if existing_interpretation().is_file() else INTERPRETATION
    requested = str(REQUESTED_SOURCE or "").strip()
    retained_vector = (not requested) and existing_vector_interpretation(interp_path)
    if not retained_vector:
        raster_si = empty_interpretation()
        interp_path.parent.mkdir(parents=True, exist_ok=True)
        geometry = next((page.get("geometry") for page in pipeline["pages"] if isinstance(page.get("geometry"), dict)), {}) or {}
        promote_calibrated_geometry(raster_si, geometry)
        corrections = vision_geometry_corrections() + load_corrections(
            source_file=rel(rasters[0]) if rasters else ""
        )
        if corrections:
            correction_results = apply_interpretation_corrections(raster_si, corrections)
            raster_si["corrections_applied"] = correction_results
            raster_si["manual_priority"] = True
        rooms = raster_si.get("rooms") or []
        if any(isinstance(room, dict) and isinstance(room.get("polygon"), list) and len(room.get("polygon") or []) >= 3 for room in rooms):
            ensure_raster_space_candidates(raster_si)
        raster_si["modeling_allowed"] = False
        calibrated = [scale for scale in pipeline["scales"] if scale and scale.get("usable_for_engineering_mm")]
        vision = {
            "source": {"files": [rel(path) for path in rasters]},
            "pages": pipeline["documents"],
            "annotations": pipeline["annotations"],
            "scale": calibrated[0] if len(calibrated) == 1 and len(pipeline["scales"]) == 1 else {
                "calibration_status": "per_page",
                "pages": pipeline["scales"],
                "pixel_to_mm": None,
                "usable_for_engineering_mm": False,
            },
            "quality": {
                "geometry_recognition": bool(geometry.get("ok")),
                "page_errors": page_errors,
                "elapsed_ms": pipeline["elapsed_ms"],
                "rss_mb": pipeline["rss_mb"],
                "validation": geometry.get("validation"),
            },
            "geometry": {
                "walls": geometry.get("walls") or [],
                "openings": geometry.get("openings") or [],
                "rooms": geometry.get("rooms") or [],
                "topology": geometry.get("topology") or {},
                "units": geometry.get("units"),
                "overlay": geometry.get("overlay"),
                "raw_path": geometry.get("raw_path"),
                "unassociated_labels": geometry.get("unassociated_labels") or [],
            },
            "objects": next((page.get("objects") for page in pipeline["pages"] if isinstance(page.get("objects"), dict)), {}) or {},
            "provenance": {"stage": "phase2b_raster_geometry", "workers": pipeline["workers"]},
            "chinese_ocr": pipeline.get("chinese_ocr"),
        }
        attach_compatibility(raster_si, vision)
        from .raster_multitask import build_cubicasa_heads

        raster_si["cubicasa_multitask"] = build_cubicasa_heads(vision.get("geometry"), vision.get("objects"))
        if not vision["scale"].get("usable_for_engineering_mm"):
            raster_si["modeling_allowed"] = False
            raster_si.pop("scale", None)
    written_path = interp_path
    if retained_vector:
        from .raster_multitask import build_cubicasa_heads

        page_geometry = next((page.get("geometry") for page in pipeline["pages"] if page.get("geometry")), {}) or {}
        page_objects = next((page.get("objects") for page in pipeline["pages"] if isinstance(page.get("objects"), dict)), {}) or {}
        CUBICASA.parent.mkdir(parents=True, exist_ok=True)
        CUBICASA.write_text(
            __import__("json").dumps(build_cubicasa_heads(page_geometry, page_objects), ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        fusion = fuse_with_cad(load_json_object(interp_path), page_geometry)
        RASTER_FUSION.write_text(
            __import__("json").dumps(fusion, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
    if not retained_vector:
        written_path = write_interpretation_preserving_lock(interp_path, raster_si)
    from .helpers_06 import JSON_IO_ERRORS
    from .quality_gate import assess_modeling_status

    written = load_json_object(written_path)
    if written_path.is_file() and not written:
        JSON_IO_ERRORS.append(f"{written_path} 读取结果为空")
    written_walls = written.get("walls") if isinstance(written.get("walls"), list) else []
    gate = assess_modeling_status(written, None, JSON_IO_ERRORS)
    written["modeling_status"] = gate["modeling_status"]
    written["quality_metrics"] = gate["quality_metrics"]
    written["modeling_allowed"] = gate["modeling_allowed"]
    scale_ready = bool((written.get("scale_calibration") or {}).get("usable_for_engineering_mm"))
    if written.get("source", {}).get("source_type") == "raster" and not scale_ready:
        written["modeling_allowed"] = False
    raster_ready = bool(written.get("modeling_allowed")) and len(written_walls) >= 4 and scale_ready
    payload = {
        "source_kind": "raster",
        "source_file": rel(rasters[0]) if rasters else "",
        "parse_level": "vision_geometry" if raster_ready else "ocr_inventory",
        "geometry_equivalent_to_vector": False,
        "modeling_allowed": raster_ready,
        "modeling_status": written.get("modeling_status"),
        "quality_metrics": written.get("quality_metrics"),
        "json_io_errors": list(JSON_IO_ERRORS),
        "needs_vision": not raster_ready,
        "retained_vector_interpretation": retained_vector,
        "images": img_meta,
        "pages": pdf_pages or pipeline["documents"],
        "page_errors": page_errors,
        "annotations": pipeline["annotations"],
        "ocr_items": pipeline["annotations"],
        "scale": written.get("scale_calibration") or {"calibration_status": "uncalibrated", "pixel_to_mm": None},
        "vision_pages": pipeline["documents"],
        "performance": {"elapsed_ms": pipeline["elapsed_ms"], "rss_mb": pipeline["rss_mb"], "workers": pipeline["workers"]},
        "chinese_ocr": pipeline.get("chinese_ocr"),
        "area_texts": areas,
        "room_texts": rooms,
        "height_texts": heights,
        "furniture_ocr": furniture_ocr,
        "mep_ocr": mep_ocr,
        "text_counts": {
            "area_texts": len(areas),
            "room_texts": len(rooms),
            "height_texts": len(heights),
            "furniture_ocr": len(furniture_ocr),
            "mep_ocr": len(mep_ocr),
        },
        "checklist": CHECKLIST,
        "geometry_counts": {
            "walls": len(((written.get("vision") or {}).get("geometry") or {}).get("walls") or []),
            "openings": len(((written.get("vision") or {}).get("geometry") or {}).get("openings") or []),
            "rooms": len(((written.get("vision") or {}).get("geometry") or {}).get("rooms") or []),
        },
        "note": "光栅图纸已做墙体、洞口、房间和拓扑识别。尺度未确认时只保留像素坐标。OCR 文字清单不是建筑几何。禁止用 coarse 壳冒充识别。",
    }
    lines = [
        "# 平面图识别报告（图片/手绘/扫描）",
        "",
        f"- 源类型：raster/hand_drawn",
        f"- 解析级别：{'vision_geometry' if raster_ready else 'raster_geometry（像素或待确认，不能直接落模）'}",
        f"- modeling_allowed：{'true' if raster_ready else 'false'}；{'几何与尺度已通过校验' if raster_ready else '尺度、宿主或闭合未全部确认'}",
        f"- 墙段：{len(written_walls)} · 房间：{len(written.get('rooms') or [])} · 门窗：{len(written.get('openings') or [])} · 家具：{len(written.get('furniture') or [])}",
        (
            f"- CubiCasa 多任务：墙 {(written.get('cubicasa_multitask') or {}).get('counts', {}).get('walls', 0)} · "
            f"房间 {(written.get('cubicasa_multitask') or {}).get('counts', {}).get('rooms', 0)} · "
            f"图标 {(written.get('cubicasa_multitask') or {}).get('counts', {}).get('icons', 0)} · "
            f"墙角 {(written.get('cubicasa_multitask') or {}).get('counts', {}).get('junctions', 0)}"
        ),
        f"- 候选图数量：{len(img_meta)}",
        (
            f"- 中文 OCR：not_run（{(pipeline.get('chinese_ocr') or {}).get('reason')}）"
            if (pipeline.get("chinese_ocr") or {}).get("status") == "not_run"
            else "- 中文 OCR：chi_sim 可用"
        ),
        (
            "- PDF 文字：使用文件内文字"
            if any((page.get("pdf_vector") or {}).get("kind") == "vector" for page in pipeline.get("pages") or [])
            else "- PDF 文字：扫描页走 OCR"
        ),
        f"- PDF 矢量路径：{sum(int((page.get('pdf_vector') or {}).get('path_count') or 0) for page in pipeline.get('pages') or [])}",
        f"- OCR：{'已启用 ' + str(((pipeline.get('pages') or [{}])[0].get('quality') or {}).get('ocr_lang') or '未知语言') + '，这不等于中文图纸已经读完' if tesseract else '未安装 tesseract，仅完成盘点'}",
        (
            "- 已保留既有矢量 source_interpretation.json，本次 OCR 未覆盖墙段。"
            if retained_vector
            else (
                f"- 已写入可建模墙段 {len(written_walls)} 段。"
                if raster_ready
                else f"- 视觉墙段 {len(((written.get('vision') or {}).get('geometry') or {}).get('walls') or [])} 段；未校准或未通过门禁时不把像素坐标当成毫米。"
            )
        ),
    ]
    lines += ["", "## 候选图纸", ""]
    for it in img_meta:
        geo = f"{it.get('width', '?')}×{it.get('height', '?')}" if "width" in it else "尺寸未知"
        size = f"，{it['bytes']} bytes" if "bytes" in it else ""
        page = f"，第 {it['page']} 页" if it.get("page") else ""
        lines.append(f"- `{it['path']}`（{geo}{size}{page}）")
    if areas or rooms or heights or furniture_ocr or mep_ocr:
        lines += ["", "## OCR 抽到的面积/房间/高度/家具/水电", ""]
        for t in areas[:12] + rooms[:20] + heights[:20] + furniture_ocr[:20] + mep_ocr[:20]:
            lines.append(f"- {t}")
    elif joined:
        lines += ["", "## OCR 片段", "", joined[:800]]
    else:
        lines += ["", "## OCR", "", "未抽到可用文字；请由模型视觉读图补全清单。"]
    lines += ["", "## 建模前置清单（必须补全后才能落模）", ""] + [
        f"- [ ] {c}" for c in CHECKLIST
    ]
    lines += [
        "",
        "## 说明",
        "",
        "本报告由 Toolman 生成。图片/手绘不能只跑 import_source_pipeline coarse。",
        "OCR 识别到房间/家具名称，不代表知道它们在图纸上的精确位置。",
        "请视觉读图补全墙/房间/门窗后再确认落模；有矢量水电图/家具图时请一并放入工作区。",
    ]
    from .building_model_stage import run_building_model_stage

    building = run_building_model_stage(written_path)
    payload["building_model_status"] = (building.get("model") or {}).get("modeling_status")
    payload["building_model_version"] = building.get("version")
    payload["sketchup_verified"] = False
    lines += [
        "",
        "## 建模准备",
        "",
        f"- 建筑模型状态：{payload['building_model_status']}",
        f"- 版本：{payload['building_model_version']}",
        "- SketchUp 实机验证：未执行",
        "- 未确认前不落模",
    ]
    write_report(payload, lines)

