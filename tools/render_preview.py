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
W, H, FPS = 640, 360, 25
PAD = 0.45  # seconds of plain footage either side
SPRITE_W, SPRITE_H, SPRITE_COLS = 256, 144, 8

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

# ---------- preview footage ----------
# Two contrasting "arena" shots so the cut reads instantly: A is warm amber,
# B is cool teal. Real stills can replace them: --a path.jpg --b path.jpg
def _glow(img, centers, color, radius, strength):
    small = np.zeros((H // 4, W // 4, 3), np.float32)
    for (x, y) in centers:
        cv2.circle(small, (int(x / 4), int(y / 4)), max(1, int(radius / 4)), color, -1, cv2.LINE_AA)
    small = cv2.GaussianBlur(small, (0, 0), radius / 4)
    big = cv2.resize(small, (W, H), interpolation=cv2.INTER_LINEAR)
    return np.clip(img + big * strength, 0, 255)

def _gradient(top, bottom):
    t = np.linspace(0, 1, H, dtype=np.float32)[:, None, None]
    return (np.array(top, np.float32) * (1 - t) + np.array(bottom, np.float32) * t) * np.ones((H, W, 3), np.float32)

def _haze(seed, color, amount):
    rng = np.random.default_rng(seed)
    n = cv2.resize(rng.random((9, 16)).astype(np.float32), (W, H), interpolation=cv2.INTER_CUBIC)
    n = cv2.GaussianBlur(n, (0, 0), 25)
    return n[..., None] * np.array(color, np.float32) * amount

def _crowd(img, seed, y0, tint):
    rng = np.random.default_rng(seed)
    for row in range(4):
        y = y0 + row * 14
        for x in range(-10, W + 10, 9):
            r = int(rng.integers(6, 10))
            shade = 12 + row * 4
            cv2.circle(img, (x + int(rng.integers(-3, 3)), y + int(rng.integers(-3, 3))), r, (shade, shade, shade + 4), -1, cv2.LINE_AA)
    cv2.rectangle(img, (0, y0 + 50), (W, H), (14, 14, 18), -1)
    for _ in range(40):  # phone lights
        x, y = int(rng.integers(0, W)), int(rng.integers(y0, y0 + 50))
        cv2.circle(img, (x, y), 1, tint, -1, cv2.LINE_AA)

def _figure(img, cx, base, scale, color):
    s = scale
    cv2.ellipse(img, (cx, int(base - 150 * s)), (int(20 * s), int(25 * s)), 0, 0, 360, color, -1, cv2.LINE_AA)   # head
    cv2.rectangle(img, (int(cx - 10 * s), int(base - 132 * s)), (int(cx + 10 * s), int(base - 112 * s)), color, -1)  # neck
    cv2.ellipse(img, (cx, int(base - 92 * s)), (int(66 * s), int(30 * s)), 0, 180, 360, color, -1, cv2.LINE_AA)  # shoulders
    pts = np.array([[cx - 66 * s, base - 92 * s], [cx + 66 * s, base - 92 * s], [cx + 54 * s, base], [cx - 54 * s, base]], np.int32)
    cv2.fillPoly(img, [pts], color, cv2.LINE_AA)
    for side in (-1, 1):  # arms
        cv2.ellipse(img, (int(cx + side * 70 * s), int(base - 50 * s)), (int(14 * s), int(48 * s)), side * 8, 0, 360, color, -1, cv2.LINE_AA)

def shot_a():
    img = _gradient((40, 22, 18), (18, 40, 70))            # BGR: deep navy to warm
    img = img + _haze(3, (40, 90, 160), 0.9)
    img = _glow(img, [(90, 30), (W - 110, 40), (W // 2, 10)], (80, 170, 255), 70, 1.3)
    img = _glow(img, [(x, 22) for x in range(60, W, 70)], (160, 220, 255), 10, 2.2)
    img = img.astype(np.uint8)
    for i, y in enumerate((228, 252, 276)):                  # ring ropes
        cv2.line(img, (0, y + 18), (W, y - 6), (235, 235, 240) if i != 1 else (60, 60, 210), 3, cv2.LINE_AA)
    cv2.rectangle(img, (W - 150, 200), (W - 138, 300), (40, 40, 48), -1)
    _crowd(img, 7, 292, (150, 220, 255))
    _figure(img, int(W * 0.36), 300, 0.9, (16, 14, 14))
    return img

def shot_b():
    img = _gradient((48, 34, 6), (20, 14, 4))               # teal
    img = img + _haze(11, (120, 105, 25), 0.8)
    img = _glow(img, [(W // 2, 120)], (170, 175, 90), 120, 1.0)
    img = _glow(img, [(x, 18) for x in range(40, W, 52)], (230, 255, 220), 8, 2.0)
    img = img.astype(np.uint8)
    for k in range(5):                                       # light beams
        x = 80 + k * 120
        beam = np.zeros_like(img)
        cv2.fillPoly(beam, [np.array([[x - 6, 0], [x + 6, 0], [x + 90 - k * 40, H], [x - 40 - k * 20, H]], np.int32)], (55, 70, 30), cv2.LINE_AA)
        img = cv2.add(img, cv2.GaussianBlur(beam, (0, 0), 9))
    cv2.line(img, (W - 220, H), (W, 210), (220, 230, 230), 3, cv2.LINE_AA)
    cv2.line(img, (W - 260, H), (W, 245), (220, 230, 230), 3, cv2.LINE_AA)
    _figure(img, int(W * 0.55), H + 40, 1.6, (10, 14, 12))
    return img

def load_still(path):
    img = cv2.imread(path)
    h, w = img.shape[:2]
    s = max(W / w, H / h)
    img = cv2.resize(img, (int(w * s + 0.5), int(h * s + 0.5)), interpolation=cv2.INTER_AREA)
    y, x = (img.shape[0] - H) // 2, (img.shape[1] - W) // 2
    return img[y:y + H, x:x + W].copy()

SHOT_A = SHOT_B = None

def footage(t):
    # slow push-in so the shots read as video
    img = SHOT_A if t < 0 else SHOT_B
    s = 1.04 + 0.03 * (t + 1)
    M = cv2.getRotationMatrix2D((W / 2, H / 2), 0, s)
    return cv2.warpAffine(img, M, (W, H), borderMode=cv2.BORDER_REFLECT)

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
    for d in ("previews", "sprites"):
        os.makedirs(os.path.join(ROOT, d), exist_ok=True)
    warned, frames = set(), []
    for i in range(n):
        frames.append(render_frame(recipe, t0 + i / FPS, warned))
    cut_index = int(round(-t0 * FPS))

    # MP4 (sharing / README)
    mp4 = os.path.join(ROOT, "previews", rid + ".mp4")
    ff = subprocess.Popen(["ffmpeg", "-y", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "bgr24",
                           "-s", f"{W}x{H}", "-r", str(FPS), "-i", "-", "-c:v", "libx264", "-preset", "veryfast",
                           "-crf", "26", "-pix_fmt", "yuv420p", "-movflags", "+faststart", mp4], stdin=subprocess.PIPE)
    for f in frames: ff.stdin.write(f.tobytes())
    ff.stdin.close(); ff.wait()

    # GIF (README / sharing), small
    gif = os.path.join(ROOT, "previews", rid + ".gif")
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-i", mp4, "-vf",
                    "fps=20,scale=320:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=96[p];[b][p]paletteuse=dither=bayer:bayer_scale=4",
                    "-loop", "0", gif], check=True)

    # Sprite sheet (panel): every frame in a grid, one JPEG
    rows = (n + SPRITE_COLS - 1) // SPRITE_COLS
    sheet = np.zeros((rows * SPRITE_H, SPRITE_COLS * SPRITE_W, 3), np.uint8)
    for i, f in enumerate(frames):
        r, c = divmod(i, SPRITE_COLS)
        sheet[r * SPRITE_H:(r + 1) * SPRITE_H, c * SPRITE_W:(c + 1) * SPRITE_W] = cv2.resize(f, (SPRITE_W, SPRITE_H), interpolation=cv2.INTER_AREA)
    sp = os.path.join(ROOT, "sprites", rid + ".jpg")
    cv2.imwrite(sp, sheet, [cv2.IMWRITE_JPEG_QUALITY, 60, cv2.IMWRITE_JPEG_PROGRESSIVE, 1])
    # poster: the frame just before the cut, mid-motion, so the still reads as the transition
    poster = max(0, cut_index - 1)
    meta = {"frames": n, "cols": SPRITE_COLS, "w": SPRITE_W, "h": SPRITE_H, "fps": FPS, "poster": poster}
    json.dump(meta, open(os.path.join(ROOT, "sprites", rid + ".json"), "w"))
    kb = lambda p: os.path.getsize(p) // 1024
    print(f"✓ {rid}: {n} frames · sprite {kb(sp)} KB · gif {kb(gif)} KB · mp4 {kb(mp4)} KB")

if __name__ == "__main__":
    import argparse
    ap = argparse.ArgumentParser()
    ap.add_argument("ids", nargs="*")
    ap.add_argument("--a", help="still image for the outgoing shot")
    ap.add_argument("--b", help="still image for the incoming shot")
    args = ap.parse_args()
    default_a = os.path.join(ROOT, "tools", "footage", "a.jpg")
    default_b = os.path.join(ROOT, "tools", "footage", "b.jpg")
    pa = args.a or (default_a if os.path.exists(default_a) else None)
    pb = args.b or (default_b if os.path.exists(default_b) else None)
    SHOT_A = load_still(pa) if pa else shot_a()
    SHOT_B = load_still(pb) if pb else shot_b()
    ids = args.ids or sorted(f[:-5] for f in os.listdir(os.path.join(ROOT, "transitions")) if f.endswith(".json"))
    for rid in ids: render(rid)
