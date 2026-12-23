"""
Live League of Legends minimap champion tracker. Runs on the signed-in Windows desktop (`pythonw.exe`) and keeps:
  1. Capturing the Discord window that shows the stream.
  2. Finding the minimap in it with Data Dragon's `map11.png`. Without one, it waits and saves no images.
  3. Finding champions on the minimap (`lol_stacked_tracker.py`) and which of 11 zones they're in (`lol_minimap_zones.py`).
  4. Writing `state.json`, zone changes to `events.jsonl` and `latest_annotated.png` in `.data/lol-tracker/`.

`bench_tracker.py` measures step 3 on simulated games.
"""
from __future__ import annotations

import argparse
import ctypes
from ctypes import wintypes
import http.client
import json
import os
import sys
import threading
import time
import traceback
import urllib.parse
import urllib.request
import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFont

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.environ.get("LOL_TRACKER_DATA_DIR") or os.path.join(SCRIPT_DIR, ".data")
DDRAGON_DIR = os.path.join(DATA_DIR, "lol-ddragon")
TRACKER_DIR = os.path.join(DATA_DIR, "lol-tracker")
MAGIC_MAID_URL = os.environ.get("MAGIC_MAID_URL", "http://127.0.0.1:3847").rstrip("/")

# Given by Teto when it starts the tracker. Kept in memory only.
TETO_TOKEN = ""


def read_setting(key: str) -> str | None:
    """Environment variable first, then the project's .env file."""
    if os.environ.get(key):
        return os.environ[key]
    try:
        with open(os.path.join(SCRIPT_DIR, "..", "..", ".env"), encoding="utf-8-sig") as f:
            for line in f:
                name, sep, value = line.strip().partition("=")
                if sep and name.strip() == key:
                    return value.strip().strip("\"'") or None
    except OSError:
        pass
    return None


def claim_token(code: str) -> dict:
    """The token, and the Discord chat the tracker was started from."""
    req = urllib.request.Request(
        f"{MAGIC_MAID_URL}/tracker/claim",
        data=json.dumps({"code": code}).encode("utf-8"),
        headers={"Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=10) as r:
        return json.loads(r.read())


def teto_headers() -> dict[str, str]:
    return {"Content-Type": "application/json", "Authorization": f"Bearer {TETO_TOKEN}"}


if SCRIPT_DIR not in sys.path:
    sys.path.insert(0, SCRIPT_DIR)

import lol_minimap_zones as zones
import lol_stacked_tracker as stacked

user32 = ctypes.windll.user32
gdi32 = ctypes.windll.gdi32
kernel32 = ctypes.windll.kernel32
psapi = ctypes.windll.psapi

try:
    user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
except Exception:
    pass

WNDENUMPROC = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)


class RECT(ctypes.Structure):
    _fields_ = [
        ("left", ctypes.c_long),
        ("top", ctypes.c_long),
        ("right", ctypes.c_long),
        ("bottom", ctypes.c_long),
    ]


class BITMAPINFOHEADER(ctypes.Structure):
    _fields_ = [
        ("biSize", wintypes.DWORD),
        ("biWidth", ctypes.c_long),
        ("biHeight", ctypes.c_long),
        ("biPlanes", wintypes.WORD),
        ("biBitCount", wintypes.WORD),
        ("biCompression", wintypes.DWORD),
        ("biSizeImage", wintypes.DWORD),
        ("biXPelsPerMeter", ctypes.c_long),
        ("biYPelsPerMeter", ctypes.c_long),
        ("biClrUsed", wintypes.DWORD),
        ("biClrImportant", wintypes.DWORD),
    ]


def atomic_write_json(path: str, data: dict) -> None:
    tmp = f"{path}.{os.getpid()}.tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2, ensure_ascii=False)
    try:
        os.replace(tmp, path)
    except PermissionError:
        # Someone is reading it. The next write is a moment away.
        os.remove(tmp)


def get_proc_name(pid: int) -> str:
    h = kernel32.OpenProcess(0x0410, False, pid)
    if not h:
        return ""
    try:
        buf = ctypes.create_unicode_buffer(260)
        return buf.value if psapi.GetModuleBaseNameW(h, None, buf, 260) else ""
    finally:
        kernel32.CloseHandle(h)


def find_discord_popout() -> tuple[int, str, tuple[int, int, int, int]] | None:
    wins: list[tuple[int, str, tuple[int, int, int, int]]] = []

    def cb(hwnd, _):
        if not user32.IsWindowVisible(hwnd):
            return True
        pid = wintypes.DWORD()
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        if get_proc_name(pid.value).lower() != "discord.exe":
            return True
        buf = ctypes.create_unicode_buffer(512)
        user32.GetWindowTextW(hwnd, buf, 512)
        wr = RECT()
        user32.GetWindowRect(hwnd, ctypes.byref(wr))
        w, h = wr.right - wr.left, wr.bottom - wr.top
        if w < 200 or h < 200:
            return True
        wins.append((hwnd, buf.value, (wr.left, wr.top, w, h)))
        return True

    user32.EnumWindows(WNDENUMPROC(cb), 0)
    if not wins:
        return None
    non_main = [w for w in wins if not w[1].startswith("Discord |") and not w[1].endswith("- Discord")]
    return non_main[0] if non_main else wins[0]


class WindowCapturer:
    """Persistent DIBSection PrintWindow capturer (zero per-frame GDI alloc or GetDIBits copy)."""

    def __init__(self) -> None:
        self._hwnd = 0
        self._w = 0
        self._h = 0
        self._hdc_win = 0
        self._hdc_mem = 0
        self._hbmp = 0
        self._old = 0
        self._arr: np.ndarray | None = None

    def close(self) -> None:
        if self._hdc_mem and self._old:
            gdi32.SelectObject(self._hdc_mem, self._old)
        if self._hbmp:
            gdi32.DeleteObject(self._hbmp)
        if self._hdc_mem:
            gdi32.DeleteDC(self._hdc_mem)
        if self._hdc_win and self._hwnd:
            user32.ReleaseDC(self._hwnd, self._hdc_win)
        self._hwnd = self._w = self._h = self._hdc_win = self._hdc_mem = self._hbmp = self._old = 0
        self._arr = None

    def _ensure(self, hwnd: int, w: int, h: int) -> bool:
        if self._hwnd == hwnd and self._w == w and self._h == h and self._arr is not None:
            return True
        self.close()
        hdc_win = user32.GetWindowDC(hwnd)
        if not hdc_win:
            return False
        hdc_mem = gdi32.CreateCompatibleDC(hdc_win)
        bmi = BITMAPINFOHEADER()
        bmi.biSize = ctypes.sizeof(BITMAPINFOHEADER)
        bmi.biWidth = w
        bmi.biHeight = -h
        bmi.biPlanes = 1
        bmi.biBitCount = 32
        bits = ctypes.c_void_p()
        hbmp = gdi32.CreateDIBSection(hdc_mem, ctypes.byref(bmi), 0, ctypes.byref(bits), None, 0)
        if not hbmp or not bits.value:
            gdi32.DeleteDC(hdc_mem)
            user32.ReleaseDC(hwnd, hdc_win)
            return False
        old = gdi32.SelectObject(hdc_mem, hbmp)
        self._hwnd, self._w, self._h = hwnd, w, h
        self._hdc_win, self._hdc_mem, self._hbmp, self._old = hdc_win, hdc_mem, hbmp, old
        self._arr = np.ctypeslib.as_array((ctypes.c_ubyte * (w * h * 4)).from_address(bits.value)).reshape((h, w, 4))
        return True

    def capture_full(self, hwnd: int, w: int, h: int) -> np.ndarray | None:
        if not self._ensure(hwnd, w, h):
            return None
        if not user32.PrintWindow(hwnd, self._hdc_mem, 2):
            return None
        assert self._arr is not None
        return self._arr[:, :, :3].copy()

    def capture_roi(self, hwnd: int, w: int, h: int, x0: int, y0: int, rw: int, rh: int) -> np.ndarray | None:
        if not self._ensure(hwnd, w, h):
            return None
        if not user32.PrintWindow(hwnd, self._hdc_mem, 2):
            return None
        assert self._arr is not None
        return self._arr[y0 : y0 + rh, x0 : x0 + rw, :3].copy()


# The real minimap scored 0.40 to 0.45. Discord without a stream scores below 0.2.
MIN_MAP_SCORE = 0.28


def calibrate_minimap_rect(frame_bgr: np.ndarray, ref_map_gray: np.ndarray) -> tuple[float, int, int, int]:
    """
    Finds the minimap in the bottom right of the window by trying `map11.png` at every size from 160 to 430 px.
    Returns `(score, size, x, y)`. Below `MIN_MAP_SCORE` there's no minimap there.
    """
    h, w = frame_bgr.shape[:2]
    search_sz = min(500, h, w)
    bx0, by0 = w - search_sz, h - search_sz

    # Edges rather than brightness, so fog of war doesn't matter.
    def edges(gray: np.ndarray) -> np.ndarray:
        gx = cv2.Sobel(gray, cv2.CV_32F, 1, 0, ksize=3)
        gy = cv2.Sobel(gray, cv2.CV_32F, 0, 1, ksize=3)
        return cv2.magnitude(gx, gy)

    area = edges(cv2.cvtColor(frame_bgr[by0:h, bx0:w], cv2.COLOR_BGR2GRAY))
    total, total_sq = cv2.integral2(area, sdepth=cv2.CV_64F, sqdepth=cv2.CV_64F)

    def fit(sz: int) -> tuple[float, int, int, int]:
        tpl = edges(cv2.resize(ref_map_gray, (sz, sz), interpolation=cv2.INTER_AREA))
        m = cv2.matchTemplate(area, tpl, cv2.TM_CCOEFF_NORMED)
        box = lambda t: t[sz:, sz:] - t[:-sz, sz:] - t[sz:, :-sz] + t[:-sz, :-sz]
        variance = box(total_sq) / sz**2 - (box(total) / sz**2) ** 2
        # OpenCV scores an empty area as a perfect match.
        m = np.where((variance > 25.0) & np.isfinite(m), m, -1.0).astype(np.float32)
        _, score, _, (x, y) = cv2.minMaxLoc(m)
        return float(score), sz, bx0 + x, by0 + y

    max_sz = min(430, search_sz - 10)
    if max_sz < 160:
        return -1.0, 0, 0, 0
    best = max(fit(sz) for sz in range(160, max_sz + 1, 10))
    return max([best] + [fit(sz) for sz in range(max(160, best[1] - 10), min(max_sz, best[1] + 10) + 1, 2)])


class ChampionIcons:
    """Every champion's name, ID and portrait from Data Dragon."""

    def __init__(self, ddragon_dir: str) -> None:
        with open(os.path.join(ddragon_dir, "champions.json"), "r", encoding="utf-8") as f:
            champs = json.load(f)
        self.names: list[str] = []
        self.ids: list[str] = []
        self.icons_by_name: dict[str, np.ndarray] = {}
        for cid, info in champs.items():
            icon = cv2.imread(os.path.join(ddragon_dir, "icons", info["img"]))
            if icon is None:
                continue
            h, w = icon.shape[:2]
            pad = int(round(w * 0.08))
            self.icons_by_name[info["name"]] = icon[pad : h - pad, pad : w - pad]
            self.names.append(info["name"])
            self.ids.append(cid)


def save_annotated_snapshot(
    mm_bgr: np.ndarray,
    detections: list[dict],
    out_path: str,
    ally_side: str,
) -> None:
    sz = mm_bgr.shape[0]
    scale = 2 if sz < 420 else 1
    out_sz = sz * scale
    rgb = cv2.cvtColor(mm_bgr, cv2.COLOR_BGR2RGB)
    vis = Image.fromarray(rgb, "RGB").resize((out_sz, out_sz), Image.Resampling.BICUBIC)

    # Subtle 22% zone overlay so regions are clearly visible behind the tracked icons
    grid = zones.build_zone_grid(out_sz)
    palette = np.array([zones.ZONES[zid].rgb for zid in zones.ZONE_IDS], dtype=np.float32)
    blended = np.clip(np.asarray(vis, dtype=np.float32) * 0.80 + palette[grid] * 0.20, 0, 255).astype(np.uint8)
    edge = np.zeros((out_sz, out_sz), dtype=bool)
    edge[:-1, :] |= grid[:-1, :] != grid[1:, :]
    edge[:, :-1] |= grid[:, :-1] != grid[:, 1:]
    blended[edge] = (220, 225, 235)
    vis = Image.fromarray(blended, "RGB")

    draw = ImageDraw.Draw(vis)
    font = zones._load_font(15, bold=True)

    for det in detections:
        cx = int(round(det["u"] * out_sz))
        cy = int(round(det["v"] * out_sz))
        r = max(12, int(round(det["radius_px"] * scale)))
        team = det["team"]
        is_occ = det.get("state") == "OCCLUDED" or det.get("occluded", False)
        if is_occ:
            color = (255, 210, 70)
            draw.ellipse([cx - r, cy - r, cx + r, cy + r], outline=color, width=2)
            lbl = f"{det['champion']} [OCC]"
        else:
            color = (70, 175, 255) if team == "BLUE" else ((255, 80, 80) if team == "RED" else ((90, 245, 130) if team == "SELF" else (255, 230, 90)))
            draw.ellipse([cx - r, cy - r, cx + r, cy + r], outline=color, width=3)
            lbl = f"{det['champion']} ({det['score']:.2f})"
        bb = draw.textbbox((0, 0), lbl, font=font, stroke_width=2)
        tw, th = bb[2] - bb[0], bb[3] - bb[1]
        tx = max(4, min(out_sz - tw - 6, cx - tw // 2))
        ty = max(4, cy - r - th - 6)
        draw.rectangle([tx - 3, ty - 2, tx + tw + 3, ty + th + 3], fill=(16, 18, 24))
        draw.text((tx - bb[0], ty - bb[1]), lbl, font=font, fill=color)

    vis.save(out_path, optimize=True)


def parse_roster_arg(roster_arg: str | None, icons: ChampionIcons) -> list[tuple[str, str, str]]:
    """
    Parse optional `--roster` string like:
      "SELF:Jinx;BLUE:Thresh,Ahri,Lee Sin,Darius;RED:Caitlyn,Lux,Yasuo,Viego,Garen"
    Returns list of (canonical_name, champion_id, team).
    """
    if not roster_arg:
        return []
    by_lower: dict[str, tuple[str, str]] = {}
    for name, cid in zip(icons.names, icons.ids):
        by_lower[name.lower()] = (name, cid)
        by_lower[cid.lower()] = (name, cid)

    out: list[tuple[str, str, str]] = []
    for seg in roster_arg.split(";"):
        seg = seg.strip()
        if not seg or ":" not in seg:
            continue
        team_raw, champs_raw = seg.split(":", 1)
        team = team_raw.strip().upper()
        if team not in ("BLUE", "RED", "SELF"):
            continue
        for token in champs_raw.split(","):
            key = token.strip().lower()
            if key in by_lower:
                cname, cid = by_lower[key]
                out.append((cname, cid, team))
    return out


class ChampionPipeline:
    """Everything between a minimap image and its champions, with no window, file or network access."""

    def __init__(self, icons: ChampionIcons, ref_map_bgr: np.ndarray, log_fn=None) -> None:
        self.log = log_fn or (lambda _msg: None)
        self.tracker = stacked.StackedMinimapTracker(icons.icons_by_name, dict(zip(icons.names, icons.ids)), ref_map_bgr)
        self.sz = 0
        self.match_ms = 0.0

    def process(self, mm_bgr: np.ndarray, now_ts: float) -> tuple[list[dict], list[dict]]:
        """Returns `(visible, occluded)` detections in minimap pixels."""
        t0 = time.perf_counter()
        trk = self.tracker
        # Calibration can be a couple of pixels off from one minute to the next.
        if abs(mm_bgr.shape[0] - self.sz) >= 6:
            self.sz = mm_bgr.shape[0]
            trk.reset_for_minimap_size(self.sz)
        before = set(trk.roster)
        visible, occluded, _states = trk.detect_and_track(mm_bgr, now_ts)
        for name in trk.roster:
            if name not in before:
                self.log(f"ROSTER_LOCK {name} ({trk.roster[name].team}, locked={len(trk.roster)}/10)")
        for name, tr in list(trk.tracks.items()):
            if tr.last_direct_t > 0 and now_ts - tr.last_direct_t > 180.0:
                trk.unregister_champion(name)
        self.match_ms = (time.perf_counter() - t0) * 1000.0
        return visible, occluded


class LiveAnnouncer:
    """Non-blocking voice + Discord chat callout dispatcher via MagicMaid's local HTTP API (zero bot token)."""

    def __init__(
        self,
        guild_id: str | None,
        channel_id: str | None,
        announce_voice: bool,
        announce_chat: bool,
        log_fn,
    ):
        self.guild_id = guild_id
        self.channel_id = channel_id
        self.announce_voice = announce_voice and bool(guild_id)
        self.announce_chat = announce_chat and bool(channel_id)
        self.log = log_fn
        parsed = urllib.parse.urlparse(MAGIC_MAID_URL)
        self._mm_host = parsed.hostname or "127.0.0.1"
        self._mm_port = parsed.port or (443 if parsed.scheme == "https" else 80)
        self._lock = threading.Lock()
        self._http_lock = threading.Lock()
        self._http_conn: http.client.HTTPConnection | None = None
        self._last_announced_by_champ: dict[str, tuple[str, float]] = {}
        self._prewarmed_champs: set[str] = set()

    def prewarm_champion(self, champ: str, ally_side: str) -> None:
        if not self.announce_voice:
            return
        with self._lock:
            if champ in self._prewarmed_champs:
                return
            self._prewarmed_champs.add(champ)
        phrases = []
        for zid in zones.ZONE_IDS:
            callout = zones.format_callout(zid, ally_side)
            spoken_zone = callout.replace(" (Baron)", "").replace(" (Dragon)", "")
            phrases.append(f"{champ} entered {spoken_zone}.")
        threading.Thread(target=self._send_prewarm, args=(champ, phrases), daemon=True).start()

    def _send_prewarm(self, champ: str, phrases: list[str]) -> None:
        try:
            req = urllib.request.Request(
                f"{MAGIC_MAID_URL}/voice/prewarm",
                data=json.dumps({"texts": phrases}).encode("utf-8"),
                headers=teto_headers(),
            )
            with urllib.request.urlopen(req, timeout=10) as r:
                resp = r.read().decode("utf-8", errors="ignore")
            self.log(f"Lazy TTS prewarm queued for {champ}: {resp}")
        except Exception as exc:
            self.log(f"TTS prewarm skipped for {champ} ({exc})")

    def announce(self, champ: str, team: str, zone_id: str, callout: str, from_callout: str | None) -> None:
        now = time.time()
        with self._lock:
            prev = self._last_announced_by_champ.get(champ)
            # Avoid repeating identical zone callout within 6s
            if prev and prev[0] == zone_id and (now - prev[1]) < 6.0:
                return
            self._last_announced_by_champ[champ] = (zone_id, now)

        # Clean spoken phrasing (drop parenthetical like "(Baron)" -> "Top River" or keep natural)
        spoken_zone = callout.replace(" (Baron)", "").replace(" (Dragon)", "")
        spoken = f"{champ} entered {spoken_zone}." if from_callout else f"{champ} spotted in {spoken_zone}."
        team_badge = "🔵" if team == "BLUE" else ("🔴" if team == "RED" else ("🟢" if team == "SELF" else "⚪"))
        chat_line = (
            f"-# 🗺️ {team_badge} **{champ}**: {from_callout} → **{callout}**"
            if from_callout
            else f"-# 🗺️ {team_badge} **{champ}** spotted in **{callout}**"
        )

        if self.announce_voice and self.guild_id:
            threading.Thread(target=self._send_voice, args=(spoken,), daemon=True).start()
        if self.announce_chat and self.channel_id:
            threading.Thread(target=self._send_chat, args=(chat_line,), daemon=True).start()

    def _send_voice(self, text: str) -> None:
        payload = json.dumps({
            "guild_id": self.guild_id,
            "text": text,
            "interrupt": True,
        }).encode("utf-8")
        with self._http_lock:
            for _ in range(2):
                try:
                    if self._http_conn is None:
                        self._http_conn = http.client.HTTPConnection(self._mm_host, self._mm_port, timeout=15)
                    self._http_conn.request(
                        "POST",
                        "/voice/speak",
                        body=payload,
                        headers={**teto_headers(), "Connection": "keep-alive"},
                    )
                    resp = self._http_conn.getresponse()
                    resp.read()
                    if resp.status == 401:
                        self.log("Teto no longer accepts this tracker's token. Start the tracker again from Discord.")
                    return
                except Exception as exc:
                    try:
                        if self._http_conn is not None:
                            self._http_conn.close()
                    except Exception:
                        pass
                    self._http_conn = None
                    last_err = exc
            self.log(f"Voice announce skipped ({last_err})")

    def _send_chat(self, content: str) -> None:
        try:
            req = urllib.request.Request(
                f"{MAGIC_MAID_URL}/messages/send",
                data=json.dumps({
                    "channel_id": self.channel_id,
                    "content": content,
                    "silent": True,
                }).encode("utf-8"),
                headers=teto_headers(),
            )
            with urllib.request.urlopen(req, timeout=10) as r:
                r.read()
        except Exception as exc:
            self.log(f"Chat announce skipped ({exc})")


def run_tracker(args: argparse.Namespace) -> None:
    os.makedirs(TRACKER_DIR, exist_ok=True)
    log_path = os.path.join(TRACKER_DIR, "tracker.log")
    state_path = os.path.join(TRACKER_DIR, "state.json")
    events_path = os.path.join(TRACKER_DIR, "events.jsonl")
    snap_path = os.path.join(TRACKER_DIR, "latest_annotated.png")
    raw_mm_path = os.path.join(TRACKER_DIR, "latest_minimap.png")
    pid_path = os.path.join(TRACKER_DIR, "tracker.pid")
    stop_path = os.path.join(TRACKER_DIR, "STOP")

    def log(msg: str) -> None:
        line = f"{time.strftime('%Y-%m-%dT%H:%M:%S')} {msg}\n"
        with open(log_path, "a", encoding="utf-8") as lf:
            lf.write(line)

    if os.path.exists(stop_path):
        try:
            os.remove(stop_path)
        except OSError:
            pass

    with open(pid_path, "w", encoding="ascii") as pf:
        pf.write(str(os.getpid()))

    ref_map_bgr = cv2.imread(os.path.join(DDRAGON_DIR, "map11.png"))
    if ref_map_bgr is None:
        raise FileNotFoundError("Missing map11.png in lol-ddragon")
    ref_map_gray = cv2.cvtColor(ref_map_bgr, cv2.COLOR_BGR2GRAY)
    icons = ChampionIcons(DDRAGON_DIR)
    pipeline = ChampionPipeline(icons, ref_map_bgr, log_fn=log)
    stacked_tracker = pipeline.tracker
    for cname, cid, team in parse_roster_arg(getattr(args, "roster", None), icons):
        stacked_tracker.register_champion(cname, cid, team)

    announcer = LiveAnnouncer(
        guild_id=args.guild_id,
        channel_id=args.channel_id,
        announce_voice=args.announce_voice,
        announce_chat=args.announce_chat,
        log_fn=log,
    )

    log(
        f"Tracker started (pid={os.getpid()}, interval={args.interval}s, ally_side={args.ally_side}, "
        f"voice={args.announce_voice}, chat={args.announce_chat}, confirm={args.confirm_frames}, "
        f"seeded_roster={len(stacked_tracker.roster)}, once={args.once})"
    )

    capturer = WindowCapturer()
    cached_win_size: tuple[int, int] | None = None
    cached_mm_rect: tuple[int, int, int] | None = None  # (mx0, my0, sz)
    cached_mm_score = 0.0
    last_calib_ts = 0.0
    last_detection_ts = 0.0
    last_state_write_ts = 0.0

    # Tracked champion memory: champ_name -> dict
    tracked: dict[str, dict] = {}
    confirmed_zone_by_champ: dict[str, str] = {}
    pending_zone_by_champ: dict[str, tuple[str, int]] = {}  # champ -> (zone_id, consecutive_count)
    frame_count = 0
    last_snap_ts = 0.0

    try:
      while True:
        if os.path.exists(stop_path):
            log("STOP file detected; exiting cleanly.")
            try:
                os.remove(stop_path)
            except OSError:
                pass
            break

        t_loop = time.perf_counter()
        now_ts = time.time()
        now_iso = time.strftime("%Y-%m-%dT%H:%M:%S")

        win = find_discord_popout()
        if win is None:
            capturer.close()
            atomic_write_json(state_path, {
                "status": "waiting_for_window",
                "pid": os.getpid(),
                "updated_at": now_iso,
                "ally_side": args.ally_side,
                "visible_now": [],
                "tracked_roster": list(tracked.values()),
            })
            if args.once:
                log("No Discord window found (--once).")
                break
            time.sleep(2.0)
            continue

        hwnd, title, (_wl, _wt, w, h) = win
        if cached_mm_rect is not None and cached_mm_score < MIN_MAP_SCORE and cached_win_size == (w, h) and now_ts - last_calib_ts <= 3.0:
            atomic_write_json(state_path, {
                "status": "waiting_for_minimap",
                "pid": os.getpid(),
                "updated_at": now_iso,
                "window_title": title,
                "window_size": [w, h],
                "minimap_align_score": round(cached_mm_score, 3),
                "ally_side": args.ally_side,
                "visible_now": [],
                "tracked_roster": list(tracked.values()),
            })
            if args.once:
                break
            time.sleep(1.0)
            continue
        needs_calib = (
            cached_mm_rect is None
            or cached_win_size != (w, h)
            or (cached_mm_score < MIN_MAP_SCORE and now_ts - last_calib_ts > 3.0)
            or (now_ts - last_calib_ts > 60.0)
            # Nobody in sight. The stream may have closed.
            or (now_ts - max(last_calib_ts, last_detection_ts) > 5.0)
        )

        t_cap0 = time.perf_counter()
        if needs_calib:
            frame_bgr = capturer.capture_full(hwnd, w, h)
            capture_ms = round((time.perf_counter() - t_cap0) * 1000.0, 1)
            if frame_bgr is None:
                if args.once:
                    log("PrintWindow returned None (--once).")
                    break
                time.sleep(1.0)
                continue
            score, sz, mx0, my0 = calibrate_minimap_rect(frame_bgr, ref_map_gray)
            was_found = cached_mm_rect is not None and cached_mm_score >= MIN_MAP_SCORE
            is_found = score >= MIN_MAP_SCORE
            if is_found and (not was_found or max(abs(a - b) for a, b in zip((mx0, my0, sz), cached_mm_rect)) > 2):
                log(f"Found the minimap at ({mx0},{my0},{sz}x{sz}) map_score={score:.3f} win={w}x{h} title={title!r}")
            elif not is_found and (was_found or cached_mm_rect is None):
                log(f"No minimap in the window (best score {score:.3f}, needs {MIN_MAP_SCORE}). win={w}x{h} title={title!r}")
            cached_win_size = (w, h)
            cached_mm_rect = (mx0, my0, sz)
            cached_mm_score = score
            last_calib_ts = now_ts
            if not is_found:
                continue
            mm_bgr = frame_bgr[my0 : my0 + sz, mx0 : mx0 + sz]
        else:
            mx0, my0, sz = cached_mm_rect
            mm_bgr = capturer.capture_roi(hwnd, w, h, mx0, my0, sz, sz)
            capture_ms = round((time.perf_counter() - t_cap0) * 1000.0, 1)
            if mm_bgr is None:
                if args.once:
                    log("PrintWindow returned None (--once).")
                    break
                time.sleep(0.5)
                continue

        detections, occluded_dets = pipeline.process(mm_bgr, now_ts)
        if detections:
            last_detection_ts = now_ts
        used_champs = {d["champion"] for d in detections}
        occluded_names = {d["champion"] for d in occluded_dets}
        zone_changed_this_frame = False

        def to_entry(det: dict, occluded: bool) -> dict:
            name = det["champion"]
            score = round(float(det["score"]), 3)
            u = round(det["cx"] / float(sz), 4)
            v = round(det["cy"] / float(sz), 4)
            zid = zones.classify_uv(u, v)
            prev = tracked.get(name, {}) if occluded else {}
            return {
                "champion": name,
                "champion_id": det["champion_id"],
                "team": det["team"],
                "score": score,
                "u": u,
                "v": v,
                "radius_px": int(det["rad"]),
                "zone_id": zid,
                "zone": zones.ZONES[zid].label,
                "callout": zones.format_callout(zid, args.ally_side),
                "state": "OCCLUDED" if occluded else "VISIBLE",
                "occluded": occluded,
                "vis_frac": round(float(det["vis_frac"]), 3),
                "source": det["source"],
                "last_seen": prev.get("last_seen", now_iso),
                "last_seen_ts": prev.get("last_seen_ts", round(now_ts, 2)),
            }

        visible_now = [to_entry(d, False) for d in detections]
        occluded_now = [to_entry(d, True) for d in occluded_dets]

        # Update roster memory + confirmed zone transitions (directly visible detections only)
        for entry in visible_now:
            name = entry["champion"]
            team = entry["team"]
            zid = entry["zone_id"]
            callout = entry["callout"]
            score = entry["score"]
            u, v = entry["u"], entry["v"]

            prev = tracked.get(name)
            seen_count = (prev["seen_count"] + 1) if prev else 1
            best_score = max(prev["best_score"], score) if prev else score
            tracked[name] = {
                **entry,
                "seen_count": seen_count,
                "best_score": best_score,
                "visible": True,
                "occluded": False,
                "state": "VISIBLE",
                "age_seconds": 0.0,
            }

            confirmed_z = confirmed_zone_by_champ.get(name)
            if confirmed_z == zid:
                pending_zone_by_champ.pop(name, None)
            else:
                pend_z, pend_n = pending_zone_by_champ.get(name, ("", 0))
                pend_n = (pend_n + 1) if pend_z == zid else 1
                pending_zone_by_champ[name] = (zid, pend_n)

                if pend_n >= args.confirm_frames:
                    from_callout = zones.format_callout(confirmed_z, args.ally_side) if confirmed_z else None
                    confirmed_zone_by_champ[name] = zid
                    pending_zone_by_champ.pop(name, None)
                    ev = {
                        "ts": now_iso,
                        "champion": name,
                        "team": team,
                        "from_zone": confirmed_z,
                        "to_zone": zid,
                        "callout": callout,
                        "score": score,
                        "u": u,
                        "v": v,
                    }
                    with open(events_path, "a", encoding="utf-8") as ef:
                        ef.write(json.dumps(ev, ensure_ascii=False) + "\n")
                    zone_changed_this_frame = True
                    log(f"ZONE_CHANGE {name} ({team}): {from_callout or 'INIT'} -> {callout} (score={score:.3f})")
                    announcer.prewarm_champion(name, args.ally_side)
                    announcer.announce(name, team, zid, callout, from_callout)

        # Keep occluded-in-cluster champions alive in `tracked` without falsely marking them fog-of-war
        for entry in occluded_now:
            name = entry["champion"]
            prev = tracked.get(name, {})
            age = max(0.0, now_ts - float(entry.get("last_seen_ts", now_ts)))
            tracked[name] = {
                **prev,
                **entry,
                "seen_count": prev.get("seen_count", 1),
                "best_score": prev.get("best_score", entry["score"]),
                "visible": True,
                "occluded": True,
                "state": "OCCLUDED",
                "age_seconds": round(age, 1),
            }

        # Mark previously seen champions neither visible nor occluded as MISSING (fog-of-war / dead)
        for name, rec in list(tracked.items()):
            if name not in used_champs and name not in occluded_names:
                age = now_ts - float(rec.get("last_seen_ts", 0))
                if age > 45.0:
                    del tracked[name]
                    confirmed_zone_by_champ.pop(name, None)
                    pending_zone_by_champ.pop(name, None)
                else:
                    rec["visible"] = False
                    rec["occluded"] = False
                    rec["state"] = "MISSING"
                    rec["age_seconds"] = round(age, 1)

        frame_count += 1
        loop_ms = round((time.perf_counter() - t_loop) * 1000.0, 1)

        # Save annotated snapshot on first frame and every 3 seconds
        if args.once or (now_ts - last_snap_ts >= 3.0):
            cv2.imwrite(raw_mm_path, mm_bgr)
            save_annotated_snapshot(mm_bgr, visible_now + occluded_now, snap_path, args.ally_side)
            last_snap_ts = now_ts

        # Throttle disk writes to 4 Hz (immediate on zone changes) so disk I/O never stalls 20 Hz capture
        if args.once or zone_changed_this_frame or (now_ts - last_state_write_ts >= 0.25):
            roster_sorted = sorted(
                tracked.values(),
                key=lambda r: (r.get("state") == "VISIBLE", r.get("state") == "OCCLUDED", r.get("seen_count", 0), r.get("best_score", 0)),
                reverse=True,
            )
            atomic_write_json(state_path, {
                "status": "tracking",
                "pid": os.getpid(),
                "updated_at": now_iso,
                "frame_count": frame_count,
                "loop_ms": loop_ms,
                "capture_ms": capture_ms,
                "match_ms": round(pipeline.match_ms, 1),
                "window_title": title,
                "window_size": [w, h],
                "minimap_rect": [mx0, my0, sz, sz],
                "minimap_align_score": round(cached_mm_score, 3),
                "ally_side": args.ally_side,
                "candidates_found": stacked_tracker.candidates,
                "visible_count": len(visible_now),
                "occluded_count": len(occluded_now),
                "locked_roster": [
                    {"champion": e.name, "team": e.team, "state": stacked_tracker.tracks[e.name].state}
                    for e in stacked_tracker.roster.values()
                ],
                "visible_now": visible_now,
                "occluded_now": occluded_now,
                "tracked_roster": roster_sorted[:15],
            })
            last_state_write_ts = now_ts

        if args.once:
            log(f"Single frame complete: map_score={cached_mm_score:.3f}, cands={stacked_tracker.candidates}, matched={len(visible_now)}, loop={loop_ms}ms")
            break

        sleep_s = max(0.005, args.interval - (time.perf_counter() - t_loop))
        time.sleep(sleep_s)
    finally:
        capturer.close()

    try:
        if os.path.exists(pid_path):
            os.remove(pid_path)
    except OSError:
        pass


def main() -> None:
    p = argparse.ArgumentParser(description="Live LoL minimap champion tracker for popped-out Discord stream.")
    p.add_argument("--once", action="store_true", help="Run a single calibration + detection pass and exit.")
    p.add_argument("--interval", type=float, default=0.5, help="Capture interval in seconds (default: 0.5).")
    p.add_argument("--confirm-frames", type=int, default=2, help="Consecutive frames in a new zone before announcing (default: 2).")
    p.add_argument("--ally-side", choices=["blue", "red"], default="blue", help="Your team's spawn side (default: blue).")
    p.add_argument("--announce-voice", action="store_true", help="Speak zone transitions aloud in Discord VC.")
    p.add_argument("--announce-chat", action="store_true", help="Post silent zone transitions in Discord chat.")
    p.add_argument("--data-dir", default=None, help="Plugin .data directory (default: plugins/lol-tracker/.data).")
    p.add_argument("--roster", default=None, help="Optional pre-locked roster, e.g. 'SELF:Jinx;BLUE:Ahri,Thresh;RED:Lux,Caitlyn'.")
    p.add_argument("--guild-id", default=read_setting("LOL_TRACKER_GUILD_ID"), help="Discord guild ID for voice announcements.")
    p.add_argument("--channel-id", default=read_setting("LOL_TRACKER_CHANNEL_ID"), help="Discord channel ID for chat announcements.")
    p.add_argument("--claim-code", default=None, help="One-time code from Teto. Announcements need it, so start the tracker from Discord.")
    args = p.parse_args()
    if args.announce_voice or args.announce_chat:
        if not args.claim_code:
            p.error("Announcements only work when Teto starts the tracker. Ask Teto in Discord to start it.")
        global TETO_TOKEN
        claimed = claim_token(args.claim_code)
        TETO_TOKEN = claimed["token"]
        args.channel_id = claimed.get("channel_id") or args.channel_id
    if args.data_dir:
        global DATA_DIR, DDRAGON_DIR, TRACKER_DIR
        DATA_DIR = os.path.abspath(args.data_dir)
        DDRAGON_DIR = os.path.join(DATA_DIR, "lol-ddragon")
        TRACKER_DIR = os.path.join(DATA_DIR, "lol-tracker")
    try:
        run_tracker(args)
    except Exception:
        os.makedirs(TRACKER_DIR, exist_ok=True)
        with open(os.path.join(TRACKER_DIR, "tracker.log"), "a", encoding="utf-8") as lf:
            lf.write(f"{time.strftime('%Y-%m-%dT%H:%M:%S')} FATAL:\n{traceback.format_exc()}\n")
        raise


if __name__ == "__main__":
    main()
