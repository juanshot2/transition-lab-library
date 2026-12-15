// Easing curves shared by the plugin, the validator and (mirrored) the preview renderer.
// A key's "ease" describes the curve from that key to the next one.
(function (root) {
  const P = (k) => [t => Math.pow(t, k), t => 1 - Math.pow(1 - t, k), t => t < 0.5 ? Math.pow(2 * t, k) / 2 : 1 - Math.pow(2 - 2 * t, k) / 2];
  const families = {
    Quad: P(2), Cubic: P(3), Quart: P(4), Quint: P(5),
    Sine: [t => 1 - Math.cos(t * Math.PI / 2), t => Math.sin(t * Math.PI / 2), t => -(Math.cos(Math.PI * t) - 1) / 2],
    Expo: [t => t === 0 ? 0 : Math.pow(2, 10 * t - 10),
           t => t === 1 ? 1 : 1 - Math.pow(2, -10 * t),
           t => t === 0 ? 0 : t === 1 ? 1 : t < 0.5 ? Math.pow(2, 20 * t - 10) / 2 : (2 - Math.pow(2, -20 * t + 10)) / 2],
    Back: [t => 2.70158 * t * t * t - 1.70158 * t * t,
           t => 1 + 2.70158 * Math.pow(t - 1, 3) + 1.70158 * Math.pow(t - 1, 2),
           t => { const c = 1.70158 * 1.525; return t < 0.5 ? (Math.pow(2 * t, 2) * ((c + 1) * 2 * t - c)) / 2 : (Math.pow(2 * t - 2, 2) * ((c + 1) * (t * 2 - 2) + c) + 2) / 2; }]
  };
  const named = { linear: t => t, hold: () => 0 };
  for (const [fam, [i, o, io]] of Object.entries(families)) {
    named["easeIn" + fam] = i; named["easeOut" + fam] = o; named["easeInOut" + fam] = io;
  }

  function cubicBezier(x1, y1, x2, y2) {
    const bx = (t, a, b) => 3 * a * t * (1 - t) * (1 - t) + 3 * b * t * t * (1 - t) + t * t * t;
    return x => {
      let lo = 0, hi = 1, t = x;
      for (let i = 0; i < 40; i++) { t = (lo + hi) / 2; if (bx(t, x1, x2) < x) lo = t; else hi = t; }
      return bx(t, y1, y2);
    };
  }

  function getEase(e) {
    if (e === undefined || e === null) return named.linear;
    if (Array.isArray(e) && e.length === 4) return cubicBezier(...e);
    if (named[e]) return named[e];
    throw new Error("Unknown ease: " + JSON.stringify(e));
  }

  function lerp(a, b, f) {
    if (typeof a === "number") return a + (b - a) * f;
    if (a && typeof a === "object" && "x" in a) return { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f };
    return f < 1 ? a : b; // booleans, strings, popups: hold
  }

  // Value of a keyed param at time t (seconds relative to the cut).
  function valueAt(keys, t) {
    if (t <= keys[0].t) return keys[0].v;
    for (let i = 0; i < keys.length - 1; i++) {
      const a = keys[i], b = keys[i + 1];
      if (t <= b.t) {
        if (a.ease === "hold") return a.v;
        const f = getEase(a.ease)((t - a.t) / (b.t - a.t || 1));
        return lerp(a.v, b.v, f);
      }
    }
    return keys[keys.length - 1].v;
  }

  const api = { getEase, valueAt, names: Object.keys(named) };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.TLEasing = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
