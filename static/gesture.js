/* Follow a color the player picks. Where that color is, off the center, is the flight direction. */
const Gesture = (() => {
  const SEARCH_W = 160;    // the picture is shrunk to this width before searching
  const PICK = 2;          // pixels around the picked spot averaged for the color (5x5)
  const HUE_TOL = 18;      // degrees of hue still counted as the same color
  const MIN_SAT = 0.25;    // a pick paler than this has no clear color (white, gray, black)
  const MIN_VAL = 0.15;    // a pick darker than this has no clear color
  const MIN_PIXELS = 12;   // a patch smaller than this is noise, not the object
  const DEADZONE = 0.18;   // this close to the middle: stop
  const SMOOTH = 0.5;      // share of each new reading, so a shaky hand gives a steady stick
  const HOLD_MS = 250;     // keep the last spot this long when one picture misses it

  let shown = false;
  let live = false;
  let running = false;
  let starting = false;
  let generation = 0;
  let stream = null;
  let target = null;       // { h, s, v, css } of the picked color
  let held = null;
  let heldAt = 0;
  let mask = null;         // last matching pixels, for drawing
  let frameError = "";
  let notice = null;       // { text, until }: a message that stays a few seconds
  let smooth = { right: 0, forward: 0 };
  let lastSent = { right: 0, forward: 0 };
  let lastSentAt = 0;
  const scratch = document.createElement("canvas");
  const maskCanvas = document.createElement("canvas");

  const video = () => document.getElementById("gesture-video");
  const statusEl = () => document.getElementById("gesture-status");
  const camButton = () => document.getElementById("gesture-cam");
  const shotButton = () => document.getElementById("gesture-shot");
  const swatchEl = () => document.getElementById("gesture-swatch");
  const stageEl = () => document.getElementById("gesture-stage");

  function frameOf(cam) {
    const height = Math.max(1, Math.round(SEARCH_W * cam.videoHeight / cam.videoWidth));
    scratch.width = SEARCH_W;
    scratch.height = height;
    const ctx = scratch.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(cam, 0, 0, SEARCH_W, height);
    return ctx.getImageData(0, 0, SEARCH_W, height);
  }

  // Hue in degrees (0..360), saturation and value (0..1). Hue barely changes when
  // the room gets brighter or darker, so it is what we match on.
  function hsv(r, g, b) {
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const d = max - min;
    let h = 0;
    if (d > 0) {
      if (max === r) h = ((g - b) / d) % 6;
      else if (max === g) h = (b - r) / d + 2;
      else h = (r - g) / d + 4;
      h *= 60;
      if (h < 0) h += 360;
    }
    return { h, s: max ? d / max : 0, v: max / 255 };
  }

  function hueGap(a, b) {
    const d = Math.abs(a - b) % 360;
    return d > 180 ? 360 - d : d;
  }

  function matches(pix, i) {
    const c = hsv(pix[i], pix[i + 1], pix[i + 2]);
    return hueGap(c.h, target.h) <= HUE_TOL
      && c.s >= Math.max(0.2, target.s * 0.45)
      && c.v >= Math.max(0.12, target.v * 0.35);
  }

  // Remember the color around (fx, fy), each 0..1 across the raw camera picture.
  function pickAt(fx, fy) {
    const cam = video();
    if (!running || !cam || !cam.videoWidth) return;
    const frame = frameOf(cam);
    const cx = Math.round(fx * (frame.width - 1));
    const cy = Math.round(fy * (frame.height - 1));
    let r = 0, g = 0, b = 0, n = 0;
    for (let y = Math.max(0, cy - PICK); y <= Math.min(frame.height - 1, cy + PICK); y++) {
      for (let x = Math.max(0, cx - PICK); x <= Math.min(frame.width - 1, cx + PICK); x++) {
        const i = (y * frame.width + x) * 4;
        r += frame.data[i]; g += frame.data[i + 1]; b += frame.data[i + 2]; n++;
      }
    }
    r /= n; g /= n; b /= n;
    const c = hsv(r, g, b);
    if (c.s < MIN_SAT || c.v < MIN_VAL) {
      say("その場所は白・黒・灰色に近く、色で追えません。赤・青・緑・黄色など、はっきりした色のところを選んでください");
      return;
    }
    target = { ...c, css: `rgb(${Math.round(r)}, ${Math.round(g)}, ${Math.round(b)})` };
    held = { x: fx, y: fy };
    heldAt = performance.now();
    smooth = { right: 0, forward: 0 };
    const swatch = swatchEl();
    if (swatch) {
      swatch.style.background = target.css;
      swatch.hidden = false;
    }
    say("色を覚えました。その色のものを動かすと、その方向へ進みます");
  }

  function say(text) {
    notice = { text, until: performance.now() + 3000 };
    const el = statusEl();
    if (el) el.textContent = text;
  }

  // The patches of the picked color. Returns the one to follow: the patch at the
  // last spot if it is still a fair size, else the biggest. null when none.
  function findColor(cam) {
    const frame = frameOf(cam);
    const { width, height, data } = frame;
    const on = new Uint8Array(width * height);
    for (let p = 0, i = 0; p < on.length; p++, i += 4) on[p] = matches(data, i) ? 1 : 0;
    mask = { on, width, height };
    const seen = new Uint8Array(width * height);
    const stack = [];
    const blobs = [];
    for (let p = 0; p < on.length; p++) {
      if (!on[p] || seen[p]) continue;
      let count = 0, sx = 0, sy = 0;
      seen[p] = 1;
      stack.push(p);
      while (stack.length) {
        const q = stack.pop();
        const x = q % width;
        const y = (q - x) / width;
        count++; sx += x; sy += y;
        if (x > 0 && on[q - 1] && !seen[q - 1]) { seen[q - 1] = 1; stack.push(q - 1); }
        if (x < width - 1 && on[q + 1] && !seen[q + 1]) { seen[q + 1] = 1; stack.push(q + 1); }
        if (y > 0 && on[q - width] && !seen[q - width]) { seen[q - width] = 1; stack.push(q - width); }
        if (y < height - 1 && on[q + width] && !seen[q + width]) { seen[q + width] = 1; stack.push(q + width); }
      }
      if (count >= MIN_PIXELS) {
        blobs.push({ count, x: (sx / count + 0.5) / width, y: (sy / count + 0.5) / height });
      }
    }
    if (!blobs.length) return null;
    const biggest = blobs.reduce((a, b) => (b.count > a.count ? b : a));
    if (!held) return biggest;
    // Stay on the same object when a look-alike shows up elsewhere, unless it is much bigger.
    const near = blobs
      .filter((b) => b.count >= biggest.count * 0.3)
      .reduce((a, b) => (Math.hypot(b.x - held.x, b.y - held.y) < Math.hypot(a.x - held.x, a.y - held.y) ? b : a));
    return near;
  }

  function aimOf(spot) {
    if (!spot) return { right: 0, forward: 0, seen: false };
    // Raw image x grows to the viewer's left, because the camera faces them.
    const rx = (0.5 - spot.x) * 2;
    const fy = (0.5 - spot.y) * 2;
    const mag = Math.hypot(rx, fy);
    if (mag < DEADZONE) return { right: 0, forward: 0, seen: true, spot };
    const strength = Math.min(1, (mag - DEADZONE) / 0.75);
    const angle = Math.atan2(rx, fy);
    return {
      right: Math.sin(angle) * strength,
      forward: Math.cos(angle) * strength,
      seen: true,
      spot,
    };
  }

  function contentBox(cam, width, height) {
    if (!cam.videoWidth) return null;
    const scale = Math.min(width / cam.videoWidth, height / cam.videoHeight);
    const w = cam.videoWidth * scale;
    const h = cam.videoHeight * scale;
    return { left: (width - w) / 2, top: (height - h) / 2, width: w, height: h };
  }

  function paint(spot) {
    const canvas = document.getElementById("gesture-draw");
    const cam = video();
    if (!canvas || !cam) return;
    const width = canvas.clientWidth || 800;
    const height = canvas.clientHeight || 450;
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    const ctx = canvas.getContext("2d");
    ctx.clearRect(0, 0, width, height);
    const box = contentBox(cam, width, height);
    if (!box) return;
    // The pixels counted as the picked color, tinted, so the player sees what is followed.
    if (target && mask) {
      maskCanvas.width = mask.width;
      maskCanvas.height = mask.height;
      const mctx = maskCanvas.getContext("2d");
      const img = mctx.createImageData(mask.width, mask.height);
      for (let p = 0; p < mask.on.length; p++) {
        if (!mask.on[p]) continue;
        img.data[p * 4] = 61; img.data[p * 4 + 1] = 214; img.data[p * 4 + 2] = 140; img.data[p * 4 + 3] = 110;
      }
      mctx.putImageData(img, 0, 0);
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(maskCanvas, box.left, box.top, box.width, box.height);
    }
    ctx.strokeStyle = "rgba(255,255,255,0.35)";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(box.left + box.width / 2, box.top + box.height / 2, 18, 0, Math.PI * 2);
    ctx.stroke();
    if (!target) {
      const side = box.width * ((PICK * 2 + 1) / SEARCH_W) * 3;
      ctx.setLineDash([6, 5]);
      ctx.strokeRect(box.left + (box.width - side) / 2, box.top + (box.height - side) / 2, side, side);
      ctx.setLineDash([]);
    }
    if (!spot) return;
    ctx.strokeStyle = "#3dd68c";
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.arc(box.left + spot.x * box.width, box.top + spot.y * box.height, 16, 0, Math.PI * 2);
    ctx.stroke();
  }

  function showStatus(aim) {
    const el = statusEl();
    if (!el) return;
    let text;
    if (notice && performance.now() < notice.until) {
      el.textContent = notice.text;
      return;
    }
    if (!target) text = "追いかけるものを映像の中でタップするか、真ん中の枠に入れて「真ん中の色を覚える」を押してください";
    else if (frameError) text = frameError;
    else if (!aim.seen) text = "覚えた色が見えません";
    else if (!aim.right && !aim.forward) text = "覚えた色が中央にあります";
    else text = "覚えた色の方向へ進みます";
    if (live && target && aim.seen && !aim.right && !aim.forward) text += "。止まっています";
    else if (!live && target && aim.seen) text += "。離陸すると、この方向へ進みます";
    el.textContent = text;
  }

  async function send(aim) {
    if (!live || typeof post !== "function") return;
    const now = performance.now();
    const right = Math.round(aim.right * 100) / 100;
    const forward = Math.round(aim.forward * 100) / 100;
    const changed = Math.abs(right - lastSent.right) > 0.04 || Math.abs(forward - lastSent.forward) > 0.04;
    if (!changed && now - lastSentAt < 120) return;
    lastSent = { right, forward };
    lastSentAt = now;
    try { await post("/api/gesture", { right, forward }); } catch (e) { /* next tick retries */ }
  }

  function tick() {
    if (!running) return;
    const cam = video();
    let aim = { right: 0, forward: 0, seen: false };
    if (cam && cam.readyState >= 2 && cam.videoWidth > 0 && target) {
      frameError = "";
      try {
        const spot = findColor(cam);
        if (spot) {
          held = spot;
          heldAt = performance.now();
        }
        const fresh = held && performance.now() - heldAt < HOLD_MS ? held : null;
        aim = aimOf(fresh);
        if (aim.right || aim.forward) {
          smooth = {
            right: smooth.right + (aim.right - smooth.right) * SMOOTH,
            forward: smooth.forward + (aim.forward - smooth.forward) * SMOOTH,
          };
          aim = { ...aim, right: smooth.right, forward: smooth.forward };
        } else {
          smooth = { right: 0, forward: 0 };  // centered or lost: stop at once, never ease out
        }
        paint(fresh);
      } catch (e) {
        frameError = "映像を読めませんでした。カメラを入れ直してください";
        paint(null);
      }
    } else {
      if (cam && cam.readyState < 2) frameError = "カメラの映像がまだ来ていません";
      mask = null;
      paint(null);
    }
    showStatus(aim);
    send(aim);
    if (running) setTimeout(tick, 90);
  }

  async function widen(track) {
    const caps = track.getCapabilities ? track.getCapabilities() : {};
    if (!caps.zoom) return;
    try { await track.applyConstraints({ advanced: [{ zoom: caps.zoom.min }] }); } catch (e) { /* stay as it is */ }
  }

  function forget() {
    target = null;
    held = null;
    mask = null;
    frameError = "";
    notice = null;
    smooth = { right: 0, forward: 0 };
    const swatch = swatchEl();
    if (swatch) swatch.hidden = true;
  }

  function stop() {
    generation++;
    running = false;
    starting = false;
    stream && stream.getTracks().forEach((track) => track.stop());
    stream = null;
    const cam = video();
    if (cam) cam.srcObject = null;
    const view = document.getElementById("gesture-view");
    if (view) view.hidden = true;
    const button = camButton();
    if (button) {
      button.disabled = false;
      button.textContent = "カメラをオン";
    }
    const shot = shotButton();
    if (shot) shot.disabled = true;
    forget();
    paint(null);
    if (live && (lastSent.right || lastSent.forward) && typeof post === "function") {
      lastSent = { right: 0, forward: 0 };
      post("/api/gesture", { right: 0, forward: 0 });
    }
  }

  async function start() {
    if (running || starting) return;
    const mine = ++generation;
    starting = true;
    const button = camButton();
    const view = document.getElementById("gesture-view");
    const el = statusEl();
    if (button) button.disabled = true;
    if (view) view.hidden = false;
    if (el) el.textContent = "カメラを準備しています…";
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: "user", width: { ideal: 1920 }, height: { ideal: 1080 } },
      });
      await widen(stream.getVideoTracks()[0]);
    } catch (e) {
      starting = false;
      if (button) button.disabled = false;
      if (view) view.hidden = true;
      if (el) {
        el.textContent = e && e.name === "NotAllowedError"
          ? "カメラが許可されていません。ブラウザの許可を確認してください"
          : "カメラを使えませんでした";
      }
      stream && stream.getTracks().forEach((track) => track.stop());
      stream = null;
      return;
    }
    if (mine !== generation || !shown) {
      stream.getTracks().forEach((track) => track.stop());
      stream = null;
      starting = false;
      return;
    }
    const cam = video();
    cam.srcObject = stream;
    const played = cam.play();
    if (played && played.catch) played.catch(() => {});
    forget();
    running = true;
    starting = false;
    if (button) {
      button.disabled = false;
      button.textContent = "カメラをオフ";
    }
    const shot = shotButton();
    if (shot) shot.disabled = false;
    showStatus({ seen: false });
    setTimeout(tick, 90);
  }

  // A tap on the picture picks the color there. The picture is shown mirrored.
  function onTap(e) {
    const cam = video();
    const stage = stageEl();
    if (!running || !cam || !stage) return;
    const rect = stage.getBoundingClientRect();
    const box = contentBox(cam, rect.width, rect.height);
    if (!box) return;
    const sx = (e.clientX - rect.left - box.left) / box.width;
    const sy = (e.clientY - rect.top - box.top) / box.height;
    if (sx < 0 || sx > 1 || sy < 0 || sy > 1) return;
    pickAt(1 - sx, sy);
  }

  function setVisible(show, isLive) {
    shown = !!show;
    live = !!isLive && shown;
    const card = document.getElementById("gesture-card");
    if (!card) return;
    card.hidden = !shown;
    if (!shown) stop();
  }

  const button = camButton();
  if (button) button.addEventListener("click", () => (running || starting ? stop() : start()));
  const shot = shotButton();
  if (shot) shot.addEventListener("click", () => pickAt(0.5, 0.5));
  const stage = stageEl();
  if (stage) stage.addEventListener("click", onTap);
  window.addEventListener("pagehide", stop);

  return { setVisible, stop };
})();
window.Gesture = Gesture;
