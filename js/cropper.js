// Interactive Scan Image Cropper, Whiteout Masker & Marker Stamp Canvas

export class ScanCropper {
  constructor(canvas, { onSelectionChange } = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.onSelectionChange = onSelectionChange || (() => {});

    this.image = null;
    this.tool = "crop"; // "crop" | "mask" | "stamp"
    this.stampLabel = "ア";
    this.masks = []; // { x, y, w, h }
    this.stamps = []; // { x, y, label }
    this.history = []; // undo stack: { kind: "mask" | "stamp" }
    this.cropRect = null; // { x, y, w, h } in image coordinates

    this.dragging = false;
    this.startPt = null;
    this.currentPt = null;

    this.bindEvents();
  }

  setTool(tool) {
    this.tool = tool;
  }

  setStampLabel(label) {
    this.stampLabel = label;
  }

  loadImage(img) {
    this.image = img;
    this.masks = [];
    this.stamps = [];
    this.history = [];
    this.cropRect = null;
    this.canvas.width = img.naturalWidth || img.width;
    this.canvas.height = img.naturalHeight || img.height;
    this.render();
    this.onSelectionChange(null);
  }

  clearSelection() {
    this.cropRect = null;
    this.render();
    this.onSelectionChange(null);
  }

  undoAnnotation() {
    const last = this.history.pop();
    if (!last) return;
    if (last.kind === "mask") this.masks.pop();
    if (last.kind === "stamp") this.stamps.pop();
    this.render();
  }

  getCanvasPoint(e) {
    const rect = this.canvas.getBoundingClientRect();
    const scaleX = this.canvas.width / rect.width;
    const scaleY = this.canvas.height / rect.height;
    const clientX = e.touches ? e.touches[0].clientX : e.clientX;
    const clientY = e.touches ? e.touches[0].clientY : e.clientY;
    return {
      x: Math.max(0, Math.min(this.canvas.width, (clientX - rect.left) * scaleX)),
      y: Math.max(0, Math.min(this.canvas.height, (clientY - rect.top) * scaleY))
    };
  }

  normalizeRect(a, b) {
    const x = Math.min(a.x, b.x);
    const y = Math.min(a.y, b.y);
    const w = Math.abs(b.x - a.x);
    const h = Math.abs(b.y - a.y);
    return { x, y, w, h };
  }

  bindEvents() {
    const onDown = (e) => {
      if (!this.image) return;
      e.preventDefault();
      const pt = this.getCanvasPoint(e);
      if (this.tool === "stamp") {
        this.stamps.push({ x: pt.x, y: pt.y, label: this.stampLabel });
        this.history.push({ kind: "stamp" });
        this.render();
        return;
      }
      this.dragging = true;
      this.startPt = pt;
      this.currentPt = pt;
      this.render();
    };

    const onMove = (e) => {
      if (!this.dragging || !this.image) return;
      e.preventDefault();
      this.currentPt = this.getCanvasPoint(e);
      this.render();
    };

    const onUp = () => {
      if (!this.dragging || !this.image) return;
      this.dragging = false;
      const rect = this.normalizeRect(this.startPt, this.currentPt);
      if (rect.w > 8 && rect.h > 8) {
        if (this.tool === "crop") {
          this.cropRect = rect;
          this.onSelectionChange(rect);
        } else if (this.tool === "mask") {
          this.masks.push(rect);
          this.history.push({ kind: "mask" });
        }
      }
      this.startPt = null;
      this.currentPt = null;
      this.render();
    };

    this.canvas.addEventListener("mousedown", onDown);
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);

    this.canvas.addEventListener("touchstart", onDown, { passive: false });
    window.addEventListener("touchmove", onMove, { passive: false });
    window.addEventListener("touchend", onUp);
  }

  drawAnnotations(ctx) {
    // Whiteout answer masks
    ctx.save();
    ctx.fillStyle = "#ffffff";
    ctx.strokeStyle = "#cbd5e1";
    ctx.lineWidth = Math.max(2, this.canvas.width * 0.002);
    for (const m of this.masks) {
      ctx.fillRect(m.x, m.y, m.w, m.h);
      ctx.strokeRect(m.x, m.y, m.w, m.h);
    }

    // Marker stamps (ア, イ, ①, ② ...)
    const radius = Math.max(18, Math.round(Math.min(this.canvas.width, this.canvas.height) * 0.024));
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.font = `900 ${Math.round(radius * 1.15)}px sans-serif`;
    for (const s of this.stamps) {
      ctx.beginPath();
      ctx.arc(s.x, s.y, radius, 0, Math.PI * 2);
      ctx.fillStyle = "#ef4444";
      ctx.fill();
      ctx.lineWidth = Math.max(3, radius * 0.16);
      ctx.strokeStyle = "#ffffff";
      ctx.stroke();
      ctx.fillStyle = "#ffffff";
      ctx.fillText(s.label, s.x, s.y + 1);
    }
    ctx.restore();
  }

  render() {
    if (!this.image) return;
    const ctx = this.ctx;
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    ctx.drawImage(this.image, 0, 0, this.canvas.width, this.canvas.height);
    this.drawAnnotations(ctx);

    // Draw active drag preview
    if (this.dragging && this.startPt && this.currentPt) {
      const r = this.normalizeRect(this.startPt, this.currentPt);
      ctx.save();
      if (this.tool === "mask") {
        ctx.fillStyle = "rgba(255, 255, 255, 0.85)";
        ctx.fillRect(r.x, r.y, r.w, r.h);
        ctx.strokeStyle = "#ef4444";
        ctx.lineWidth = Math.max(3, this.canvas.width * 0.003);
        ctx.strokeRect(r.x, r.y, r.w, r.h);
      } else if (this.tool === "crop") {
        ctx.fillStyle = "rgba(28, 176, 246, 0.2)";
        ctx.fillRect(r.x, r.y, r.w, r.h);
        ctx.strokeStyle = "#1cb0f6";
        ctx.lineWidth = Math.max(4, this.canvas.width * 0.004);
        ctx.strokeRect(r.x, r.y, r.w, r.h);
      }
      ctx.restore();
    } else if (this.cropRect) {
      const r = this.cropRect;
      ctx.save();
      // Dim outside area
      ctx.fillStyle = "rgba(15, 23, 42, 0.42)";
      ctx.fillRect(0, 0, this.canvas.width, r.y);
      ctx.fillRect(0, r.y + r.h, this.canvas.width, this.canvas.height - (r.y + r.h));
      ctx.fillRect(0, r.y, r.x, r.h);
      ctx.fillRect(r.x + r.w, r.y, this.canvas.width - (r.x + r.w), r.h);
      ctx.strokeStyle = "#1cb0f6";
      ctx.lineWidth = Math.max(4, this.canvas.width * 0.004);
      ctx.strokeRect(r.x, r.y, r.w, r.h);
      ctx.restore();
    }
  }

  /**
   * Exports the cropped region (or entire image if no crop selected) with masks & stamps baked in.
   * Automatically resizes long edge to <= maxEdge to keep GitHub uploads snappy.
   */
  exportCroppedDataUrl({ maxEdge = 1000, mimeType = "image/png" } = {}) {
    if (!this.image) throw new Error("スキャン画像が読み込まれていません。");
    const rect = this.cropRect || { x: 0, y: 0, w: this.canvas.width, h: this.canvas.height };

    // Bake image + annotations onto clean offscreen canvas first
    const full = document.createElement("canvas");
    full.width = this.canvas.width;
    full.height = this.canvas.height;
    const fctx = full.getContext("2d");
    fctx.drawImage(this.image, 0, 0, full.width, full.height);
    this.drawAnnotations(fctx);

    const scale = Math.min(1, maxEdge / Math.max(rect.w, rect.h));
    const outW = Math.max(1, Math.round(rect.w * scale));
    const outH = Math.max(1, Math.round(rect.h * scale));

    const out = document.createElement("canvas");
    out.width = outW;
    out.height = outH;
    const octx = out.getContext("2d");
    octx.fillStyle = "#ffffff";
    octx.fillRect(0, 0, outW, outH);
    octx.drawImage(full, rect.x, rect.y, rect.w, rect.h, 0, 0, outW, outH);

    return out.toDataURL(mimeType, 0.9);
  }
}
