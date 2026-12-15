# GRAPS Transitions library

This is the transition library for the **GRAPS Transitions** Premiere Pro panel. Each transition is a JSON recipe in `transitions/`. The panel downloads the list from this repo and builds the chosen transition on an adjustment layer at the playhead.

| Preview | Transition |
|---|---|
| ![Slide Up](previews/slide-up.gif) | **Slide Up** · Slide · 0.60s |
| ![Spin](previews/spin.gif) | **Spin** · Spin · 0.80s |
| ![Whip Left](previews/whip-left.gif) | **Whip Left** · Whip · 0.60s |
| ![Whip Right](previews/whip-right.gif) | **Whip Right** · Whip · 0.60s |
| ![Zoom Punch](previews/zoom-punch.gif) | **Zoom Punch** · Zoom · 0.70s |

The previews are approximate renders on test footage.

## Installing the panel (Premiere 25.6 or later)

1. In Premiere, go to Settings → Plugins and turn on **Enable developer mode**. Restart Premiere.
2. In **UXP Developer Tool** (from the Creative Cloud app), go to **Add Plugin**, choose `plugin/manifest.json`, then select **Load**.
3. Open it from **Window → UXP Plugins → GRAPS Transitions**.
No other setup is needed. The panel makes a correctly sized adjustment layer for each sequence, whatever its frame size or frame rate, and keeps it in a "Transition Lab Media" bin.

To share the panel with others, package it as a `.ccx` file from UXP Developer Tool (••• → Package).

## Using it

Put the playhead on a cut, pick a transition, then click **Insert at playhead** (or double-click the transition). **Duration** sets the length in frames of your sequence. **Sync library** picks up new transitions.

**Apply to** decides where the effects go:
- **Auto** (the default) uses an adjustment layer, and falls back to Clips if that fails.
- **Adjustment layer** affects everything below it, including titles.
- **Clips at the cut** puts the effects on the two clips either side of the edit.

In **Settings** (the gear icon):
- **Export effect catalogue** saves every effect's real match name and parameter list from your Premiere version. Add it to `catalog/` so recipes can be checked against it.
- **Capture selected clip** turns an adjustment layer you keyframed by hand into a recipe, with the playhead as the cut point.
- **Keyframes use sequence time** is a switch for testing, in case keyframes land in the wrong place.

## Adding transitions

See `CLAUDE.md`. In short: write a recipe, run `node tools/build.js --check`, render the preview with `python3 tools/render_preview.py <id>`, rebuild the index and push.
