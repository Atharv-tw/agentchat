"""
Builds Agentchat's character and exports it to apps/web/public/models/character.glb.

    blender -b --factory-startup -P assets/blender/build_character.py

A chunky, rounded little figure, like a toy: about 1.15 m tall here, which the app scales by 1.35.
Each body part is its own low-poly mesh fixed to one bone (no weight painting), so it bends at the
shoulders, hips and neck the way a toy figure does, and sits with its legs straight out.

What the app relies on:
  - material "tint" (shirt, sleeves, antenna tip) takes each agent's or person's colour
  - objects variant_human_hair and variant_agent_antenna: the app shows one or the other
  - clips Idle, Walk, Sit (at the table), SitType (at a desk), Sleep (on its back, head toward +Y,
    where the beds' pillows are) and Wave
Forward is -Y here, which the exporter turns into +Z, the app's forward.
"""

import math
import os
import sys

import bpy
from mathutils import Matrix, Quaternion, Vector

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from lowpoly import Batch, blob, box, capsule, clear_scene, cylinder, export_glb, material  # noqa: E402

OUT = os.path.join(HERE, "..", "..", "apps", "web", "public", "models", "character.glb")
FPS = 30

clear_scene()
bpy.context.scene.render.fps = FPS

TINT = material("tint", "#9aa3b5", rough=0.8)
SKIN = material("skin", "#f1c7a1", rough=0.9)
PANTS = material("pants", "#3b3f47", rough=0.9)
SHOES = material("shoes", "#22242a", rough=0.6)
EYES = material("eyes", "#18181c", rough=0.3)
CHEEK = material("cheek", "#f19c8f", rough=0.9)
HAIR = material("hair", "#3a2a20", rough=0.9)
METAL = material("metal", "#a3a8b0", rough=0.45)

# ---- the rig: head and tail of each bone, and its parent ---------------------------------------

BONES = {
    "hips": ((0, 0, 0.42), (0, 0, 0.56), None),
    "spine": ((0, 0, 0.56), (0, 0, 0.8), "hips"),
    "head": ((0, 0, 0.8), (0, 0, 1.12), "spine"),
    "arm.L": ((0.25, 0, 0.76), (0.25, 0, 0.44), "spine"),
    "arm.R": ((-0.25, 0, 0.76), (-0.25, 0, 0.44), "spine"),
    "leg.L": ((0.105, 0, 0.42), (0.105, 0, 0.06), "hips"),
    "leg.R": ((-0.105, 0, 0.42), (-0.105, 0, 0.06), "hips"),
}

arm_data = bpy.data.armatures.new("rig")
rig = bpy.data.objects.new("rig", arm_data)
bpy.context.scene.collection.objects.link(rig)
bpy.context.view_layer.objects.active = rig
bpy.ops.object.mode_set(mode="EDIT")
for name, (head, tail, parent) in BONES.items():
    eb = arm_data.edit_bones.new(name)
    eb.head, eb.tail = head, tail
    eb.roll = 0.0
    if parent:
        eb.parent = arm_data.edit_bones[parent]
bpy.ops.object.mode_set(mode="OBJECT")


def part(name: str, bone: str, pieces: list) -> None:
    """A body part: pieces (shape, material, smooth) merged into one mesh, fixed to `bone`."""
    batch = Batch(name)
    for piece, mat, smooth in pieces:
        batch.add(piece, mat, smooth=smooth)
    obj = batch.finish()
    obj.parent = rig
    obj.parent_type = "BONE"
    obj.parent_bone = bone
    b = arm_data.bones[bone]
    # Children of a bone hang from its tail; undo that so the mesh stays where it was modelled.
    at_tail = rig.matrix_world @ b.matrix_local @ Matrix.Translation((0, b.length, 0))
    obj.matrix_parent_inverse = at_tail.inverted()


for side, x in (("L", 1), ("R", -1)):
    part(f"body_leg_{side}", f"leg.{side}", [
        (capsule(0.08, 0.24, (x * 0.105, 0, 0.27)), PANTS, True),
        (box((0.15, 0.22, 0.08), (x * 0.105, -0.035, 0.04), bevel=0.035), SHOES, False),
    ])
    part(f"body_arm_{side}", f"arm.{side}", [
        (capsule(0.066, 0.2, (x * 0.255, 0, 0.62)), TINT, True),
        (blob(0.07, (x * 0.255, 0, 0.44), detail=2), SKIN, True),
    ])
part("body_hips", "hips", [(box((0.4, 0.28, 0.16), (0, 0, 0.44), bevel=0.06), PANTS, False)])
part("body_torso", "spine", [(box((0.44, 0.3, 0.36), (0, 0, 0.66), bevel=0.11), TINT, True)])
part("body_head", "head", [
    (blob(0.22, (0, 0, 0.99), scale=(1.0, 0.95, 0.93), detail=2), SKIN, True),
    (blob(0.03, (0.075, -0.2, 1.0), scale=(1, 0.6, 1.25), detail=1), EYES, True),
    (blob(0.03, (-0.075, -0.2, 1.0), scale=(1, 0.6, 1.25), detail=1), EYES, True),
    (blob(0.03, (0.13, -0.17, 0.94), scale=(1, 0.5, 0.7), detail=1), CHEEK, True),
    (blob(0.03, (-0.13, -0.17, 0.94), scale=(1, 0.5, 0.7), detail=1), CHEEK, True),
])
hair = blob(0.235, (0, 0.035, 1.05), scale=(1.03, 1.0, 0.78), detail=2)
part("variant_human_hair", "head", [(hair, HAIR, True)])
part("variant_agent_antenna", "head", [
    (cylinder(0.014, 0.16, (0, 0, 1.25), segments=6), METAL, False),
    (blob(0.05, (0, 0, 1.35), detail=2), TINT, True),
    (cylinder(0.05, 0.06, (0.215, 0, 0.99), segments=10), METAL, True),
    (cylinder(0.05, 0.06, (-0.215, 0, 0.99), segments=10), METAL, True),
])
# Turn the ear pieces sideways: they were made upright.
ears = bpy.data.objects["variant_agent_antenna"]
for v in ears.data.vertices:
    if abs(v.co.x) > 0.15:
        local = v.co - Vector((math.copysign(0.215, v.co.x), 0, 0.99))
        v.co = Vector((math.copysign(0.215, v.co.x), 0, 0.99)) + Matrix.Rotation(math.pi / 2, 3, "Y") @ local

# ---- poses and clips ---------------------------------------------------------------------------

X, Y, Z = Vector((1, 0, 0)), Vector((0, 1, 0)), Vector((0, 0, 1))


def rot(*turns: tuple[Vector, float]) -> Quaternion:
    """Turns about the rig's own axes, in degrees, applied in order."""
    q = Quaternion()
    for axis, deg in turns:
        q = Quaternion(axis, math.radians(deg)) @ q
    return q


def key(frame: int, turns: dict[str, Quaternion] | None = None, hips_offset=(0.0, 0.0, 0.0)) -> None:
    """
    Keys every bone at `frame`. `turns` gives each bone's turn relative to its parent, about the
    rig's axes (forward is -Y; a negative turn about X swings a hanging limb forward).
    """
    turns = turns or {}
    for pb in rig.pose.bones:
        rest = pb.bone.matrix_local.to_quaternion()
        pb.rotation_mode = "QUATERNION"
        pb.rotation_quaternion = rest.inverted() @ turns.get(pb.name, Quaternion()) @ rest
        offset = Vector(hips_offset) if pb.name == "hips" else Vector()
        pb.location = rest.inverted() @ offset
        pb.keyframe_insert("rotation_quaternion", frame=frame)
        pb.keyframe_insert("location", frame=frame)


def clip(name: str, length: int, frames) -> None:
    """Records one clip as its own action and stacks it in the NLA, so every clip exports."""
    rig.animation_data_create()
    action = bpy.data.actions.new(name)
    action.use_fake_user = True
    rig.animation_data.action = action
    for f in range(0, length + 1, max(1, length // 12)):
        frames(f, f / length * math.tau)
    frames(length, math.tau)
    track = rig.animation_data.nla_tracks.new()
    track.name = name
    track.strips.new(name, 0, action)
    rig.animation_data.action = None


SIT_LEGS = {"leg.L": rot((X, -88)), "leg.R": rot((X, -88))}

clip("Idle", 60, lambda f, t: key(f, {
    "spine": rot((Z, 2 * math.sin(t))),
    "head": rot((Z, 4 * math.sin(t)), (X, 2 * math.sin(2 * t))),
    "arm.L": rot((Y, -4 - 2 * math.sin(t))),
    "arm.R": rot((Y, 4 + 2 * math.sin(t))),
}, (0, 0, 0.006 * math.sin(2 * t))))

clip("Walk", 24, lambda f, t: key(f, {
    "leg.L": rot((X, 28 * math.sin(t))),
    "leg.R": rot((X, -28 * math.sin(t))),
    "arm.L": rot((X, -24 * math.sin(t))),
    "arm.R": rot((X, 24 * math.sin(t))),
    "spine": rot((Z, 5 * math.sin(t))),
    "head": rot((Z, -4 * math.sin(t))),
}, (0, 0, 0.022 * abs(math.sin(t)))))

clip("Sit", 60, lambda f, t: key(f, {
    **SIT_LEGS,
    "arm.L": rot((X, -22), (Y, -6)),
    "arm.R": rot((X, -22), (Y, 6)),
    "spine": rot((X, 2 * math.sin(t))),
    "head": rot((Z, 8 * math.sin(t)), (X, -3)),
}, (0, 0, -0.01)))

clip("SitType", 30, lambda f, t: key(f, {
    **SIT_LEGS,
    "arm.L": rot((X, -72 - 6 * math.sin(2 * t)), (Z, -8)),
    "arm.R": rot((X, -72 + 6 * math.sin(2 * t)), (Z, 8)),
    "spine": rot((X, 6)),
    "head": rot((X, 8 + 2 * math.sin(t))),
}, (0, 0, -0.01)))

clip("Sleep", 90, lambda f, t: key(f, {
    "hips": rot((X, -90)),
    "spine": rot((X, 1.5 * math.sin(t))),
    "head": rot((Z, 6)),
    "arm.L": rot((Y, -6)),
    "arm.R": rot((Y, 6)),
}, (0, 0, 0.06)))

clip("Wave", 30, lambda f, t: key(f, {
    "arm.R": rot((Y, 150 + 18 * math.sin(2 * t))),
    "head": rot((Z, -6), (Y, -5 * math.sin(t))),
}))

# Leave it standing at rest.
for pb in rig.pose.bones:
    pb.rotation_quaternion = Quaternion()
    pb.location = Vector()

os.makedirs(os.path.dirname(OUT), exist_ok=True)
export_glb(os.path.abspath(OUT), animations=True)
print(f"agentchat: character exported to {os.path.abspath(OUT)}")
