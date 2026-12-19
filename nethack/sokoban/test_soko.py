"""Rule checks for the simulator.  Run: python3 -m pytest, or python3 test_soko.py"""

from pathlib import Path

import soko

HERE = Path(__file__).parent


def level(*rows, stages=()):
    grid, traps, boulders, start = soko.parse_map(list(rows))
    return soko.Level("test", {}, grid, traps, boulders, start, list(stages))


def raises(fn):
    try:
        fn()
    except soko.SokoError:
        return True
    return False


def test_push_into_hole_fills_it():
    s = soko.State(level("-----", "|>A^|", "-----"))
    res = s.push("A", "r")
    assert res["fill"] and not res["roll"]
    assert not s.boulders and not s.holes_left() and s.player == (2, 1)


def test_trap_rolls_boulder_into_nearest_open_hole():
    s = soko.State(level("--------", "|>A.~^^|", "--------"))
    assert not s.push("A", "r")["roll"]
    res = s.push("A", "r")  # onto the trap
    assert res["roll"] and res["fill"] and res["end"] == (5, 1)
    assert s.player == (3, 1) and s.holes_left() == 1


def test_roll_passes_over_holes_already_filled():
    s = soko.State(level("--------", "|>A.~^^|", "--------"))
    del s.traps[(5, 1)]
    s.push("A", "r")
    res = s.push("A", "r")
    assert res["fill"] and res["end"] == (6, 1) and s.holes_left() == 0


def test_roll_with_no_hole_stops_at_the_wall():
    s = soko.State(level("--------", "|>A~...|", "--------"))
    res = s.push("A", "r")
    assert res["roll"] and not res["fill"]
    assert s.boulders == {(6, 1): "A"}


def test_roll_into_a_wall_right_behind_the_trap_stays_on_it():
    s = soko.State(level("----", "|>.|", "|A.|", "|~.|", "----"))
    s.player = (1, 1)
    res = s.push("A", "d")
    assert res["roll"] and s.boulders == {(1, 3): "A"}


def test_rolling_boulder_hands_its_motion_to_one_in_the_way():
    s = soko.State(level("---------", "|>A~.B.^|", "---------"))
    res = s.push("A", "r")
    assert res["filled_by"] == "B" and not res["fill"]
    assert s.boulders == {(5, 1): "A"}


def test_hero_must_reach_the_square_behind_the_boulder():
    s = soko.State(level("-----", "|>A.|", "-----"))
    assert raises(lambda: s.push("A", "l"))
    assert raises(lambda: s.push("A", "u"))


def test_no_squeezing_diagonally_between_boulders():
    s = soko.State(level("-----", "|>A.|", "|B..|", "-----"))
    assert (2, 2) not in s.reachable()
    s = soko.State(level("-----", "|>A.|", "|...|", "-----"))
    assert (2, 2) in s.reachable()


def test_hero_does_not_walk_over_holes():
    s = soko.State(level("-----", "|>^.|", "-----"))
    assert (3, 1) not in s.reachable()


def test_flip_text_swaps_only_the_axes_flipped():
    assert soko.flip_text("{Lower left} of {up}", True, False) == "Lower right of up"
    assert soko.flip_text("{Lower left} of {up}", True, True) == "Upper right of down"
    assert soko.flip_moves("lrud*", True, True) == "rldu*"


def test_every_level_solves_in_every_orientation():
    paths = sorted((HERE / "levels").glob("*.txt"))
    assert len(paths) == 8
    for path in paths:
        lv = soko.load_level(path)
        ends = set()
        for o in soko.ORIENTATIONS:
            solved = soko.solve(soko.flip_level(lv, o))
            ends.add(solved.pushes)
        assert len(ends) == 1


if __name__ == "__main__":
    for name, fn in list(globals().items()):
        if name.startswith("test_"):
            fn()
            print("ok", name)
