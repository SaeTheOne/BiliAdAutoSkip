from PIL import Image, ImageDraw
import math, os

S = 2048
img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
d = ImageDraw.Draw(img)

PINK = (251, 114, 153, 255)
PINK_DARK = (196, 72, 108, 255)
CREAM = (255, 216, 228, 255)
LINE = (92, 92, 100, 255)
BOX = (43, 43, 48, 255)
BOX_EDGE = (251, 114, 153, 255)

cx, cy = S // 2, int(S * 0.50)
r = int(S * 0.37)
n = 6

# 伞盖：交替色块（不描边，避免出现横贯的弦）
for i in range(n):
    a0 = 180 + i * (180 / n)
    a1 = 180 + (i + 1) * (180 / n)
    d.pieslice([cx - r, cy - r, cx + r, cy + r], a0, a1, fill=PINK if i % 2 == 0 else CREAM)

# 分瓣线
for i in range(n + 1):
    a = math.radians(180 + i * (180 / n))
    d.line([(cx, cy), (cx + r * math.cos(a), cy + r * math.sin(a))], fill=PINK_DARK, width=int(S * 0.009))

# 外缘
d.arc([cx - r, cy - r, cx + r, cy + r], 180, 360, fill=PINK_DARK, width=int(S * 0.018))

# 伞绳
box_w, box_h = int(S * 0.19), int(S * 0.135)
box_top = int(cy + S * 0.245)
lw = int(S * 0.011)
for i in range(n + 1):
    a = math.radians(180 + i * (180 / n))
    x = cx + r * math.cos(a)
    y = cy + r * math.sin(a)
    d.line([(x, y), (cx + (x - cx) * 0.18, box_top)], fill=LINE, width=lw)

# 吊篮
d.rounded_rectangle([cx - box_w // 2, box_top, cx + box_w // 2, box_top + box_h],
                    radius=int(S * 0.018), fill=BOX, outline=BOX_EDGE, width=int(S * 0.012))
for fx in (0.28, 0.72):
    x = cx - box_w // 2 + box_w * fx
    d.line([(x, box_top + box_h * 0.30), (x, box_top + box_h * 0.70)], fill=(255, 255, 255, 215), width=int(S * 0.007))

out = "F:/Desktop/xposed/b站跳广告插件/icons"
os.makedirs(out, exist_ok=True)
img.resize((512, 512), Image.LANCZOS).save(os.path.join(out, "icon512.png"))
for s in (128, 48, 32, 16):
    img.resize((s, s), Image.LANCZOS).save(os.path.join(out, f"icon{s}.png"))
print("ok")
