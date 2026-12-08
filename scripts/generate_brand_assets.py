"""Generate custom_components/hacls/brand PNG assets for Home Assistant / HACS."""

from __future__ import annotations

from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "custom_components" / "hacls" / "brand"

BG_TOP = (11, 16, 38)
BG_BOT = (28, 31, 74)
LIGHTS = [
    (255, 90, 110),
    (255, 209, 102),
    (91, 227, 161),
    (110, 168, 255),
]
TITLE = [(142, 162, 255), (197, 139, 255), (255, 143, 177)]


def lerp(a: tuple[int, int, int], b: tuple[int, int, int], t: float) -> tuple[int, int, int]:
    return tuple(int(a[i] + (b[i] - a[i]) * t) for i in range(3))  # type: ignore[return-value]


def fill_vertical_gradient(img: Image.Image, top: tuple[int, int, int], bot: tuple[int, int, int]) -> None:
    w, h = img.size
    px = img.load()
    assert px is not None
    for y in range(h):
        c = lerp(top, bot, y / max(h - 1, 1))
        for x in range(w):
            px[x, y] = (*c, 255)


def draw_house_icon(size: int) -> Image.Image:
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    fill_vertical_gradient(img, BG_TOP, BG_BOT)
    d = ImageDraw.Draw(img)

    m = size * 0.14
    roof_y = size * 0.30
    eave_y = size * 0.48
    base_y = size * 0.82
    left = m
    right = size - m
    mid = size / 2

    body = [
        (left + size * 0.08, eave_y),
        (right - size * 0.08, eave_y),
        (right - size * 0.08, base_y),
        (left + size * 0.08, base_y),
    ]
    d.polygon(body, fill=(24, 28, 62, 255))
    d.polygon([(left, eave_y), (mid, roof_y), (right, eave_y)], fill=(18, 22, 52, 255))

    dw = size * 0.12
    dh = size * 0.18
    dx = mid - dw / 2
    dy = base_y - dh
    d.rounded_rectangle([dx, dy, dx + dw, base_y], radius=size * 0.02, fill=(255, 209, 140, 230))

    ww = size * 0.10
    wh = size * 0.10
    for cx in (mid - size * 0.22, mid + size * 0.22):
        x0 = cx - ww / 2
        y0 = eave_y + size * 0.10
        d.rounded_rectangle([x0, y0, x0 + ww, y0 + wh], radius=size * 0.015, fill=(110, 168, 255, 220))
        d.line([(cx, y0), (cx, y0 + wh)], fill=(24, 28, 62, 180), width=max(1, size // 128))
        d.line([(x0, y0 + wh / 2), (x0 + ww, y0 + wh / 2)], fill=(24, 28, 62, 180), width=max(1, size // 128))

    pts: list[tuple[float, float]] = []
    for i in range(9):
        t = i / 8
        if t <= 0.5:
            u = t / 0.5
            x = left + (mid - left) * u
            y = eave_y + (roof_y - eave_y) * u
        else:
            u = (t - 0.5) / 0.5
            x = mid + (right - mid) * u
            y = roof_y + (eave_y - roof_y) * u
        pts.append((x, y + size * 0.01))

    d.line(pts, fill=(44, 49, 112, 255), width=max(2, size // 64))
    r = max(3, size // 28)
    for i, (x, y) in enumerate(pts):
        color = LIGHTS[i % len(LIGHTS)]
        for g in range(3, 0, -1):
            d.ellipse(
                [x - r - g * 2, y - r - g * 2, x + r + g * 2, y + r + g * 2],
                fill=(*color, 30 * g),
            )
        d.ellipse([x - r, y - r, x + r, y + r], fill=(*color, 255))

    return img


def load_fonts(height: int) -> tuple[ImageFont.ImageFont | ImageFont.FreeTypeFont, ImageFont.ImageFont | ImageFont.FreeTypeFont]:
    for name in ("segoeuib.ttf", "segoeui.ttf", "arialbd.ttf", "arial.ttf"):
        try:
            return (
                ImageFont.truetype(name, int(height * 0.42)),
                ImageFont.truetype(name, int(height * 0.12)),
            )
        except OSError:
            continue
    default = ImageFont.load_default()
    return default, default


def draw_logo(width: int, height: int) -> Image.Image:
    img = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    fill_vertical_gradient(img, BG_TOP, BG_BOT)
    d = ImageDraw.Draw(img)

    pts: list[tuple[float, float]] = []
    for i in range(14):
        t = i / 13
        x = width * (0.04 + 0.92 * t)
        y = height * (0.22 + 0.08 * (1 if i % 2 else -1))
        pts.append((x, y))
    d.line(pts, fill=(44, 49, 112, 255), width=max(2, height // 40))
    r = max(4, height // 18)
    for i, (x, y) in enumerate(pts):
        color = LIGHTS[i % len(LIGHTS)]
        for g in range(3, 0, -1):
            d.ellipse(
                [x - r - g * 2, y - r - g * 2, x + r + g * 2, y + r + g * 2],
                fill=(*color, 28 * g),
            )
        d.ellipse([x - r, y - r, x + r, y + r], fill=(*color, 255))

    font, sub = load_fonts(height)
    text = "HACLS"
    bbox = d.textbbox((0, 0), text, font=font)
    tw, th = bbox[2] - bbox[0], bbox[3] - bbox[1]
    x0 = (width - tw) / 2
    y0 = height * 0.38

    grad = Image.new("RGBA", (max(tw, 1), max(th, 1)), (0, 0, 0, 0))
    gp = grad.load()
    assert gp is not None
    for x in range(grad.width):
        t = x / max(grad.width - 1, 1)
        if t < 0.5:
            c = lerp(TITLE[0], TITLE[1], t / 0.5)
        else:
            c = lerp(TITLE[1], TITLE[2], (t - 0.5) / 0.5)
        for y in range(grad.height):
            gp[x, y] = (*c, 255)
    mask = Image.new("L", grad.size, 0)
    ImageDraw.Draw(mask).text((-bbox[0], -bbox[1]), text, font=font, fill=255)
    img.paste(grad, (int(x0), int(y0)), mask)

    subtitle = "light shows for Home Assistant"
    sb = d.textbbox((0, 0), subtitle, font=sub)
    sw = sb[2] - sb[0]
    d.text(((width - sw) / 2, height * 0.78), subtitle, font=sub, fill=(185, 192, 240, 255))
    return img


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    draw_house_icon(256).save(OUT / "icon.png", optimize=True)
    draw_house_icon(512).save(OUT / "icon@2x.png", optimize=True)
    draw_logo(1280, 256).save(OUT / "logo.png", optimize=True)
    draw_logo(2560, 512).save(OUT / "logo@2x.png", optimize=True)
    for path in sorted(OUT.iterdir()):
        im = Image.open(path)
        print(f"{path.name}: {im.size} {im.mode} {path.stat().st_size} bytes")


if __name__ == "__main__":
    main()
