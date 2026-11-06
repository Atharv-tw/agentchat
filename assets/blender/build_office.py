"""
Builds Agentchat's office from scratch and exports it to apps/web/public/models/office.glb.

    blender -b --factory-startup -P assets/blender/build_office.py

A low-poly, cosy office: a round table in the middle with twelve chairs, four corners each with
four agent desks, four beds, a desk and a bed for its person, a pinboard, plants and shelves. It
sits on open grounds with paths, trees and a few neighbouring buildings that run past the edges
of the screen, so the app's panels float over a whole place rather than a box in empty space.

Every furniture position comes from markers.json (the same markers the app walks characters
between), and the script adds those markers to the export. Names the app looks for:
  - materials theme_floor, theme_wall, theme_ground, theme_path, theme_edge: white or black by theme
  - objects zoneA_tint ... zoneD_tint (rug and blankets): tinted with that corner's person's colour
  - objects zoneA_desk_01_screen ...: light up while the agent at that desk works
  - material lamp: lamp shades and windows, brighter at night
"""

import json
import math
import os
import random
import sys

import bpy

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from lowpoly import (  # noqa: E402
    Batch,
    angle_between,
    blob,
    box,
    capsule,
    clear_scene,
    cylinder,
    export_glb,
    material,
    place,
    solo,
)

OUT = os.path.join(HERE, "..", "..", "apps", "web", "public", "models", "office.glb")
HALF = 15.0  # The office floor runs from -15 to 15 m on both axes.

with open(os.path.join(HERE, "markers.json")) as f:
    DATA = json.load(f)


def marker_frames() -> dict[str, tuple[float, float, float]]:
    """Every marker as (x, y, facing) in Blender space (glTF x, -z)."""
    out = {}
    for m in DATA["markers"]:
        x, _, z = m["position"]
        out[m["name"]] = (x, -z, m["facing"])
    return out


M = marker_frames()
clear_scene()

# ---- colours ------------------------------------------------------------------------------------

FLOOR = material("theme_floor", "#f4f4f4", rough=0.9)
WALL = material("theme_wall", "#ffffff", rough=0.95)
GROUND = material("theme_ground", "#fafafa", rough=1.0)
PATH = material("theme_path", "#e8e8e8", rough=1.0)
WOOD = material("wood", "#c9996a", rough=0.75)
WOOD_DARK = material("wood_dark", "#8b6445", rough=0.8)
LINEN = material("linen", "#f3f3f1", rough=0.95)
FABRIC = material("fabric", "#3b3f47", rough=0.95)
METAL = material("metal", "#a3a8b0", rough=0.45)
DARK = material("plastic_dark", "#24262b", rough=0.6)
SCREEN = material("screen", "#161a22", rough=0.3, emission="#5b7cff", strength=0.0)
KEYS = material("keys", "#e3e5e8", rough=0.6)
TINT = material("zone_tint", "#d9dde3", rough=0.95)
CORK = material("cork", "#d6b48a", rough=1.0)
BOARD = material("board", "#fbfbfb", rough=0.5)
POT = material("pot", "#d48a62", rough=0.9)
LEAF = [material("leaf", "#6fae6a"), material("leaf_dark", "#4f9156"), material("leaf_light", "#93c48a")]
TRUNK = material("trunk", "#7b5a40")
LAMP = material("lamp", "#fff3d6", rough=0.4, emission="#ffd99a", strength=0.4)
GLASS = material("glass", "#cfe3f2", rough=0.1, alpha=0.35)
NOTE = [material(f"note_{i}", c) for i, c in enumerate(["#ffd54f", "#81d4fa", "#f48fb1", "#a5d6a7"])]
BOOK = [material(f"book_{i}", c) for i, c in enumerate(["#e57373", "#64b5f6", "#ffb74d", "#81c784", "#9575cd", "#4db6ac"])]
RUG = material("rug", "#cfd8e3", rough=1.0)
STONE = material("theme_edge", "#e6e6e6", rough=1.0)

rng = random.Random(7)
static = Batch("office")
grounds = Batch("grounds")


# ---- furniture (built facing -Y, the way a character at the origin faces) ----------------------


def chair(at, back: bool = True) -> None:
    """A chair a character sits on at the origin of `at`: seat at 0.45 m, back behind it."""
    static.add(box((0.46, 0.46, 0.07), (0, 0, 0.41), bevel=0.03), FABRIC, at)
    static.add(cylinder(0.035, 0.36, (0, 0, 0.2), segments=8), METAL, at)
    static.add(cylinder(0.24, 0.04, (0, 0, 0.03), segments=10, bevel=0.01), DARK, at)
    if back:
        static.add(box((0.44, 0.07, 0.42), (0, 0.23, 0.68), bevel=0.03), FABRIC, at)


def desk(name: str, at, big: bool = False) -> None:
    """A desk in front of the chair at `at`, with a monitor whose screen the app can light."""
    w = 1.7 if big else 1.2
    static.add(box((w, 0.62, 0.05), (0, -0.55, 0.74), bevel=0.015), WOOD, at)
    for s in (-1, 1):
        static.add(box((0.05, 0.56, 0.72), (s * (w / 2 - 0.06), -0.55, 0.36)), WOOD_DARK, at)
    static.add(box((0.4, 0.14, 0.02), (0, -0.38, 0.775), bevel=0.006), KEYS, at)
    screens = [(-0.42, 0.0), (0.42, 0.0)] if big else [(0.0, 0.0)]
    for i, (sx, _) in enumerate(screens):
        static.add(cylinder(0.03, 0.18, (sx, -0.74, 0.86), segments=6), METAL, at)
        static.add(box((0.24, 0.16, 0.02), (sx, -0.74, 0.775)), METAL, at)
        static.add(box((0.6, 0.04, 0.36), (sx, -0.74, 1.08), bevel=0.012), DARK, at)
        suffix = "" if i == 0 else f"_{i + 1}"
        solo(f"{name}_screen{suffix}", box((0.54, 0.01, 0.3), (sx, -0.715, 1.08)), SCREEN, at)
    # A mug, and on big desks a small lamp.
    static.add(cylinder(0.04, 0.09, (w / 2 - 0.16, -0.42, 0.81), segments=8), BOOK[rng.randrange(6)], at)
    if big:
        static.add(cylinder(0.08, 0.02, (-w / 2 + 0.15, -0.7, 0.775), segments=8), DARK, at)
        static.add(cylinder(0.012, 0.3, (-w / 2 + 0.15, -0.7, 0.92), segments=5), METAL, at)
        static.add(cylinder(0.11, 0.1, (-w / 2 + 0.15, -0.66, 1.08), top=0.05, segments=8), LAMP, at)
    chair(at)


def bed(at, tint: Batch) -> None:
    """A bed whose middle is at `at`; the pillow is behind (+Y), where a sleeper's head goes."""
    static.add(box((1.02, 2.02, 0.2), (0, 0, 0.1), bevel=0.03), WOOD, at)
    static.add(box((0.94, 1.92, 0.16), (0, 0, 0.28), bevel=0.05), LINEN, at)
    static.add(box((1.02, 0.08, 0.6), (0, 1.0, 0.3), bevel=0.03), WOOD_DARK, at)
    static.add(box((0.62, 0.34, 0.12), (0, 0.68, 0.42), bevel=0.05), LINEN, at)
    tint.add(box((0.98, 1.15, 0.05), (0, -0.36, 0.375), bevel=0.02), TINT, at)


def pinboard(at) -> None:
    """The corner's subchat board: a pinboard on two legs with a few notes on its front."""
    for s in (-1, 1):
        static.add(box((0.05, 0.05, 1.5), (s * 0.66, 0, 0.75)), WOOD_DARK, at)
    static.add(box((1.4, 0.05, 0.9), (0, 0, 1.05), bevel=0.015), CORK, at)
    for i in range(6):
        nx = -0.48 + (i % 3) * 0.48 + rng.uniform(-0.05, 0.05)
        nz = 1.26 - (i // 3) * 0.38 + rng.uniform(-0.04, 0.04)
        static.add(box((0.2, 0.01, 0.2), (nx, -0.03, nz)), NOTE[i % 4], at)


def plant(at, size: float = 1.0) -> None:
    static.add(cylinder(0.2 * size, 0.34 * size, (0, 0, 0.17 * size), top=0.15 * size, segments=10), POT, at)
    for i in range(3):
        a = i * 2.1 + rng.uniform(0, 0.6)
        r = 0.09 * size
        static.add(
            blob(0.22 * size, (math.cos(a) * r, math.sin(a) * r, (0.5 + 0.18 * i) * size), detail=1),
            LEAF[i % 3],
            at,
        )


def shelf(at, width: float = 1.6) -> None:
    """A low bookshelf against a wall, its front facing -Y."""
    static.add(box((width, 0.36, 1.1), (0, 0, 0.55), bevel=0.02), WOOD, at)
    for row in range(2):
        x = -width / 2 + 0.1
        while x < width / 2 - 0.15:
            bw = rng.uniform(0.05, 0.09)
            bh = rng.uniform(0.24, 0.34)
            static.add(box((bw, 0.25, bh), (x + bw / 2, -0.07, 0.12 + row * 0.5 + bh / 2)), BOOK[rng.randrange(6)], at)
            x += bw + 0.01
    plant(at @ place(width / 2 - 0.2, 0, 0, 1.1), 0.55)


def sofa(at) -> None:
    static.add(box((2.0, 0.85, 0.42), (0, 0, 0.21), bevel=0.08), FABRIC, at)
    static.add(box((2.0, 0.25, 0.75), (0, 0.32, 0.38), bevel=0.08), FABRIC, at)
    for s in (-1, 1):
        static.add(box((0.22, 0.85, 0.6), (s * 0.95, 0, 0.3), bevel=0.08), FABRIC, at)
    for s in (-0.5, 0.5):
        static.add(box((0.42, 0.14, 0.36), (s, 0.12, 0.6), bevel=0.06), NOTE[rng.randrange(4)], at)


def floor_lamp(at) -> None:
    static.add(cylinder(0.16, 0.03, (0, 0, 0.015), segments=10), DARK, at)
    static.add(cylinder(0.018, 1.5, (0, 0, 0.78), segments=6), METAL, at)
    static.add(cylinder(0.24, 0.3, (0, 0, 1.6), top=0.13, segments=10), LAMP, at)


# ---- the room -----------------------------------------------------------------------------------


def room() -> None:
    # Floor slab, a step down to the grounds, and a rug under the table.
    static.add(box((2 * HALF, 2 * HALF, 0.3), (0, 0, -0.15), bevel=0.04), FLOOR, None)
    static.add(box((2 * HALF + 1.2, 2 * HALF + 1.2, 0.16), (0, 0, -0.25), bevel=0.04), STONE, None)
    static.add(cylinder(4.0, 0.012, (0, 0, 0.006), segments=40), RUG, None)

    # Two walls at the back (the camera looks in from the open front corner), with windows.
    for axis in ("x", "y"):
        for i in range(5):
            t = -HALF + 3 + i * 6
            if axis == "x":  # along the back wall at y = +HALF
                frame = place(t, HALF - 0.15)
            else:  # along the back wall at x = -HALF
                frame = place(-HALF + 0.15, t, math.pi / 2)
            static.add(box((6.0, 0.3, 0.9), (0, 0, 0.45)), WALL, frame)
            static.add(box((6.0, 0.3, 0.4), (0, 0, 2.6)), WALL, frame)
            static.add(box((0.5, 0.3, 1.3), (-2.75, 0, 1.55)), WALL, frame)
            static.add(box((0.5, 0.3, 1.3), (2.75, 0, 1.55)), WALL, frame)
            static.add(box((5.0, 0.06, 1.3), (0, 0, 1.55)), GLASS, frame)
            static.add(box((0.06, 0.12, 1.3), (0, 0, 1.55)), WOOD_DARK, frame)
    static.add(box((0.3, 0.3, 2.8), (-HALF + 0.15, HALF - 0.15, 1.4)), WALL, None)

    # The round table and its twelve chairs, facing in.
    r = DATA.get("tableRadius", 2.3)
    static.add(cylinder(r, 0.08, (0, 0, 0.76), segments=40, bevel=0.02), WOOD, None)
    static.add(cylinder(0.38, 0.72, (0, 0, 0.36), top=0.3, segments=16), WOOD_DARK, None)
    static.add(cylinder(0.75, 0.05, (0, 0, 0.025), segments=16), WOOD_DARK, None)
    static.add(cylinder(0.28, 0.12, (0.6, 0.4, 0.86), top=0.2, segments=10), POT, None)
    static.add(blob(0.3, (0.6, 0.4, 1.12), detail=1), LEAF[2], None)
    for name, (x, y, facing) in M.items():
        if name.startswith("seat_"):
            chair(place(x, y, facing))

    # Each corner: desks, beds, the person's own desk and bed, the board, plants and a shelf.
    for zone in "ABCD":
        tint = Batch(f"zone{zone}_tint")
        cx, cy, _ = M[f"zone{zone}_center"] if f"zone{zone}_center" in M else (0, 0, 0)
        for i in range(1, 5):
            x, y, f = M[f"zone{zone}_desk_{i:02d}"]
            desk(f"zone{zone}_desk_{i:02d}", place(x, y, f))
            x, y, f = M[f"zone{zone}_bed_{i:02d}"]
            bed(place(x, y, f), tint)
        x, y, f = M[f"zone{zone}_human_desk"]
        desk(f"zone{zone}_human_desk", place(x, y, f), big=True)
        x, y, f = M[f"zone{zone}_human_bed"]
        bed(place(x, y, f), tint)
        x, y, f = M[f"zone{zone}_board"]
        pinboard(place(x, y, f))
        # The corner's rug, between its desks and beds.
        tint.add(box((7.6, 5.6, 0.012), (cx, cy, 0.006), bevel=0.004), TINT, None)
        sx = 1 if cx > 0 else -1
        sy = 1 if cy > 0 else -1
        plant(place(cx + sx * 4.6, cy + sy * 3.4), 1.2)
        plant(place(cx - sx * 4.2, cy + sy * 3.4), 0.9)
        tint.finish()

    # Things along the back walls: shelves, a sofa corner, lamps.
    for t in (-9.0, -3.0, 3.0, 9.0):
        shelf(place(t, HALF - 0.55, 0))
        shelf(place(-HALF + 0.55, t, -math.pi / 2))
    sofa(place(-HALF + 2.4, HALF - 2.1, math.pi * 0.75 + math.pi))
    floor_lamp(place(-HALF + 1.0, HALF - 3.8))
    floor_lamp(place(-HALF + 3.8, HALF - 1.0))
    static.add(box((1.4, 0.6, 0.9), (0, 0, 0.45), bevel=0.02), WOOD_DARK, place(5.5, HALF - 0.7))
    static.add(box((0.35, 0.3, 0.42), (-0.3, 0, 1.11), bevel=0.03), DARK, place(5.5, HALF - 0.7))
    static.add(cylinder(0.05, 0.1, (0.1, -0.05, 0.95), segments=8), LINEN, place(5.5, HALF - 0.7))


# ---- the grounds around it, out past every edge of the screen ----------------------------------


def tree(at, size: float) -> None:
    grounds.add(cylinder(0.14 * size, 1.2 * size, (0, 0, 0.6 * size), top=0.09 * size, segments=6), TRUNK, at)
    kind = rng.random()
    leaf = LEAF[rng.randrange(3)]
    if kind < 0.45:  # a pine: stacked cones
        for i in range(3):
            grounds.add(
                cylinder((1.1 - i * 0.28) * size, 1.0 * size, (0, 0, (1.3 + i * 0.62) * size), top=0.05, segments=7),
                leaf,
                at,
            )
    else:  # a round tree: a few lumps
        for i in range(3):
            a = i * 2.1 + rng.uniform(0, 1)
            grounds.add(
                blob(0.8 * size, (math.cos(a) * 0.35 * size, math.sin(a) * 0.35 * size, (1.7 + 0.25 * i) * size)),
                leaf,
                at,
            )


def bush(at, size: float) -> None:
    for i in range(2):
        grounds.add(blob(0.45 * size, (i * 0.35 * size, 0, 0.3 * size), scale=(1, 1, 0.8)), LEAF[rng.randrange(3)], at)


def building(at, w: float, d: float, h: float) -> None:
    """A neighbouring low building: white walls, a roof edge and rows of windows."""
    grounds.add(box((w, d, h), (0, 0, h / 2), bevel=0.06), WALL, at)
    grounds.add(box((w + 0.3, d + 0.3, 0.2), (0, 0, h + 0.1), bevel=0.04), STONE, at)
    floors = max(1, int(h / 3))
    for fl in range(floors):
        z = 1.5 + fl * 3
        n = max(1, int(w / 2.5))
        for i in range(n):
            x = -w / 2 + (i + 0.5) * w / n
            grounds.add(box((1.3, 0.06, 1.2), (x, -d / 2 - 0.01, z)), LAMP if rng.random() < 0.35 else GLASS, at)


def streetlamp(at) -> None:
    grounds.add(cylinder(0.06, 3.0, (0, 0, 1.5), segments=6), DARK, at)
    grounds.add(blob(0.22, (0, 0, 3.1), detail=1), LAMP, at)


def blocked(x: float, y: float, margin: float) -> bool:
    """Inside the office, on a path, or too near a building."""
    if abs(x) < HALF + margin and abs(y) < HALF + margin:
        return True
    if abs(x - y) < 3.0 + margin and x > 0 > y:  # the main path out of the open front corner
        return True
    if abs(y + 0.0) < 1.6 + margin and x > HALF or abs(x) < 1.6 + margin and y < -HALF:
        return True
    return any(abs(x - bx) < bw / 2 + margin and abs(y - by) < bd / 2 + margin for bx, by, bw, bd in BUILDINGS)


BUILDINGS = [(-34, 30, 14, 10), (-12, 44, 18, 9), (26, 40, 12, 12), (-46, -6, 10, 16), (44, -40, 16, 10), (-30, -44, 12, 9)]


def grounds_area() -> None:
    grounds.add(box((320, 320, 0.2), (0, 0, -0.43)), GROUND, None)
    # Paths: out of the open front corner diagonally, and straight out of the two open sides.
    for i in range(14):
        t = HALF + 1 + i * 4
        grounds.add(box((3.6, 3.6, 0.04), (t * 0.72, -t * 0.72, -0.31)), PATH, place(0, 0, math.pi / 4))
    grounds.add(box((60, 2.6, 0.04), (HALF + 30, 0, -0.31)), PATH, None)
    grounds.add(box((2.6, 60, 0.04), (0, -HALF - 30, -0.31)), PATH, None)
    for t in range(4):
        streetlamp(place(HALF + 6 + t * 12, 2.2))
        streetlamp(place(-2.2, -HALF - 6 - t * 12))
    for bx, by, bw, bd in BUILDINGS:
        building(place(bx, by, angle_between((bx, by), (0, 0))), bw, bd, rng.choice([3.2, 6.2, 9.2]))
    placed = 0
    tries = 0
    while placed < 170 and tries < 5000:
        tries += 1
        r = rng.uniform(HALF + 4, 105)
        a = rng.uniform(0, math.tau)
        x, y = math.cos(a) * r, math.sin(a) * r
        if blocked(x, y, 2.0):
            continue
        tree(place(x, y, rng.uniform(0, math.tau), -0.33), rng.uniform(0.8, 1.35))
        placed += 1
    for _ in range(60):
        x, y = rng.uniform(-HALF - 6, HALF + 6), rng.uniform(-HALF - 6, HALF + 6)
        if blocked(x, y, 0.6) or (abs(x) < HALF + 1.5 and abs(y) < HALF + 1.5):
            continue
        bush(place(x, y, rng.uniform(0, math.tau), -0.33), rng.uniform(0.8, 1.4))


# ---- markers: the same empties make_markers.py makes, so the app finds every spot -------------


def markers() -> None:
    col = bpy.data.collections.new("Markers")
    bpy.context.scene.collection.children.link(col)
    for m in DATA["markers"]:
        x, _, z = m["position"]
        empty = bpy.data.objects.new(m["name"], None)
        empty.location = (x, -z, 0.0)
        empty.rotation_euler = (0.0, 0.0, m["facing"])
        if m["name"].startswith("wp_"):
            empty["links"] = ",".join(m.get("links", []))
        elif m["name"] == "table":
            empty["radius"] = DATA.get("tableRadius", 2.3)
        col.objects.link(empty)


room()
static.finish()
grounds_area()
grounds.finish()
markers()
os.makedirs(os.path.dirname(OUT), exist_ok=True)
export_glb(os.path.abspath(OUT))
tris = sum(sum(len(p.vertices) - 2 for p in o.data.polygons) for o in bpy.data.objects if o.type == "MESH")
print(f"agentchat: office exported to {os.path.abspath(OUT)} ({tris} triangles)")
