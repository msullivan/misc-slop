"""NetHack 5.0 Sokoban: level model, push simulator and flips.

The rules here follow NetHack 5.0.0's hack.c (moverock, test_move) and
trap.c (launch_obj):

* Boulders are pushed orthogonally only, one square at a time, and the hero
  has to be able to walk to the square behind the boulder.
* The hero walks in eight directions but cannot pass diagonally between two
  squares that are each a wall or a boulder, and never steps on a hole.
* A boulder pushed into a hole (or pit) fills it; both are gone.
* A boulder pushed onto a rolling boulder trap keeps rolling in the same
  direction.  It fills the first hole it meets, stops in front of a wall,
  and if it meets another boulder it stops there and that one rolls on.

Coordinates are (x, y) with (0, 0) the top left of the level's own map.
"""

from __future__ import annotations

import re
from collections import deque
from dataclasses import dataclass, field

DIRS = {"u": (0, -1), "d": (0, 1), "l": (-1, 0), "r": (1, 0)}
WALL = "-| "
HOLE = "^"
ROLL = "~"

# Orientations the game can produce: it flips a level left-right and/or
# top-bottom, each with probability 1/2 (sp_lev.c flip_level_rnd).  There is
# no 90 degree turn.  Both flips together are a 180 degree rotation.
ORIENTATIONS = ["wiki", "flip-h", "flip-v", "rot-180"]
ORIENTATION_NAMES = {
    "wiki": "As on the wiki (not flipped)",
    "flip-h": "Mirrored left-right",
    "flip-v": "Mirrored top-bottom",
    "rot-180": "Rotated 180° (both mirrors)",
}
FLIPS = {
    "wiki": (False, False),
    "flip-h": (True, False),
    "flip-v": (False, True),
    "rot-180": (True, True),
}

SWAP_H = {"l": "r", "r": "l"}
SWAP_V = {"u": "d", "d": "u"}
WORDS_H = {"left": "right", "right": "left", "west": "east", "east": "west"}
WORDS_V = {
    "up": "down", "down": "up", "top": "bottom", "bottom": "top",
    "upper": "lower", "lower": "upper", "above": "below", "below": "above",
    "north": "south", "south": "north",
}


class SokoError(Exception):
    pass


@dataclass
class Stage:
    text: str
    moves: list[tuple[str, str]]  # (boulder letter, pushes such as "lrrrr")


@dataclass
class Level:
    name: str
    meta: dict[str, str]
    grid: list[str]                       # walls, floor, stairs, doors
    traps: dict[tuple[int, int], str]     # HOLE or ROLL
    boulders: dict[tuple[int, int], str]  # position -> letter
    start: tuple[int, int]
    stages: list[Stage] = field(default_factory=list)
    done: str = ""

    @property
    def width(self) -> int:
        return len(self.grid[0])

    @property
    def height(self) -> int:
        return len(self.grid)


def parse_map(lines: list[str]):
    """Split a drawn map into grid, traps, boulders and start position."""
    width = max(len(line) for line in lines)
    grid, traps, boulders, start = [], {}, {}, None
    for y, line in enumerate(lines):
        row = []
        for x, ch in enumerate(line.ljust(width)):
            if ch in (HOLE, ROLL):
                traps[(x, y)] = ch
                ch = "."
            elif ch.isalpha():
                boulders[(x, y)] = ch
                ch = "."
            elif ch == ">":
                start = (x, y)
            row.append(ch)
        grid.append("".join(row))
    if start is None:
        raise SokoError("map has no > start square")
    return grid, traps, boulders, start


def load_level(path) -> Level:
    """Read a levels/*.txt file."""
    meta: dict[str, str] = {}
    map_lines: list[str] = []
    stages: list[Stage] = []
    done = ""
    in_map = False
    with open(path) as f:
        for raw in f:
            line = raw.rstrip("\n")
            if in_map:
                if line.strip() == "end":
                    in_map = False
                else:
                    map_lines.append(line)
                continue
            if not line.strip() or line.startswith("#"):
                continue
            if line == "map:":
                in_map = True
            elif line.startswith("stage:"):
                stages.append(Stage(line[6:].strip(), []))
            elif line.startswith("done:"):
                done = line[5:].strip()
            elif re.match(r"^[A-Z] ", line):
                if not stages:
                    raise SokoError(f"{path}: moves before any stage")
                stages[-1].moves.append((line[0], line[2:].replace(" ", "")))
            elif re.match(r"^\w+:", line):
                key, _, value = line.partition(":")
                meta[key] = value.strip()
            else:
                raise SokoError(f"{path}: cannot parse line {line!r}")
    grid, traps, boulders, start = parse_map(map_lines)
    return Level(meta["level"], meta, grid, traps, boulders, start, stages, done)


class State:
    """A position: what is left of the traps and boulders, and the hero."""

    def __init__(self, level: Level):
        self.grid = level.grid
        self.w, self.h = level.width, level.height
        self.traps = dict(level.traps)
        self.boulders = dict(level.boulders)
        self.player = level.start
        self.broken_doors: set[tuple[int, int]] = set()

    def cell(self, x, y) -> str:
        if 0 <= x < self.w and 0 <= y < self.h:
            return self.grid[y][x]
        return " "

    def is_wall(self, x, y) -> bool:
        return self.cell(x, y) in WALL

    def is_door(self, x, y) -> bool:
        return self.cell(x, y) == "+" and (x, y) not in self.broken_doors

    def find(self, letter):
        for pos, name in self.boulders.items():
            if name == letter:
                return pos
        return None

    def walkable(self, x, y) -> bool:
        return (not self.is_wall(x, y) and (x, y) not in self.boulders
                and self.traps.get((x, y)) != HOLE)

    def reachable(self) -> set[tuple[int, int]]:
        """Every square the hero can walk to without pushing anything."""
        def bad_rock(x, y):
            return self.is_wall(x, y) or (x, y) in self.boulders

        seen = {self.player}
        queue = deque([self.player])
        while queue:
            x, y = queue.popleft()
            for dx in (-1, 0, 1):
                for dy in (-1, 0, 1):
                    nx, ny = x + dx, y + dy
                    if (nx, ny) in seen or not self.walkable(nx, ny):
                        continue
                    if dx and dy:
                        if bad_rock(x + dx, y) and bad_rock(x, y + dy):
                            continue
                        if self.is_door(x, y) or self.is_door(nx, ny):
                            continue
                    seen.add((nx, ny))
                    queue.append((nx, ny))
        return seen

    def push(self, letter: str, d: str) -> dict:
        """Push a boulder one square.  Returns what happened to it:
        {"roll": bool, "fill": bool, "end": where a roll came to rest}."""
        pos = self.find(letter)
        if pos is None:
            raise SokoError(f"boulder {letter} is not on the map")
        dx, dy = DIRS[d]
        bx, by = pos
        stand = (bx - dx, by - dy)
        dest = (bx + dx, by + dy)
        if stand not in self.reachable():
            raise SokoError(f"{letter} {d}: cannot get to {stand} to push")
        if self.is_wall(*dest) or self.is_door(*dest):
            raise SokoError(f"{letter} {d}: wall or door at {dest}")
        if dest in self.boulders:
            raise SokoError(f"{letter} {d}: boulder {self.boulders[dest]} at {dest}")

        result = {"roll": False, "fill": False, "end": None}
        del self.boulders[pos]
        self.player = pos
        trap = self.traps.get(dest)
        if trap == HOLE:
            del self.traps[dest]
            result["fill"] = True
        elif trap == ROLL:
            result["roll"] = True
            result.update(self._roll(letter, pos, dx, dy))
        else:
            self.boulders[dest] = letter
        return result

    def _roll(self, letter, pos, dx, dy) -> dict:
        """launch_obj() for a boulder set rolling from pos."""
        x, y = pos
        rolling = letter
        while True:
            x, y = x + dx, y + dy
            if self.traps.get((x, y)) == HOLE:
                del self.traps[(x, y)]
                # Momentum may have passed to another boulder on the way.
                return {"fill": rolling == letter, "end": (x, y),
                        "filled_by": rolling}
            if (x, y) in self.boulders:
                rolling, self.boulders[(x, y)] = self.boulders[(x, y)], rolling
            if self.cell(x, y) == "+":
                self.broken_doors.add((x, y))
            if self.is_wall(x + dx, y + dy):
                self.boulders[(x, y)] = rolling
                return {"fill": False, "end": (x, y)}

    def holes_left(self) -> int:
        return sum(1 for t in self.traps.values() if t == HOLE)

    def render(self, plain=False, hero=True) -> list[str]:
        """Draw the position.  plain=True draws it the way the game does:
        boulders as 0 and every trap as ^."""
        rows = [list(r) for r in self.grid]
        for (x, y), t in self.traps.items():
            rows[y][x] = HOLE if plain else t  # the game draws both as ^
        for (x, y), letter in self.boulders.items():
            rows[y][x] = "0" if plain else letter
        if hero:
            x, y = self.player
            rows[y][x] = "@"
        return ["".join(r).rstrip() for r in rows]


# ---------------------------------------------------------------- flips

def flip_text(text: str, flip_h: bool, flip_v: bool) -> str:
    """Swap the direction words written as {left}, {upper right}, ..."""
    def swap(match):
        words = []
        for word in match.group(1).split():
            low = word.lower()
            new = low
            if flip_h and low in WORDS_H:
                new = WORDS_H[low]
            elif flip_v and low in WORDS_V:
                new = WORDS_V[low]
            elif low not in WORDS_H and low not in WORDS_V:
                raise SokoError(f"unknown direction word {{{word}}}")
            words.append(new.capitalize() if word[0].isupper() else new)
        return " ".join(words)
    return re.sub(r"\{([^}]*)\}", swap, text)


def flip_moves(moves: str, flip_h: bool, flip_v: bool) -> str:
    out = []
    for ch in moves:
        if flip_h:
            ch = SWAP_H.get(ch, ch)
        if flip_v:
            ch = SWAP_V.get(ch, ch)
        out.append(ch)
    return "".join(out)


def flip_level(level: Level, orientation: str) -> Level:
    flip_h, flip_v = FLIPS[orientation]
    w, h = level.width, level.height

    def pt(p):
        x, y = p
        return (w - 1 - x if flip_h else x, h - 1 - y if flip_v else y)

    grid = [row[::-1] if flip_h else row for row in level.grid]
    if flip_v:
        grid = grid[::-1]
    return Level(
        name=level.name,
        meta=level.meta,
        grid=grid,
        traps={pt(p): t for p, t in level.traps.items()},
        boulders={pt(p): b for p, b in level.boulders.items()},
        start=pt(level.start),
        stages=[
            Stage(flip_text(s.text, flip_h, flip_v),
                  [(b, flip_moves(m, flip_h, flip_v)) for b, m in s.moves])
            for s in level.stages
        ],
        done=flip_text(level.done, flip_h, flip_v),
    )


# ---------------------------------------------------------------- solving

@dataclass
class Push:
    letter: str
    d: str
    roll: bool
    fill: bool
    pos: tuple[int, int]  # where the boulder was; the hero ends up here
    after: list[str]      # the map once this push is done, without the hero


@dataclass
class Solved:
    level: Level
    initial: State
    stage_maps: list[list[str]]       # map at the start of each stage
    stage_moves: list[list[tuple[str, str, list[Push]]]]
    final_map: list[str]
    pushes: int


def format_moves(pushes: list[Push]) -> str:
    """Wiki-style move string: pushes in groups of four, ~ where the boulder
    rolls off by itself, * where it fills a hole.  A roll ends a group."""
    out, run = [], 0
    for p in pushes:
        if out and run % 4 == 0:
            out.append(" ")
        out.append(p.d)
        run += 1
        if p.roll:
            out.append("~")
            run = 0
        if p.fill:
            out.append("*")
    return "".join(out)


def solve(level: Level) -> Solved:
    """Play a level's stages through, checking every push is legal and that
    the level ends solved with the way out open."""
    state = State(level)
    initial = State(level)
    stage_maps, stage_moves, total = [], [], 0
    for n, stage in enumerate(level.stages, 1):
        stage_maps.append(state.render())
        lines = []
        for letter, moves in stage.moves:
            pushes = []
            gone = False
            for ch in moves:
                if ch == "*":
                    if not gone:
                        raise SokoError(
                            f"{level.name} stage {n}: {letter} {moves}: "
                            "* but the boulder did not fill a hole")
                    continue
                if gone:
                    raise SokoError(
                        f"{level.name} stage {n}: {letter} {moves}: "
                        "pushes after the boulder is gone")
                try:
                    res = state.push(letter, ch)
                except SokoError as e:
                    raise SokoError(
                        f"{level.name} stage {n}: {letter} {moves}: {e}\n"
                        + "\n".join(state.render())) from None
                if res.get("filled_by", letter) != letter:
                    raise SokoError(
                        f"{level.name} stage {n}: {letter} {moves}: rolled "
                        f"into {res['filled_by']}, which took the hole")
                gone = res["fill"]
                pushes.append(Push(letter, ch, res["roll"], res["fill"],
                                   state.player, state.render(hero=False)))
                total += 1
            lines.append((letter, format_moves(pushes), pushes))
        stage_moves.append(lines)

    if state.holes_left():
        raise SokoError(f"{level.name}: {state.holes_left()} holes left\n"
                        + "\n".join(state.render()))
    reach = state.reachable()
    goals = [(x, y) for y, row in enumerate(level.grid)
             for x, ch in enumerate(row) if ch == "<"]
    if not goals:  # top level: the way on is the door into the zoo
        goals = [(x, y) for y, row in enumerate(level.grid)
                 for x, ch in enumerate(row) if ch == "+"]
    if not any(g in reach for g in goals) or level.start not in reach:
        raise SokoError(f"{level.name}: the way between the stairs is "
                        "blocked\n" + "\n".join(state.render()))
    return Solved(level, initial, stage_maps, stage_moves, state.render(), total)
