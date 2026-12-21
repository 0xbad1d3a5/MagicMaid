"""
Motion-Guided Hybrid Stacked-Icon Tracker (`lol_stacked_tracker.py`)
====================================================================
Handles overlapping/stacked League of Legends minimap champion icons during
teamfights and bot-lane duo stacking without sacrificing 20 Hz frame budgets.

Architecture:
  1. Dynamic Roster Lock:
     Maintains the active game roster (up to 10 champions) as they are discovered
     by `ChampionMatcher` (or pre-seeded via `--roster`). Builds portrait templates
     at the live calibrated icon radius using Data Dragon icons (ring-color-agnostic
     inner portrait disc for ZNCC + separate HSV ring verification).
  2. Fast Single-Icon Path (~0.1-0.2 ms/icon):
     Isolated single-team blobs are matched via local ZNCC dot-product with a
     velocity/motion prior. Only blobs that fail or are oversized/multi-team get
     promoted to Cluster Peeling.
  3. Cluster-Only Masked Z-Order Peeling:
     On merged multi-icon blobs, iteratively peels champions from topmost
     (highest visible fraction) downward using exact spatially-masked RGB ZNCC
     over unoccluded pixels only. Uses velocity-predicted nearby champions first,
     then falls back to `MISSING` roster champions whenever unpeeled team-colored
     ring pixels remain (catching Fog-of-War / bush ambushes on frame +0).
  4. Strict Collision-Gated State Machine (`VISIBLE` | `OCCLUDED` | `MISSING`):
     - `VISIBLE`  : Directly matched in the current frame.
     - `OCCLUDED` : Vanished while physically colliding (`dist <= 1.75 * rad`)
                    with another visible champion, and still covered by an active
                    visible icon (`dist <= 1.65 * rad`). Prevents false "missing"
                    disappearances when bot-lane duos or teamfight icons stack.
     - `MISSING`  : Vanished in open space (Fog of War / death) or after the
                    cluster separated without the champion re-emerging.
"""
from __future__ import annotations

import math
from dataclasses import dataclass

import cv2
import numpy as np


@dataclass
class RosterEntry:
    name: str
    champion_id: str
    team: str  # "BLUE" | "RED" | "SELF"


@dataclass
class ChampionTrack:
    name: str
    champion_id: str
    team: str
    state: str = "MISSING"  # "VISIBLE" | "OCCLUDED" | "MISSING"
    cx: float = 0.0
    cy: float = 0.0
    vx: float = 0.0
    vy: float = 0.0
    last_t: float = -99.0
    last_direct_t: float = -99.0
    last_score: float = 0.0


def extract_team_ring_masks(mm_bgr: np.ndarray) -> dict[str, np.ndarray]:
    """
    Extract per-team HSV ring masks tuned to reject muted Blue Base / terrain while
    capturing Blue/Cyan ally rings, Red enemy rings, and Green/Bright-White/Gold self rings.
    Returns float32 (0.0 / 1.0) masks for "BLUE", "RED", "SELF".
    """
    hsv = cv2.cvtColor(mm_bgr, cv2.COLOR_BGR2HSV)
    h = hsv[:, :, 0]
    s = hsv[:, :, 1]
    v = hsv[:, :, 2]
    b = mm_bgr[:, :, 0].astype(np.int16)
    g = mm_bgr[:, :, 1].astype(np.int16)
    r = mm_bgr[:, :, 2].astype(np.int16)

    # Blue ring V >= 168 rejects Summoner's Rift river water (max V = 156) & muted Blue Base stone
    blue_m = (h >= 88) & (h <= 126) & (s >= 110) & (v >= 168) & ((b - r) >= 45)
    red_m = ((h <= 14) | (h >= 166)) & (s >= 105) & (v >= 135) & ((r - b) >= 45)
    green_m = (h >= 36) & (h <= 84) & (s >= 95) & (v >= 140) & ((g - r) >= 30)

    return {
        "BLUE": blue_m.astype(np.float32),
        "RED": red_m.astype(np.float32),
        "SELF": green_m.astype(np.float32),
    }


def extract_self_broad_ring_mask(mm_bgr: np.ndarray, green_mask_f: np.ndarray) -> np.ndarray:
    """Include bright white/gold rings for SELF verification (colorblind / custom self-ring)."""
    b = mm_bgr[:, :, 0]
    g = mm_bgr[:, :, 1]
    r = mm_bgr[:, :, 2]
    bright_white = (b >= 175) & (g >= 175) & (r >= 175)
    gold = (r >= 180) & (g >= 165) & (b <= 120)
    return np.maximum(green_mask_f, (bright_white | gold).astype(np.float32))


def find_per_team_single_blobs(
    team_masks: dict[str, np.ndarray],
    icon_rad: int,
) -> list[tuple[str, int, int, int]]:
    """
    Find isolated single-icon circles per team (`BLUE`, `RED`, `SELF`) independently so
    adjacent opposing laners (e.g. Ahri vs Yasuo in mid, Jinx/Thresh vs Caitlyn/Lux in bot)
    stay cleanly separated instead of merging in the combined mask.
    Returns list of `(team, cx, cy, est_rad)`.
    """
    k_close = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (7, 7))
    min_dim = int(round(icon_rad * 1.45))
    max_dim = int(round(icon_rad * 2.85))
    min_ring_px = max(32.0, icon_rad * 3.5)
    singles: list[tuple[str, int, int, int]] = []
    for team, mask_f in team_masks.items():
        m8 = (mask_f > 0.5).astype(np.uint8) * 255
        closed = cv2.morphologyEx(m8, cv2.MORPH_CLOSE, k_close)
        contours, _ = cv2.findContours(closed, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
        for cnt in contours:
            x, y, bw, bh = cv2.boundingRect(cnt)
            if not (min_dim <= bw <= max_dim and min_dim <= bh <= max_dim):
                continue
            if not (0.68 <= (bw / float(bh)) <= 1.45):
                continue
            if float(mask_f[y : y + bh, x : x + bw].sum()) < min_ring_px:
                continue
            cx = x + bw // 2
            cy = y + bh // 2
            est_r = max(8, int(round((bw + bh) * 0.25)))
            singles.append((team, cx, cy, est_r))
    return singles


def find_ring_blobs(mm_bgr: np.ndarray, icon_rad: int) -> tuple[dict[str, np.ndarray], list[tuple[int, int, int, int, set[str]]]]:
    """
    Full-resolution colored ring contour detector for both isolated icons and merged clusters.
    Returns `(team_masks, blobs)` where each blob is `(x, y, bw, bh, present_teams)`.
    """
    team_masks = extract_team_ring_masks(mm_bgr)
    combined = (
        (team_masks["BLUE"] > 0.5) | (team_masks["RED"] > 0.5) | (team_masks["SELF"] > 0.5)
    ).astype(np.uint8) * 255
    k_close = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (7, 7))
    closed = cv2.morphologyEx(combined, cv2.MORPH_CLOSE, k_close)
    k_dil = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3))
    blob_mask = cv2.dilate(closed, k_dil, iterations=1)

    contours, _ = cv2.findContours(blob_mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    min_dim = int(round(icon_rad * 1.45))
    min_ring_px = max(32.0, icon_rad * 3.0)
    blobs: list[tuple[int, int, int, int, set[str]]] = []
    for cnt in contours:
        x, y, bw, bh = cv2.boundingRect(cnt)
        if bw < min_dim and bh < min_dim:
            continue
        present = {tm for tm, arr in team_masks.items() if float(arr[y : y + bh, x : x + bw].sum()) >= 12.0}
        if not present:
            continue
        total_ring_px = sum(float(team_masks[tm][y : y + bh, x : x + bw].sum()) for tm in present)
        if total_ring_px >= min_ring_px:
            blobs.append((x, y, bw, bh, present))
    return team_masks, blobs


class StackedMinimapTracker:
    """
    Motion-guided hybrid single + cluster-peeling tracker for a dynamically locked LoL roster.
    """

    def __init__(
        self,
        icons_by_name: dict[str, np.ndarray],
        icon_rad: int = 13,
        ring_w: int = 2,
        max_occluded_sec: float = 4.0,
        max_speed_px_s: float = 42.0,
    ) -> None:
        self.icons_by_name = icons_by_name
        self.ring_w = ring_w
        self.max_occluded_sec = max_occluded_sec
        self.max_speed_px_s = max_speed_px_s

        self.roster: dict[str, RosterEntry] = {}
        self.tracks: dict[str, ChampionTrack] = {}
        self._rad_samples: list[int] = []

        # Geometry + cached templates (rebuilt when icon_rad or roster changes)
        self.rad = 0
        self.inner_r = 0
        self.T_sz = 0
        self.inner_mask = np.empty((0, 0), dtype=np.float32)
        self.inner_bool = np.empty((0, 0), dtype=bool)
        self.inner_area = 1.0
        self.ring_mask = np.empty((0, 0), dtype=np.float32)
        self.ring_area = 1.0

        self.templates: dict[str, np.ndarray] = {}
        self.t_sum_scalar: dict[str, float] = {}
        self.t_sum2_scalar: dict[str, float] = {}
        self.t_chsum: dict[str, np.ndarray] = {}
        self.t_chsum2: dict[str, np.ndarray] = {}
        self.fast_vecs: dict[str, np.ndarray] = {}

        self._configure_radius(max(8, int(icon_rad)))

    def _configure_radius(self, new_rad: int) -> None:
        new_rad = max(8, min(28, int(new_rad)))
        if new_rad == self.rad and self.T_sz > 0:
            return
        self.rad = new_rad
        self.inner_r = max(5, new_rad - self.ring_w)
        self.T_sz = new_rad * 2 + 1
        c = new_rad
        yy, xx = np.ogrid[: self.T_sz, : self.T_sz]
        dist2 = (xx - c) ** 2 + (yy - c) ** 2

        # Inner portrait disc (strictly inside colored ring -> immune to colorblind/gamma ring shifts)
        self.inner_bool = dist2 <= (self.inner_r - 0.25) ** 2
        self.inner_mask = self.inner_bool.astype(np.float32)
        self.inner_area = float(self.inner_mask.sum())

        # Annular ring band around inner portrait for HSV team-color verification
        ring_bool = (dist2 <= (new_rad + 0.6) ** 2) & (dist2 >= (self.inner_r - 0.8) ** 2)
        self.ring_mask = ring_bool.astype(np.float32)
        self.ring_area = float(self.ring_mask.sum())

        # Rebuild templates for all existing roster entries
        self.templates.clear()
        self.t_sum_scalar.clear()
        self.t_sum2_scalar.clear()
        self.t_chsum.clear()
        self.t_chsum2.clear()
        self.fast_vecs.clear()
        for cname in list(self.roster.keys()):
            self._build_template(cname)

    def _build_template(self, cname: str) -> bool:
        ic = self.icons_by_name.get(cname)
        if ic is None:
            return False
        d_in = self.inner_r * 2 + 1
        patch = cv2.resize(ic, (d_in, d_in), interpolation=cv2.INTER_AREA).astype(np.float32)
        tpl = np.zeros((self.T_sz, self.T_sz, 3), dtype=np.float32)
        c = self.rad
        y0, x0 = c - self.inner_r, c - self.inner_r
        tpl[y0 : y0 + d_in, x0 : x0 + d_in] = patch

        m3 = self.inner_mask[:, :, None]
        t_m = tpl * m3
        t_m2 = (tpl * tpl) * m3

        self.templates[cname] = t_m
        self.t_sum_scalar[cname] = float(t_m.sum())
        self.t_sum2_scalar[cname] = float(t_m2.sum())
        self.t_chsum[cname] = t_m.sum(axis=2).astype(np.float32)
        self.t_chsum2[cname] = t_m2.sum(axis=2).astype(np.float32)

        fv = tpl[self.inner_bool].reshape(-1)
        fv = fv - fv.mean()
        fv /= (np.linalg.norm(fv) + 1e-8)
        self.fast_vecs[cname] = fv
        return True

    def register_champion(
        self,
        name: str,
        champion_id: str,
        team: str,
        observed_rad: int | None = None,
        cx: float | None = None,
        cy: float | None = None,
        t_sec: float | None = None,
    ) -> bool:
        """Add or update a champion in the locked game roster (max 10)."""
        if team not in ("BLUE", "RED", "SELF") or name not in self.icons_by_name:
            return False

        if observed_rad is not None and 7 <= observed_rad <= 28:
            self._rad_samples.append(int(observed_rad))
            if len(self._rad_samples) > 40:
                self._rad_samples = self._rad_samples[-40:]
            if len(self._rad_samples) >= 5:
                med = int(round(float(np.median(self._rad_samples))))
                if abs(med - self.rad) >= 2:
                    self._configure_radius(med)

        existing = self.roster.get(name)
        if existing is not None:
            if existing.team != team and team == "SELF":
                existing.team = "SELF"
                self.tracks[name].team = "SELF"
            return True

        # Keep roster bounded to 10 active champions (evict oldest stale entry if full)
        if len(self.roster) >= 10:
            oldest = min(self.tracks.values(), key=lambda tr: tr.last_direct_t)
            if t_sec is not None and (t_sec - oldest.last_direct_t) < 60.0:
                return False
            self.unregister_champion(oldest.name)

        self.roster[name] = RosterEntry(name=name, champion_id=champion_id, team=team)
        if not self._build_template(name):
            del self.roster[name]
            return False

        tr = ChampionTrack(name=name, champion_id=champion_id, team=team)
        if cx is not None and cy is not None and t_sec is not None:
            tr.state = "VISIBLE"
            tr.cx = float(cx)
            tr.cy = float(cy)
            tr.last_t = t_sec
            tr.last_direct_t = t_sec
        self.tracks[name] = tr
        return True

    def unregister_champion(self, name: str) -> None:
        self.roster.pop(name, None)
        self.tracks.pop(name, None)
        self.templates.pop(name, None)
        self.t_sum_scalar.pop(name, None)
        self.t_sum2_scalar.pop(name, None)
        self.t_chsum.pop(name, None)
        self.t_chsum2.pop(name, None)
        self.fast_vecs.pop(name, None)

    def reset_for_minimap_size(self, sz: int) -> None:
        """Adjust default icon radius when minimap pixel size changes."""
        est_rad = max(8, int(round(sz * 0.046)))
        self._rad_samples.clear()
        if abs(est_rad - self.rad) >= 2:
            self._configure_radius(est_rad)

    def _fast_match_single(
        self,
        mm_bgr: np.ndarray,
        cx: int,
        cy: int,
        candidates: list[str],
        t_sec: float,
        min_score: float = 0.72,
    ) -> tuple[str, float, int, int] | None:
        """
        Ultra-fast (~0.15 ms) two-stage local ZNCC dot-product for an isolated single-icon blob.
        Coarse ±2px grid handles slight bounding-box offsets from adjacent minion dots,
        followed by ±1px refinement around the best coarse center.
        """
        sz = mm_bgr.shape[0]
        half = self.T_sz // 2
        mask_bool = self.inner_bool

        def eval_at(nx: int, ny: int) -> tuple[float, float, str, int, int] | None:
            x0, y0 = nx - half, ny - half
            x1, y1 = x0 + self.T_sz, y0 + self.T_sz
            if x0 < 0 or y0 < 0 or x1 > sz or y1 > sz:
                return None
            v = mm_bgr[y0:y1, x0:x1][mask_bool].astype(np.float32).reshape(-1)
            v -= v.mean()
            nrm = float(np.linalg.norm(v))
            if nrm < 1e-4:
                return None
            v /= nrm

            best_local = None
            for cname in candidates:
                sc = float(np.dot(v, self.fast_vecs[cname]))
                if sc < min_score:
                    continue
                tr = self.tracks[cname]
                boost = 0.0
                if tr.state != "MISSING" and (t_sec - tr.last_t) < 1.5:
                    dt = max(0.0, t_sec - tr.last_t)
                    px = tr.cx + tr.vx * dt
                    py = tr.cy + tr.vy * dt
                    if math.hypot(nx - px, ny - py) <= max(24.0, self.max_speed_px_s * dt + 14.0):
                        boost = 0.04
                pri = sc + boost
                if best_local is None or pri > best_local[0]:
                    best_local = (pri, sc, cname, nx, ny)
            return best_local

        best = eval_at(cx, cy)
        # Always probe the 4 cardinal ±1px neighbors first (most contour centers are within 1px)
        for dx, dy in ((-1, 0), (1, 0), (0, -1), (0, 1)):
            cand = eval_at(cx + dx, cy + dy)
            if cand is not None and (best is None or cand[0] > best[0]):
                best = cand

        # If not yet a clear lock (< 0.80), also check diagonals and ±2px offsets
        if best is None or best[1] < 0.80:
            for dx, dy in ((-1, -1), (1, -1), (-1, 1), (1, 1), (-2, 0), (2, 0), (0, -2), (0, 2)):
                cand = eval_at(cx + dx, cy + dy)
                if cand is not None and (best is None or cand[0] > best[0]):
                    best = cand

        if best is None:
            return None
        # Fine ±1px polish if coarse landed on a ±2px offset
        if abs(best[3] - cx) == 2 or abs(best[4] - cy) == 2:
            bx, by = best[3], best[4]
            for dx, dy in ((-1, 0), (1, 0), (0, -1), (0, 1)):
                cand = eval_at(bx + dx, by + dy)
                if cand is not None and cand[0] > best[0]:
                    best = cand

        return best[2], best[1], best[3], best[4]

    def _peel_cluster_roi(
        self,
        mm_bgr: np.ndarray,
        team_masks: dict[str, np.ndarray],
        self_broad_mask: np.ndarray,
        rect: tuple[int, int, int, int],
        present_teams: set[str],
        remaining: set[str],
        t_sec: float,
        already_peeled: list[tuple[int, int, int]] | None = None,
        min_vis_frac: float = 0.20,
        min_score_unoccluded: float = 0.66,
        min_score_occluded: float = 0.56,
    ) -> list[dict]:
        """
        Motion-guided iterative Z-order Masked ZNCC Peeling inside one cluster ROI.
        Uses SIMD-collapsed 1-ch/3-ch `cv2.matchTemplate` over the inner portrait disc
        plus separate HSV ring verification.
        """
        x0, y0, x1, y1 = rect
        roi_f = mm_bgr[y0:y1, x0:x1].astype(np.float32)
        rh, rw = roi_f.shape[:2]
        W = np.ones((rh, rw), dtype=np.float32)
        has_premask = False
        if already_peeled:
            for px, py, prad in already_peeled:
                lx, ly = px - x0, py - y0
                if -prad <= lx <= rw + prad and -prad <= ly <= rh + prad:
                    cv2.circle(W, (lx, ly), prad, 0.0, -1)
                    has_premask = True

        tm_sub = {}
        for tm in present_teams:
            tm_sub[tm] = self_broad_mask[y0:y1, x0:x1] if tm == "SELF" else team_masks[tm][y0:y1, x0:x1]

        # Partition candidates into velocity-predicted nearby tracks vs FoW/ambush pool
        motion_near: list[str] = []
        ambush_pool: list[str] = []
        for cname in remaining:
            if self.roster[cname].team not in present_teams:
                continue
            tr = self.tracks[cname]
            if tr.state != "MISSING" and (t_sec - tr.last_direct_t) < 4.5:
                dt = max(0.0, t_sec - tr.last_t)
                px = tr.cx + tr.vx * dt
                py = tr.cy + tr.vy * dt
                gate = max(28.0, self.max_speed_px_s * dt + 22.0)
                if (x0 - gate) <= px <= (x1 + gate) and (y0 - gate) <= py <= (y1 + gate):
                    motion_near.append(cname)
                    continue
            ambush_pool.append(cname)

        M = self.inner_mask
        half_T = self.T_sz // 2
        found: list[dict] = []
        using_ambush_fallback = False

        max_steps = len(motion_near) + len(ambush_pool)
        for _step in range(max_steps):
            rem_ring_px = sum(float((W * team_masks[tm][y0:y1, x0:x1]).sum()) for tm in present_teams)
            if rem_ring_px < 10.0:
                break

            active_pool = [c for c in (motion_near + (ambush_pool if using_ambush_fallback else [])) if c in remaining]
            if not active_pool and not using_ambush_fallback and ambush_pool:
                using_ambush_fallback = True
                active_pool = [c for c in ambush_pool if c in remaining]
            if not active_pool:
                break

            N_px = cv2.matchTemplate(W, M, cv2.TM_CCORR)
            vis_frac = N_px / self.inner_area
            valid_pos = vis_frac >= min_vis_frac
            if not np.any(valid_pos):
                break

            W3 = W[:, :, None]
            WI = roi_f * W3
            WI_sum = WI.sum(axis=2)
            WI2_sum = (roi_f * roi_f * W3).sum(axis=2)
            sum_I = cv2.matchTemplate(WI_sum, M, cv2.TM_CCORR)
            sum_I2 = cv2.matchTemplate(WI2_sum, M, cv2.TM_CCORR)
            N3 = np.maximum(1.0, 3.0 * N_px)
            var_I = np.maximum(0.0, sum_I2 - (sum_I * sum_I) / N3)

            ring_vis_px = cv2.matchTemplate(W, self.ring_mask, cv2.TM_CCORR)
            ring_ok_by_team: dict[str, np.ndarray] = {}
            for tm in {self.roster[c].team for c in active_pool}:
                tm_hits = cv2.matchTemplate(W * tm_sub[tm], self.ring_mask, cv2.TM_CCORR)
                ring_ok_by_team[tm] = ((tm_hits / np.maximum(1.0, ring_vis_px)) >= 0.20) | (tm_hits >= 9.0)

            best = None  # (pri, sc, vf, cname, lx, ly)
            is_unmasked = (len(found) == 0) and (not has_premask)
            for cname in active_pool:
                tm = self.roster[cname].team
                t_m = self.templates[cname]
                if is_unmasked:
                    sum_T = self.t_sum_scalar[cname]
                    sum_T2 = self.t_sum2_scalar[cname]
                else:
                    sum_T = cv2.matchTemplate(W, self.t_chsum[cname], cv2.TM_CCORR)
                    sum_T2 = cv2.matchTemplate(W, self.t_chsum2[cname], cv2.TM_CCORR)
                sum_IT = cv2.matchTemplate(WI, t_m, cv2.TM_CCORR)
                var_T = np.maximum(0.0, sum_T2 - (sum_T * sum_T) / N3)
                mncc = (sum_IT - (sum_I * sum_T) / N3) / np.sqrt(var_I * var_T + 1e-6)

                ok_mask = valid_pos & (var_I > 160.0 * N3) & ring_ok_by_team[tm]
                mncc = np.where(ok_mask, mncc, -1.0)
                pri_map = mncc * (0.88 + 0.12 * vis_frac)
                _, max_pri, _, (mx, my) = cv2.minMaxLoc(pri_map)
                sc = float(mncc[my, mx])
                vf = float(vis_frac[my, mx])
                thresh = min_score_unoccluded if vf >= 0.75 else min_score_occluded
                if sc >= thresh:
                    p_adj = float(max_pri) + (0.03 if cname in motion_near else 0.0)
                    if best is None or p_adj > best[0]:
                        best = (p_adj, sc, vf, cname, mx + half_T, my + half_T)

            if best is None:
                if not using_ambush_fallback and ambush_pool:
                    using_ambush_fallback = True
                    continue
                break

            _pri, sc, vf, cname, lx, ly = best
            ent = self.roster[cname]
            found.append({
                "champion": cname,
                "champion_id": ent.champion_id,
                "team": ent.team,
                "cx": x0 + lx,
                "cy": y0 + ly,
                "rad": self.rad,
                "score": round(sc, 3),
                "vis_frac": round(vf, 3),
                "source": "peel",
            })
            remaining.remove(cname)
            cv2.circle(W, (lx, ly), self.rad, 0.0, -1)

        return found

    def detect_and_track(
        self,
        mm_bgr: np.ndarray,
        t_sec: float,
        extra_detections: list[dict] | None = None,
    ) -> tuple[list[dict], list[dict], dict[str, str]]:
        """
        Run one frame of hybrid detection + collision-gated motion tracking for all
        champions currently in `self.roster`.

        Parameters:
          mm_bgr          : Square minimap BGR image.
          t_sec           : Monotonic or epoch timestamp in seconds.
          extra_detections: Optional newly discovered detections from the 173-champ
                            `ChampionMatcher` (e.g., white-ringed SELF or new champ
                            discovered on this frame) to merge before state update.

        Returns:
          (visible_dets, occluded_dets, state_by_champ)
        """
        sz = mm_bgr.shape[0]
        spatial_dets: list[dict] = []
        remaining = set(self.roster.keys())

        # Merge any externally matched detections (e.g., 173-champ discovery pass)
        if extra_detections:
            for d in extra_detections:
                cname = d["champion"]
                if cname in remaining:
                    spatial_dets.append({
                        "champion": cname,
                        "champion_id": d["champion_id"],
                        "team": d["team"],
                        "cx": int(d["cx"]),
                        "cy": int(d["cy"]),
                        "rad": int(d.get("rad", self.rad)),
                        "score": float(d["score"]),
                        "vis_frac": 1.0,
                        "source": d.get("source", "discovery"),
                    })
                    remaining.remove(cname)

        if remaining:
            team_masks, blobs = find_ring_blobs(mm_bgr, self.rad)
            self_broad = extract_self_broad_ring_mask(mm_bgr, team_masks["SELF"])

            # Step 1: Fast per-team single-icon path (separates adjacent opposing laners cleanly!)
            for team, cx, cy, _er in find_per_team_single_blobs(team_masks, self.rad):
                cands = [c for c in remaining if self.roster[c].team == team]
                if not cands:
                    continue
                hit = self._fast_match_single(mm_bgr, cx, cy, cands, t_sec)
                if hit is not None:
                    cname, sc, bx, by = hit
                    ent = self.roster[cname]
                    spatial_dets.append({
                        "champion": cname,
                        "champion_id": ent.champion_id,
                        "team": ent.team,
                        "cx": bx,
                        "cy": by,
                        "rad": self.rad,
                        "score": round(sc, 3),
                        "vis_frac": 1.0,
                        "source": "single",
                    })
                    remaining.remove(cname)

            # Step 2: Cluster-only Masked Z-Order Peeling for any remaining unpeeled / stacked blobs!
            if remaining:
                pad = self.rad + 4
                # Mask out already-matched single icons from team_masks so we skip already-solved blobs!
                unsolved_masks = {tm: arr.copy() for tm, arr in team_masks.items()}
                for sd in spatial_dets:
                    for arr in unsolved_masks.values():
                        cv2.circle(arr, (sd["cx"], sd["cy"]), self.rad, 0.0, -1)

                for x, y, bw, bh, present in blobs:
                    if not remaining:
                        break
                    # Skip blob if all its colored ring pixels were already explained by Step 1 single icons
                    rem_present = {
                        tm for tm in present
                        if float(unsolved_masks[tm][y : y + bh, x : x + bw].sum()) >= 12.0
                        and any(self.roster[c].team == tm for c in remaining)
                    }
                    if not rem_present:
                        continue
                    x0, y0 = max(0, x - pad), max(0, y - pad)
                    x1, y1 = min(sz, x + bw + pad), min(sz, y + bh + pad)
                    if (x1 - x0) < self.T_sz or (y1 - y0) < self.T_sz:
                        continue
                    already = [(sd["cx"], sd["cy"], int(sd["rad"])) for sd in spatial_dets]
                    peeled = self._peel_cluster_roi(
                        mm_bgr, team_masks, self_broad, (x0, y0, x1, y1), present, remaining, t_sec,
                        already_peeled=already,
                    )
                    spatial_dets.extend(peeled)

        # Step 3: Strict Collision-Gated `VISIBLE` | `OCCLUDED` | `MISSING` State Machine
        seen_now = {d["champion"]: d for d in spatial_dets}
        prev_snap = {
            c: (tr.state, tr.cx, tr.cy, tr.vx, tr.vy, tr.last_t, tr.last_direct_t)
            for c, tr in self.tracks.items()
        }

        for cname, d in seen_now.items():
            tr = self.tracks[cname]
            p_state, p_cx, p_cy, p_vx, p_vy, p_lt, _p_ldt = prev_snap[cname]
            if p_state == "VISIBLE" and 0.001 < (t_sec - p_lt) < 0.5:
                dt = t_sec - p_lt
                vx = 0.65 * p_vx + 0.35 * ((d["cx"] - p_cx) / dt)
                vy = 0.65 * p_vy + 0.35 * ((d["cy"] - p_cy) / dt)
                spd = math.hypot(vx, vy)
                if spd > self.max_speed_px_s:
                    scale = self.max_speed_px_s / spd
                    vx *= scale
                    vy *= scale
            else:
                vx, vy = 0.0, 0.0
            tr.state = "VISIBLE"
            tr.cx = float(d["cx"])
            tr.cy = float(d["cy"])
            tr.vx = vx
            tr.vy = vy
            tr.last_t = t_sec
            tr.last_direct_t = t_sec
            tr.last_score = float(d["score"])

        occluded_dets: list[dict] = []
        for cname, tr in self.tracks.items():
            if cname in seen_now:
                continue
            if tr.state == "MISSING":
                continue

            age = t_sec - tr.last_direct_t
            if age > self.max_occluded_sec:
                tr.state = "MISSING"
                continue

            dt = max(0.0, t_sec - tr.last_t)
            pred_x = tr.cx + tr.vx * dt * 0.35
            pred_y = tr.cy + tr.vy * dt * 0.35

            # Strict collision gate: require a directly-observed visible champion overlapping the predicted spot
            occluders = [
                (math.hypot(pred_x - vd["cx"], pred_y - vd["cy"]), vd)
                for vd in spatial_dets
                if vd["champion"] != cname
            ]
            occluders.sort(key=lambda x: x[0])

            gate_dist = (self.rad * 1.75) if tr.state == "VISIBLE" else (self.rad * 1.65)
            if occluders and occluders[0][0] <= gate_dist:
                near_cluster = [vd for dist, vd in occluders if dist <= self.rad * 2.2]
                ccx = float(np.mean([vd["cx"] for vd in near_cluster]))
                ccy = float(np.mean([vd["cy"] for vd in near_cluster]))
                nx = float(np.clip(0.80 * pred_x + 0.20 * ccx, 0, sz - 1))
                ny = float(np.clip(0.80 * pred_y + 0.20 * ccy, 0, sz - 1))
                tr.state = "OCCLUDED"
                tr.cx = nx
                tr.cy = ny
                tr.last_t = t_sec
                tr.vx *= 0.75
                tr.vy *= 0.75
                ent = self.roster[cname]
                occluded_dets.append({
                    "champion": cname,
                    "champion_id": ent.champion_id,
                    "team": ent.team,
                    "cx": int(round(nx)),
                    "cy": int(round(ny)),
                    "rad": self.rad,
                    "score": round(tr.last_score, 3),
                    "vis_frac": 0.0,
                    "source": "occluded",
                })
            else:
                tr.state = "MISSING"

        state_snap = {c: tr.state for c, tr in self.tracks.items()}
        return spatial_dets, occluded_dets, state_snap
