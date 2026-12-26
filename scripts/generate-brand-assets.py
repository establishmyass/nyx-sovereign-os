#!/usr/bin/env python3
"""Regenerate Nyx geometric-mechanical PNG/ICO brand assets from docs/pictures/nyx.svg."""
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
    # Fallback: crisp Pillow geometric-mechanical emblem
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    s = size / 100.0
    d.ellipse([3 * s, 3 * s, 97 * s, 97 * s], fill=(11, 14, 20, 255), outline=(71, 85, 105, 255), width=max(1, int(1.4 * s)))
    d.ellipse([6 * s, 6 * s, 94 * s, 94 * s], outline=(71, 85, 105, 165), width=max(1, int(0.8 * s)))
    d.ellipse([17 * s, 17 * s, 83 * s, 83 * s], outline=(71, 85, 105, 140), width=max(1, int(0.8 * s)))
    hex_pts = [(50 * s, 20 * s), (75 * s, 35 * s), (75 * s, 65 * s), (50 * s, 80 * s), (25 * s, 65 * s), (25 * s, 35 * s)]
    d.polygon(hex_pts, fill=(22, 32, 50, 200), outline=(203, 213, 225, 255))
    inner_pts = [(50 * s, 30 * s), (67 * s, 40 * s), (50 * s, 70 * s), (33 * s, 40 * s)]
    d.polygon(inner_pts, fill=(34, 211, 238, 48), outline=(34, 211, 238, 255))
    d.line([(19 * s, 50 * s), (31 * s, 50 * s)], fill=(203, 213, 225, 255), width=max(1, int(1.2 * s)))
    d.line([(69 * s, 50 * s), (81 * s, 50 * s)], fill=(203, 213, 225, 255), width=max(1, int(1.2 * s)))
    d.ellipse([40.5 * s, 40.5 * s, 59.5 * s, 59.5 * s], outline=(34, 211, 238, 190), width=max(1, int(1.0 * s)))
    d.ellipse([45.8 * s, 45.8 * s, 54.2 * s, 54.2 * s], fill=(34, 211, 238, 255))
    img.save(out_path, format="PNG")


def render_maskable(src_png: Path, out_path: Path, size: int = 512) -> None:
    canvas = Image.new("RGBA", (size, size), (11, 14, 20, 255))
    inner_size = int(size * 0.72)
    icon = Image.open(src_png).convert("RGBA").resize((inner_size, inner_size), Image.Resampling.LANCZOS)
    offset = (size - inner_size) // 2
    canvas.paste(icon, (offset, offset), icon)
    canvas.save(out_path, format="PNG")


def render_tray_mono(out_path: Path, size: int, color: tuple[int, int, int, int]) -> None:
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    s = size / 100.0
    hex_pts = [(50 * s, 16 * s), (80 * s, 33 * s), (80 * s, 67 * s), (50 * s, 84 * s), (20 * s, 67 * s), (20 * s, 33 * s)]
    d.polygon(hex_pts, outline=color)
    d.ellipse([41 * s, 41 * s, 59 * s, 59 * s], fill=color)
    img.save(out_path, format="PNG")


def main() -> None:
    render_svg_to_png(SVG_PATH, ROOT / "packages/web/app/icons/icon-512.png", 512)
    render_svg_to_png(SVG_PATH, ROOT / "packages/web/app/icons/icon-192.png", 192)
    render_svg_to_png(SVG_PATH, ROOT / "packages/web/app/icons/badge-96.png", 96)
    render_maskable(ROOT / "packages/web/app/icons/icon-512.png", ROOT / "packages/web/app/icons/maskable-512.png", 512)

    render_svg_to_png(SVG_PATH, ROOT / "apps/desktop/assets/icon.png", 512)
    render_svg_to_png(SVG_PATH, ROOT / "apps/desktop/assets/icon-mac.png", 512)
    render_svg_to_png(SVG_PATH, ROOT / "apps/desktop/assets/tray.png", 32)
    render_tray_mono(ROOT / "apps/desktop/assets/trayTemplate.png", 22, (0, 0, 0, 255))
    render_tray_mono(ROOT / "apps/desktop/assets/trayTemplate@2x.png", 44, (0, 0, 0, 255))

    base = Image.open(ROOT / "apps/desktop/assets/icon.png").convert("RGBA")
    base.save(ROOT / "apps/desktop/assets/icon.ico", format="ICO", sizes=[(16, 16), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
    print("Regenerated all Nyx PNG/ICO brand assets.")


if __name__ == "__main__":
    main()
