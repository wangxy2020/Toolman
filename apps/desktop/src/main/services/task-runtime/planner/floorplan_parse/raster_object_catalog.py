"""Interior object types and SketchUp component mapping. Unknown stays unknown."""

from __future__ import annotations

LABELS = (
    ("bedside_table", "furniture", ("床头柜", "bedside")),
    ("wardrobe", "furniture", ("衣柜", "wardrobe")),
    ("sofa", "furniture", ("沙发", "sofa")),
    ("armchair", "furniture", ("单人椅", "armchair")),
    ("coffee_table", "furniture", ("茶几",)),
    ("dining_table", "furniture", ("餐桌", "dining table")),
    ("dining_chair", "furniture", ("餐椅",)),
    ("desk", "furniture", ("书桌", "办公桌", "desk")),
    ("office_chair", "furniture", ("办公椅",)),
    ("bookshelf", "furniture", ("书架",)),
    ("TV_stand", "furniture", ("电视柜",)),
    ("cabinet", "furniture", ("柜体", "柜子")),
    ("shelf", "furniture", ("搁架", "层板")),
    ("bed", "furniture", ("床", "bed")),
    ("toilet", "sanitary", ("坐便", "马桶", "toilet")),
    ("urinal", "sanitary", ("小便器", "urinal")),
    ("washbasin", "sanitary", ("洗脸", "台盆", "洗手盆", "washbasin")),
    ("bathtub", "sanitary", ("浴缸", "bathtub")),
    ("shower_screen", "sanitary", ("淋浴隔断",)),
    ("shower", "sanitary", ("淋浴", "shower")),
    ("floor_drain", "sanitary", ("地漏",)),
    ("kitchen_sink", "kitchen", ("厨房水槽", "洗菜", "kitchen sink")),
    ("sink", "sanitary", ("水槽", "sink")),
    ("refrigerator", "kitchen", ("冰箱", "refrigerator")),
    ("cooker", "kitchen", ("炉灶", "灶具", "cooker")),
    ("oven", "kitchen", ("烤箱", "oven")),
    ("microwave", "kitchen", ("微波炉",)),
    ("dishwasher", "kitchen", ("洗碗机",)),
    ("kitchen_cabinet", "kitchen", ("橱柜",)),
    ("kitchen_island", "kitchen", ("中岛",)),
    ("range_hood", "kitchen", ("油烟机", "烟机")),
    ("light_fixture", "electrical", ("灯具", "吸顶灯", "灯")),
    ("switch", "electrical", ("开关", "switch")),
    ("socket", "electrical", ("插座", "socket")),
    ("distribution_board", "electrical", ("配电箱",)),
    ("electrical_panel", "electrical", ("控制箱", "电箱")),
    ("emergency_light", "electrical", ("应急灯",)),
    ("detector", "electrical", ("探测器", "烟感")),
    ("indoor_unit", "hvac", ("室内机", "空调")),
    ("outdoor_unit", "hvac", ("室外机",)),
    ("diffuser", "hvac", ("送风口",)),
    ("grille", "hvac", ("风口", "回风")),
    ("exhaust_fan", "hvac", ("排气扇", "换气扇")),
    ("thermostat", "hvac", ("温控",)),
    ("water_meter", "plumbing", ("水表",)),
    ("pump", "plumbing", ("水泵",)),
    ("valve", "plumbing", ("阀门",)),
    ("water_heater", "plumbing", ("热水器",)),
    ("water_tank", "plumbing", ("水箱",)),
)

COMPONENTS = {
    "bed": "Furniture/Bed",
    "sofa": "Furniture/Sofa",
    "wardrobe": "Furniture/Wardrobe",
    "dining_table": "Furniture/DiningTable",
    "desk": "Furniture/Desk",
    "toilet": "Sanitary/Toilet",
    "washbasin": "Sanitary/Washbasin",
    "bathtub": "Sanitary/Bathtub",
    "shower": "Sanitary/Shower",
    "refrigerator": "Kitchen/Refrigerator",
    "cooker": "Kitchen/Cooker",
    "kitchen_sink": "Kitchen/Sink",
    "light_fixture": "Electrical/Light",
    "switch": "Electrical/Switch",
    "socket": "Electrical/Socket",
    "indoor_unit": "HVAC/IndoorUnit",
    "floor_drain": "Plumbing/FloorDrain",
}


def classify_label(text: str) -> tuple[str, str] | None:
    raw = str(text or "").strip()
    if not raw:
        return None
    lowered = raw.lower()
    for object_type, category, words in LABELS:
        if any(word.lower() in lowered for word in words):
            return object_type, category
    return None


def component_for(object_type: str) -> dict:
    mapped = COMPONENTS.get(object_type)
    return {
        "component_category": mapped,
        "mapping_status": "mapped" if mapped else "component_needed",
    }
