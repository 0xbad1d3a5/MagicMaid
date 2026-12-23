"""Run with `python -m unittest` in this folder."""
from __future__ import annotations

import os
import sys
import tempfile
import unittest

import cv2
import numpy as np

PLUGIN_DIR = os.path.dirname(os.path.abspath(__file__))
if PLUGIN_DIR not in sys.path:
    sys.path.insert(0, PLUGIN_DIR)

import lol_minimap_tracker as mt

TEAM_RING_BGR = {
    "BLUE": (245, 175, 45),
    "RED": (55, 65, 240),
    "SELF": (95, 235, 90),
}


def _paint_icon(img: np.ndarray, icon_bgr: np.ndarray, cx: int, cy: int, rad: int, team: str) -> None:
    h, w = img.shape[:2]
    inner_r = rad - 2
    d_in = inner_r * 2 + 1
    patch = cv2.resize(icon_bgr, (d_in, d_in), interpolation=cv2.INTER_AREA)
    x0, y0 = max(0, cx - rad - 1), max(0, cy - rad - 1)
    x1, y1 = min(w, cx + rad + 2), min(h, cy + rad + 2)
    yy, xx = np.ogrid[y0:y1, x0:x1]
    d2 = (xx - cx) ** 2 + (yy - cy) ** 2
    roi = img[y0:y1, x0:x1]
    roi[(d2 <= (rad + 0.5) ** 2) & (d2 > (rad - 0.5) ** 2)] = (18, 18, 22)
    roi[(d2 <= (rad - 0.3) ** 2) & (d2 > (inner_r - 0.3) ** 2)] = TEAM_RING_BGR[team]

    px0, py0 = max(0, cx - inner_r), max(0, cy - inner_r)
    px1, py1 = min(w, cx + inner_r + 1), min(h, cy + inner_r + 1)
    pyy, pxx = np.ogrid[py0:py1, px0:px1]
    pmask = ((pxx - cx) ** 2 + (pyy - cy) ** 2) <= (inner_r - 0.2) ** 2
    sub = patch[py0 - (cy - inner_r) : py1 - (cy - inner_r), px0 - (cx - inner_r) : px1 - (cx - inner_r)]
    img[py0:py1, px0:px1][pmask] = sub[pmask]


class TrackerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.icons = mt.ChampionIcons(mt.DDRAGON_DIR)
        cls.ref_map = cv2.imread(os.path.join(mt.DDRAGON_DIR, "map11.png"))

    def pipeline(self, roster: str = "") -> mt.ChampionPipeline:
        pipe = mt.ChampionPipeline(self.icons, self.ref_map)
        for name, cid, team in mt.parse_roster_arg(roster, self.icons):
            pipe.tracker.register_champion(name, cid, team)
        return pipe

    def frame(self, *placed: tuple[str, int, int, str], sz: int = 280, rad: int = 13) -> np.ndarray:
        """Later champions are drawn on top."""
        img = cv2.resize(self.ref_map, (sz, sz), interpolation=cv2.INTER_AREA)
        for name, x, y, team in placed:
            _paint_icon(img, self.icons.icons_by_name[name], x, y, rad, team)
        return img

    def test_parse_roster_arg(self) -> None:
        parsed = mt.parse_roster_arg("SELF:jinx; BLUE: Ahri, LeeSin ; RED: Lux, Caitlyn", self.icons)
        self.assertEqual({n: t for n, _cid, t in parsed}, {"Jinx": "SELF", "Ahri": "BLUE", "Lee Sin": "BLUE", "Lux": "RED", "Caitlyn": "RED"})

    def test_learns_an_unknown_roster_with_teams(self) -> None:
        # Thresh's portrait is green, which used to make him look like the player.
        placed = {"Thresh": (190, 249, "BLUE"), "Darius": (28, 91, "BLUE"), "Yasuo": (148, 133, "RED"), "Ahri": (129, 151, "BLUE")}
        pipe = self.pipeline()
        img = self.frame(*((n, x, y, tm) for n, (x, y, tm) in placed.items()))
        for i in range(12):
            visible, _ = pipe.process(img, i / 20)
        self.assertEqual({d["champion"]: d["team"] for d in visible}, {n: tm for n, (_, _, tm) in placed.items()})

    def test_terrain_is_never_a_champion(self) -> None:
        for sz in (200, 280, 374):
            pipe = self.pipeline()
            for i in range(40):
                pipe.process(self.frame(sz=sz), i / 20)
            self.assertEqual(dict(pipe.tracker.roster), {}, sz)

    def test_adjusts_to_the_icon_size(self) -> None:
        pipe = self.pipeline()
        for i in range(20):
            visible, _ = pipe.process(self.frame(("Darius", 60, 130, "BLUE"), ("Yasuo", 250, 120, "RED"), sz=374, rad=19), i / 20)
        self.assertEqual(pipe.tracker.rad, 19)
        self.assertEqual({d["champion"] for d in visible}, {"Darius", "Yasuo"})

    def test_finds_overlapping_champions(self) -> None:
        pipe = self.pipeline("BLUE:Ahri,Lee Sin;RED:Lux,Yasuo")
        visible, _ = pipe.process(self.frame(("Lee Sin", 180, 196, "BLUE"), ("Ahri", 194, 194, "BLUE"), ("Yasuo", 186, 209, "RED"), ("Lux", 200, 207, "RED")), 1.0)
        self.assertEqual({d["champion"] for d in visible}, {"Lee Sin", "Ahri", "Yasuo", "Lux"})

    def test_covered_champion_is_occluded_and_survives_a_bad_frame(self) -> None:
        pipe = self.pipeline("RED:Caitlyn,Lux")
        states = pipe.tracker.tracks
        pipe.process(self.frame(("Caitlyn", 222, 238, "RED"), ("Lux", 208, 244, "RED")), 1.00)
        stacked = self.frame(("Caitlyn", 220, 239, "RED"), ("Lux", 220, 239, "RED"))
        pipe.process(stacked, 1.05)
        self.assertEqual(states["Caitlyn"].state, "OCCLUDED")
        pipe.process(self.frame(), 1.10)
        self.assertEqual(states["Caitlyn"].state, "MISSING")
        pipe.process(stacked, 1.15)
        self.assertEqual((states["Lux"].state, states["Caitlyn"].state), ("VISIBLE", "OCCLUDED"))

    def test_leaving_vision_next_to_someone_is_missing(self) -> None:
        pipe = self.pipeline("BLUE:Ahri;RED:Viego")
        pipe.process(self.frame(("Ahri", 185, 195, "BLUE"), ("Viego", 203, 195, "RED")), 1.00)
        self.assertEqual(pipe.tracker.tracks["Viego"].state, "VISIBLE")
        pipe.process(self.frame(("Ahri", 185, 195, "BLUE")), 1.05)
        self.assertEqual(pipe.tracker.tracks["Viego"].state, "MISSING")

    def test_calibration_needs_a_minimap(self) -> None:
        gray = cv2.cvtColor(self.ref_map, cv2.COLOR_BGR2GRAY)
        chat = np.full((900, 1200, 3), (49, 51, 56), np.uint8)
        # Empty areas used to score a perfect 1.0.
        self.assertLess(mt.calibrate_minimap_rect(chat, gray)[0], mt.MIN_MAP_SCORE)
        for y in range(420, 900, 24):
            cv2.putText(chat, "some chat messages about a game of League", (720, y), cv2.FONT_HERSHEY_SIMPLEX, 0.6, (220, 222, 225), 1, cv2.LINE_AA)
        self.assertLess(mt.calibrate_minimap_rect(chat, gray)[0], mt.MIN_MAP_SCORE)
        chat[580:880, 880:1180] = cv2.resize(self.ref_map, (300, 300), interpolation=cv2.INTER_AREA)
        score, sz, x, y = mt.calibrate_minimap_rect(chat, gray)
        self.assertGreater(score, mt.MIN_MAP_SCORE)
        for got, want in ((sz, 300), (x, 880), (y, 580)):
            self.assertAlmostEqual(got, want, delta=2)

    def test_reading_the_state_file_does_not_stop_the_tracker(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            path = os.path.join(td, "state.json")
            mt.atomic_write_json(path, {"n": 1})
            with open(path, encoding="utf-8"):
                mt.atomic_write_json(path, {"n": 2})
            mt.atomic_write_json(path, {"n": 3})
            with open(path, encoding="utf-8") as f:
                self.assertEqual(f.read(), '{\n  "n": 3\n}')
            self.assertEqual(os.listdir(td), ["state.json"])

    def test_save_annotated_snapshot_with_occluded(self) -> None:
        dets = [
            {"champion": "Lux", "team": "RED", "u": 0.75, "v": 0.80, "radius_px": 13, "score": 0.92, "state": "VISIBLE", "occluded": False},
            {"champion": "Caitlyn", "team": "RED", "u": 0.75, "v": 0.80, "radius_px": 13, "score": 0.88, "state": "OCCLUDED", "occluded": True},
        ]
        with tempfile.TemporaryDirectory() as td:
            path = os.path.join(td, "snap.png")
            mt.save_annotated_snapshot(self.frame(), dets, path, "blue")
            self.assertGreater(os.path.getsize(path), 1000)


if __name__ == "__main__":
    unittest.main()
