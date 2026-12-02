/* Follow a photo the player takes. Its offset from the center is the flight direction. */
const Gesture = (() => {
  const SEARCH_W = 160;
  const TEMPLATE = 36;

  let shown = false;
  let live = false;
  let running = false;
  let starting = false;
  let generation = 0;
  let stream = null;
  let target = null;
  let held = null;
  let heldAt = 0;
  let frameError = "";
  let lastSent = { right: 0, forward: 0 };
  let lastSentAt = 0;
  const scratch = document.createElement("canvas");

  const video = () => document.getElementById("gesture-video");
  const statusEl = () => document.getElementById("gesture-status");
  const camButton = () => document.getElementById("gesture-cam");
  const shotButton = () => document.getElementById("gesture-shot");
  const photoEl = () => document.getElementById("gesture-photo");

  function frameOf(cam) {
    const height = Math.max(1, Math.round(SEARCH_W * cam.videoHeight / cam.videoWidth));
    scratch.width = SEARCH_W;
    scratch.height = height;
    const ctx = scratch.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(cam, 0, 0, SEARCH_W, height);
    return ctx.getImageData(0, 0, SEARCH_W, height);
  }

  function showPhoto(data) {
    const photo = photoEl();
    if (!photo) return;
    const ctx = photo.getContext("2d");
    const image = new ImageData(data, TEMPLATE, TEMPLATE);
    const little = document.createElement("canvas");
    little.width = TEMPLATE;
    little.height = TEMPLATE;
    little.getContext("2d").putImageData(image, 0, 0);
    photo.width = 72;
    photo.height = 72;
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(little, 0, 0, 72, 72);
    photo.hidden = false;
  }

  function takePhoto() {
    const cam = video();
    if (!running || !cam || !cam.videoWidth) return;
    const frame = frameOf(cam);
    const x0 = Math.round((frame.width - TEMPLATE) / 2);
    const y0 = Math.round((frame.height - TEMPLATE) / 2);
    const data = new Uint8ClampedArray(TEMPLATE * TEMPLATE * 4);
    for (let y = 0; y < TEMPLATE; y++) {
      const src = ((y0 + y) * frame.width + x0) * 4;
      data.set(frame.data.subarray(src, src + TEMPLATE * 4), y * TEMPLATE * 4);
    }
    target = { data, width: frame.width, height: frame.height };
    held = null;
    showPhoto(data);
    const el = statusEl();
    if (el) el.textContent = "写真を撮りました。それを動かすと、その方向へ進みます";
  }

  function findPhoto(cam) {
    const frame = frameOf(cam);
    if (!target || frame.width !== target.width || frame.height !== target.height) return null;
    const pix = frame.data;
    const tpl = target.data;
    let best = Infinity;
    let bx = 0;
    let by = 0;
    const samples = (TEMPLATE / 2) * (TEMPLATE / 2);
    for (let y = 0; y <= frame.height - TEMPLATE; y += 4) {
      for (let x = 0; x <= frame.width - TEMPLATE; x += 4) {
        let sad = 0;
        for (let ty = 0; ty < TEMPLATE; ty += 2) {
          for (let tx = 0; tx < TEMPLATE; tx += 2) {
            const i = ((y + ty) * frame.width + (x + tx)) * 4;
            const j = (ty * TEMPLATE + tx) * 4;
            sad += Math.abs(pix[i] - tpl[j]) + Math.abs(pix[i + 1] - tpl[j + 1]) + Math.abs(pix[i + 2] - tpl[j + 2]);
          }
        }
        if (sad < best) {
          best = sad;
          bx = x;
          by = y;
        }
      }
    }
    if (best / (samples * 3) > 40) return null;
    return { x: (bx + TEMPLATE / 2) / frame.width, y: (by + TEMPLATE / 2) / frame.height };
  }

  function aimOf(spot) {
    if (!spot) return { right: 0, forward: 0, seen: false };
    // Raw image x grows to the viewer's left, because the camera faces them.
    const rx = (0.5 - spot.x) * 2;
    const fy = (0.5 - spot.y) * 2;
    const mag = Math.hypot(rx, fy);
    if (mag < 0.18) return { right: 0, forward: 0, seen: true, spot };
    const strength = Math.min(1, (mag - 0.18) / 0.75);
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
    ctx.strokeStyle = "rgba(255,255,255,0.35)";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(box.left + box.width / 2, box.top + box.height / 2, 18, 0, Math.PI * 2);
    ctx.stroke();
    if (!target) {
      const side = box.width * (TEMPLATE / SEARCH_W);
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
    if (!target) text = "真ん中の枠に入れて、「写真を撮る」を押してください";
    else if (frameError) text = frameError;
    else if (!aim.seen) text = "撮ったものが見えません";
    else if (!aim.right && !aim.forward) text = "撮ったものが中央にあります";
    else text = "撮ったものの方向へ進みます";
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
        const spot = findPhoto(cam);
        if (spot) {
          held = spot;
          heldAt = performance.now();
        }
        const fresh = held && performance.now() - heldAt < 250 ? held : null;
        aim = aimOf(fresh);
        paint(fresh);
      } catch (e) {
        frameError = "写真を読めませんでした。カメラを入れ直してください";
        paint(null);
      }
    } else {
      if (cam && cam.readyState < 2) frameError = "カメラの映像がまだ来ていません";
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
    const photo = photoEl();
    if (photo) photo.hidden = true;
    target = null;
    held = null;
    frameError = "";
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
    target = null;
    held = null;
    frameError = "";
    running = true;
    starting = false;
    if (button) {
      button.disabled = false;
      button.textContent = "カメラをオフ";
    }
    const shot = shotButton();
    if (shot) shot.disabled = false;
    if (el) el.textContent = "真ん中の枠に入れて、「写真を撮る」を押してください";
    setTimeout(tick, 90);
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
  if (shot) shot.addEventListener("click", takePhoto);
  window.addEventListener("pagehide", stop);

  return { setVisible, stop };
})();
window.Gesture = Gesture;
