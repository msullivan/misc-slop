# Sokoban cheat guides

Push-by-push solutions for all eight NetHack 5.0 Sokoban maps, each in the
four orientations the game can deal you.

| Level | Guides | Boulders | Holes |
|---|---|---|---|
| 1, where you arrive | [1a](guides/1a.md), [1b](guides/1b.md) | 12, 10 | 10, 9 (pits) |
| 2 | [2a](guides/2a.md), [2b](guides/2b.md) | 16, 20 | 12, 15 |
| 3 | [3a](guides/3a.md), [3b](guides/3b.md) | 16, 13 | 11, 10 |
| 4, with the prize | [4a](guides/4a.md), [4b](guides/4b.md) | 18, 20 | 16, 18 |

`web/index.html` is the same thing as a page you can step through: pick the
map that matches your screen, and it shows which boulder to push next and
where to stand. Open the file in a browser; it needs `web/levels.js` beside it.

## Orientations

NetHack mirrors a special level left-right with probability 1/2 and
top-bottom with probability 1/2 (`flip_level_rnd` in `sp_lev.c`), so each map
turns up four ways: as on the wiki, mirrored left-right, mirrored top-bottom,
or both, which is a 180 degree rotation. It never turns a level a quarter
turn. Each guide starts with the four maps as the game draws them, so you can
find yours.

## What 5.0 changed

The wiki solutions were written for 3.6. Since then
[a commit](https://github.com/NetHack/NetHack/commit/acfbd6d0e4) that is in
5.0.0 added rolling boulder traps to Sokoban:

- Every level has one on the square before its holes. Push a boulder onto it
  and the boulder rolls on by itself into the nearest open hole.
- 2a, 2b and 3b are otherwise unchanged. 3a is two columns wider with a
  second door. 4a and 4b have the first hole and the trap shifted by a square.
- 1a and 1b have their pits rearranged round the corner, with two traps. The
  first sends a boulder along the row; once the row is full it rolls to the
  corner, where one push onto the second trap sends it along the column.

The guides here are the wiki solutions with the pushes that 5.0 no longer
needs taken out, and the level 1 endings reworked for the new pits.

On levels 2 to 4, keep spare boulders off the trap once the holes are full.
A boulder with no hole to fall into rolls to the far end of the corridor and
can block the way out.

## Reading a guide

Boulders are lettered so the moves can name them. Each step shows the map as
it stands, with the moves for that step down the right:

```
M  lrrr rr~*
```

means push boulder M left once and right five times. `l r u d` are single
pushes left, right, up and down, written in groups of four.

| Mark | Meaning |
|---|---|
| `A`-`T` | a boulder (`0` in the game) |
| `^` | a hole, or a pit on level 1 |
| `~` on the map | a rolling boulder trap (the game draws it as `^` too) |
| `~` after a push | that push put the boulder on the trap, and it rolled on by itself |
| `*` after a push | the boulder filled a hole and is gone |
| `@` | you, where the last push left you |
| `<` `>` | stairs up, and the stairs you arrived by |
| `+` | door |
| `?` | scroll of earth (level 1) |

Sokoban's rules still apply: boulders do not move diagonally, and you cannot
squeeze diagonally between two boulders or a boulder and a wall.

## How these were made

`levels/*.txt` hold each map, taken from NetHack 5.0.0's `dat/soko*.lua`, and
its solution. `soko.py` is a simulator for the pushing rules in `hack.c` and
the rolling in `trap.c`. `build.py` plays every solution through in all four
orientations and only then writes `guides/` and `web/levels.js`. It checks
that you can walk to the square behind each boulder, that each push is legal,
that every hole ends up filled, and that both staircases can still be reached.

```
python3 build.py        # check everything and rewrite the guides
python3 test_soko.py    # rule checks for the simulator
```

Direction words in a level file are written `{left}`, `{upper right}` and so
on, so that they flip with the map.

Solutions are from the NetHack wiki's
[Sokoban](https://nethackwiki.com/wiki/Sokoban) pages.
