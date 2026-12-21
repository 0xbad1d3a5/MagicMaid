"""Focused unit tests for `lol_stacked_tracker.py` and `lol_minimap_tracker.py` integration."""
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
import lol_stacked_tracker as st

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


class StackedTrackerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.matcher = mt.ChampionMatcher(mt.DDRAGON_DIR)
        ref = cv2.imread(os.path.join(mt.DDRAGON_DIR, "map11.png"))
        assert ref is not None
        cls.base_map = cv2.resize(ref, (280, 280), interpolation=cv2.INTER_AREA)

    def _make_tracker(self, roster_str: str) -> st.StackedMinimapTracker:
        trk = st.StackedMinimapTracker(self.matcher.icons_by_name, icon_rad=13)
        for cname, cid, team in mt.parse_roster_arg(roster_str, self.matcher):
            trk.register_champion(cname, cid, team)
        return trk

    def test_parse_roster_arg(self) -> None:
        parsed = mt.parse_roster_arg("SELF:jinx; BLUE: Ahri, LeeSin ; RED: Lux, Caitlyn", self.matcher)
        self.assertEqual(len(parsed), 5)
        by_name = {n: t for n, _cid, t in parsed}
        self.assertEqual(by_name["Jinx"], "SELF")
        self.assertEqual(by_name["Lee Sin"], "BLUE")
        self.assertEqual(by_name["Caitlyn"], "RED")

    def test_single_icon_fast_path_rejects_river(self) -> None:
        trk = self._make_tracker("BLUE:Ahri,Darius;RED:Yasuo")
        frame = self.base_map.copy()
        _paint_icon(frame, self.matcher.icons_by_name["Darius"], 32, 92, 13, "BLUE")
        _paint_icon(frame, self.matcher.icons_by_name["Ahri"], 130, 152, 13, "BLUE")
        _paint_icon(frame, self.matcher.icons_by_name["Yasuo"], 156, 126, 13, "RED")

        vis, occ, states = trk.detect_and_track(frame, 1.0)
        names = {d["champion"]: d for d in vis}
        self.assertEqual(set(names.keys()), {"Darius", "Ahri", "Yasuo"})
        self.assertEqual(len(occ), 0)
        for d in names.values():
            self.assertEqual(d["source"], "single")
        self.assertEqual(states["Ahri"], "VISIBLE")

    def test_partial_overlap_masked_peeling(self) -> None:
        trk = self._make_tracker("BLUE:Ahri,Lee Sin;RED:Lux,Yasuo")
        frame = self.base_map.copy()
        # Tight ~50% overlapping 4-champ Dragon skirmish pile
        _paint_icon(frame, self.matcher.icons_by_name["Lee Sin"], 182, 198, 13, "BLUE")
        _paint_icon(frame, self.matcher.icons_by_name["Ahri"], 194, 196, 13, "BLUE")
        _paint_icon(frame, self.matcher.icons_by_name["Yasuo"], 188, 208, 13, "RED")
        _paint_icon(frame, self.matcher.icons_by_name["Lux"], 198, 206, 13, "RED")

        vis, _occ, _states = trk.detect_and_track(frame, 1.0)
        found = {d["champion"] for d in vis}
        # Topmost Lux + at least 2 partially occluded icons underneath must be peeled
        self.assertIn("Lux", found)
        self.assertGreaterEqual(len(found), 3, f"Expected >=3 peeled champs, got {found}")

    def test_bot_lane_100pct_stack_holds_occluded_and_fow_drops_missing(self) -> None:
        trk = self._make_tracker("RED:Caitlyn,Lux;BLUE:Ahri")

        # Frame 1 (t=1.0): Caitlyn & Lux side by side, Ahri isolated in mid
        f1 = self.base_map.copy()
        _paint_icon(f1, self.matcher.icons_by_name["Caitlyn"], 230, 232, 13, "RED")
        _paint_icon(f1, self.matcher.icons_by_name["Lux"], 204, 246, 13, "RED")
        _paint_icon(f1, self.matcher.icons_by_name["Ahri"], 135, 145, 13, "BLUE")
        vis1, occ1, st1 = trk.detect_and_track(f1, 1.0)
        self.assertEqual(st1["Caitlyn"], "VISIBLE")
        self.assertEqual(st1["Lux"], "VISIBLE")
        self.assertEqual(st1["Ahri"], "VISIBLE")

        # Frame 2 (t=1.1): Caitlyn and Lux move into collision proximity; Ahri walks into open FoW
        f2 = self.base_map.copy()
        _paint_icon(f2, self.matcher.icons_by_name["Caitlyn"], 220, 238, 13, "RED")
        _paint_icon(f2, self.matcher.icons_by_name["Lux"], 216, 240, 13, "RED")
        _vis2, _occ2, _st2 = trk.detect_and_track(f2, 1.1)

        # Frame 3 (t=1.2): Lux draws 100% directly on top of Caitlyn (buried); Ahri absent in open space
        f3 = self.base_map.copy()
        _paint_icon(f3, self.matcher.icons_by_name["Caitlyn"], 218, 239, 13, "RED")
        _paint_icon(f3, self.matcher.icons_by_name["Lux"], 218, 239, 13, "RED")
        vis3, occ3, st3 = trk.detect_and_track(f3, 1.2)
        self.assertEqual(st3["Lux"], "VISIBLE")
        self.assertEqual(st3["Caitlyn"], "OCCLUDED")
        self.assertEqual(st3["Ahri"], "MISSING")
        self.assertTrue(any(d["champion"] == "Caitlyn" for d in occ3))

    def test_fow_ambush_detected_on_first_frame(self) -> None:
        trk = self._make_tracker("BLUE:Ahri;RED:Viego")
        # Frame 1: only Ahri visible (Viego is MISSING in FoW)
        f1 = self.base_map.copy()
        _paint_icon(f1, self.matcher.icons_by_name["Ahri"], 185, 195, 13, "BLUE")
        _, _, st1 = trk.detect_and_track(f1, 1.0)
        self.assertEqual(st1["Viego"], "MISSING")

        # Frame 2: Viego suddenly ambushes right next to Ahri (overlapping cluster!)
        f2 = self.base_map.copy()
        _paint_icon(f2, self.matcher.icons_by_name["Ahri"], 185, 195, 13, "BLUE")
        _paint_icon(f2, self.matcher.icons_by_name["Viego"], 195, 195, 13, "RED")
        vis2, _, st2 = trk.detect_and_track(f2, 1.05)
        self.assertEqual(st2["Viego"], "VISIBLE")
        self.assertTrue(any(d["champion"] == "Viego" for d in vis2))

    def test_save_annotated_snapshot_with_occluded(self) -> None:
        dets = [
            {"champion": "Lux", "team": "RED", "u": 0.75, "v": 0.80, "radius_px": 13, "score": 0.92, "state": "VISIBLE", "occluded": False},
            {"champion": "Caitlyn", "team": "RED", "u": 0.75, "v": 0.80, "radius_px": 13, "score": 0.88, "state": "OCCLUDED", "occluded": True},
        ]
        with tempfile.TemporaryDirectory() as td:
            out_png = os.path.join(td, "snap.png")
            mt.save_annotated_snapshot(self.base_map, dets, out_png, "blue")
            self.assertTrue(os.path.isfile(out_png))
            self.assertGreater(os.path.getsize(out_png), 1000)


if __name__ == "__main__":
    unittest.main()
