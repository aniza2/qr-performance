// График производительности на Canvas: точки коробок, скользящее среднее,
// границы паллет, подсказка, тап/клик по точке, колесо/щипок/кнопки масштаба,
// перетаскивание при увеличении.

import {
  PERF_ALL_PALLETS,
  niceStep,
  fmtTickValue,
  tooltipLines,
} from "./perf.js";

const FONT = '12px system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif';
const BOLD_FONT = 'bold 11px system-ui, -apple-system, "Segoe UI", Roboto, Arial, sans-serif';
const MONO = '11px ui-monospace, SFMono-Regular, Consolas, "Liberation Mono", Menlo, monospace';

function pad2(n) {
  return n < 10 ? "0" + n : "" + n;
}

function partsUTC(ts) {
  const d = new Date(ts * 1000);
  return {
    y: d.getUTCFullYear(), mo: d.getUTCMonth() + 1, d: d.getUTCDate(),
    h: d.getUTCHours(), mi: d.getUTCMinutes(), s: d.getUTCSeconds(),
  };
}

export class PerfChart {
  constructor(canvas, handlers = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.onSelect = handlers.onSelect || (() => {});
    this.onZoomChange = handlers.onZoomChange || (() => {});

    this.dpr = 1;
    this.cssW = 0;
    this.cssH = 0;

    this.data = null;
    this.items = [];
    this.selectedPallet = PERF_ALL_PALLETS;
    this.showAll = true;
    this.windowN = 10;
    this.showMa = true;

    this.zoom = null;      // [t0, t1] или null (автомасштаб)
    this.domain = null;
    this.view = null;
    this.rect = null;
    this.screenPoints = [];
    this.hover = null;     // {it, x, y} — подсказка мыши
    this.selected = null;

    this.pointers = new Map();
    this.gesture = null;

    this._onDown = this._onDown.bind(this);
    this._onMove = this._onMove.bind(this);
    this._onUp = this._onUp.bind(this);
    this._onLeave = this._onLeave.bind(this);
    this._onWheel = this._onWheel.bind(this);
    this._onDblClick = this._onDblClick.bind(this);
    this._onKey = this._onKey.bind(this);
    this._bind();
    this._observe();
  }

  _bind() {
    const c = this.canvas;
    c.addEventListener("pointerdown", this._onDown);
    c.addEventListener("pointermove", this._onMove);
    c.addEventListener("pointerup", this._onUp);
    c.addEventListener("pointercancel", this._onUp);
    c.addEventListener("pointerleave", this._onLeave);
    c.addEventListener("wheel", this._onWheel, { passive: false });
    c.addEventListener("dblclick", this._onDblClick);
    c.addEventListener("keydown", this._onKey);
  }

  _observe() {
    const wrap = this.canvas.parentElement;
    if (wrap && typeof ResizeObserver !== "undefined") {
      this._ro = new ResizeObserver(() => this.resize());
      this._ro.observe(wrap);
    }
    window.addEventListener("resize", () => this.resize());
  }

  resize() {
    const wrap = this.canvas.parentElement;
    if (!wrap) return;
    const w = Math.max(0, Math.floor(wrap.clientWidth));
    const h = Math.max(0, Math.floor(wrap.clientHeight));
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    if (w === this.cssW && h === this.cssH && dpr === this.dpr) return;
    this.cssW = w;
    this.cssH = h;
    this.dpr = dpr;
    if (w > 0 && h > 0) {
      this.canvas.width = Math.round(w * dpr);
      this.canvas.height = Math.round(h * dpr);
    }
    this.redraw();
  }

  // ---------- данные ----------

  _filterItems() {
    const all = (this.data && Array.isArray(this.data.items)) ? this.data.items : [];
    if (this.showAll || !this.selectedPallet || this.selectedPallet === PERF_ALL_PALLETS) {
      this.items = all;
    } else {
      this.items = all.filter((it) => it.pallet === this.selectedPallet);
    }
  }

  setDataset(data, opts = {}) {
    this.data = data || null;
    this.selectedPallet = opts.selectedPallet || PERF_ALL_PALLETS;
    this.showAll = this.selectedPallet === PERF_ALL_PALLETS;
    if (opts.windowN != null) this.windowN = opts.windowN;
    if (opts.showMa != null) this.showMa = !!opts.showMa;
    this.zoom = null;
    this.hover = null;
    this.selected = null;
    this.items = [];
    this._filterItems();
    this.redraw();
  }

  setPallet(pallet) {
    this.selectedPallet = pallet || PERF_ALL_PALLETS;
    this.showAll = this.selectedPallet === PERF_ALL_PALLETS;
    this.zoom = null;
    this.hover = null;
    this._filterItems();
    this.redraw();
  }

  setWindow(n) {
    this.windowN = n;
    this.redraw();
  }

  setShowMa(show) {
    this.showMa = !!show;
    this.redraw();
  }

  setSelected(item) {
    this.selected = item || null;
    this.redraw();
  }

  clear() {
    this.data = null;
    this.items = [];
    this.zoom = null;
    this.hover = null;
    this.selected = null;
    this.redraw();
  }

  // ---------- масштаб ----------

  _setZoomInternal(a, b) {
    const dom = this.domain;
    let z = null;
    if (dom && (b - a) < (dom[1] - dom[0]) * 0.999) z = [a, b];
    const old = this.zoom;
    let changed;
    if (!old && !z) changed = false;
    else if (!old || !z) changed = true;
    else changed = Math.abs(old[0] - z[0]) > 1e-9 || Math.abs(old[1] - z[1]) > 1e-9;
    this.zoom = z;
    if (changed) this.onZoomChange(this.zoom);
  }

  _zoomAt(tAt, factor) {
    if (!this.view || !this.domain) return;
    const [t0, t1] = this.view;
    const [d0, d1] = this.domain;
    const domSpan = d1 - d0;
    let new0 = tAt - (tAt - t0) * factor;
    let new1 = tAt + (t1 - tAt) * factor;
    const minSpan = Math.max(10.0, domSpan * 0.005);
    if (new1 - new0 < minSpan) {
      const mid = (new0 + new1) / 2;
      new0 = mid - minSpan / 2;
      new1 = mid + minSpan / 2;
    }
    if (new0 < d0) { new1 += d0 - new0; new0 = d0; }
    if (new1 > d1) { new0 -= new1 - d1; new1 = d1; }
    new0 = Math.max(new0, d0);
    new1 = Math.min(new1, d1);
    this._setZoomInternal(new0, new1);
    this.redraw();
  }

  zoomBy(factor) {
    if (!this.view || !this.domain) return;
    this._zoomAt((this.view[0] + this.view[1]) / 2, factor);
  }

  resetZoom() {
    if (this.zoom === null) return;
    this.zoom = null;
    this.hover = null;
    this.onZoomChange(null);
    this.redraw();
  }

  // ---------- отрисовка ----------

  redraw() {
    const ctx = this.ctx;
    const cw = this.cssW;
    const ch = this.cssH;
    if (!ctx || cw < 10 || ch < 10) return;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, cw, ch);
    this.screenPoints = [];
    this.domain = null;
    this.view = null;
    this.rect = null;

    const data = this.data;
    if (!data || !this.items.length) return;

    // --- диапазон времени ---
    let dmin = Infinity;
    let dmax = -Infinity;
    for (const it of this.items) {
      if (it.x < dmin) dmin = it.x;
      if (it.x > dmax) dmax = it.x;
    }
    if (dmax - dmin < 1e-6) { dmin -= 30; dmax += 30; }
    const pad = (dmax - dmin) * 0.03;
    const dom0 = dmin - pad;
    const dom1 = dmax + pad;
    this.domain = [dom0, dom1];
    if (this.zoom) {
      const z0 = Math.max(this.zoom[0], dom0);
      const z1 = Math.min(this.zoom[1], dom1);
      if (z1 - z0 >= 5.0) this.zoom = [z0, z1];
      else this.zoom = null;
    }
    const view = this.zoom ? this.zoom : [dom0, dom1];
    this.view = view;
    const t0 = view[0];
    const t1 = view[1];

    // --- прямоугольник графика ---
    const compact = cw < 430;
    const left = compact ? 44 : 54;
    const right = compact ? 10 : 16;
    const top = 34;
    const bottom = compact ? 30 : 34;
    const x0 = left;
    const y0 = top;
    const x1 = cw - right;
    const y1 = ch - bottom;
    if (x1 - x0 < 60 || y1 - y0 < 50) return;
    this.rect = { x0, y0, x1, y1 };

    const sx = (t) => x0 + (t - t0) / (t1 - t0) * (x1 - x0);

    const visible = [];
    for (const it of this.items) {
      if (t0 <= it.x && it.x <= t1) visible.push(it);
    }

    // --- шкала Y ---
    let vmax = 0;
    for (const it of visible) if (it.speed > vmax) vmax = it.speed;
    if (!(vmax > 0)) vmax = 100.0;
    let ytop = vmax * 1.05;
    const step = niceStep(ytop / 6.0);
    ytop = Math.ceil(ytop / step - 1e-9) * step;
    if (!(ytop > 0)) ytop = step;

    const sy = (v) => y1 - (Math.max(0, Math.min(v, ytop)) / ytop) * (y1 - y0);

    ctx.lineWidth = 1;
    ctx.font = FONT;
    ctx.fillStyle = "#4a4f57";
    ctx.textAlign = "left";
    ctx.textBaseline = "alphabetic";
    ctx.fillText("коробок/час", x0, y0 - 20);

    // --- подписи шкалы Y ---
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    for (let k = 0; k < 60; k++) {
      const v = k * step;
      if (v > ytop + step * 1e-6) break;
      const py = sy(v);
      if (v > 0) {
        ctx.strokeStyle = "#e8e8e8";
        ctx.beginPath();
        ctx.moveTo(x0, py);
        ctx.lineTo(x1, py);
        ctx.stroke();
      }
      ctx.fillStyle = "#4a4f57";
      ctx.fillText(fmtTickValue(v), x0 - 8, py);
    }

    // --- подписи шкалы X ---
    const span = t1 - t0;
    const candidates = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600,
      7200, 10800, 14400, 21600, 43200, 86400, 172800, 604800];
    let tstep = candidates[candidates.length - 1];
    for (const s of candidates) {
      if (span / s <= 8) { tstep = s; break; }
    }

    const a = partsUTC(t0);
    const b = partsUTC(t1);
    const sameDay = a.y === b.y && a.mo === b.mo && a.d === b.d;
    let tfmt;
    if (sameDay) tfmt = span < 180 ? "hms" : "hm";
    else if (span < 3 * 86400) tfmt = "dmhm";
    else tfmt = "dm";

    const fmtTick = (tick) => {
      const p = partsUTC(tick);
      if (tfmt === "hms") return `${pad2(p.h)}:${pad2(p.mi)}:${pad2(p.s)}`;
      if (tfmt === "hm") return `${pad2(p.h)}:${pad2(p.mi)}`;
      if (tfmt === "dmhm") return `${pad2(p.d)}.${pad2(p.mo)} ${pad2(p.h)}:${pad2(p.mi)}`;
      return `${pad2(p.d)}.${pad2(p.mo)}`;
    };

    let firstTick;
    if (tstep >= 86400) {
      firstTick = Math.floor(t0 / 86400) * 86400;
      while (firstTick < t0 - 1e-6) firstTick += tstep;
    } else {
      firstTick = Math.ceil(t0 / tstep) * tstep;
    }
    ctx.font = FONT;
    ctx.fillStyle = "#4a4f57";
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    for (let tick = firstTick, guard = 0; tick <= t1 + 1e-6 && guard < 30; tick += tstep, guard++) {
      const px = sx(tick);
      ctx.strokeStyle = "#e8e8e8";
      ctx.beginPath();
      ctx.moveTo(px, y0);
      ctx.lineTo(px, y1);
      ctx.stroke();
      ctx.fillStyle = "#4a4f57";
      ctx.fillText(fmtTick(tick), px, y1 + 8);
    }

    // --- границы паллет ---
    if (this.showAll && Array.isArray(data.order) && data.palletStartTs) {
      let lastLblX = -1e9;
      for (const p of data.order) {
        const pt = data.palletStartTs.get(p);
        if (pt == null || !(t0 <= pt && pt <= t1)) continue;
        const px = sx(pt);
        const color = (data.colorMap && data.colorMap.get(p)) || "#333333";
        ctx.save();
        ctx.strokeStyle = color;
        ctx.lineWidth = 1;
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(px, y0);
        ctx.lineTo(px, y1);
        ctx.stroke();
        ctx.restore();
        if (px - lastLblX >= 32) {
          ctx.font = BOLD_FONT;
          ctx.fillStyle = color;
          ctx.textAlign = "left";
          ctx.textBaseline = "alphabetic";
          ctx.fillText(`П${(data.palletNumbers && data.palletNumbers.get(p)) || 0}`, px + 3, y0 - 8);
          lastLblX = px;
        }
      }
    }

    // --- оси ---
    ctx.strokeStyle = "#555555";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x0, y0);
    ctx.lineTo(x0, y1);
    ctx.lineTo(x1, y1);
    ctx.stroke();

    // --- точки коробок ---
    const r = 2.8;
    for (const it of visible) {
      const px = sx(it.x);
      const py = sy(it.speed);
      const color = (data.colorMap && data.colorMap.get(it.pallet)) || "#333333";
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(px, py, r, 0, Math.PI * 2);
      ctx.fill();
      this.screenPoints.push({ px, py, it });
    }

    // --- скользящее среднее ---
    if (this.showMa) {
      const byPallet = new Map();
      for (const it of visible) {
        let arr = byPallet.get(it.pallet);
        if (!arr) { arr = []; byPallet.set(it.pallet, arr); }
        arr.push(it);
      }
      ctx.lineWidth = 2.3;
      ctx.lineJoin = "round";
      ctx.lineCap = "round";
      for (const [p, arr] of byPallet) {
        if (arr.length < 2) continue;
        ctx.strokeStyle = (data.colorMap && data.colorMap.get(p)) || "#333333";
        ctx.beginPath();
        for (let i = 0; i < arr.length; i++) {
          const px = sx(arr[i].x);
          const py = sy(arr[i].ma == null ? arr[i].speed : arr[i].ma);
          if (i === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        }
        ctx.stroke();
      }
    }

    // --- выбранная точка ---
    if (this.selected) {
      let sp = null;
      for (const q of this.screenPoints) {
        if (q.it === this.selected) { sp = q; break; }
      }
      if (sp) {
        ctx.save();
        ctx.lineWidth = 3;
        ctx.strokeStyle = "rgba(255,255,255,0.92)";
        ctx.beginPath();
        ctx.arc(sp.px, sp.py, 6.5, 0, Math.PI * 2);
        ctx.stroke();
        ctx.lineWidth = 1.6;
        ctx.strokeStyle = "#111111";
        ctx.beginPath();
        ctx.arc(sp.px, sp.py, 6.5, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      }
    }

    // --- подсказка при наведении мыши ---
    if (this.hover && this.hover.it && !this.gesture) {
      let sp = null;
      for (const q of this.screenPoints) {
        if (q.it === this.hover.it) { sp = q; break; }
      }
      if (sp) {
        const lines = tooltipLines(this.hover.it, this.windowN, data.palletNumbers || new Map());
        ctx.font = MONO;
        let maxW = 0;
        for (const line of lines) {
          const w = ctx.measureText(line).width;
          if (w > maxW) maxW = w;
        }
        const lineH = 15;
        const boxW = Math.ceil(maxW) + 16;
        const boxH = lines.length * lineH + 12;
        const mx = this.hover.x;
        const my = this.hover.y;
        let tx = mx + 14;
        let ty = my + 14;
        if (tx + boxW > cw - 4) tx = mx - 14 - boxW;
        if (tx < 4) tx = 4;
        if (ty + boxH > ch - 4) ty = my - 14 - boxH;
        if (ty < 4) ty = 4;
        if (tx + boxW > cw - 4) tx = Math.max(4, cw - 4 - boxW);
        if (ty + boxH > ch - 4) ty = Math.max(4, ch - 4 - boxH);

        ctx.save();
        const rr = 4;
        ctx.beginPath();
        ctx.moveTo(tx + rr, ty);
        ctx.arcTo(tx + boxW, ty, tx + boxW, ty + boxH, rr);
        ctx.arcTo(tx + boxW, ty + boxH, tx, ty + boxH, rr);
        ctx.arcTo(tx, ty + boxH, tx, ty, rr);
        ctx.arcTo(tx, ty, tx + boxW, ty, rr);
        ctx.closePath();
        ctx.fillStyle = "#fffbe6";
        ctx.fill();
        ctx.strokeStyle = "#777777";
        ctx.lineWidth = 1;
        ctx.stroke();
        ctx.fillStyle = "#111111";
        ctx.font = MONO;
        ctx.textAlign = "left";
        ctx.textBaseline = "top";
        for (let i = 0; i < lines.length; i++) {
          ctx.fillText(lines[i], tx + 8, ty + 6 + i * lineH);
        }
        ctx.restore();
      }
    }
  }

  // ---------- события ----------

  _pos(e) {
    const r = this.canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  _findNearest(x, y, threshold) {
    let best = null;
    let bestD2 = threshold * threshold;
    for (const sp of this.screenPoints) {
      const dx = sp.px - x;
      const dy = sp.py - y;
      const d2 = dx * dx + dy * dy;
      if (d2 <= bestD2) {
        bestD2 = d2;
        best = sp;
      }
    }
    return best;
  }

  _onDown(e) {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (!this.view || !this.rect) return;
    try { this.canvas.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    const p = this._pos(e);
    this.pointers.set(e.pointerId, p);
    this.hover = null;

    if (this.pointers.size === 1) {
      this.gesture = {
        type: "tap",
        pointerId: e.pointerId,
        pointerType: e.pointerType || "mouse",
        startX: p.x,
        startY: p.y,
        startTime: (typeof performance !== "undefined" ? performance.now() : Date.now()),
        viewStart: [this.view[0], this.view[1]],
        moved: false,
      };
    } else if (this.pointers.size === 2) {
      const pts = Array.from(this.pointers.values());
      const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      const midX = (pts[0].x + pts[1].x) / 2;
      this.gesture = {
        type: "pinch",
        dist0: Math.max(1, dist),
        midX0: midX,
        viewStart: [this.view[0], this.view[1]],
        moved: true,
      };
    }
    e.preventDefault();
  }

  _onMove(e) {
    const p = this._pos(e);
    if (this.pointers.has(e.pointerId)) this.pointers.set(e.pointerId, p);

    // наведение мыши без нажатия
    if (e.pointerType === "mouse" && !this.gesture) {
      const hit = this._findNearest(p.x, p.y, 14);
      if (hit) {
        this.hover = { it: hit.it, x: p.x, y: p.y };
        this.redraw();
      } else if (this.hover) {
        this.hover = null;
        this.redraw();
      }
      return;
    }

    const g = this.gesture;
    if (!g || !this.rect || !this.domain || !this.view) return;

    if (g.type === "pinch" && this.pointers.size >= 2) {
      const pts = Array.from(this.pointers.values());
      const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      const midX = (pts[0].x + pts[1].x) / 2;
      const [d0, d1] = this.domain;
      const domainSpan = d1 - d0;
      const [s0, s1] = g.viewStart;
      const span0 = s1 - s0;
      const width = this.rect.x1 - this.rect.x0;
      if (width <= 0 || span0 <= 0) return;
      const tMid = s0 + (g.midX0 - this.rect.x0) / width * span0;
      let newSpan = span0 * (g.dist0 / Math.max(1, dist));
      const minSpan = Math.max(10, domainSpan * 0.005);
      if (newSpan < minSpan) newSpan = minSpan;
      if (newSpan > domainSpan) newSpan = domainSpan;
      let new0 = tMid - (tMid - s0) / span0 * newSpan;
      let new1 = new0 + newSpan;
      const shift = -(midX - g.midX0) / width * newSpan;
      new0 += shift;
      new1 += shift;
      if (new0 < d0) { new1 += d0 - new0; new0 = d0; }
      if (new1 > d1) { new0 -= new1 - d1; new1 = d1; }
      new0 = Math.max(new0, d0);
      new1 = Math.min(new1, d1);
      this._setZoomInternal(new0, new1);
      this.redraw();
      e.preventDefault();
      return;
    }

    if (g.type === "tap" && g.pointerId === e.pointerId) {
      const dxTotal = p.x - g.startX;
      const dyTotal = p.y - g.startY;
      if (!g.moved && Math.hypot(dxTotal, dyTotal) > 8) g.moved = true;
      if (g.moved) {
        const [d0, d1] = this.domain;
        const domainSpan = d1 - d0;
        const [s0, s1] = g.viewStart;
        const span0 = s1 - s0;
        const width = this.rect.x1 - this.rect.x0;
        const zoomed = span0 < domainSpan * 0.999;
        if (zoomed && width > 0) {
          let new0 = s0 - (p.x - g.startX) / width * span0;
          let new1 = new0 + span0;
          if (new0 < d0) { new1 += d0 - new0; new0 = d0; }
          if (new1 > d1) { new0 -= new1 - d1; new1 = d1; }
          new0 = Math.max(new0, d0);
          new1 = Math.min(new1, d1);
          this._setZoomInternal(new0, new1);
          this.redraw();
        }
        e.preventDefault();
      }
    }
  }

  _onUp(e) {
    const g = this.gesture;
    this.pointers.delete(e.pointerId);
    try { this.canvas.releasePointerCapture(e.pointerId); } catch (err) { /* ignore */ }

    if (g && g.type === "tap" && g.pointerId === e.pointerId) {
      this.gesture = null;
      if (!g.moved && e.type === "pointerup") {
        const now = (typeof performance !== "undefined" ? performance.now() : Date.now());
        if (now - g.startTime < 800) {
          const threshold = g.pointerType === "mouse" ? 14 : 24;
          const hit = this._findNearest(g.startX, g.startY, threshold);
          this.onSelect(hit ? hit.it : null);
        }
      }
    } else if (g && g.type === "pinch" && this.pointers.size < 2) {
      this.gesture = null;
    }
    if (this.pointers.size === 0) this.gesture = null;
  }

  _onLeave(e) {
    if (e.pointerType === "mouse" && !this.gesture && this.hover) {
      this.hover = null;
      this.redraw();
    }
  }

  _onWheel(e) {
    if (!this.view || !this.rect || !this.domain || !e.deltaY) return;
    const p = this._pos(e);
    if (p.x < this.rect.x0 || p.x > this.rect.x1) return;
    e.preventDefault();
    const [t0, t1] = this.view;
    const tAt = t0 + (p.x - this.rect.x0) / (this.rect.x1 - this.rect.x0) * (t1 - t0);
    const factor = e.deltaY < 0 ? 0.8 : 1.25;
    this._zoomAt(tAt, factor);
  }

  _onDblClick(e) {
    if (this.zoom !== null) {
      e.preventDefault();
      this.resetZoom();
    }
  }

  _onKey(e) {
    if (!this.view || !this.domain) return;
    const [t0, t1] = this.view;
    const [d0, d1] = this.domain;
    const span = t1 - t0;
    if (e.key === "+" || e.key === "=") {
      e.preventDefault();
      this.zoomBy(0.8);
    } else if (e.key === "-" || e.key === "_") {
      e.preventDefault();
      this.zoomBy(1.25);
    } else if (e.key === "0") {
      e.preventDefault();
      this.resetZoom();
    } else if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && this.zoom) {
      e.preventDefault();
      const dir = e.key === "ArrowLeft" ? -1 : 1;
      const shift = dir * span * 0.15;
      let new0 = t0 + shift;
      let new1 = t1 + shift;
      if (new0 < d0) { new1 += d0 - new0; new0 = d0; }
      if (new1 > d1) { new0 -= new1 - d1; new1 = d1; }
      this._setZoomInternal(new0, new1);
      this.redraw();
    }
  }
}
