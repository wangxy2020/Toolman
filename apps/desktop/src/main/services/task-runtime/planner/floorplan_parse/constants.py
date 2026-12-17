from __future__ import annotations

import json
import math
import os
import re
import shutil
import subprocess
import tempfile
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

VECTOR_EXT = {".dwg", ".dxf"}

RASTER_EXT = {".png", ".jpg", ".jpeg", ".webp", ".tif", ".tiff", ".bmp", ".pdf"}

DOMAIN_PATTERNS = [
    # Furniture first so「平面布置图」is never classified as walls.
    ("furniture", re.compile(r"家具|Furn|布置图|洁具|设备", re.I)),
    ("walls", re.compile(r"墙|WALL|FH-\d+", re.I)),
    ("doors", re.compile(r"门|DOOR|门槛|Doorsill", re.I)),
    ("windows", re.compile(r"窗|WINDOW", re.I)),
    ("electrical", re.compile(r"强电|弱电|电气|照明|开关|插座|灯具|配电|电路", re.I)),
    ("plumbing", re.compile(r"给水|排水|给排|污水|废热|地漏|水暖|水管|冷热|卫浴水", re.I)),
    ("hvac", re.compile(r"空调|暖通|新风|烟机|排风|风管", re.I)),
    ("annotation", re.compile(r"标注|文字|索引|尺寸|房间名称|引线", re.I)),
]

FURNITURE_LAYER_RE = re.compile(r"家具|Furn|布置图|洁具|设备", re.I)

STRUCTURAL_WALL_LAYER_RE = re.compile(r"FH-\d+", re.I)

WALL_LAYER_RE = re.compile(r"墙|WALL|FH-\d+", re.I)

FURN_LABEL_RE = re.compile(
    r"床|沙发|柜|桌|椅|几|冰箱|洗衣机|洗菜|水盆|台盆|消毒|马桶|淋浴|浴缸|电视|"
    r"衣柜|岛台|烟机|灶|空调|投影|扫地|镜柜|水槽|圆桌|吊柜|茶几|鞋柜|餐边|"
    r"梳妆|浴室柜|花洒|坐便|马桶|洗衣机|烘干机|微波炉|烤箱|洗碗机"
)

SIZE_STAR_RE = re.compile(
    r"(?:外边尺寸|尺寸)?\s*(\d{2,4})\s*[*×xX]\s*(\d{2,4})(?:\s*[*×xX]\s*(\d{2,4}))?"
)

SIZE_NAMED_RE = re.compile(r"长\s*(\d{2,4}).{0,8}深\s*(\d{2,4}).{0,8}高\s*(\d{2,4})")

ROOM_BASE_RE = re.compile(
    r"^(主卧|次卧|餐厅|厨房|卫生间|客厅|北阳台|南阳台|东阳台|西阳台|阳台|玄关|书房|衣帽间)(\d*)"
)

ROOM_RE = ROOM_BASE_RE

ROOM_CEILING_RE = re.compile(
    r"(主卧|次卧|餐厅|厨房|卫生间|客厅|北阳台|南阳台|东阳台|西阳台|阳台|玄关|书房|衣帽间)(\d*)\s*"
    r"(?:室内)?净高\s*(\d+(?:\.\d+)?)\s*(mm|m|米)?",
    re.I,
)

SHEET_CEILING_RE = re.compile(
    r"(?:室内)?净高\s*(\d+(?:\.\d+)?)\s*(mm|m|米)?",
    re.I,
)

CEILING_MARK_RE = re.compile(
    r"(吊顶|天花|顶棚|天棚|ceiling)\s*(?:底)?\s*(?:标高|高度|高)?\s*[:：]?\s*\+?(\d+(?:\.\d+)?)\s*(mm|m|米)?",
    re.I,
)

WALL_HEIGHT_MARK_RE = re.compile(
    r"(?:矮墙|墙高|墙体高|墙顶标高|矮墙高)\s*[:：]?\s*\+?(\d+(?:\.\d+)?)\s*(mm|m|米)?",
    re.I,
)

CEILING_LAYER_RE = re.compile(r"天花|吊顶|顶棚|天棚|CEIL|RCP", re.I)

SKIP_TEXT_RE = re.compile(
    r"^(北|V\d+)$|面积|室内净高|门洞高|门口|梁下|窗上|窗中|窗下|吊顶|天花|顶棚|天棚|标高|墙高|^[\d.]+㎡"
)

CHECKLIST = [
    "图面构成（几张平面/是否同户型多版本；选定哪一版家具/水电）",
    "尺度与朝向（面积、外轮廓、北向、净高原文）",
    "墙体（墙厚/图层、闭合轮廓、凹口阳台）",
    "门窗洞口（门洞高、窗上中下、梁下；洞口宽与墙上偏移需核对）",
    "房间分区名称与相对位置（同名房间已按坐标拆分）",
    "家具设备名称、外形尺寸与大致位置（已尽量从图纸抽取）",
    "水电/暖通图层与点位（有则列出；无则标明未发现）",
    "质量与假设（矢量精确 / 视觉估算 / 待确认项）",
]

PARSE_ENTITY_LIMIT = 120000

HOST_AMBIGUITY_MM = 80.0

HOST_MAX_DIST_MM = 900.0

DOOR_PARALLEL_TOL_DEG = 25.0

ENTITY_NAME_PREFIX = {"wall": "墙", "door": "门", "window": "窗", "passage": "梁下洞口", "space": "空间"}

OPENING_ID_KIND = {"door": "door", "window": "window", "opening": "passage"}

LEADER_LABEL_REACH_MM = 500.0

WINDOW_DEFAULT_SILL_MM = 900.0

WINDOW_DEFAULT_HEIGHT_MM = 1400.0

WINDOW_MARK_MAX_DIST_MM = 1500.0

DOOR_DEFAULT_HEIGHT_MM = 2100.0

OPENING_MARK_MAX_DIST_MM = 2500.0

PASSAGE_GAP_MAX_MM = 6000.0

WALL_HEIGHT_MARK_MAX_DIST_MM = 1200.0

CEILING_MARK_MAX_DIST_MM = 2500.0

CEILING_LOOP_MIN_AREA_MM2 = 100_000.0

HEIGHT_TEXT_RE = re.compile(r"(?:标高|高度|净高|高)\s*[:：]?\s*[+-]?\d+(?:\.\d+)?")

HEIGHT_TEXT_PARSERS = (
    ROOM_CEILING_RE,
    SHEET_CEILING_RE,
    CEILING_MARK_RE,
    WALL_HEIGHT_MARK_RE,
    re.compile(r"窗(上|中|下)\s*\d"),
    re.compile(r"门(?:洞|口)(?:底标高|标高|高)?\s*[:：]?\s*\d"),
    re.compile(r"(?:梁下|过梁底标高|梁底标高)\s*\d"),
)

CORRECTION_WALL_MATCH_MM = 150.0

CORRECTION_POINT_MATCH_MM = 500.0

CORRECTIONS_PATH = Path(".toolman/su/interpretation_corrections.json")

VISION_GEOMETRY_PATH = Path(".toolman/su/vision_geometry.json")

DOOR_SWING_JAMB_TOL_MM = 200.0

DOOR_SWING_MIN_RADIUS_MM = 250.0

DOOR_SWING_RADIUS_RATIO = (0.4, 1.4)

DOOR_HALF_LEAF_RATIO = 0.75

# Drawn door leaf is two parallel edges. Spacing outside this range is a wall face or a jamb.
DOOR_LEAF_THICKNESS_MIN_MM = 20.0
DOOR_LEAF_THICKNESS_MAX_MM = 100.0

DOOR_LAYER_RE = re.compile(r"门|DOOR|门槛", re.I)

WINDOW_LAYER_RE = re.compile(r"窗|WINDOW", re.I)

DOOR_BLOCK_RE = re.compile(r"(?:^|[^A-Z0-9])M\d{3,4}\b|DOOR|门", re.I)

WALL_FACE_PAIR_MIN_MM = 50.0

WALL_FACE_PAIR_MAX_MM = 450.0

WALL_FACE_MIN_OVERLAP_MM = 80.0

WALL_FACE_PARALLEL_SIN = math.sin(math.radians(2.0))

WALL_CAP_MAX_MM = 450.0

WALL_FACE_JOIN_GAP_MM = 600.0

WALL_SNAP_SLACK_MM = 60.0

WALL_SLIVER_MM = 80.0

WALL_ALIGN_OFFSET_MM = 40.0

WALL_ALIGN_THICKNESS_MM = 60.0

DOOR_GAP_MAX_MM = 1600.0

