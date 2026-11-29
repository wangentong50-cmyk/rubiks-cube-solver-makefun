# Rubik's Cube Solver

A Kociemba two-phase Rubik's Cube solver, written from scratch in dependency-free TypeScript (plain JavaScript in a `.ts` file). Built for make.fun's "Build the best Rubik's Cube solver, 29 November 2026" bounty.

## How it runs

```
node main.ts
```

- Reads one cube per instance from `/input/<id>/cube.txt` (a 54-letter facelet string, Kociemba order U,R,F,D,L,B).
- Writes the solution to `/output/<id>/solution.txt`: moves separated by whitespace (`U U2 U'` …), half-turn metric, at most 1024 bytes.
- No network, no files outside the repository, no wall-clock reads. The search is budgeted by node count only, so two runs write byte-identical output.

## Algorithm

- **Cubie model** with the competition's own published move tables.
- **Coordinates**: corner twist (2187), edge flip (2048), slice (495, colex-ranked on reversed positions so solved = 0), corner permutation (40320), UD-edge permutation (40320), middle-edge permutation (24).
- **Pruning tables** built at startup by BFS: (slice,flip), (slice,twist), (corner perm,middle), (UD edges,middle) — about 2 s.
- **Phase 1** (reach the subgroup G1): IDA* over twist/flip/slice, enumerating prefixes by increasing depth. The move order at each depth is a fixed pseudo-random permutation (seeded), so the enumerated prefixes spread across the tree instead of clustering in the lexicographically-first region.
- **Phase 2** (solve inside G1): IDA* over corner/UD-edge/middle coordinates with a per-call node cap, keeping the shortest completion of each prefix.
- **Six views**: the three axes (U/D, R/L via a whole-cube rotation about F, F/B via a rotation about R) and the inverse cube on each axis — solving the inverse and inverting the solution sometimes finds a shorter answer.
- **Budgets** (fixed node counts, never the clock): 16M nodes per cube, 2.7M per axis, 2.7M per phase-1 depth, 30k per phase-2 call, 5000 phase-1 prefixes per depth.

## Results

Practice set (10 cubes, 16–18 move scrambles), scored with the kit's scorer:

| | this solver | house baseline |
|---|---|---|
| score | **693,840** | 564,967 |
| moves | 16, 20, 20, 20, 18, 19, 20, 19, 20, 17 (avg 18.9) | 21, 22, 22, 22, 22, 22, 22, 22, 22, 21 (avg 21.8) |

Full practice run takes ~11 s locally (limit 60 s), including ~2 s of table generation.

## Files

- `main.ts` — the whole solver (entrypoint the grader runs).
- `LICENSE` — MIT.
- `.makefun/owner.json` — claim file naming the entry's payout wallet.
