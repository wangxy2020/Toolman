"""Published class names used to label vector primitives and image heads."""

from __future__ import annotations

import re

# FloorPlanCAD panoptic symbol classes. Stuff has no instance index.
FLOORPLANCAD_STUFF = ("wall", "parking")
FLOORPLANCAD_THINGS = (
    "single_door",
    "double_door",
    "sliding_door",
    "window",
    "bay_window",
    "blind_window",
    "opening_symbol",
    "stair",
    "gas_stove",
    "refrigerator",
    "washing_machine",
    "sofa",
    "bed",
    "chair",
    "table",
    "bedside_cupboard",
    "tv_cabinet",
    "half_height_cabinet",
    "high_cabinet",
    "wardrobe",
    "sink",
    "bath",
    "bath_tub",
    "squat_toilet",
    "urinal",
    "toilet",
    "elevator",
    "escalator",
)

# CubiCasa5K multi-task heads used by the released evaluator.
CUBICASA_ROOM_CLASSES = (
    "Background",
    "Outdoor",
    "Wall",
    "Kitchen",
    "Living Room",
    "Bed Room",
    "Bath",
    "Entry",
    "Railing",
    "Storage",
    "Garage",
    "Undefined",
)
CUBICASA_ICON_CLASSES = (
    "No Icon",
    "Window",
    "Door",
    "Closet",
    "Electrical Applience",
    "Toilet",
    "Sink",
    "Sauna Bench",
    "Fire Place",
    "Bathtub",
    "Chimney",
)

_THING_PATTERNS = (
    ("double_door", re.compile(r"双开|双扇|double.?door", re.I)),
    ("sliding_door", re.compile(r"推拉|移门|sliding", re.I)),
    ("opening_symbol", re.compile(r"门洞|洞口|opening", re.I)),
    ("single_door", re.compile(r"单开|平开|门|door", re.I)),
    ("bay_window", re.compile(r"飘窗|bay.?window", re.I)),
    ("blind_window", re.compile(r"百叶|blind", re.I)),
    ("window", re.compile(r"窗|window", re.I)),
    ("stair", re.compile(r"楼梯|stair", re.I)),
    ("gas_stove", re.compile(r"灶|stove|cooker", re.I)),
    ("refrigerator", re.compile(r"冰箱|refrigerator|fridge", re.I)),
    ("washing_machine", re.compile(r"洗衣机|washing", re.I)),
    ("sofa", re.compile(r"沙发|sofa", re.I)),
    ("bed", re.compile(r"床|bed", re.I)),
    ("chair", re.compile(r"椅|chair", re.I)),
    ("table", re.compile(r"桌|几|table", re.I)),
    ("bedside_cupboard", re.compile(r"床头柜|bedside", re.I)),
    ("tv_cabinet", re.compile(r"电视柜|tv", re.I)),
    ("wardrobe", re.compile(r"衣柜|wardrobe", re.I)),
    ("high_cabinet", re.compile(r"高柜|吊柜", re.I)),
    ("half_height_cabinet", re.compile(r"矮柜|柜", re.I)),
    ("sink", re.compile(r"水槽|台盆|洗手|sink|basin", re.I)),
    ("bath_tub", re.compile(r"浴缸|bath.?tub", re.I)),
    ("bath", re.compile(r"淋浴|花洒|bath", re.I)),
    ("squat_toilet", re.compile(r"蹲便|squat", re.I)),
    ("urinal", re.compile(r"小便|urinal", re.I)),
    ("toilet", re.compile(r"马桶|坐便|toilet", re.I)),
    ("elevator", re.compile(r"电梯|elevator", re.I)),
    ("escalator", re.compile(r"扶梯|escalator", re.I)),
)

_ROOM_PATTERNS = (
    ("Kitchen", re.compile(r"厨房|kitchen", re.I)),
    ("Living Room", re.compile(r"客厅|起居|餐厅|living|dining", re.I)),
    ("Bed Room", re.compile(r"卧|bedroom|bed room", re.I)),
    ("Bath", re.compile(r"卫|浴|厕|bath|toilet", re.I)),
    ("Entry", re.compile(r"玄关|门厅|过道|entry|hall", re.I)),
    ("Storage", re.compile(r"储|衣帽|storage", re.I)),
    ("Garage", re.compile(r"车库|garage", re.I)),
    ("Outdoor", re.compile(r"阳台|露台|outdoor|balcony", re.I)),
)

_ICON_FROM_OBJECT = {
    "wardrobe": "Closet",
    "cabinet": "Closet",
    "kitchen_cabinet": "Closet",
    "toilet": "Toilet",
    "urinal": "Toilet",
    "washbasin": "Sink",
    "sink": "Sink",
    "kitchen_sink": "Sink",
    "bathtub": "Bathtub",
    "shower": "Bathtub",
    "refrigerator": "Electrical Applience",
    "cooker": "Electrical Applience",
    "oven": "Electrical Applience",
    "microwave": "Electrical Applience",
    "dishwasher": "Electrical Applience",
    "washing_machine": "Electrical Applience",
    "indoor_unit": "Electrical Applience",
    "door": "Door",
    "window": "Window",
}


def classify_cad_text(text: str) -> str | None:
    raw = str(text or "").strip()
    if not raw:
        return None
    if re.search(r"车位|停车|parking", raw, re.I):
        return "parking"
    if re.search(r"墙|wall", raw, re.I) and not re.search(r"家具|门|窗", raw):
        return "wall"
    for label, pattern in _THING_PATTERNS:
        if pattern.search(raw):
            return label
    return None


def cubicasa_room_class(name: str) -> str:
    raw = str(name or "").strip()
    if not raw:
        return "Undefined"
    for label, pattern in _ROOM_PATTERNS:
        if pattern.search(raw):
            return label
    return "Undefined"


def cubicasa_icon_class(object_type: str) -> str:
    return _ICON_FROM_OBJECT.get(str(object_type or ""), "No Icon")
