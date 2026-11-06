"""
Small helpers the build scripts share: flat-coloured materials, bevelled low-poly shapes, and a
Batch that merges many pieces into one mesh so the browser draws a few objects instead of
hundreds.

Coordinates are Blender's: metres, Z up, and "forward" is -Y (the glTF exporter turns that into
+Z, which is forward in the app). A piece is built around its own origin and placed with a
matrix, usually `place(x, y, facing)`.
"""

import math

import bmesh
import bpy
from mathutils import Matrix, Vector

_materials: dict[str, bpy.types.Material] = {}


def clear_scene() -> None:
    for obj in list(bpy.data.objects):
        bpy.data.objects.remove(obj, do_unlink=True)
    for block in (bpy.data.meshes, bpy.data.materials, bpy.data.armatures, bpy.data.actions):
        for item in list(block):
            block.remove(item)
    _materials.clear()


def hex_color(value: str) -> tuple[float, float, float, float]:
    """An sRGB hex colour as the linear RGBA Blender stores."""
    value = value.lstrip("#")
    out = []
    for i in (0, 2, 4):
        c = int(value[i : i + 2], 16) / 255
        out.append(c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4)
    return (out[0], out[1], out[2], 1.0)


def material(
    name: str,
    color: str,
    rough: float = 0.85,
    emission: str | None = None,
    strength: float = 0.0,
    alpha: float = 1.0,
) -> bpy.types.Material:
    """One flat colour, made once per name. The app finds some of these by name to recolour."""
    if name in _materials:
        return _materials[name]
    mat = bpy.data.materials.new(name)
    try:
        mat.use_nodes = True
    except AttributeError:
        pass  # Newer Blender: materials always have nodes.
    rgba = hex_color(color)
    mat.diffuse_color = rgba
    bsdf = mat.node_tree.nodes.get("Principled BSDF")
    bsdf.inputs["Base Color"].default_value = rgba
    bsdf.inputs["Roughness"].default_value = rough
    bsdf.inputs["Metallic"].default_value = 0.0
    if emission:
        bsdf.inputs["Emission Color"].default_value = hex_color(emission)
        bsdf.inputs["Emission Strength"].default_value = strength
    if alpha < 1.0:
        bsdf.inputs["Alpha"].default_value = alpha
        for attr, value in (("surface_render_method", "BLENDED"), ("blend_method", "BLEND")):
            try:
                setattr(mat, attr, value)
            except (AttributeError, TypeError):
                pass
    _materials[name] = mat
    return mat


def place(x: float, y: float, facing: float = 0.0, z: float = 0.0) -> Matrix:
    """Where a piece goes: at (x, y, z), turned `facing` radians around Z."""
    return Matrix.Translation((x, y, z)) @ Matrix.Rotation(facing, 4, "Z")


# ---- shapes: each returns a fresh bmesh, built around the origin ------------------------------


def _bevel(bm: bmesh.types.BMesh, width: float, segments: int = 2) -> None:
    if width > 0:
        bmesh.ops.bevel(
            bm,
            geom=list(bm.edges),
            offset=width,
            segments=segments,
            profile=0.5,
            affect="EDGES",
            clamp_overlap=True,
        )


def box(size: tuple[float, float, float], at=(0.0, 0.0, 0.0), bevel: float = 0.0) -> bmesh.types.BMesh:
    """A box `size` wide, deep and tall, centred on `at`, with softened edges if `bevel`."""
    bm = bmesh.new()
    bmesh.ops.create_cube(bm, size=1.0)
    for v in bm.verts:
        v.co = Vector((v.co.x * size[0], v.co.y * size[1], v.co.z * size[2])) + Vector(at)
    _bevel(bm, min(bevel, min(size) * 0.45))
    return bm


def cylinder(
    radius: float,
    depth: float,
    at=(0.0, 0.0, 0.0),
    top: float | None = None,
    segments: int = 12,
    bevel: float = 0.0,
) -> bmesh.types.BMesh:
    """An upright cylinder (or cone, with a different `top` radius) centred on `at`."""
    bm = bmesh.new()
    bmesh.ops.create_cone(
        bm,
        cap_ends=True,
        cap_tris=False,
        segments=segments,
        radius1=radius,
        radius2=radius if top is None else top,
        depth=depth,
        matrix=Matrix.Translation(at),
    )
    if bevel:
        caps = [e for e in bm.edges if len(e.link_faces) == 2 and _is_rim(e)]
        bmesh.ops.bevel(bm, geom=caps, offset=bevel, segments=2, profile=0.5, affect="EDGES")
    return bm


def _is_rim(edge: bmesh.types.BMEdge) -> bool:
    a, b = edge.link_faces
    return abs(a.normal.dot(b.normal)) < 0.5


def blob(radius: float, at=(0.0, 0.0, 0.0), scale=(1.0, 1.0, 1.0), detail: int = 1) -> bmesh.types.BMesh:
    """A low-poly rounded lump (an icosphere), for leaves, heads and hands."""
    bm = bmesh.new()
    bmesh.ops.create_icosphere(bm, subdivisions=detail, radius=radius)
    for v in bm.verts:
        v.co = Vector((v.co.x * scale[0], v.co.y * scale[1], v.co.z * scale[2])) + Vector(at)
    return bm


def capsule(radius: float, length: float, at=(0.0, 0.0, 0.0), segments: int = 10) -> bmesh.types.BMesh:
    """An upright pill: a cylinder `length` long with round ends, centred on `at`."""
    bm = bmesh.new()
    bmesh.ops.create_uvsphere(bm, u_segments=segments, v_segments=8, radius=radius)
    half = length / 2
    for v in bm.verts:
        v.co.z += half if v.co.z > 1e-6 else (-half if v.co.z < -1e-6 else 0)
        v.co += Vector(at)
    return bm


# ---- putting pieces into the scene -------------------------------------------------------------


class Batch:
    """
    Collects pieces into one mesh, one material slot per colour. The browser then draws the
    whole lot as one object, a few draw calls in all.
    """

    def __init__(self, name: str):
        self.name = name
        self.bm = bmesh.new()
        self.materials: list[bpy.types.Material] = []

    def add(self, piece: bmesh.types.BMesh, mat: bpy.types.Material, matrix: Matrix | None = None, smooth=False) -> None:
        if mat not in self.materials:
            self.materials.append(mat)
        index = self.materials.index(mat)
        if matrix is not None:
            bmesh.ops.transform(piece, matrix=matrix, verts=list(piece.verts))
        for face in piece.faces:
            face.material_index = index
            face.smooth = smooth
        tmp = bpy.data.meshes.new("tmp")
        piece.to_mesh(tmp)
        piece.free()
        self.bm.from_mesh(tmp)
        bpy.data.meshes.remove(tmp)

    def finish(self, collection: bpy.types.Collection | None = None) -> bpy.types.Object:
        mesh = bpy.data.meshes.new(self.name)
        self.bm.to_mesh(mesh)
        self.bm.free()
        for mat in self.materials:
            mesh.materials.append(mat)
        obj = bpy.data.objects.new(self.name, mesh)
        (collection or bpy.context.scene.collection).objects.link(obj)
        return obj


def solo(
    name: str,
    piece: bmesh.types.BMesh,
    mat: bpy.types.Material,
    matrix: Matrix | None = None,
    smooth: bool = False,
    collection: bpy.types.Collection | None = None,
) -> bpy.types.Object:
    """A piece as its own named object, for things the app finds by name (screens, rugs)."""
    batch = Batch(name)
    batch.add(piece, mat, matrix, smooth)
    return batch.finish(collection)


def export_glb(path: str, animations: bool = False) -> None:
    kwargs = dict(
        filepath=path,
        export_format="GLB",
        export_extras=True,
        export_yup=True,
        export_apply=True,
        export_animations=animations,
        export_cameras=False,
        export_lights=False,
    )
    if animations:
        kwargs["export_animation_mode"] = "ACTIONS"
    bpy.ops.export_scene.gltf(**kwargs)


def angle_between(a: tuple[float, float], b: tuple[float, float]) -> float:
    """The facing (around Z) that turns -Y, our forward, from point a toward point b."""
    dx, dy = b[0] - a[0], b[1] - a[1]
    return math.atan2(dx, -dy)
