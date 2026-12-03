#!/usr/bin/env python3
"""Turn the QuickLook PNG rendering of build/icon.svg into a masked app icon.

Usage (macOS):
    qlmanage -t -s 1024 -o /tmp build/icon.svg
    server/.venv/bin/python scripts/make-icon.py /tmp/icon.svg.png
"""

from __future__ import annotations

import sys
from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
SIZE = 1024
RADIUS = 220
SUPERSAMPLE = 4


def main() -> None:
    source = Path(sys.argv[1]) if len(sys.argv) > 1 else Path("/tmp/icon.svg.png")
    image = Image.open(source).convert("RGBA")
    image = image.resize((SIZE, SIZE), Image.LANCZOS)

    mask = Image.new("L", (SIZE * SUPERSAMPLE, SIZE * SUPERSAMPLE), 0)
    draw = ImageDraw.Draw(mask)
    draw.rounded_rectangle(
        (0, 0, SIZE * SUPERSAMPLE - 1, SIZE * SUPERSAMPLE - 1),
        radius=RADIUS * SUPERSAMPLE,
        fill=255,
    )
    mask = mask.resize((SIZE, SIZE), Image.LANCZOS)
    image.putalpha(mask)

    target = ROOT / "build" / "icon.png"
    image.save(target, optimize=True)
    print(f"wrote {target}")


if __name__ == "__main__":
    main()
