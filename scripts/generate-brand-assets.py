#!/usr/bin/env python3
"""Regenerate Nyx PNG/ICO brand assets from docs/pictures/nyx.svg."""
from __future__ import annotations

import shutil
import subprocess
from pathlib import Path
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
SVG_PATH = ROOT / "docs" / "pictures" / "nyx.svg"


def render_svg_to_png(svg_path: Path, out_path: Path, size: int) -> None:
    out_path.parent.mkdir(parents=True, exist_ok=True)
    rsvg = shutil.which("rsvg-convert")
    if rsvg:
        subprocess.run([rsvg, "-w", str(size), "-h", str(size), str(svg_path), "-o", str(out_path)], check=True)
        return
    try:
        import cairosvg  # type: ignore
        cairosvg.svg2png(url=str(svg_path), write_to=str(out_path), output_width=size, output_height=size)
        return
    except ImportError:
        pass
    # Fallback: crisp supersampled Pillow render of the Nyx orb icon
    scale = 4
    ss = size * scale
    img = Image.new("RGBA", (ss, ss), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    s = ss / 100.0
    d.rounded_rectangle([3 * s, 3 * s, 97 * s, 97 * s], radius=24 * s, fill=(22, 24, 32, 255), outline=(46, 49, 61, 255), width=max(1, int(1.5 * s)))
    # Soft orb body
    d.ellipse([18 * s, 21 * s, 82 * s, 83 * s], fill=(228, 222, 210, 255), outline=(43, 38, 36, 255), width=max(2, int(3.2 * s)))
    # Expressive comic white eyes
    d.ellipse([36 * s, 42 * s, 48 * s, 58 * s], fill=(248, 246, 240, 255), outline=(43, 38, 36, 255), width=max(2, int(2.6 * s)))
    d.ellipse([54 * s, 41 * s, 66 * s, 57 * s], fill=(248, 246, 240, 255), outline=(43, 38, 36, 255), width=max(2, int(2.6 * s)))
    # Crimson cross-pin accent
    d.line([(24 * s, 29 * s), (34 * s, 39 * s)], fill=(196, 91, 97, 255), width=max(2, int(3.2 * s)))
    d.line([(34 * s, 29 * s), (24 * s, 39 * s)], fill=(196, 91, 97, 255), width=max(2, int(3.2 * s)))
    img.resize((size, size), Image.Resampling.LANCZOS).save(out_path, format="PNG")


def render_maskable(src_png: Path, out_path: Path, size: int = 512) -> None:
    canvas = Image.new("RGBA", (size, size), (18, 19, 25, 255))
    inner_size = int(size * 0.74)
    icon = Image.open(src_png).convert("RGBA").resize((inner_size, inner_size), Image.Resampling.LANCZOS)
    offset = (size - inner_size) // 2
    canvas.paste(icon, (offset, offset), icon)
    canvas.save(out_path, format="PNG")


def render_one_color(out_path: Path, size: int, color: tuple[int, int, int]) -> None:
    """Her outline with the eyes as holes, for places that use only the shape: the Mac's menu bar, and alerts on Android."""
    scale = 4
    ss = size * scale
    shape = Image.new("L", (ss, ss), 0)
    d = ImageDraw.Draw(shape)
    s = ss / 100.0
    d.ellipse([14 * s, 18 * s, 86 * s, 86 * s], fill=255)
    d.ellipse([34 * s, 42 * s, 47 * s, 59 * s], fill=0)
    d.ellipse([55 * s, 41 * s, 68 * s, 58 * s], fill=0)
    img = Image.new("RGBA", (size, size), (*color, 0))
    img.putalpha(shape.resize((size, size), Image.Resampling.LANCZOS))
    img.save(out_path, format="PNG")


def main() -> None:
    shutil.copyfile(SVG_PATH, ROOT / "packages/web/app/icons/icon.svg")
    render_svg_to_png(SVG_PATH, ROOT / "packages/web/app/icons/icon-512.png", 512)
    render_svg_to_png(SVG_PATH, ROOT / "packages/web/app/icons/icon-192.png", 192)
    render_one_color(ROOT / "packages/web/app/icons/badge-96.png", 96, (255, 255, 255))
    render_maskable(ROOT / "packages/web/app/icons/icon-512.png", ROOT / "packages/web/app/icons/maskable-512.png", 512)

    render_svg_to_png(SVG_PATH, ROOT / "apps/desktop/assets/icon.png", 512)
    render_svg_to_png(SVG_PATH, ROOT / "apps/desktop/assets/icon-mac.png", 512)
    render_svg_to_png(SVG_PATH, ROOT / "apps/desktop/assets/tray.png", 32)
    render_one_color(ROOT / "apps/desktop/assets/trayTemplate.png", 22, (0, 0, 0))
    render_one_color(ROOT / "apps/desktop/assets/trayTemplate@2x.png", 44, (0, 0, 0))

    base = Image.open(ROOT / "apps/desktop/assets/icon.png").convert("RGBA")
    base.save(ROOT / "apps/desktop/assets/icon.ico", format="ICO", sizes=[(16, 16), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
    print("Regenerated all Nyx PNG/ICO/SVG brand assets.")


if __name__ == "__main__":
    main()
