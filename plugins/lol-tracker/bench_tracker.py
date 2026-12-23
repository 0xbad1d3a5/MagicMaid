"""
Scores the tracker on simulated games: `python bench_tracker.py [--games 6] [--seeded] [--json out.json]`.

Each game has a random roster, draw order, minimap size and icon size, and is encoded as H.264 (needs ffmpeg).
It runs `ChampionPipeline`, the same code as the live tracker. Results are repeatable: every random choice comes
from the game's seed, and the true positions are the ones that were drawn.

Simulated icons are cleaner than real ones, so use this to compare versions, not to predict accuracy in a real game.
"""
from __future__ import annotations

import argparse
import json
import math
import os
import random
import subprocess
import tempfile
import time

import cv2
import numpy as np

import lol_minimap_tracker as mt

FPS = 20
SECONDS = 30
SIZES = (200, 280, 374)  # 374 px is what a 1080p stream shows
RING_BGR = {"BLUE": (245, 175, 45), "RED": (55, 65, 240), "SELF": (95, 235, 90)}
LANES = {
    "top": ((0.10, 0.34), (0.14, 0.22)),
    "jungle": ((0.36, 0.62), (0.66, 0.36)),
    "mid": ((0.45, 0.55), (0.54, 0.46)),
    "bot": ((0.70, 0.91), (0.82, 0.87)),
    "support": ((0.66, 0.89), (0.86, 0.82)),
}
FIGHTS = ((0.67, 0.71), (0.33, 0.29), (0.50, 0.50))
# Share of an icon's portrait that other icons cover.
BUCKETS = ((0.0, 0.25), (0.25, 0.5), (0.5, 0.7), (0.7, 0.85), (0.85, 1.01))


class Game:
    def __init__(self, seed: int, icons: mt.ChampionIcons, ref_map: np.ndarray) -> None:
        rng = random.Random(seed)
        self.seed = seed
        self.sz = SIZES[seed % len(SIZES)]
        self.rad = max(8, round(self.sz * rng.uniform(0.043, 0.050)))
        self.base = cv2.resize(ref_map, (self.sz, self.sz), interpolation=cv2.INTER_AREA)
        names = rng.sample(sorted(icons.icons_by_name), 10)
        self.team = {n: ("SELF" if i == 0 else "BLUE") if i < 5 else "RED" for i, n in enumerate(names)}
        self.order = names[:]
        rng.shuffle(self.order)
        d = (self.rad - 2) * 2 + 1
        self.patches = {n: cv2.resize(icons.icons_by_name[n], (d, d), interpolation=cv2.INTER_AREA) for n in names}

        fight = rng.choice(FIGHTS)
        self.paths: dict[str, list[tuple[float, float, float]]] = {}
        self.wobble: dict[str, tuple[float, float]] = {}
        for i, n in enumerate(names):
            u, v = LANES[list(LANES)[i % 5]][0 if i < 5 else 1]
            near = lambda cu, cv_, r: (cu + rng.uniform(-r, r), cv_ + rng.uniform(-r, r))
            path = [(0.0, *near(u, v, 0.02)), (3.0, *near(u, v, 0.05)), (6.0, *near(u, v, 0.05))]
            path += [(t, *near(*fight, 0.05)) for t in (11.0, 13.5, 16.0, 18.5, 20.5)]
            path += [(25.0, *near(u, v, 0.08)), (30.0, *near(u, v, 0.05))]
            self.paths[n] = path
            self.wobble[n] = (rng.uniform(0, 6.3), rng.uniform(0, 6.3))
        # The enemy bot lane stands on one spot, so one of them is fully covered.
        spot = (0.80, 0.86)
        for n in names[8:]:
            self.paths[n][1:3] = [(2.5, *spot), (4.5, *spot)]
        self.cam = (rng.uniform(0, 6.3), rng.uniform(0, 6.3))

    def position(self, n: str, t: float) -> tuple[int, int]:
        path = self.paths[n]
        for (t0, u0, v0), (t1, u1, v1) in zip(path, path[1:]):
            if t <= t1:
                a = (t - t0) / (t1 - t0)
                a = a * a * (3 - 2 * a)
                u, v = u0 + (u1 - u0) * a, v0 + (v1 - v0) * a
                break
        else:
            _, u, v = path[-1]
        if 11 < t < 21:
            a, b = self.wobble[n]
            u += 0.012 * math.sin(2.1 * t + a)
            v += 0.012 * math.cos(1.8 * t + b)
        lo, hi = self.rad + 2, self.sz - self.rad - 3
        return int(np.clip(round(u * self.sz), lo, hi)), int(np.clip(round(v * self.sz), lo, hi))

    def render(self, t: float) -> tuple[np.ndarray, dict[str, dict]]:
        sz, rad = self.sz, self.rad
        pos = {n: self.position(n, t) for n in self.order}
        vision = np.zeros((sz, sz), np.float32)
        lights = [(0.10, 0.90, 0.24), (0.08, 0.55, 0.085), (0.32, 0.68, 0.085), (0.45, 0.92, 0.085), (0.67, 0.71, 0.11)]
        lights += [(pos[n][0] / sz, pos[n][1] / sz, 0.125) for n, tm in self.team.items() if tm != "RED"]
        for u, v, r in lights:
            cv2.circle(vision, (int(u * sz), int(v * sz)), int(r * sz), 1.0, -1)
        vision = cv2.GaussianBlur(vision, (11, 11), 3.0)
        gray = cv2.cvtColor(self.base, cv2.COLOR_BGR2GRAY)[:, :, None].astype(np.float32)
        lit = self.base.astype(np.float32)
        m = vision[:, :, None]
        img = np.clip(lit * m + (lit * 0.34 + gray * 0.12) * (1 - m), 0, 255).astype(np.uint8)

        dot = max(2, round(sz * 0.009))
        for u, v, col in ((0.08, 0.55, "BLUE"), (0.32, 0.68, "BLUE"), (0.45, 0.92, "BLUE"), (0.55, 0.08, "RED"), (0.68, 0.32, "RED"), (0.92, 0.45, "RED")):
            cv2.circle(img, (int(u * sz), int(v * sz)), dot + 1, RING_BGR[col], -1)
        for u, v in ((0.10, 0.30), (0.50, 0.50), (0.77, 0.90)):
            for k in range(4):
                off = int(math.sin(t + k) * sz * 0.012)
                cv2.circle(img, (int(u * sz) + off - k * dot, int(v * sz) + k), dot, RING_BGR["BLUE"], -1)
                cv2.circle(img, (int(u * sz) + off + (k + 2) * dot, int(v * sz) - k), dot, RING_BGR["RED"], -1)
        cx, cy = (0.55 + 0.15 * math.sin(0.35 * t + self.cam[0])) * sz, (0.62 + 0.15 * math.cos(0.28 * t + self.cam[1])) * sz
        box = (int(cx - 0.11 * sz), int(cy - 0.07 * sz)), (int(cx + 0.11 * sz), int(cy + 0.07 * sz))

        yy, xx = np.ogrid[:sz, :sz]
        owner = np.full((sz, sz), -1, np.int16)
        truth: dict[str, dict] = {}
        inner = rad - 2
        for z, n in enumerate(self.order):
            x, y = pos[n]
            visible = self.team[n] != "RED" or vision[y, x] >= 0.45
            truth[n] = {"x": x, "y": y, "visible": bool(visible), "team": self.team[n]}
            if not visible:
                continue
            d2 = (xx - x) ** 2 + (yy - y) ** 2
            img[d2 <= (rad + 0.6) ** 2] = (18, 18, 22)
            img[d2 <= (rad - 0.3) ** 2] = RING_BGR[self.team[n]]
            disc = d2 <= (inner - 0.2) ** 2
            roi = disc[y - inner : y + inner + 1, x - inner : x + inner + 1]
            img[y - inner : y + inner + 1, x - inner : x + inner + 1][roi] = self.patches[n][roi]
            owner[d2 <= (rad + 0.5) ** 2] = z
        for z, n in enumerate(self.order):
            g = truth[n]
            if g["visible"]:
                disc = (xx - g["x"]) ** 2 + (yy - g["y"]) ** 2 <= inner**2
                g["covered"] = 1.0 - float((owner[disc] == z).mean())
        cv2.rectangle(img, *box, (235, 235, 235), 1)
        return img, truth

    def play(self) -> tuple[list[np.ndarray], list[dict[str, dict]]]:
        """Frames as a viewer of the stream sees them, and what was drawn in each."""
        rendered = [self.render(i / FPS) for i in range(FPS * SECONDS)]
        fd, path = tempfile.mkstemp(suffix=".mp4")
        os.close(fd)
        try:
            subprocess.run(
                ["ffmpeg", "-y", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "bgr24", "-s", f"{self.sz}x{self.sz}", "-r", str(FPS),
                 "-i", "-", "-c:v", "libx264", "-preset", "fast", "-crf", "24", "-pix_fmt", "yuv420p", path],
                input=b"".join(f.tobytes() for f, _ in rendered), check=True,
            )
            cap = cv2.VideoCapture(path)
            frames = []
            while True:
                ok, frame = cap.read()
                if not ok:
                    break
                frames.append(frame)
            cap.release()
        finally:
            os.remove(path)
        assert len(frames) == len(rendered)
        return frames, [t for _, t in rendered]


def score_game(game: Game, icons: mt.ChampionIcons, ref_map: np.ndarray, seeded: bool) -> dict:
    pipe = mt.ChampionPipeline(icons, ref_map)
    if seeded:
        ids = dict(zip(icons.names, icons.ids))
        for n, tm in game.team.items():
            pipe.tracker.register_champion(n, ids[n], tm)
    r = {"right": 0, "wrong": 0, "missed": 0, "not_in_game": 0, "in_fog": 0, "wrong_place": 0, "wrong_team": 0, "seen": 0, "seen_right": 0, "vanished": 0, "stacked": 0, "ms": []}
    r["covered"] = [[0, 0] for _ in BUCKETS]
    phantoms: set[str] = set()
    ever: set[str] = set()
    for i, (frame, truth) in enumerate(zip(*game.play())):
        t0 = time.perf_counter()
        visible, occluded = pipe.process(frame, 1000.0 + i / FPS)
        r["ms"].append((time.perf_counter() - t0) * 1000)
        hits = set()
        for d in visible + occluded:
            n = d["champion"]
            g = truth.get(n)
            # A covered champion only has to be placed in the right pile.
            limit = game.rad * (1.1 if d["source"] == "occluded" else 0.6)
            r["seen"] += d["source"] != "occluded"
            if g is None:
                r["not_in_game"] += 1
                phantoms.add(n)
            elif not g["visible"]:
                r["in_fog"] += 1
            elif math.hypot(d["cx"] - g["x"], d["cy"] - g["y"]) > limit:
                r["wrong_place"] += 1
            else:
                hits.add(n)
                r["seen_right"] += d["source"] != "occluded"
                r["wrong_team"] += d["team"] != g["team"]
        present = {d["champion"] for d in visible + occluded}
        for n, g in truth.items():
            if not g["visible"]:
                continue
            r["right" if n in hits else "missed"] += 1
            for b, (lo, hi) in zip(r["covered"], BUCKETS):
                if lo <= g["covered"] < hi:
                    b[0] += n in hits
                    b[1] += 1
            if g["covered"] > 0.5 and n in ever:
                r["stacked"] += 1
                r["vanished"] += n not in present
        ever |= hits
    r["wrong"] = r["not_in_game"] + r["in_fog"] + r["wrong_place"]
    r["locked"] = len(set(pipe.tracker.roster) & set(game.team))
    r["phantoms"] = sorted(phantoms)
    return r


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--games", type=int, default=6)
    p.add_argument("--first-seed", type=int, default=0)
    p.add_argument("--seeded", action="store_true", help="Tell the tracker the roster, like --roster does.")
    p.add_argument("--json", help="Also write the results here.")
    args = p.parse_args()

    icons = mt.ChampionIcons(mt.DDRAGON_DIR)
    ref_map = cv2.imread(os.path.join(mt.DDRAGON_DIR, "map11.png"))
    results = []
    for seed in range(args.first_seed, args.first_seed + args.games):
        game = Game(seed, icons, ref_map)
        r = score_game(game, icons, ref_map, args.seeded)
        results.append(r)
        recall = r["right"] / (r["right"] + r["missed"])
        precision = r["right"] / max(1, r["right"] + r["wrong"])
        print(f"game {seed} {game.sz}px r{game.rad}: recall {recall:6.1%}  precision {precision:6.1%}  locked {r['locked']}/10  "
              f"{np.median(r['ms']):5.1f} ms (p95 {np.percentile(r['ms'], 95):5.1f})  phantoms {r['phantoms']}", flush=True)

    total = {k: sum(r[k] for r in results) for k in ("right", "wrong", "missed", "not_in_game", "in_fog", "wrong_place", "wrong_team", "seen", "seen_right", "vanished", "stacked", "locked")}
    ms = [m for r in results for m in r["ms"]]
    print(f"\n{'known roster' if args.seeded else 'unknown roster'}, {len(results)} games")
    print(f"recall {total['right'] / (total['right'] + total['missed']):.1%}  precision {total['right'] / max(1, total['right'] + total['wrong']):.1%}  "
          f"locked {total['locked']}/{10 * len(results)}  {np.median(ms):.1f} ms (p95 {np.percentile(ms, 95):.1f})")
    print(f"champions seen directly, which is what callouts use: {total['seen_right'] / max(1, total['seen']):.2%} right")
    print(f"errors: {total['not_in_game']} not in the game, {total['in_fog']} in fog, {total['wrong_place']} in the wrong place, {total['wrong_team']} on the wrong team")
    print(f"stacked champions reported missing: {total['vanished']}/{total['stacked']}")
    for i, (lo, hi) in enumerate(BUCKETS):
        hit, n = (sum(r["covered"][i][k] for r in results) for k in (0, 1))
        print(f"  {lo:4.0%}-{min(hi, 1):4.0%} covered: {hit / max(1, n):6.1%} of {n}")
    if args.json:
        with open(args.json, "w", encoding="utf-8") as f:
            json.dump(results, f)


if __name__ == "__main__":
    main()
