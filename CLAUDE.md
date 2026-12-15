# GRAPS Transitions library: guide for adding transitions

This repo is the live library for the **GRAPS Transitions** Premiere Pro panel (formerly Transition Lab) (UXP, in `plugin/`). Everything pushed to `main` reaches every user the next time their panel syncs. Treat `main` as production.

## Adding a transition

1. Write `transitions/<id>.json` (format below). The `id` is kebab-case and matches the file name.
2. Run `node tools/build.js --check` and fix anything it reports.
3. Run `python3 tools/render_preview.py <id>` (needs opencv-python and ffmpeg). It writes `frames/<id>/NNN.jpg` + `meta.json` (the panel's hover preview), plus `previews/<id>.gif` and `.mp4` (the panel plays the MP4 where Premiere supports video). Look at a few of the frames. Check for black corners or edges, a jump at the cut, and the motion reading clearly. Fix the recipe and render again.
4. Run `node tools/build.js` to regenerate `index.json`.
5. Commit the recipe, frames, previews and `index.json` together. Also add a row to the README preview table: `Add <Name> transition`. Push to `main`.
6. Tell Ash it's live. They click **Sync library** in the panel. The preview is an approximation, so ask them to check it once in Premiere.

To change an existing transition, edit it in place and bump `version`. Panels re-download recipes whose version changed.

## Recipe format (schema 1)

```json
{
  "schema": 1, "id": "zoom-punch", "version": 1,
  "name": "Zoom Punch", "category": "Zoom", "tags": ["zoom"],
  "description": "One sentence shown in the panel.",
  "durationIn": 0.35, "durationOut": 0.35,
  "layers": [
    { "type": "adjustment",
      "effects": [
        { "matchName": "AE.ADBE Geometry2", "displayName": "Transform",
          "params": [
            { "name": "Uniform Scale", "index": 2, "value": true },
            { "name": "Scale", "aliases": ["Scale Height"], "index": 3,
              "keys": [ {"t": -0.35, "v": 100, "ease": "easeInExpo"}, {"t": 0, "v": 320, "ease": "easeOutExpo"}, {"t": 0.35, "v": 100} ] }
          ] } ] } ],
  "audio": [ { "file": "sfx/whoosh-01.wav", "t": -0.2, "duration": 0.8 } ]
}
```

- **Times** are seconds relative to the cut: negative is before it, positive is after. The cut sits at the panel user's playhead.
- **Layers** stack bottom to top on free tracks, each as an adjustment layer. By default a layer spans `-durationIn` to `durationOut`. Use `start` and `end` to shorten it.
- **Effects** run in the order listed. The panel looks them up by `matchName`, then falls back to `displayName`.
- **Params** are matched by `name`, then `aliases`, then `index`. Give each param either `value` (static) or `keys` (at least 2, times increasing).
- **Points** are `{x, y}` fractions of the frame (centre is 0.5, 0.5) with `"unit": "frame"`. The panel converts to pixels when the param uses them.
- **`ease`** on a key sets the curve to the next key. Options: `linear`, `hold`, `easeIn|Out|InOut` + `Sine|Quad|Cubic|Quart|Quint|Expo|Back`, or a cubic-bezier `[x1, y1, x2, y2]`. The panel bakes every key to one linear keyframe per sequence frame, so curves come out exactly the same at any frame rate.
- **Audio** files live in `sfx/` (short WAV or MP3, licensed for redistribution). `t` is the start time relative to the cut.
- The **Duration** slider in the panel rescales all times, so author at the natural length. Add `"added": "YYYY-MM-DD"` so Newest sorting works.

## Effects (match names and param order)

| Effect | matchName | Params (index: name) |
|---|---|---|
| Transform | `AE.ADBE Geometry2` | 0 Anchor Point · 1 Position · 2 Uniform Scale · 3 Scale (Scale Height) · 4 Scale Width · 5 Skew · 6 Skew Axis · 7 Rotation · 8 Opacity · 9 Use Composition's Shutter Angle · 10 Shutter Angle · 11 Sampling |
| Offset | `AE.ADBE Offset` | 0 Shift Center To · 1 Blend With Original |
| Gaussian Blur | `AE.ADBE Gaussian Blur 2` | 0 Blurriness · 1 Blur Dimensions · 2 Repeat Edge Pixels |
| Directional Blur | `AE.ADBE Motion Blur` | 0 Direction (0 = vertical, 90 = horizontal) · 1 Blur Length |

**This table hasn't been checked against Premiere yet.** Once Ash exports `catalog/effect-catalogue.json` (panel → Tools → Export effect catalogue), treat that file as the source of truth for match names and param indices, and update this table. `tools/render_preview.py` only simulates the four effects above. It skips any other effect with a warning, so recipes that use other effects need checking in Premiere.

## Preview footage

`render_preview.py` uses two built-in arena shots (warm amber A and teal B) so every preview matches. Use `--a still.jpg --b still.jpg` for a one-off, or drop `tools/footage/a.jpg` and `b.jpg` in to change the default for every transition. If you change the footage, re-render all transitions so the library stays consistent.

## Techniques that work

- **Transform motion blur:** set `Use Composition's Shutter Angle` to false and `Shutter Angle` to 180–360. This gives real motion blur on scale, rotation and position.
- **Whips and slides:** animate Offset by a full frame (`x` from 0.5 to 0.5 ± 1). It wraps, so there are no black edges. Add Directional Blur peaking at the cut.
- **Rotation:** it exposes the corners. Derive Scale from Rotation per frame, at least `cos θ + (16/9)·sin θ`, as in `spin.json`. Generate dense linear keys with a short script rather than guessing eases.
- Put Gaussian Blur with `Repeat Edge Pixels` = true after Transform to stop dark edges.
- Peak blur and speed at `t = 0` so the cut hides inside the fastest frame.

## Layout

```
transitions/   recipes (source of truth)
previews/      GIF + MP4 previews for README and sharing (rendered)
frames/        per-frame JPEGs + meta.json: the panel's hover preview (rendered). Don't go back to a sprite sheet: Premiere's panel engine glitches when a big image is repositioned every frame.
sfx/           audio used by recipes
catalog/       effect catalogue exported from Premiere
plugin/        the UXP panel (manifest.json, index.html, main.js, easing.js, pako gzip)
plugin/template/adjustment-layer.xml  Premiere project holding one adjustment layer, with {{W}} {{H}} {{FRAME}} {{NAME}} {{SEQ}} placeholders. The panel fills them in for each sequence size and imports the result. It was made in Premiere 26.0. If a future Premiere rejects it, re-save a fresh one-adjustment-layer project and re-template it the same way.
tools/         build.js (validate and index), render_preview.py
index.json     generated, read by the panel
```

## Plugin changes

The panel reads `index.json` from `https://raw.githubusercontent.com/juanshot2/transition-lab-library/main/`. If you change the recipe format, bump `schema` handling in `plugin/main.js`, raise `minPluginVersion` in `tools/build.js`, and bump the version in `plugin/manifest.json`. Ash has to reinstall the plugin after that, so avoid format changes where you can.
