"""
Creates Agentchat's world markers in the open Blender scene, from markers.json.

How to use: open your office .blend, go to the Scripting tab, open this file, press Run Script.
It makes a "Markers" collection of empties named exactly as the app expects (seat_01,
zoneA_desk_01, wp_ring_0, ...), with each waypoint's "links" custom property filled in.
Move them to fit your furniture; keep the names. Running it again replaces the collection.

Axes: the app uses glTF space (Y up). Blender is Z up, and the glTF exporter turns Blender
(x, y, z) into glTF (x, z, -y), so a marker at glTF (x, 0, z) sits at Blender (x, -z, 0), and a
facing angle around glTF Y is the same angle around Blender Z.
"""

import json
import os

import bpy

HERE = os.path.dirname(bpy.data.filepath) if bpy.data.filepath else os.getcwd()
SOURCE = os.path.join(HERE, "markers.json")
if not os.path.exists(SOURCE):
    # Running from the text editor without a saved .blend: look next to this script instead.
    SOURCE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "markers.json")

with open(SOURCE) as f:
    data = json.load(f)

old = bpy.data.collections.get("Markers")
if old:
    for obj in list(old.objects):
        bpy.data.objects.remove(obj, do_unlink=True)
    bpy.data.collections.remove(old)
markers = bpy.data.collections.new("Markers")
bpy.context.scene.collection.children.link(markers)

for m in data["markers"]:
    x, _, z = m["position"]
    empty = bpy.data.objects.new(m["name"], None)
    empty.location = (x, -z, 0.0)
    empty.rotation_euler = (0.0, 0.0, m["facing"])
    if m["name"].startswith("wp_"):
        empty.empty_display_type = "SPHERE"
        empty.empty_display_size = 0.25
        empty["links"] = ",".join(m.get("links", []))
    elif m["name"] == "table":
        empty.empty_display_type = "CIRCLE"
        empty.empty_display_size = data.get("tableRadius", 2.3)
        empty["radius"] = data.get("tableRadius", 2.3)
    else:
        # Arrows show which way a character will face when it gets there.
        empty.empty_display_type = "SINGLE_ARROW"
        empty.empty_display_size = 0.6
        empty.rotation_euler = (1.5708, 0.0, m["facing"])
    markers.objects.link(empty)

print(f"Agentchat: made {len(data['markers'])} markers in the 'Markers' collection.")
