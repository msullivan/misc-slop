#!/usr/bin/env python3
"""Check every Sokoban solution in every orientation, then write the guides.

    python3 build.py

Reads levels/*.txt, plays each solution through under NetHack 5.0 rules in
all four orientations the game can produce, and writes

    guides/<level>.md   one text guide per level, all four orientations
    web/levels.js       the same data for web/index.html

Nothing is written unless every solution checks out.
"""

from __future__ import annotations

import json
from pathlib import Path

import soko

HERE = Path(__file__).parent
ORDER_NAMES = {
    "1": "first level (where you arrive)",
    "2": "second level",
    "3": "third level",
    "4": "fourth and last level (the one with the prize)",
}
ANCHORS = {"wiki": "as-on-the-wiki", "flip-h": "mirrored-left-right",
           "flip-v": "mirrored-top-bottom", "rot-180": "rotated-180"}
HEADINGS = {"wiki": "As on the wiki", "flip-h": "Mirrored left-right",
            "flip-v": "Mirrored top-bottom", "rot-180": "Rotated 180"}


def side_by_side(map_rows: list[str], move_lines: list[str]) -> list[str]:
    """The wiki's layout: map on the left, moves down the right."""
    width = max(len(r) for r in map_rows) + 3
    out = []
    for i in range(max(len(map_rows), len(move_lines))):
        left = map_rows[i] if i < len(map_rows) else ""
        right = move_lines[i] if i < len(move_lines) else ""
        out.append((left.ljust(width) + right).rstrip())
    return out


def guide_markdown(level: soko.Level, solved: dict[str, soko.Solved]) -> str:
    hole = level.meta["hole"]
    n_holes = sum(1 for t in level.traps.values() if t == soko.HOLE)
    n_boulders = len(level.boulders)
    out = [
        f"# Sokoban level {level.name}",
        "",
        f"The {ORDER_NAMES[level.meta['order']]}, one of its two possible "
        f"maps. {n_boulders} boulders, {n_holes} {hole}s, "
        f"{n_boulders - n_holes} spare. NetHack 5.0.0 `dat/{level.meta['file']}`.",
        "",
        f"The solution is the one from the [NetHack wiki]({level.meta['wiki']}), "
        "shortened for the rolling boulder traps that 5.0 added. "
        "[How to read it](../README.md#reading-a-guide).",
        "",
        "## Which way round is yours?",
        "",
        "Match the map on your screen to one of these four, then follow that "
        "section.",
        "",
    ]
    for o in soko.ORIENTATIONS:
        out += [f"[{HEADINGS[o]}](#{ANCHORS[o]})", "", "```"]
        out += solved[o].initial.render(plain=True, hero=False)
        out += ["```", ""]
    for o in soko.ORIENTATIONS:
        s = solved[o]
        out += [f"## {HEADINGS[o]}", ""]
        for n, stage in enumerate(s.level.stages):
            out += [f"**{n + 1}.** {stage.text}", "", "```"]
            lines = [f"{letter}  {moves}" for letter, moves, _ in s.stage_moves[n]]
            out += side_by_side(s.stage_maps[n], lines)
            out += ["```", ""]
        out += [s.level.done, "", "```"]
        out += s.final_map
        out += ["```", ""]
    return "\n".join(out)


def web_level(level: soko.Level, s: soko.Solved) -> dict:
    """The unflipped level with each push as a list of changed squares.
    The page does its own flipping, which is only mirroring coordinates."""
    before = s.initial.render(hero=False)
    stages = []
    for stage, lines in zip(level.stages, s.stage_moves):
        moves = []
        for letter, _, pushes in lines:
            steps = []
            for p in pushes:
                changes = [
                    [x, y, ch]
                    for y, (old, new) in enumerate(zip(before, p.after))
                    for x, ch in enumerate(new.ljust(level.width))
                    if ch != old.ljust(level.width)[x]
                ]
                before = p.after
                steps.append([p.d, p.pos[0], p.pos[1],
                              int(p.roll), int(p.fill), changes])
            moves.append([letter, steps])
        stages.append({"text": stage.text, "moves": moves})
    return {
        "name": level.name,
        "file": level.meta["file"],
        "order": int(level.meta["order"]),
        "hole": level.meta["hole"],
        "wiki": level.meta["wiki"],
        "w": level.width,
        "h": level.height,
        "rows": [r.ljust(level.width) for r in s.initial.render(hero=False)],
        "start": list(level.start),
        "stages": stages,
        "done": level.done,
    }


def main():
    levels = [soko.load_level(p) for p in sorted((HERE / "levels").glob("*.txt"))]
    solved = {}
    for level in levels:
        solved[level.name] = {
            o: soko.solve(soko.flip_level(level, o)) for o in soko.ORIENTATIONS
        }
        print(f"{level.name}: {solved[level.name]['wiki'].pushes} pushes, "
              "solved in all four orientations")

    (HERE / "guides").mkdir(exist_ok=True)
    for level in levels:
        text = guide_markdown(level, solved[level.name])
        (HERE / "guides" / f"{level.name}.md").write_text(text)

    data = [web_level(level, solved[level.name]["wiki"]) for level in levels]
    (HERE / "web").mkdir(exist_ok=True)
    (HERE / "web" / "levels.js").write_text(
        "// Written by build.py from levels/*.txt.  Do not edit.\n"
        "window.SOKO_LEVELS = " + json.dumps(data, separators=(",", ":")) + ";\n")
    print(f"wrote guides/ ({len(levels)} files) and web/levels.js")


if __name__ == "__main__":
    main()
