#!/usr/bin/env python3
"""Draws the PriceWatch icons as PNG files: a teal magnifying glass whose lens
is a coin with a white down arrow (a price going down).

Uses only Python's standard library. Run from the repo root:
    python3 tools/make-icons.py
It writes icons/icon16.png, icon48.png and icon128.png.
"""
import struct
import zlib
from pathlib import Path

TEAL = (13, 122, 126)
WHITE = (255, 255, 255)
SS = 6  # each pixel is sampled 6 x 6 times for smooth edges

# Everything is drawn on a 64 x 64 grid, then scaled to the icon size.
LENS = (27.0, 27.0, 23.0)                  # centre x, centre y, radius
HANDLE = ((43.0, 43.0), (56.0, 56.0), 11.0)  # from, to, thickness
ARROW = [((27.0, 15.0), (27.0, 34.0)), ((17.5, 26.0), (27.0, 36.5)), ((27.0, 36.5), (36.5, 26.0))]
RIM = (17.5, 1.6)                          # the coin's inner ring: radius, thickness


def near_line(x, y, a, b, thickness):
    """True if the point is within a round-ended line from a to b."""
    (ax, ay), (bx, by) = a, b
    dx, dy = bx - ax, by - ay
    t = max(0.0, min(1.0, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy)))
    return (x - ax - t * dx) ** 2 + (y - ay - t * dy) ** 2 <= (thickness / 2) ** 2


def sample(x, y, small):
    """Colour and opacity at one point of the 64 x 64 grid."""
    cx, cy, r = LENS
    d2 = (x - cx) ** 2 + (y - cy) ** 2
    in_lens = d2 <= r * r
    if not in_lens and not near_line(x, y, *HANDLE):
        return None
    if in_lens:
        # Small icons get a thicker arrow and no ring, so they stay readable.
        if any(near_line(x, y, a, b, 7.5 if small else 5.5) for a, b in ARROW):
            return WHITE
        rim_r, rim_w = RIM
        if not small and abs(d2 ** 0.5 - rim_r) <= rim_w / 2:
            return tuple((t + w) // 2 for t, w in zip(TEAL, WHITE))  # a soft ring
    return TEAL


def draw(size):
    small = size <= 16
    rows = []
    for py in range(size):
        row = bytearray([0])  # PNG filter byte
        for px in range(size):
            total = [0, 0, 0]
            hits = 0
            for sy in range(SS):
                for sx in range(SS):
                    colour = sample((px + (sx + 0.5) / SS) * 64 / size, (py + (sy + 0.5) / SS) * 64 / size, small)
                    if colour:
                        hits += 1
                        for i in range(3):
                            total[i] += colour[i]
            if hits:
                row += bytes(round(c / hits) for c in total) + bytes([round(255 * hits / (SS * SS))])
            else:
                row += bytes(4)
        rows.append(bytes(row))
    return b"".join(rows)


def png(size):
    def chunk(kind, data):
        body = kind + data
        return struct.pack(">I", len(data)) + body + struct.pack(">I", zlib.crc32(body))

    header = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)  # 8-bit RGBA
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", zlib.compress(draw(size), 9)) + chunk(b"IEND", b"")


if __name__ == "__main__":
    out = Path(__file__).resolve().parent.parent / "icons"
    out.mkdir(exist_ok=True)
    for size in (16, 48, 128):
        (out / f"icon{size}.png").write_bytes(png(size))
        print(f"wrote icons/icon{size}.png")
