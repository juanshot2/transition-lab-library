#!/usr/bin/env python3
"""Approximate preview renderer for Transition Lab recipes.

Simulates the supported Premiere effects on two synthetic shots so a recipe can be
reviewed without opening Premiere. Results are close, not exact: Premiere's own
blur kernels, motion blur and edge handling differ slightly.

Usage: python3 tools/render_preview.py [id ...]   (no ids = all recipes)
Writes previews/<id>.mp4 and thumbs/<id>.png.
"""
import json, math, os, subprocess, sys
import numpy as np
import cv2

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
W, H, FPS = 960, 540, 25
PAD = 0.4  # seconds of plain footage either side

# ---------- easing (mirrors plugin/easing.js) ----------
def _p(k):
    return (lambda t: t ** k, lambda t: 1 - (1 - t) ** k,
            lambda t: (2 * t) ** k / 2 if t < 0.5 else 1 - (2 - 2 * t) ** k / 2)
FAM = {"Quad": _p(2), "Cubic": _p(3), "Quart": _p(4), "Quint": _p(5),
       "Sine": (lambda t: 1 - math.cos(t * math.pi / 2), lambda t: math.sin(t * math.pi / 2),
                lambda t: -(math.cos(math.pi * t) - 1) / 2),
       "Expo": (lambda t: 0 if t == 0 else 2 ** (10 * t - 10), lambda t: 1 if t == 1 else 1 - 2 ** (-10 * t),
                lambda t: 0 if t == 0 else 1 if t == 1 else (2 ** (20 * t - 10) / 2 if t < 0.5 else (2 - 2 ** (-20 * t + 10)) / 2)),
       "Back": (lambda t: 2.70158 * t ** 3 - 1.70158 * t ** 2,
                lambda t: 1 + 2.70158 * (t - 1) ** 3 + 1.70158 * (t - 1) ** 2,
                lambda t: ((2 * t) ** 2 * ((2.5949095 + 1) * 2 * t - 2.5949095)) / 2 if t < 0.5
                else ((2 * t - 2) ** 2 * ((2.5949095 + 1) * (t * 2 - 2) + 2.5949095) + 2) / 2)}
EASE = {"linear": lambda t: t}
for f, (i, o, io) in FAM.items():
    EASE["easeIn" + f], EASE["easeOut" + f], EASE["easeInOut" + f] = i, o, io

def bezier(x1, y1, x2, y2):
    bx = lambda t, a, b: 3 * a * t * (1 - t) ** 2 + 3 * b * t * t * (1 - t) + t ** 3
    def f(x):
        lo, hi = 0.0, 1.0
        for _ in range(40):
            t = (lo + hi) / 2
            lo, hi = (t, hi) if bx(t, x1, x2) < x else (lo, t)
        return bx((lo + hi) / 2, y1, y2)
    return f

def ease_fn(e):
    if e is None: return EASE["linear"]
    if isinstance(e, list): return bezier(*e)
    return EASE[e]

def lerp(a, b, f):
    if isinstance(a, (int, float)) and not isinstance(a, bool): return a + (b - a) * f
    if isinstance(a, dict): return {"x": a["x"] + (b["x"] - a["x"]) * f, "y": a["y"] + (b["y"] - a["y"]) * f}
    return a if f < 1 else b

def value_at(p, t):
    if "value" in p: return p["value"]
    k = p["keys"]
    if t <= k[0]["t"]: return k[0]["v"]
    for a, b in zip(k, k[1:]):
        if t <= b["t"]:
            if a.get("ease") == "hold": return a["v"]
            return lerp(a["v"], b["v"], ease_fn(a.get("ease"))((t - a["t"]) / ((b["t"] - a["t"]) or 1)))
    return k[-1]["v"]

def params(effect, t):
    return {p["name"]: value_at(p, t) for p in effect.get("params", [])}

# ---------- synthetic footage ----------
def make_shot(seed, hue_a, hue_b, label):
    rng = np.random.default_rng(seed)
    y, x = np.mgrid[0:H, 0:W].astype(np.float32)
    g = (x / W * 0.7 + y / H * 0.3)
    hsv = np.zeros((H, W, 3), np.uint8)
    hsv[..., 0] = (hue_a + (hue_b - hue_a) * g).astype(np.uint8)
    hsv[..., 1] = 150
    hsv[..., 2] = (90 + 110 * g).astype(np.uint8)
    img = cv2.cvtColor(hsv, cv2.COLOR_HSV2BGR)
    for _ in range(14):
        c = tuple(int(v) for v in rng.integers(60, 255, 3))
        cv2.circle(img, (int(rng.integers(0, W)), int(rng.integers(0, H))), int(rng.integers(15, 70)), c, -1, cv2.LINE_AA)
    for i in range(0, W, 80):
        cv2.line(img, (i, 0), (i, H), (255, 255, 255), 1, cv2.LINE_AA)
    cv2.putText(img, label, (W // 2 - 95, H // 2 + 70), cv2.FONT_HERSHEY_DUPLEX, 6, (255, 255, 255), 12, cv2.LINE_AA)
    cv2.putText(img, label, (W // 2 - 95, H // 2 + 70), cv2.FONT_HERSHEY_DUPLEX, 6, (30, 30, 30), 4, cv2.LINE_AA)
    return img

SHOT_A = make_shot(1, 5, 25, "A")
SHOT_B = make_shot(2, 95, 120, "B")

def footage(t):
    # gentle drift so the shots read as video
    img = SHOT_A if t < 0 else SHOT_B
    dx = 12 * math.sin(t * 2)
    return cv2.warpAffine(img, np.float32([[1, 0, dx], [0, 1, 0]]), (W, H), borderMode=cv2.BORDER_REFLECT)

# ---------- effect simulations ----------
def to_px(pt):
    x, y = pt["x"], pt["y"]
    if abs(x) <= 2 and abs(y) <= 2: return x * W, y * H
    return x * W / 1920, y * H / 1080

def fx_transform(img, P, _):
    s = (P.get("Scale", 100) or 100) / 100.0
    rot = P.get("Rotation", 0)
    pos = to_px(P["Position"]) if "Position" in P else (W / 2, H / 2)
    M = cv2.getRotationMatrix2D((W / 2, H / 2), -rot, s)
    M[0, 2] += pos[0] - W / 2
    M[1, 2] += pos[1] - H / 2
    out = cv2.warpAffine(img, M, (W, H), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT)
    op = P.get("Opacity", 100)
    if op < 100: out = cv2.convertScaleAbs(out, alpha=op / 100.0)
    return out

def fx_offset(img, P, _):
    # Offset wraps the frame; whole-pixel shifts are plenty for a preview
    cx, cy = to_px(P.get("Shift Center To", {"x": 0.5, "y": 0.5}))
    dx, dy = int(round(cx - W / 2)), int(round(cy - H / 2))
    return np.roll(np.roll(img, dx, axis=1), dy, axis=0)

def fx_gaussian(img, P, _):
    b = P.get("Blurriness", 0) * W / 1920
    if b < 0.5: return img
    return cv2.GaussianBlur(img, (0, 0), sigmaX=b / 1.5, borderType=cv2.BORDER_REFLECT)

def fx_directional(img, P, _):
    length = P.get("Blur Length", 0) * W / 1920
    if length < 1: return img
    ang = math.radians(P.get("Direction", 0))
    n = int(min(64, max(3, length)))
    k = np.zeros((n * 2 + 1, n * 2 + 1), np.float32)
    # Premiere: direction 0 blurs vertically, 90 horizontally
    dx, dy = math.sin(ang), -math.cos(ang)
    for i in range(-n, n + 1):
        f = i / n * length / 2
        k[int(round(n + dy * f)) if abs(dy * f) <= n else n, int(round(n + dx * f)) if abs(dx * f) <= n else n] = 1
    k /= k.sum()
    return cv2.filter2D(img, -1, k, borderType=cv2.BORDER_REFLECT)

SIM = {"AE.ADBE Geometry2": fx_transform, "AE.ADBE Offset": fx_offset,
       "AE.ADBE Gaussian Blur 2": fx_gaussian, "AE.ADBE Motion Blur": fx_directional}

def render_frame(recipe, t, warned):
    img = footage(t)
    for L in recipe["layers"]:
        s, e = L.get("start", -recipe["durationIn"]), L.get("end", recipe["durationOut"])
        if not (s <= t < e): continue
        for E in L["effects"]:
            fn = SIM.get(E["matchName"])
            if not fn:
                if E["matchName"] not in warned:
                    warned.add(E["matchName"]); print(f"  ! no simulation for {E['matchName']} — skipped in preview")
                continue
            P = params(E, t)
            if fn is fx_transform and P.get("Use Composition's Shutter Angle") is False and P.get("Shutter Angle", 0) > 0:
                span = P["Shutter Angle"] / 360 / FPS
                n = 6
                acc = np.zeros(img.shape, np.float32)
                for i in range(n):
                    ts = t - span / 2 + span * (i + 0.5) / n
                    acc += fn(img, params(E, ts), ts)
                img = (acc / n).astype(np.uint8)
            else:
                img = fn(img, P, t)
    return img

def render(rid):
    recipe = json.load(open(os.path.join(ROOT, "transitions", rid + ".json")))
    t0, t1 = -recipe["durationIn"] - PAD, recipe["durationOut"] + PAD
    n = int(round((t1 - t0) * FPS))
    os.makedirs(os.path.join(ROOT, "previews"), exist_ok=True)
    os.makedirs(os.path.join(ROOT, "thumbs"), exist_ok=True)
    out = os.path.join(ROOT, "previews", rid + ".mp4")
    ff = subprocess.Popen(["ffmpeg", "-y", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "bgr24",
                           "-s", f"{W}x{H}", "-r", str(FPS), "-i", "-", "-c:v", "libx264", "-preset", "veryfast",
                           "-crf", "23", "-pix_fmt", "yuv420p", "-movflags", "+faststart", out], stdin=subprocess.PIPE)
    warned, frames = set(), {}
    thumb_times = [-recipe["durationIn"] * 0.5, -1 / FPS, recipe["durationOut"] * 0.5]
    for i in range(n):
        t = t0 + i / FPS
        f = render_frame(recipe, t, warned)
        ff.stdin.write(f.tobytes())
    ff.stdin.close(); ff.wait()
    tiles = [cv2.resize(render_frame(recipe, t, warned), (320, 180), interpolation=cv2.INTER_AREA) for t in thumb_times]
    strip = np.hstack([np.pad(x, ((0, 0), (0, 4), (0, 0)), constant_values=24) for x in tiles])[:, :-4]
    cv2.imwrite(os.path.join(ROOT, "thumbs", rid + ".png"), strip)
    print(f"✓ {rid}: {n} frames → previews/{rid}.mp4, thumbs/{rid}.png")

if __name__ == "__main__":
    ids = sys.argv[1:] or sorted(f[:-5] for f in os.listdir(os.path.join(ROOT, "transitions")) if f.endswith(".json"))
    for rid in ids: render(rid)
