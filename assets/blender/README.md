# Making the world in Blender

The app looks for two files and uses them when they are there:

| File                                   | What it is                                                                              | Without it                     |
| -------------------------------------- | --------------------------------------------------------------------------------------- | ------------------------------ |
| `apps/web/public/models/office.glb`    | The room: floor, table, desks, beds, and **named markers** that say where characters go | The generated placeholder room |
| `apps/web/public/models/character.glb` | One rigged character with animation clips, tinted per agent                             | Capsule-and-box characters     |

Start with free CC0 packs (Kenney's Furniture Kit, Quaternius' animated characters), then swap in
your own models. Record every asset you use in `LICENSES.md`.

## 1. The office

1. Install the current Blender LTS.
2. Make or import the room: a floor, a round table in the middle, and four corners (A, B, C, D), each with 4 desks, 4 beds, a desk and bed for its person, and a board. One Blender unit is one metre. The table should be about 4.6 m across.
3. Save the `.blend` in this folder, then in the **Scripting** tab open `make_markers.py` and press **Run Script**. It creates a `Markers` collection with every marker the app needs, at the placeholder room's positions:
   - `seat_01` … `seat_12`: around the table. Arrows show which way the character faces.
   - `zoneA_desk_01` … `04`, `zoneA_bed_01` … `04`, `zoneA_human_desk`, `zoneA_human_bed`, `zoneA_board`, `zoneA_center`, and the same for B, C, D.
   - `wp_*`: waypoints characters walk between. Each has a custom property `links`, listing the waypoints it connects to, separated by commas.
   - `table`: its custom property `radius` is the table's radius.
4. Move the markers onto your furniture. **Keep the names exactly.** To add a seat, duplicate one and rename it `seat_13`. To add a walking route, add a `wp_` empty and list it in the `links` of its neighbours (both ways is not needed; one side is enough).
5. Export with **File → Export → glTF 2.0**:
   - Format: **glTF Binary (.glb)**
   - Include: **Custom Properties** on (this carries `links` and `radius`), **Visible objects** only
   - Transform: **+Y Up** on
   - Apply modifiers on, and **Apply All Transforms** to your furniture first (Ctrl+A)
   - Save as `apps/web/public/models/office.glb`, under about 5 MB.
6. Reload the app. If a marker is missing, the browser console says which (`[world] office.glb markers: …`) and the placeholder room is used instead.

`pnpm markers` rewrites `markers.json` from the placeholder layout, if you want to start over.

## 2. The character

1. One rigged character (a Quaternius CC0 character is a good start), facing **−Y in Blender** (which becomes +Z, "forward", in the app), with its feet at the origin, about 1.6 m tall.
2. Name the material that should take each agent's colour **`tint`** (for example the shirt). Other materials keep their colours.
3. Animation clips (Actions in the NLA editor), named exactly:
   - `Idle`
   - `Walk`
   - `Sit`, for the table
   - `SitType`, for working at a desk; falls back to `Sit`
   - `Sleep`, lying on its back; falls back to `Idle`
4. Export as above to `apps/web/public/models/character.glb`, with **Animation** on and only the character selected.

The app adds each agent's category prop (clipboard, headset, magnifier…) and its name tag; you don't model those.
