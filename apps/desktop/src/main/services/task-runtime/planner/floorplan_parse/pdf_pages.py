"""Render and inventory every PDF page without mixing page coordinates."""

from __future__ import annotations

import shutil
import subprocess
from pathlib import Path


def _png_size(path: Path) -> tuple[int, int] | None:
    try:
        header = path.read_bytes()[:24]
    except OSError:
        return None
    if len(header) < 24 or header[:8] != b"\x89PNG\r\n\x1a\n":
        return None
    width = int.from_bytes(header[16:20], "big")
    height = int.from_bytes(header[20:24], "big")
    return width, height


def pdf_page_count(path: Path) -> tuple[int | None, str | None]:
    pdfinfo = shutil.which("pdfinfo")
    if not pdfinfo:
        return None, "本机没有 pdfinfo，无法读取 PDF 页数"
    try:
        output = subprocess.check_output([pdfinfo, str(path)], text=True, timeout=30, stderr=subprocess.DEVNULL)
    except Exception as error:
        return None, f"pdfinfo 失败：{error}"
    for line in output.splitlines():
        if line.lower().startswith("pages:"):
            try:
                return int(line.split(":", 1)[1].strip()), None
            except ValueError:
                return None, "pdfinfo 没有给出有效页数"
    return None, "pdfinfo 没有页数字段"


def render_pdf_page(path: Path, page: int, preview_dir: Path) -> tuple[Path | None, str | None]:
    pdftoppm = shutil.which("pdftoppm")
    if not pdftoppm:
        return None, "本机没有 pdftoppm，无法渲染 PDF"
    target = preview_dir / f"{path.stem}_p{page}"
    try:
        subprocess.check_call(
            [pdftoppm, "-png", "-r", "120", "-f", str(page), "-l", str(page), "-singlefile", str(path), str(target)],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=60,
        )
    except Exception as error:
        return None, f"第 {page} 页渲染失败：{error}"
    png = target.with_suffix(".png")
    if not png.exists():
        return None, f"第 {page} 页没有生成图片"
    return png, None


def inventory_pdf(path: Path, preview_dir: Path, ocr) -> dict:
    page_count, count_error = pdf_page_count(path)
    pages = []
    errors = []
    if count_error:
        errors.append(count_error)
    if page_count is None:
        page_count = 1
        errors.append("页数未知，只尝试渲染第 1 页，并记录该限制")
    for page in range(1, page_count + 1):
        print(f"PDF 进度：{path.name} 第 {page}/{page_count} 页")
        image, error = render_pdf_page(path, page, preview_dir)
        item = {
            "source": str(path),
            "page": page,
            "page_count": page_count,
            "render_dpi": 120,
            "coordinate_transform": "pdf_page_pixels",
        }
        if error or image is None:
            item["parse_status"] = "failed"
            item["error"] = error or "渲染失败"
            errors.append(item["error"])
            pages.append(item)
            continue
        item["path"] = str(image)
        item["parse_status"] = "ok"
        size = _png_size(image)
        if size:
            item["width"], item["height"] = size
        else:
            item["warnings"] = ["页面尺寸读取失败"]
        text, ocr_error = ocr(image)
        item["ocr_chars"] = len(text or "")
        item["ocr_text"] = text or ""
        if ocr_error:
            item["ocr_error"] = ocr_error
            errors.append(ocr_error)
        pages.append(item)
    return {"page_count": page_count, "pages": pages, "errors": errors}
