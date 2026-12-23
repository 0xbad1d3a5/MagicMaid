"""
Finds champions on a minimap image, including ones stacked on top of each other.

Each frame:
  1. Every pixel is scored as a possible icon center, by how much of a blue, red or green ring surrounds it.
     Rings that touch, or are partly covered, still score.
  2. The best portrait match is taken as the topmost icon and its pixels are set aside. What's left is matched
     again using only uncovered pixels, until nothing matches.
  3. Until ten champions are known, unknown icons are compared with every champion. One joins the roster after
     matching in several frames, on the team most of those frames agreed on.
  4. A champion that wasn't found is OCCLUDED while other icons cover the place it should be. Otherwise it's MISSING.
"""
from __future__ import annotations

import math
from collections import Counter
from dataclasses import dataclass, field

import cv2
import numpy as np

TEAMS = ("BLUE", "RED", "SELF")
ROSTER_SIZE = 10
# An icon's radius as a share of the minimap's width. Measured at 17 px on a real 374 px minimap.
ICON_RADIUS = 0.046
RING_WIDTH = 2
VOTES_TO_JOIN = 3
DISCOVER_SLACK = 0.15
COVERED = 0.70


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
    team_votes: Counter = field(default_factory=Counter)


def team_ring_masks(mm_bgr: np.ndarray) -> dict[str, np.ndarray]:
    """Pixels that could belong to each team's ring. Loose, because the portrait match decides."""
    hsv = cv2.cvtColor(mm_bgr, cv2.COLOR_BGR2HSV)
    h, s, v = cv2.split(hsv)
    b, g, r = (c.astype(np.int16) for c in cv2.split(mm_bgr))
    return {
        "BLUE": ((h >= 88) & (h <= 128) & (s >= 90) & (v >= 100) & (b - r >= 35)).astype(np.float32),
        "RED": (((h <= 14) | (h >= 166)) & (s >= 95) & (v >= 95) & (r - b >= 32)).astype(np.float32),
        "SELF": ((h >= 36) & (h <= 84) & (s >= 95) & (v >= 105) & (g - r >= 22)).astype(np.float32),
    }


class IconSet:
    """Every champion's portrait at one icon radius."""

    def __init__(self, icons: list[np.ndarray], rad: int) -> None:
        self.rad = rad
        size = 2 * rad + 1
        yy, xx = np.mgrid[-rad : rad + 1, -rad : rad + 1]
        d2 = xx**2 + yy**2
        inner = rad - RING_WIDTH
        # One pixel in from the ring, so its color doesn't bleed into the comparison.
        self.disc = d2 <= (inner - 0.8) ** 2
        if rad >= 14:
            # Every other pixel is plenty at this size, and twice as fast.
            self.disc &= (xx + yy) % 2 == 0
        ring = (d2 <= (rad + 0.3) ** 2) & (d2 >= (inner - 0.2) ** 2)
        self.ring = ring
        inside = d2 < (inner - 1.2) ** 2
        # Solid color, like the river, isn't a ring.
        self.ring_kernel = ring / ring.sum() - 0.5 * inside / max(1, inside.sum())
        self.ring_kernel = self.ring_kernel.astype(np.float32)

        w = 2 * inner + 1
        rows = []
        for icon in icons:
            tile = np.zeros((size, size, 3), np.float32)
            tile[rad - inner : rad + inner + 1, rad - inner : rad + inner + 1] = cv2.resize(icon, (w, w), interpolation=cv2.INTER_AREA)
            rows.append(soften(tile)[self.disc])
        t = np.stack(rows)  # champion, pixel, channel
        t -= t.mean(axis=(1, 2), keepdims=True)
        self.t = t.reshape(len(icons), -1)
        self.t_sum = t.sum(axis=2)
        self.t_sq = (t * t).sum(axis=2)

    def match(self, pixels: np.ndarray, weights: np.ndarray, champs: np.ndarray) -> np.ndarray:
        """Correlation of each patch with each champion, over the pixels with weight 1. Shape (patches, champs)."""
        n = 3.0 * weights.sum(axis=1, keepdims=True) + 1e-6
        i = pixels * weights[:, :, None]
        i_sum = i.sum(axis=(1, 2))[:, None]
        i_var = np.maximum((i * i).sum(axis=(1, 2))[:, None] - i_sum**2 / n, 0.0)
        t_sum = weights @ self.t_sum[champs].T
        t_var = np.maximum(weights @ self.t_sq[champs].T - t_sum**2 / n, 0.0)
        cov = i.reshape(len(i), -1) @ self.t[champs].T - i_sum * t_sum / n
        # Flat patches correlate with anything.
        return np.where(i_var > 150.0 * n, cov / np.sqrt(i_var * t_var + 1e-6), -1.0)


def soften(img: np.ndarray) -> np.ndarray:
    """A slight blur, so a match survives being a pixel off and video compression."""
    return cv2.GaussianBlur(img, (3, 3), 0.8)


def runner_up(s: np.ndarray) -> np.ndarray:
    """For each match, the best score any other champion has at the same place."""
    if s.shape[1] < 2:
        return np.full_like(s, -1.0)
    top2 = np.partition(s, -2, axis=1)[:, -2:]
    return np.where(s >= top2[:, 1:2], top2[:, 0:1], top2[:, 1:2])


class StackedMinimapTracker:
    def __init__(self, icons_by_name: dict[str, np.ndarray], ids_by_name: dict[str, str] | None = None, map_bgr: np.ndarray | None = None, max_occluded_sec: float = 10.0, max_speed: float = 0.15) -> None:
        self.names = list(icons_by_name)
        self.index = {n: i for i, n in enumerate(self.names)}
        self.ids = ids_by_name or {}
        self.icons = [icons_by_name[n] for n in self.names]
        self.map_bgr = map_bgr
        self._map: np.ndarray | None = None
        self.max_occluded_sec = max_occluded_sec
        self.max_speed = max_speed  # minimap widths per second
        self.tracks: dict[str, ChampionTrack] = {}
        self.votes: dict[str, list] = {}  # name -> [last time, team votes]
        self.frame = 0
        self.candidates = 0
        self._sets: dict[int, IconSet] = {}
        self._reset_fit()
        self._size_settled = False
        self._blank_frames = 0
        self.base_rad = self.rad = 13

    @property
    def roster(self) -> dict[str, ChampionTrack]:
        return self.tracks

    def icon_set(self, rad: int) -> IconSet:
        if rad not in self._sets:
            self._sets[rad] = IconSet(self.icons, rad)
        return self._sets[rad]

    def reset_for_minimap_size(self, sz: int) -> None:
        self.base_rad = self.rad = max(8, round(sz * ICON_RADIUS))
        self._sets.clear()
        self._reset_fit()
        self._size_settled = False
        for tr in self.tracks.values():
            tr.state, tr.last_t = "MISSING", -99.0

    def register_champion(self, name: str, champion_id: str, team: str, known: bool = True) -> bool:
        """`known` teams come from the user and are never changed."""
        if team not in TEAMS or name not in self.index or name in self.tracks or len(self.tracks) >= ROSTER_SIZE:
            return False
        self.tracks[name] = ChampionTrack(name, champion_id, team)
        if known:
            self.tracks[name].team_votes[team] = 10**9
        return True

    def unregister_champion(self, name: str) -> None:
        self.tracks.pop(name, None)

    def _reset_fit(self) -> None:
        self._fit = {step: 0.0 for step in (-2, -1, 0, 1, 2)}
        self._fit_n = 0

    def _ring_centers(self, masks: dict[str, np.ndarray], rad: int) -> tuple[np.ndarray, dict[str, np.ndarray]]:
        """Possible icon centers as (x, y) rows, and how ring-like each pixel's surroundings are per team."""
        kernel = self.icon_set(rad).ring_kernel
        maps = {tm: cv2.filter2D(m, cv2.CV_32F, kernel, borderType=cv2.BORDER_CONSTANT) for tm, m in masks.items()}
        points: list[np.ndarray] = []
        for resp in maps.values():
            peak = (resp >= 0.22) & (resp >= cv2.dilate(resp, np.ones((3, 3), np.uint8)))
            ys, xs = np.nonzero(peak)
            best = np.argsort(-resp[ys, xs])[:45]
            points.append(np.stack([xs[best], ys[best]], axis=1))
        return np.concatenate(points), maps

    def detect(self, mm_bgr: np.ndarray, t_sec: float, discover: bool) -> list[dict]:
        sz, rad = mm_bgr.shape[0], self.rad
        icons = self.icon_set(rad)
        masks = team_ring_masks(mm_bgr)
        centers, maps = self._ring_centers(masks, rad)

        predicted: dict[int, tuple[float, float, float]] = {}
        for name, tr in self.tracks.items():
            dt = t_sec - tr.last_t
            if dt < 1.5:
                reach = self.max_speed * sz * (t_sec - tr.last_direct_t) + 0.5 * rad
                predicted[self.index[name]] = (tr.cx + tr.vx * dt, tr.cy + tr.vy * dt, reach)
        if predicted:
            # A camera box can break a ring, so also look where champions should be.
            spots = [(round(x) + dx, round(y) + dy) for x, y, _ in predicted.values() for dx in (-2, 0, 2) for dy in (-2, 0, 2)]
            centers = np.concatenate([centers, np.clip(np.array(spots, dtype=np.int64), 0, sz - 1)])
        centers = np.unique(centers, axis=0)
        self.candidates = len(centers)
        if not len(centers):
            return []

        def pad(m: np.ndarray) -> np.ndarray:
            return cv2.copyMakeBorder(m, rad, rad, rad, rad, cv2.BORDER_CONSTANT)

        soft = pad(soften(mm_bgr.astype(np.float32)))
        free = pad(np.ones((sz, sz), np.float32))  # 0 where an icon was already found
        red_px, ally_px = pad(masks["RED"]), pad(np.maximum(masks["BLUE"], masks["SELF"]))
        dy, dx = np.nonzero(icons.disc)
        ring_dy, ring_dx = np.nonzero(icons.ring)
        found: list[dict] = []
        found_ids: set[int] = set()

        def weights(pts: np.ndarray) -> np.ndarray:
            return free[pts[:, 1:2] + dy, pts[:, 0:1] + dx]

        def pixels(pts: np.ndarray) -> np.ndarray:
            return soft[pts[:, 1:2] + dy, pts[:, 0:1] + dx]

        def ring_colors(pts: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
            """How much of the uncovered ring is red, and how much is an ally's color."""
            ys, xs = pts[:, 1:2] + ring_dy, pts[:, 0:1] + ring_dx
            w = free[ys, xs]
            n = w.sum(axis=1) + 1e-6
            return (red_px[ys, xs] * w).sum(axis=1) / n, (ally_px[ys, xs] * w).sum(axis=1) / n

        def rank(pts: np.ndarray, pool: np.ndarray, s: np.ndarray, vis: np.ndarray, slack: float = 0.0) -> np.ndarray:
            """How good each match is, or -1 when it isn't good enough. `slack` lowers the bar."""
            red, ally = ring_colors(pts)
            hidden = 1.0 - vis
            margin = s - runner_up(s) + slack
            s = s + slack
            shown = 0.85 + 0.15 * vis
            # The less of an icon that's visible, the better it has to match. New champions need a clear view.
            ok = (vis[:, None] >= 0.55) & (s >= 0.72 + 0.15 * hidden[:, None]) & (margin >= 0.12) & (np.maximum(red, ally)[:, None] >= 0.40)
            out = np.where(ok, s * shown[:, None], -1.0)
            for c, champ in enumerate(pool):
                tr = self.tracks.get(self.names[champ])
                if tr is None:
                    continue
                own, other = (red, ally) if tr.team == "RED" else (ally, red)
                need, bonus = 0.60 + 0.20 * hidden, 0.0
                if champ in predicted:
                    px, py, reach = predicted[champ]
                    near = np.hypot(pts[:, 0] - px, pts[:, 1] - py) <= reach
                    bonus = np.where(near, 0.05, 0.0)
                    # Champions do blink and recall, but a jump should be a clear match.
                    need = np.where(near, need - 0.06, np.maximum(need, 0.80))
                ok = (vis >= 0.16) & (s[:, c] >= need) & (margin[:, c] >= 0.04 + 0.08 * hidden) & (own >= 0.20) & (own >= other - 0.15)
                out[:, c] = np.where(ok, (s[:, c] + bonus) * shown, -1.0)
            return out

        def peel(pts: np.ndarray, pool: np.ndarray, slack: float) -> int:
            """Takes icons off the pile, topmost first. Returns how many it found."""
            pool = np.array([c for c in pool if c not in found_ids], dtype=np.int64)
            if not len(pts) or not len(pool):
                return 0
            count = 0
            pts = pts.copy()
            pix = pixels(pts)
            w = weights(pts)
            scores, vis = icons.match(pix, w, pool), w.mean(axis=1)
            # A sliver of an icon scores much lower a pixel off, so the first look is lenient and the exact spot decides.
            ranks = rank(pts, pool, scores, vis, slack)
            for _ in range(6 * ROSTER_SIZE):
                i, c = np.unravel_index(np.argmax(ranks), ranks.shape)
                if ranks[i, c] <= 0:
                    break
                x, y = pts[i]
                for _ in range(3):
                    around = np.array([(x + ox, y + oy) for ox in (-1, 0, 1) for oy in (-1, 0, 1) if 0 <= x + ox < sz and 0 <= y + oy < sz])
                    w = weights(around)
                    s = icons.match(pixels(around), w, pool[c : c + 1])[:, 0]
                    k = int(np.argmax(s * (0.85 + 0.15 * w.mean(axis=1))))
                    if tuple(around[k]) == (x, y):
                        break
                    x, y = around[k]
                spot = np.array([(x, y)])
                w = weights(spot)
                exact, seen = icons.match(pixels(spot), w, pool), w.mean(axis=1)
                exact[:, [n for n, champ in enumerate(pool) if champ in found_ids]] = -1.0
                score = float(exact[0, c])
                value = float(rank(spot, pool, exact, seen)[0, c])
                if value <= 0 or self._looks_like_terrain(soft, free, x, y, icons, score):
                    ranks[np.hypot(pts[:, 0] - x, pts[:, 1] - y) <= 1.5, c] = -1.0
                    ranks[i, c] = -1.0
                    continue
                if value < ranks[i, c] - slack:
                    # It looked better than it is. Something else may be on top.
                    ranks[i, c] = value
                    if value < ranks.max():
                        continue
                name = self.names[pool[c]]
                team = max(TEAMS, key=lambda tm: maps[tm][y, x])
                tr = self.tracks.get(name)
                clear = float(seen[0])
                found.append({
                    "champion": name,
                    "champion_id": tr.champion_id if tr else self.ids.get(name, name),
                    "team": tr.team if tr else team,
                    "ring_team": team if clear >= 0.6 and maps[team][y, x] >= 0.3 else None,
                    "known": tr is not None,
                    "cx": int(x), "cy": int(y), "rad": rad,
                    "score": round(score, 3), "vis_frac": round(clear, 3),
                    "source": "icon" if clear > 0.95 else "stack",
                })
                found_ids.add(int(pool[c]))
                count += 1
                cv2.circle(free, (int(x) + rad, int(y) + rad), rad, 0.0, -1)
                close = np.nonzero(np.hypot(pts[:, 0] - x, pts[:, 1] - y) <= 2 * rad)[0]
                gone = [n for n, champ in enumerate(pool) if champ in found_ids]
                if len(close):
                    w = weights(pts[close])
                    scores[close], vis[close] = icons.match(pix[close], w, pool), w.mean(axis=1)
                    scores[:, gone] = -1.0
                    ranks[close] = rank(pts[close], pool, scores[close], vis[close], slack)
                ranks[:, gone] = -1.0
            return count

        known = np.array([self.index[n] for n in self.tracks], dtype=np.int64)
        peel(centers, known, 0.22)
        if discover:
            red, ally = ring_colors(centers)
            unexplained = centers[(np.maximum(red, ally) >= 0.30) & (weights(centers).mean(axis=1) >= 0.55)]
            if peel(unexplained, np.arange(len(self.names)), DISCOVER_SLACK):
                peel(centers, known, 0.22)
        return found

    def _looks_like_terrain(self, soft: np.ndarray, free: np.ndarray, x: int, y: int, icons: IconSet, score: float) -> bool:
        """Whether the bare map explains these pixels about as well as the champion does. Some river bends look like Ryze."""
        if self._map is None:
            return False
        dy, dx = np.nonzero(icons.disc)
        w = free[y + dy, x + dx] > 0
        seen = soft[y + dy, x + dx][w].reshape(-1)
        seen = seen - seen.mean()
        # Calibration is only good to a couple of pixels.
        terrain = cv2.copyMakeBorder(self._map, icons.rad + 2, icons.rad + 2, icons.rad + 2, icons.rad + 2, cv2.BORDER_CONSTANT)
        oy, ox = (o.reshape(-1, 1) for o in np.mgrid[:5, :5])
        bare = terrain[y + dy[w] + oy, x + dx[w] + ox].reshape(25, -1)
        bare = bare - bare.mean(axis=1, keepdims=True)
        likeness = bare @ seen / (np.linalg.norm(bare, axis=1) * np.linalg.norm(seen) + 1e-6)
        return bool(likeness.max() > score - 0.15)

    def _fit_radius(self, soft_src: np.ndarray, found: list[dict]) -> None:
        """Moves to another icon radius when portraits match better at it."""
        clear = [d for d in found if d["vis_frac"] > 0.95 and d["score"] > 0.6][:3]
        if not clear:
            return
        for step in self._fit:
            r = self.rad + step
            if r < 7 or abs(r - self.base_rad) > 2:
                self._fit[step] = -1e9
                continue
            icons = self.icon_set(r)
            img = cv2.copyMakeBorder(soft_src, r + 1, r + 1, r + 1, r + 1, cv2.BORDER_REPLICATE)
            dy, dx = np.nonzero(icons.disc)
            for d in clear:
                pts = np.array([(d["cx"] + 1 + ox, d["cy"] + 1 + oy) for ox in (-1, 0, 1) for oy in (-1, 0, 1)])
                pix = img[pts[:, 1:2] + dy, pts[:, 0:1] + dx]
                self._fit[step] += float(icons.match(pix, np.ones(pix.shape[:2], np.float32), np.array([self.index[d["champion"]]])).max())
        self._fit_n += len(clear)
        if self._fit_n >= (12 if self._size_settled else 3):
            # Smaller discs match better by chance, so shrinking needs more proof.
            gain = {step: total / self._fit_n - (0.04 if step < 0 else 0.01 if step else 0.0) for step, total in self._fit.items()}
            best = max(gain, key=gain.get)
            if best:
                self.rad += best
            else:
                self._size_settled = True
            self._reset_fit()

    def _covered_spot(self, tr: ChampionTrack, found: list[dict], t_sec: float, sz: int) -> tuple[float, float] | None:
        """The nearest place this champion could be where the icons found this frame hide it, if there is one."""
        rad = self.rad
        reach = min(self.max_speed * sz * (t_sec - tr.last_direct_t), 2.0 * rad) + 2.0
        near = [d for d in found if math.hypot(d["cx"] - tr.cx, d["cy"] - tr.cy) <= rad + reach]
        if not near:
            return None
        yy, xx = np.mgrid[-rad : rad + 1, -rad : rad + 1]
        inside = xx**2 + yy**2 <= rad**2
        px, py = xx[inside], yy[inside]
        spots = [(tr.cx, tr.cy)]
        for d in near + [{"cx": np.mean([d["cx"] for d in near]), "cy": np.mean([d["cy"] for d in near])}]:
            ddx, ddy = d["cx"] - tr.cx, d["cy"] - tr.cy
            dist = math.hypot(ddx, ddy)
            for f in (0.5, 1.0):
                go = min(dist * f, reach)
                if dist > 0:
                    spots.append((tr.cx + ddx / dist * go, tr.cy + ddy / dist * go))
        spots.sort(key=lambda p: math.hypot(p[0] - tr.cx, p[1] - tr.cy))
        for x, y in spots:
            hidden = np.zeros(len(px), bool)
            for d in near:
                hidden |= (px + x - d["cx"]) ** 2 + (py + y - d["cy"]) ** 2 <= (rad + 0.5) ** 2
            if hidden.mean() >= COVERED:
                return x, y
        return None

    def detect_and_track(self, mm_bgr: np.ndarray, t_sec: float) -> tuple[list[dict], list[dict], dict[str, str]]:
        """`(visible, occluded, state of every champion on the roster)`."""
        sz = mm_bgr.shape[0]
        if self.map_bgr is not None and (self._map is None or len(self._map) != sz):
            self._map = soften(cv2.resize(self.map_bgr, (sz, sz), interpolation=cv2.INTER_AREA).astype(np.float32))
        # A full roster is still checked now and then, for the next game.
        discover = self.frame % (2 if len(self.tracks) < ROSTER_SIZE else 20) == 0
        if self._blank_frames >= 5:
            self.rad = max(7, self.base_rad + (0, 1, -1, 2, -2)[self._blank_frames % 5])
        found = self.detect(mm_bgr, t_sec, discover)
        self._blank_frames = 0 if found else self._blank_frames + 1
        if self.frame % 5 == 0 or not self._size_settled:
            self._fit_radius(soften(mm_bgr.astype(np.float32)), found)
        self.frame += 1

        self._count_votes(found, t_sec)
        found = [d for d in found if d["champion"] in self.tracks]
        for d in found:
            tr = self.tracks[d["champion"]]
            if d["ring_team"]:
                tr.team_votes[d["ring_team"]] += 1
                tr.team = tr.team_votes.most_common(1)[0][0]
            d["team"] = tr.team
            dt = t_sec - tr.last_t
            if tr.state == "VISIBLE" and 0.001 < dt < 0.5:
                tr.vx = 0.65 * tr.vx + 0.35 * (d["cx"] - tr.cx) / dt
                tr.vy = 0.65 * tr.vy + 0.35 * (d["cy"] - tr.cy) / dt
                speed, limit = math.hypot(tr.vx, tr.vy), self.max_speed * sz
                if speed > limit:
                    tr.vx, tr.vy = tr.vx * limit / speed, tr.vy * limit / speed
            else:
                tr.vx = tr.vy = 0.0
            tr.state, tr.cx, tr.cy = "VISIBLE", float(d["cx"]), float(d["cy"])
            tr.last_t = tr.last_direct_t = t_sec
            tr.last_score = d["score"]

        seen = {d["champion"] for d in found}
        occluded: list[dict] = []
        for name, tr in self.tracks.items():
            # One bad frame shouldn't lose a stacked champion for good.
            if name in seen or (tr.state == "MISSING" and t_sec - tr.last_t > 0.5):
                continue
            spot = self._covered_spot(tr, found, t_sec, sz) if t_sec - tr.last_direct_t <= self.max_occluded_sec else None
            if spot is None:
                tr.state = "MISSING"
                continue
            tr.state, (tr.cx, tr.cy), tr.last_t = "OCCLUDED", spot, t_sec
            tr.vx = tr.vy = 0.0
            occluded.append({
                "champion": name, "champion_id": tr.champion_id, "team": tr.team,
                "cx": int(round(tr.cx)), "cy": int(round(tr.cy)), "rad": self.rad,
                "score": tr.last_score, "vis_frac": 0.0, "source": "occluded",
            })
        return found, occluded, {n: tr.state for n, tr in self.tracks.items()}

    def _count_votes(self, found: list[dict], t_sec: float) -> None:
        for d in found:
            if d["known"]:
                continue
            name = d["champion"]
            vote = self.votes.get(name)
            if vote is None or t_sec - vote[0] > 30.0:
                vote = self.votes[name] = [t_sec, Counter()]
            vote[0] = t_sec
            vote[1][d["ring_team"] or d["team"]] += 1
            if sum(vote[1].values()) < VOTES_TO_JOIN:
                continue
            if len(self.tracks) >= ROSTER_SIZE:
                stale = min(self.tracks.values(), key=lambda tr: tr.last_direct_t)
                if t_sec - stale.last_direct_t < 60.0:
                    continue
                self.unregister_champion(stale.name)
            self.register_champion(name, d["champion_id"], vote[1].most_common(1)[0][0], known=False)
            self.tracks[name].team_votes.update(vote[1])
            del self.votes[name]
