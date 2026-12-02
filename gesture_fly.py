"""Fly a drone from the player's camera: the shared stick rules, and the 1-drone practice flight.

The browser sends (right, forward), each in -1..1: how far the tracked photo is
from the center of the camera picture. Both the battle ('gesture' line) and the
practice flight turn that into an rc stick, and count where the drone has gone
from it, because rc has no reply and no fixed distance.
"""

import math
import threading
import time

import tello_net

DEADZONE = 0.15    # closer to center than this: hover
RC = 35            # stick strength (-100..100) at full deflection
ASSUMED = 45       # cm/s counted at full deflection (rc 35, measured roughly; not exact)
STALE = 0.7        # s without a new aim: hover, so a closed camera cannot keep flying
LOOKAHEAD = 40     # cm checked ahead of the drone, so a glide can still brake before an edge
TICK = 0.1         # s between sticks

PRACTICE_LIMIT = 120   # cm from the takeoff spot
PRACTICE_SECONDS = 90
MIN_BATTERY = 30


def aim(right, forward) -> tuple[float, float] | None:
    """(right, forward) checked and clipped, or None when it is near the center or not a number."""
    try:
        right, forward = float(right), float(forward)
    except (TypeError, ValueError):
        return None
    if not (math.isfinite(right) and math.isfinite(forward)):
        return None
    right, forward = max(-1.0, min(1.0, right)), max(-1.0, min(1.0, forward))
    if math.hypot(right, forward) < DEADZONE:
        return None
    return right, forward


def rc_command(right, forward) -> str:
    """The stick for an aim. Strength follows how far the photo is from center. Centered is a stop."""
    a = aim(right, forward)
    if a is None:
        return "rc 0 0 0 0"
    return f"rc {round(a[0] * RC)} {round(a[1] * RC)} 0 0"


def to_map(heading: float, right: float, forward: float) -> tuple[float, float]:
    """A (right, forward) amount in the nose frame, turned onto the map (x ahead at heading 0, y right)."""
    rad = math.radians(heading)
    return (forward * math.cos(rad) - right * math.sin(rad),
            forward * math.sin(rad) + right * math.cos(rad))


def velocity(heading: float, right, forward) -> tuple[float, float]:
    """cm/s on the map that the stick for this aim is counted to give."""
    a = aim(right, forward)
    if a is None:
        return 0.0, 0.0
    return to_map(heading, a[0] * ASSUMED, a[1] * ASSUMED)


def ahead(x: float, y: float, heading: float, right, forward) -> tuple[float, float] | None:
    """The spot LOOKAHEAD cm along the aim, or None when centered."""
    a = aim(right, forward)
    if a is None:
        return None
    mag = math.hypot(*a)
    dx, dy = to_map(heading, a[0] / mag * LOOKAHEAD, a[1] / mag * LOOKAHEAD)
    return x + dx, y + dy


def label(right, forward) -> str:
    """前 / 後ろ / 右 / 左 and their mixes, for the log. Empty when centered."""
    a = aim(right, forward)
    if a is None:
        return ""
    right, forward = a
    mag = math.hypot(right, forward)
    parts = []
    if forward / mag > 0.38:
        parts.append("前")
    elif forward / mag < -0.38:
        parts.append("後ろ")
    if right / mag > 0.38:
        parts.append("右")
    elif right / mag < -0.38:
        parts.append("左")
    return "".join(parts)


class Aim:
    """The latest aim from the browser, shared between the HTTP thread and a flight thread."""

    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.clear()

    def clear(self) -> None:
        with self.lock:
            self.value = (0.0, 0.0)
            self.at = 0.0

    def set(self, right: float, forward: float) -> None:
        with self.lock:
            self.value = (right, forward)
            self.at = time.monotonic()

    def get(self) -> tuple[float, float]:
        """The aim, or (0, 0) when none came for STALE seconds."""
        with self.lock:
            if time.monotonic() - self.at > STALE:
                return 0.0, 0.0
            return self.value


class GestureFlight:
    """Practice: the player's one drone follows the photo, with no match and no opponent."""

    def __init__(self, tello_port: int) -> None:
        self.tello_port = tello_port
        self.lock = threading.Lock()
        self.aim = Aim()
        self._reset()

    def _reset(self) -> None:
        self.phase = "idle"  # idle, starting, flying, landed
        self.ip: str | None = None
        self.message = ""
        self.x = 0.0  # cm ahead of the takeoff spot (the nose at takeoff)
        self.y = 0.0  # cm to its right
        self.stop_event = threading.Event()
        self.sock = None
        self.aim.clear()

    def public(self) -> dict:
        return {"phase": self.phase, "message": self.message,
                "x": round(self.x), "y": round(self.y)}

    def set_lean(self, right: float, forward: float) -> None:
        self.aim.set(right, forward)

    def start(self, ip: str, battery) -> str | None:
        """Begin a practice flight. Returns an error message, or None if it started."""
        with self.lock:
            if self.phase in ("starting", "flying"):
                return "もう飛んでいます"
            try:
                level = int(battery)
            except (TypeError, ValueError):
                level = None
            if level is not None and level < MIN_BATTERY:
                return f"電池が{MIN_BATTERY}%未満なので離陸しません"
            self._reset()
            self.phase = "starting"
            self.ip = ip
            self.message = "離陸します…"
        threading.Thread(target=self._run, daemon=True).start()
        return None

    def land(self, reason: str = "着陸します…") -> None:
        if self.phase not in ("starting", "flying"):
            return
        self.message = reason
        self.stop_event.set()

    def shutdown(self) -> None:
        """The app is closing: land now, because the flight thread dies with it."""
        if self.phase not in ("starting", "flying"):
            return
        self.stop_event.set()
        sock = self.sock or tello_net.tello_socket(0.5)
        self.sock = sock
        self._raw("rc 0 0 0 0")
        for _ in range(5):
            self._raw("land")
            time.sleep(0.4)

    def _raw(self, command: str) -> None:
        if self.sock and self.ip:
            try:
                self.sock.sendto(command.encode(), (self.ip, self.tello_port))
            except OSError:
                pass

    def _send(self, command: str, timeout: float = 8) -> str | None:
        sock = self.sock
        sock.settimeout(0)
        try:
            while True:
                sock.recvfrom(1024)
        except OSError:
            pass
        sock.settimeout(0.2)
        self._raw(command)
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            try:
                data, source = sock.recvfrom(1024)
            except OSError:
                continue
            if source[0] == self.ip:
                return data.decode("utf-8", "replace").strip()
        return None

    def step(self, right, forward, dt: float) -> str:
        """One tick: the stick to send, with x, y moved by where it is counted to go.

        The stick is zero when centered or when the next LOOKAHEAD cm leaves the circle.
        """
        spot = ahead(self.x, self.y, 0, right, forward)
        if spot is None:
            return "rc 0 0 0 0"
        if math.hypot(*spot) > PRACTICE_LIMIT:
            self.message = f"離陸した場所から{PRACTICE_LIMIT}cmより先には行きません"
            return "rc 0 0 0 0"
        vx, vy = velocity(0, right, forward)
        self.x += vx * dt
        self.y += vy * dt
        self.message = "撮ったものが中央からずれた方向へ進みます。中央に戻すと止まります"
        return rc_command(right, forward)

    def _run(self) -> None:
        sock = tello_net.tello_socket(0.5)
        self.sock = sock
        try:
            if self.stop_event.is_set():
                self.phase = "idle"
                self.message = ""
                return
            if self._send("command", 4) != "ok":
                self.phase = "idle"
                self.message = "ドローンから返事がありません。電源を入れ直して、もう一度押してください"
                return
            reply = self._send("takeoff", 15)
            if reply != "ok":
                # A lost reply can still mean it is up: land to be safe.
                self._send("land", 8)
                self.phase = "landed" if self.stop_event.is_set() else "idle"
                self.message = "着陸しました" if self.stop_event.is_set() else f"離陸できませんでした（{reply or '返事なし'}）"
                return
            self.phase = "flying"
            self.message = "撮ったものが中央からずれた方向へ進みます。中央に戻すと止まります"
            deadline = time.monotonic() + PRACTICE_SECONDS
            last = time.monotonic()
            while not self.stop_event.is_set() and time.monotonic() < deadline:
                now = time.monotonic()
                dt, last = min(0.3, now - last), now
                right, forward = self.aim.get()
                # rc has no reply, and sending it every tick also keeps the drone from auto-landing.
                self._raw(self.step(right, forward, dt))
                self.stop_event.wait(TICK)
            timed_out = not self.stop_event.is_set()
            self._raw("rc 0 0 0 0")
            for _ in range(3):
                if self._send("land", 8) == "ok":
                    break
            self.phase = "landed"
            self.message = f"{PRACTICE_SECONDS}秒たったので着陸しました" if timed_out else "着陸しました"
        finally:
            self.sock = None
            sock.close()
