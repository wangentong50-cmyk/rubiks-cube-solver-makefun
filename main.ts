// Rubik's Cube solver for make.fun's rubiks-cube-solver-01-run-20261129.
// Kociemba two-phase algorithm, written from scratch in this session.
// Improvements over the house baseline (single-axis, first solution <= 22 moves):
//   - searches all three phase-1 axes (U/D, R/L, F/B) and keeps the shortest,
//   - for every phase-1 prefix it finds the shortest phase-2 completion,
//   - keeps improving while the node budget lasts.
// Round 1 (2026-11-29): twist x flip joint pruning table + G1-state dedup
//   (practice 693,840 -> 707,897).
// Round 2 (2026-11-29): shallow phase-1 levels visit children in order of
//   increasing child h1 (ties: child h2, then move index), so the prefix
//   sample comes from the most promising subtrees first
//   (practice 707,897 -> 716,286; i002 19->18, i005 18->17, i003 18->19).
// Round 5 (2026-11-30): stratified prefix sampling — a per-subtree quota
//   (depth 2, 20 prefixes) prunes a subtree once it has yielded its quota,
//   so the enumeration spreads across the phase-1 tree instead of taking its
//   first 5000 prefixes from the first 1-2 subtrees
//   (practice 716,286 -> 727,974; i002 18->17, i003 19->18, no cube worse).
// Deterministic: every search is bounded by fixed node counts, never the clock,
// so two executions write the same bytes. No network, no files outside
// /bot, /input, /output, /tmp. Node 22, plain JavaScript in a .ts file.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------- cube model
// Faces in Kociemba's facelet order: U, R, F, D, L, B. A move number is
// face * 3 + power (0 quarter turn, 1 half turn, 2 counter-quarter).
// The six face turns below are the competition's own published definitions
// (the kit's generator/subject/cube.mjs): cp/co for corners, ep/eo for edges.
const FACES = 'URFDLB';
const BASIC = [
  { cp: [3, 0, 1, 2, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [4, 1, 2, 0, 7, 5, 6, 3], co: [2, 0, 0, 1, 1, 0, 0, 2], ep: [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [1, 5, 2, 3, 0, 4, 6, 7], co: [1, 2, 0, 0, 2, 1, 0, 0], ep: [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11], eo: [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0] },
  { cp: [0, 1, 2, 3, 5, 6, 7, 4], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [0, 2, 6, 3, 4, 1, 5, 7], co: [0, 1, 2, 0, 0, 2, 1, 0], ep: [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [0, 1, 3, 7, 4, 5, 2, 6], co: [0, 0, 1, 2, 0, 0, 2, 1], ep: [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7], eo: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1] },
];
// The 18 moves as cubie states: move m is BASIC[m / 3] applied (m % 3) + 1 times.
const MOVE = [];
for (let m = 0; m < 18; m++) {
  const face = BASIC[(m / 3) | 0];
  let cp = [0, 1, 2, 3, 4, 5, 6, 7], co = [0, 0, 0, 0, 0, 0, 0, 0];
  let ep = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], eo = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  for (let k = 0; k <= m % 3; k++) {
    const ncp = new Array(8), nco = new Array(8), nep = new Array(12), neo = new Array(12);
    for (let t = 0; t < 8; t++) { ncp[t] = cp[face.cp[t]]; nco[t] = (co[face.cp[t]] + face.co[t]) % 3; }
    for (let t = 0; t < 12; t++) { nep[t] = ep[face.ep[t]]; neo[t] = (eo[face.ep[t]] + face.eo[t]) % 2; }
    cp = ncp; co = nco; ep = nep; eo = neo;
  }
  MOVE.push({ cp, co, ep, eo });
}
// Phase-2 moves (quarter turns of U/D, half turns of R/L/F/B), as move numbers.
const P2 = [0, 1, 2, 9, 10, 11, 4, 13, 7, 16];

// Facelet tables from the kit's cube.mjs header (Kociemba's order).
const f = (face, n) => 9 * FACES.indexOf(face) + n - 1;
const CORNER_FACELET = [
  [f('U', 9), f('R', 1), f('F', 3)], [f('U', 7), f('F', 1), f('L', 3)],
  [f('U', 1), f('L', 1), f('B', 3)], [f('U', 3), f('B', 1), f('R', 3)],
  [f('D', 3), f('F', 9), f('R', 7)], [f('D', 1), f('L', 9), f('F', 7)],
  [f('D', 7), f('B', 9), f('L', 7)], [f('D', 9), f('R', 9), f('B', 7)],
];
const EDGE_FACELET = [
  [f('U', 6), f('R', 2)], [f('U', 8), f('F', 2)], [f('U', 4), f('L', 2)], [f('U', 2), f('B', 2)],
  [f('D', 6), f('R', 8)], [f('D', 2), f('F', 8)], [f('D', 4), f('L', 8)], [f('D', 8), f('B', 8)],
  [f('F', 6), f('R', 4)], [f('F', 4), f('L', 6)], [f('B', 6), f('L', 4)], [f('B', 4), f('R', 6)],
];
const CORNER_COLOR = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_COLOR = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

// Apply move number m to a cubie state (arrays mutated in place).
function applyMove(cp, co, ep, eo, m) {
  const mv = MOVE[m];
  const ncp = new Array(8), nco = new Array(8), nep = new Array(12), neo = new Array(12);
  for (let t = 0; t < 8; t++) { ncp[t] = cp[mv.cp[t]]; nco[t] = (co[mv.cp[t]] + mv.co[t]) % 3; }
  for (let t = 0; t < 12; t++) { nep[t] = ep[mv.ep[t]]; neo[t] = (eo[mv.ep[t]] + mv.eo[t]) % 2; }
  for (let t = 0; t < 8; t++) { cp[t] = ncp[t]; co[t] = nco[t]; }
  for (let t = 0; t < 12; t++) { ep[t] = nep[t]; eo[t] = neo[t]; }
}
function applyMoves(cp, co, ep, eo, moves) {
  for (const m of moves) applyMove(cp, co, ep, eo, m);
}
function isSolved(cp, co, ep, eo) {
  for (let i = 0; i < 8; i++) if (cp[i] !== i || co[i] !== 0) return false;
  for (let i = 0; i < 12; i++) if (ep[i] !== i || eo[i] !== 0) return false;
  return true;
}
// The cube a facelet string names, or null. Same rules as the kit's Cube.fromFacelets.
function fromFacelets(s) {
  if (typeof s !== 'string' || !/^[URFDLB]{54}$/.test(s)) return null;
  for (let i = 0; i < 6; i++) if (s[9 * i + 4] !== FACES[i]) return null;
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  const seenC = new Set(), seenE = new Set();
  for (let i = 0; i < 8; i++) {
    let ori = 0;
    while (ori < 3 && s[CORNER_FACELET[i][ori]] !== 'U' && s[CORNER_FACELET[i][ori]] !== 'D') ori++;
    if (ori === 3) return null;
    const col1 = s[CORNER_FACELET[i][(ori + 1) % 3]];
    const col2 = s[CORNER_FACELET[i][(ori + 2) % 3]];
    const j = CORNER_COLOR.findIndex((cc) => cc[0] === s[CORNER_FACELET[i][ori]] && cc[1] === col1 && cc[2] === col2);
    if (j < 0 || seenC.has(j)) return null;
    seenC.add(j); cp[i] = j; co[i] = ori;
  }
  for (let i = 0; i < 12; i++) {
    const a = s[EDGE_FACELET[i][0]], b = s[EDGE_FACELET[i][1]];
    let j = EDGE_COLOR.findIndex((ec) => ec[0] === a && ec[1] === b);
    let o = 0;
    if (j < 0) { j = EDGE_COLOR.findIndex((ec) => ec[0] === b && ec[1] === a); o = 1; }
    if (j < 0 || seenE.has(j)) return null;
    seenE.add(j); ep[i] = j; eo[i] = o;
  }
  return { cp, co, ep, eo };
}
function toFacelets(cp, co, ep, eo) {
  const out = new Array(54);
  for (let i = 0; i < 6; i++) out[9 * i + 4] = FACES[i];
  for (let i = 0; i < 8; i++) for (let n = 0; n < 3; n++) out[CORNER_FACELET[i][(n + co[i]) % 3]] = CORNER_COLOR[cp[i]][n];
  for (let i = 0; i < 12; i++) for (let n = 0; n < 2; n++) out[EDGE_FACELET[i][(n + eo[i]) % 2]] = EDGE_COLOR[ep[i]][n];
  return out.join('');
}
const moveName = (m) => FACES[(m / 3) | 0] + ['', '2', "'"][m % 3];

// ---------------------------------------------------------------- coordinates
const FACT = [1, 1, 2, 6, 24, 120, 720, 5040];
const CH = []; // binomial coefficients C[n][k], 0 <= n <= 12
for (let n = 0; n <= 12; n++) {
  CH.push([]);
  for (let k = 0; k <= 12; k++) CH[n][k] = (k === 0 || k === n) ? 1 : (k > n ? 0 : CH[n - 1][k - 1] + CH[n - 1][k]);
}
// Corner orientation as a base-3 number over the first seven corners.
function twistOf(co) {
  let t = 0;
  for (let i = 0; i < 7; i++) t = t * 3 + co[i];
  return t;
}
function coFromTwist(t) {
  const co = new Array(8).fill(0);
  let sum = 0;
  for (let i = 6; i >= 0; i--) { co[i] = t % 3; sum += co[i]; t = (t / 3) | 0; }
  co[7] = (3 - (sum % 3)) % 3;
  return co;
}
// Edge orientation as bits over the first eleven edges.
function flipOf(eo) {
  let v = 0;
  for (let i = 0; i < 11; i++) v = v * 2 + eo[i];
  return v;
}
function eoFromFlip(v) {
  const eo = new Array(12).fill(0);
  let sum = 0;
  for (let i = 10; i >= 0; i--) { eo[i] = v % 2; sum += eo[i]; v = (v / 2) | 0; }
  eo[11] = sum % 2;
  return eo;
}
// Slice: which four of the twelve edge positions hold middle-slice edges.
// Ranked colexicographically on the reversed positions, so the solved cube
// (middle edges on positions 8, 9, 10, 11) has slice 0.
function sliceOf(ep) {
  const pos = [];
  for (let i = 0; i < 12; i++) if (ep[i] >= 8) pos.push(i);
  const q0 = 11 - pos[3], q1 = 11 - pos[2], q2 = 11 - pos[1], q3 = 11 - pos[0];
  return CH[q0][1] + CH[q1][2] + CH[q2][3] + CH[q3][4];
}
function epFromSlice(s) {
  const q = new Array(4);
  for (let k = 4; k >= 1; k--) {
    let p = k - 1;
    while (CH[p + 1][k] <= s) p++;
    q[k - 1] = p;
    s -= CH[p][k];
  }
  const pos = [11 - q[3], 11 - q[2], 11 - q[1], 11 - q[0]];
  const ep = new Array(12);
  let mid = 8, ud = 0;
  for (let i = 0; i < 12; i++) {
    if (pos.includes(i)) { ep[i] = mid++; } else { ep[i] = ud++; }
  }
  return ep;
}
// Corner permutation as a Lehmer code.
function permCode(p, n) {
  let code = 0;
  for (let i = 0; i < n; i++) {
    let smaller = 0;
    for (let j = i + 1; j < n; j++) if (p[j] < p[i]) smaller++;
    code += smaller * FACT[n - 1 - i];
  }
  return code;
}
function permFromCode(code, n) {
  const avail = [];
  for (let i = 0; i < n; i++) avail.push(i);
  const p = new Array(n);
  for (let i = 0; i < n; i++) {
    const f = FACT[n - 1 - i];
    const idx = (code / f) | 0;
    code -= idx * f;
    p[i] = avail.splice(idx, 1)[0];
  }
  return p;
}
function cpOf(cp) { return permCode(cp, 8); }
function cpFromCode(code) { return permFromCode(code, 8); }
// UD-edge permutation: the pieces on positions 0..7, a permutation of 0..7.
function epUOf(ep) { return permCode(ep.slice(0, 8), 8); }
function epUToEp(code) {
  const p = permFromCode(code, 8);
  const ep = p.slice();
  for (let i = 8; i < 12; i++) ep.push(i);
  return ep;
}
// Middle-edge permutation: the pieces on positions 8..11, minus 8.
function epMOf(ep) { return permCode(ep.slice(8).map((v) => v - 8), 4); }
function epMToEp(code) {
  const p = permFromCode(code, 4).map((v) => v + 8);
  const ep = [0, 1, 2, 3, 4, 5, 6, 7];
  for (let i = 0; i < 4; i++) ep.push(p[i]);
  return ep;
}

// ---------------------------------------------------------------- move tables
// Each table maps (coordinate, move) to the coordinate after the move.
// Built from representative cubie states: a state carrying only that
// coordinate, moved, then read back. Phase-1 tables use all 18 moves,
// phase-2 tables the 10 moves of P2 (indexed 0..9).
let TW_M, FL_M, SL_M, CP_M, EU_M, EM_M;
function buildMoveTables() {
  TW_M = new Uint16Array(2187 * 18);
  for (let t = 0; t < 2187; t++) {
    const co = coFromTwist(t);
    for (let m = 0; m < 18; m++) {
      const cp = [0, 1, 2, 3, 4, 5, 6, 7], c2 = co.slice();
      const ep = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], eo = new Array(12).fill(0);
      applyMove(cp, c2, ep, eo, m);
      TW_M[t * 18 + m] = twistOf(c2);
    }
  }
  FL_M = new Uint16Array(2048 * 18);
  for (let v = 0; v < 2048; v++) {
    const eo = eoFromFlip(v);
    for (let m = 0; m < 18; m++) {
      const cp = [0, 1, 2, 3, 4, 5, 6, 7], co = new Array(8).fill(0);
      const ep = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], e2 = eo.slice();
      applyMove(cp, co, ep, e2, m);
      FL_M[v * 18 + m] = flipOf(e2);
    }
  }
  SL_M = new Uint16Array(495 * 18);
  for (let s = 0; s < 495; s++) {
    const ep = epFromSlice(s);
    for (let m = 0; m < 18; m++) {
      const cp = [0, 1, 2, 3, 4, 5, 6, 7], co = new Array(8).fill(0);
      const e2 = ep.slice(), eo = new Array(12).fill(0);
      applyMove(cp, co, e2, eo, m);
      SL_M[s * 18 + m] = sliceOf(e2);
    }
  }
  CP_M = new Uint16Array(40320 * 10);
  EU_M = new Uint16Array(40320 * 10);
  EM_M = new Uint16Array(24 * 10);
  for (let c = 0; c < 40320; c++) {
    const cp = cpFromCode(c);
    for (let k = 0; k < 10; k++) {
      const c2 = cp.slice(), co = new Array(8).fill(0);
      const ep = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], eo = new Array(12).fill(0);
      applyMove(c2, co, ep, eo, P2[k]);
      CP_M[c * 10 + k] = cpOf(c2);
    }
  }
  for (let c = 0; c < 40320; c++) {
    const ep = epUToEp(c);
    for (let k = 0; k < 10; k++) {
      const cp = [0, 1, 2, 3, 4, 5, 6, 7], co = new Array(8).fill(0);
      const e2 = ep.slice(), eo = new Array(12).fill(0);
      applyMove(cp, co, e2, eo, P2[k]);
      EU_M[c * 10 + k] = epUOf(e2);
    }
  }
  for (let c = 0; c < 24; c++) {
    const ep = epMToEp(c);
    for (let k = 0; k < 10; k++) {
      const cp = [0, 1, 2, 3, 4, 5, 6, 7], co = new Array(8).fill(0);
      const e2 = ep.slice(), eo = new Array(12).fill(0);
      applyMove(cp, co, e2, eo, P2[k]);
      EM_M[c * 10 + k] = epMOf(e2);
    }
  }
  if (USE_GUIDE) buildCoordTables18();
}

// 18-move coordinate tables (only built when USE_GUIDE): the corner
// permutation, UD-edge permutation and middle-edge permutation after each
// of the 18 moves, so phase-1 can track the G1 coordinates of a prefix and
// the shallow-level guidance can read the child's h2 as a tie-break.
let CP18, EU18, EM18;
function buildCoordTables18() {
  CP18 = new Uint16Array(40320 * 18);
  for (let c = 0; c < 40320; c++) {
    const cp = cpFromCode(c);
    for (let m = 0; m < 18; m++) {
      const c2 = cp.slice(), co = new Array(8).fill(0);
      const ep = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], eo = new Array(12).fill(0);
      applyMove(c2, co, ep, eo, m);
      CP18[c * 18 + m] = cpOf(c2);
    }
  }
  EU18 = new Uint16Array(40320 * 18);
  for (let c = 0; c < 40320; c++) {
    const ep = epUToEp(c);
    for (let m = 0; m < 18; m++) {
      const cp = [0, 1, 2, 3, 4, 5, 6, 7], co = new Array(8).fill(0);
      const e2 = ep.slice(), eo = new Array(12).fill(0);
      applyMove(cp, co, e2, eo, m);
      EU18[c * 18 + m] = epUOf(e2);
    }
  }
  EM18 = new Uint16Array(24 * 18);
  for (let c = 0; c < 24; c++) {
    const ep = epMToEp(c);
    for (let m = 0; m < 18; m++) {
      const cp = [0, 1, 2, 3, 4, 5, 6, 7], co = new Array(8).fill(0);
      const e2 = ep.slice(), eo = new Array(12).fill(0);
      applyMove(cp, co, e2, eo, m);
      EM18[c * 18 + m] = epMOf(e2);
    }
  }
}

// ---------------------------------------------------------------- pruning tables
// Breadth-first distances over pairs of coordinates, the classic Kociemba
// pruning tables: phase 1 uses (slice, flip) and (slice, twist);
// phase 2 uses (corner perm, middle edges) and (UD edges, middle edges).
let PR_SF, PR_ST, PR_CS, PR_ES, PR_TF;
function buildPrun(ma, na, mb, nb, nMoves) {
  const size = na * nb;
  const dist = new Int8Array(size).fill(-1);
  const q = new Int32Array(size);
  dist[0] = 0; q[0] = 0;
  let head = 0, tail = 1;
  while (head < tail) {
    const cur = q[head++];
    const a = (cur / nb) | 0, b = cur % nb, d = dist[cur];
    const baseA = a * nMoves, baseB = b * nMoves;
    for (let m = 0; m < nMoves; m++) {
      const ni = ma[baseA + m] * nb + mb[baseB + m];
      if (dist[ni] < 0) { dist[ni] = d + 1; q[tail++] = ni; }
    }
  }
  return dist;
}
function buildPruningTables() {
  PR_SF = buildPrun(SL_M, 495, FL_M, 2048, 18);
  PR_ST = buildPrun(SL_M, 495, TW_M, 2187, 18);
  PR_CS = buildPrun(CP_M, 40320, EM_M, 24, 10);
  PR_ES = buildPrun(EU_M, 40320, EM_M, 24, 10);
  // Third phase-1 bound: the joint distance to fix corner twist AND edge
  // flip together, ignoring slice and permutation. Admissible, and it bites
  // exactly where the two slice tables are loose (twist and flip both bad
  // while the slice is already fine). BFS over 2187 x 2048 states.
  if (USE_TF) PR_TF = buildPrun(TW_M, 2187, FL_M, 2048, 18);
}
function h1(tw, fl, sl) {
  const a = PR_SF[sl * 2048 + fl], b = PR_ST[sl * 2187 + tw];
  let h = a > b ? a : b;
  if (USE_TF) {
    const c = PR_TF[tw * 2048 + fl];
    if (c > h) h = c;
  }
  return h;
}
function h2(cp, eu, em) {
  const a = PR_CS[cp * 24 + em], b = PR_ES[eu * 24 + em];
  return a > b ? a : b;
}

// ---------------------------------------------------------------- search
// Node budgets keep the run deterministic and inside the 60-second wall:
// every search stops at a fixed number of visited nodes, never by the clock.
const envInt = (name, def) => {
  const v = parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(v) && v > 0 ? v : def;
};
const NODES_PER_AXIS = envInt('MAKEFUN_NODES_AXIS', 2700000);
const NODES_PER_DEPTH = envInt('MAKEFUN_NODES_DEPTH', 2700000);
const NODES_PER_P2_CALL = envInt('MAKEFUN_NODES_P2CALL', 30000);
const P1_PER_DEPTH = envInt('MAKEFUN_P1_PER_DEPTH', 5000);
const MAX_D = envInt('MAKEFUN_MAX_D', 12);
const USE_INVERSE = (process.env.MAKEFUN_INVERSE ?? '1') !== '0';
const USE_PERM = (process.env.MAKEFUN_PERM ?? '1') !== '0';
const USE_TF = (process.env.MAKEFUN_TF ?? '1') !== '0'; // third phase-1 pruning table (default on)
const USE_GUIDE = (process.env.MAKEFUN_GUIDE ?? '1') !== '0'; // round 2: steer shallow phase-1 levels by child h1 (verified: 707,897 -> 716,286)
const GUIDE_DEPTH = envInt('MAKEFUN_GUIDE_DEPTH', 4); // steer only the first levels: cheap (few nodes there), and it decides which subtrees the prefix sample comes from
// Round 5: stratified prefix sampling. The guided DFS takes its first 5000
// prefixes from the first 1-2 top-level subtrees (a single first-move subtree
// holds millions of prefixes at depth 10-12), so the sample is one corner of
// the tree. A per-subtree quota forces the enumeration to spread: once a
// subtree rooted at depth QUOTA_DEPTH has yielded QUOTA prefixes, the DFS
// prunes it and moves to the next subtree. Default on (verified: 716,286 ->
// 727,974; i002 18->17, i003 19->18, no cube worse). QUOTA_DEPTH=0 disables it.
const QUOTA_DEPTH = envInt('MAKEFUN_QUOTA_DEPTH', 2);
const QUOTA = envInt('MAKEFUN_QUOTA', 20);
// Round 10: extra phase-1 depth for the premove / G1-sandwich structure.
// A single-move premove solution is a two-phase solution whose phase-1
// prefix is MAX_D+1 long and starts (in the original frame) with a U/D
// move, so the extra depth is only enumerated for first moves that unmap
// to U/D, each with its own slice of a dedicated per-view budget.
// Default ON in best-view-only mode (verified: 727,974 -> 732,209, i004
// 20 -> 19; +4.3 s wall on the practice set). The quota must stay OFF
// inside the pass: at depth 13 each depth-2 subtree yields its 20-prefix
// quota before the target prefix is reached, which prunes the target.
const USE_D13 = (process.env.MAKEFUN_D13 ?? '1') !== '0';
const D13_NODES = envInt('MAKEFUN_D13_NODES', 2700000);
const D13_FIRST = process.env.MAKEFUN_D13_FIRST ?? 'ud'; // 'ud' | 'all'
const D13_QUOTA = (process.env.MAKEFUN_D13_QUOTA ?? '0') !== '0'; // quota inside the D13 pass
const D13_VIEWS = process.env.MAKEFUN_D13_VIEWS ?? 'best'; // 'all' | 'best'
// Total node budget: the main solve can spend at most one axis budget per
// view (6 views), plus the D13 pass budget (one view in 'best' mode).
const NODES_PER_CUBE = envInt('MAKEFUN_NODES_CUBE',
  USE_D13 ? 6 * NODES_PER_AXIS + (D13_VIEWS === 'best' ? D13_NODES : 6 * D13_NODES) : 16000000);
let nodes = 0; // nodes spent on the cube being solved
let axisNodes = 0; // nodes spent on the current axis
const DEBUG = process.env.MAKEFUN_DEBUG === '1';
let p2Calls = 0, p2Solved = 0, p2Aborted = 0, p2Null = 0, p2AbortFlag = false, p2Skipped = 0;

// Phase-2 IDA*: the shortest completion of the given G1 state, at most
// maxDepth moves, or null. Iterative deepening from the heuristic.
let callStart = 0;
function phase2Search(cp, eu, em, maxDepth) {
  const start = h2(cp, eu, em);
  if (start > maxDepth) return null;
  callStart = nodes;
  p2Calls++;
  p2AbortFlag = false;
  const path = new Array(maxDepth);
  for (let depth = start; depth <= maxDepth; depth++) {
    const r = p2dfs(cp, eu, em, 0, depth, -1, path);
    if (r !== null) { p2Solved++; return r; }
    if (axisNodes > NODES_PER_AXIS) return null;
    if (p2AbortFlag) { p2Aborted++; return null; }
  }
  p2Null++;
  return null;
}
function p2dfs(cp, eu, em, d, maxDepth, lastFace, path) {
  if (nodes >= NODES_PER_CUBE || axisNodes >= NODES_PER_AXIS) return null;
  if (nodes - callStart > NODES_PER_P2_CALL) { p2AbortFlag = true; return null; }
  nodes++; axisNodes++;
  if (d + h2(cp, eu, em) > maxDepth) return null;
  if (cp === 0 && eu === 0 && em === 0) return path.slice(0, d);
  if (d === maxDepth) return null;
  for (let k = 0; k < 10; k++) {
    const face = (P2[k] / 3) | 0;
    if (face === lastFace) continue;
    path[d] = k;
    const r = p2dfs(CP_M[cp * 10 + k], EU_M[eu * 10 + k], EM_M[em * 10 + k], d + 1, maxDepth, face, path);
    if (r !== null) return r;
    if (nodes >= NODES_PER_CUBE || axisNodes >= NODES_PER_AXIS) return null;
  }
  return null;
}

// Invert a cubie state: inv.cp[cp[i]] = i, inv.co[cp[i]] = -co[i] (mod 3),
// inv.ep[ep[i]] = i, inv.eo[ep[i]] = eo[i].
function invertCube(c) {
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  for (let i = 0; i < 8; i++) {
    cp[c.cp[i]] = i;
    co[c.cp[i]] = (3 - c.co[i]) % 3;
  }
  for (let i = 0; i < 12; i++) {
    ep[c.ep[i]] = i;
    eo[c.ep[i]] = c.eo[i];
  }
  return { cp, co, ep, eo };
}

// Invert a move sequence: reverse order, invert each move's power.
function invertMoves(moves) {
  const out = new Array(moves.length);
  for (let i = 0; i < moves.length; i++) {
    const m = moves[moves.length - 1 - i];
    const face = (m / 3) | 0, pow = m % 3;
    out[i] = face * 3 + (pow === 0 ? 2 : pow === 2 ? 0 : 1);
  }
  return out;
}

// Deterministic PRNG (LCG) for permuting the phase-1 move order.
let rngState = 0;
function rngNext() {
  rngState = (rngState * 1664525 + 1013904223) >>> 0;
  return rngState;
}

// Enumerate phase-1 solutions at exactly depth D (DFS), calling
// onSolution(path, cubie state) for each, up to countCap of them, and
// stopping once axisNodes reaches nodeCap. The move order at each depth is
// a fixed pseudo-random permutation (seeded by `seed`), so the enumerated
// prefixes are spread across the tree instead of clustering in the
// lexicographically-first region. Deterministic for a fixed seed.
function enumPhase1(tw, fl, sl, D, countCap, onSolution, startCube, nodeCap, seed, firstMoves = null, useQuota = true) {
  const orders = [];
  rngState = seed >>> 0;
  for (let d = 0; d <= D; d++) {
    const perm = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17];
    if (USE_PERM) {
      for (let i = 17; i > 0; i--) {
        const j = rngNext() % (i + 1);
        const t = perm[i]; perm[i] = perm[j]; perm[j] = t;
      }
    }
    orders.push(perm);
  }
  let found = 0;
  const path = new Array(D);
  // Quota bookkeeping (round 5): one counter per subtree rooted at depth
  // QUOTA_DEPTH, keyed by the first QUOTA_DEPTH moves of the path.
  const quotaCount = (QUOTA_DEPTH > 0 && useQuota) ? new Int32Array(18 ** QUOTA_DEPTH) : null;
  const quotaKey = () => {
    let k = 0;
    for (let i = 0; i < QUOTA_DEPTH; i++) k = k * 18 + path[i];
    return k;
  };
  // Stack of states per depth, so the DFS can undo moves by re-applying.
  // With USE_GUIDE the stack also carries the G1 coordinates (cp, eu, em)
  // of the prefix, which the shallow-level guidance reads.
  const stack = [{ tw, fl, sl, cp: cpOf(startCube.cp), eu: epUOf(startCube.ep), em: epMOf(startCube.ep) }];
  function dfs(d, lastFace) {
    if (found >= countCap) return;
    if (nodes >= NODES_PER_CUBE || axisNodes >= NODES_PER_AXIS || axisNodes >= nodeCap) return;
    // Round 5: a subtree that already yielded its quota of prefixes is
    // pruned, so the enumeration spreads to the next subtree instead of
    // digging deeper into the same corner of the tree.
    if (quotaCount !== null && d >= QUOTA_DEPTH && quotaCount[quotaKey()] >= QUOTA) return;
    nodes++; axisNodes++;
    const st = stack[d];
    if (d + h1(st.tw, st.fl, st.sl) > D) return;
    if (d === D) {
      if (st.tw === 0 && st.fl === 0 && st.sl === 0) {
        found++;
        if (quotaCount !== null) quotaCount[quotaKey()]++;
        // Rebuild the cubie state at this node from the start cube + path.
        const c2 = startCube.cp.slice(), o2 = startCube.co.slice();
        const e2 = startCube.ep.slice(), f2 = startCube.eo.slice();
        applyMoves(c2, o2, e2, f2, path);
        onSolution(path.slice(), { cp: c2, co: o2, ep: e2, eo: f2 });
      }
      return;
    }
    const order = orders[d];
    // Round 10: an optional first-move restriction (the D=13 premove pass
    // only enumerates prefixes starting with one given move).
    let moveList = (d === 0 && firstMoves !== null) ? firstMoves : order;
    // Shallow-level guidance (round 2): on the first levels, visit the
    // children in order of increasing h1 of the child state (ties: the
    // child's h2, then move index). The closest-to-G1 subtrees are explored
    // first, so the first prefixes the cap admits come from the most
    // promising subtrees instead of from a random permutation. Only the
    // first levels: few nodes live there, so the extra table lookups are
    // cheap, and the order there decides which subtrees the whole sample
    // comes from.
    if (USE_GUIDE && d < GUIDE_DEPTH) {
      const scored = [];
      for (let oi = 0; oi < moveList.length; oi++) {
        const m = moveList[oi];
        const face = (m / 3) | 0;
        if (face === lastFace) continue;
        const ncp = CP18[st.cp * 18 + m], neu = EU18[st.eu * 18 + m], nem = EM18[st.em * 18 + m];
        scored.push([h1(TW_M[st.tw * 18 + m], FL_M[st.fl * 18 + m], SL_M[st.sl * 18 + m]),
          h2(ncp, neu, nem), m]);
      }
      scored.sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]) || (a[2] - b[2]));
      moveList = scored.map((s) => s[2]);
    }
    for (let oi = 0; oi < moveList.length; oi++) {
      const m = moveList[oi];
      const face = (m / 3) | 0;
      if (face === lastFace) continue;
      path[d] = m;
      if (USE_GUIDE) {
        stack[d + 1] = {
          tw: TW_M[st.tw * 18 + m],
          fl: FL_M[st.fl * 18 + m],
          sl: SL_M[st.sl * 18 + m],
          cp: CP18[st.cp * 18 + m],
          eu: EU18[st.eu * 18 + m],
          em: EM18[st.em * 18 + m],
        };
      } else {
        stack[d + 1] = {
          tw: TW_M[st.tw * 18 + m],
          fl: FL_M[st.fl * 18 + m],
          sl: SL_M[st.sl * 18 + m],
        };
      }
      dfs(d + 1, face);
      if (found >= countCap) return;
      if (nodes >= NODES_PER_CUBE || axisNodes >= NODES_PER_AXIS || axisNodes >= nodeCap) return;
    }
  }
  dfs(0, -1);
  return found;
}

// Solve one cube on one axis: enumerate phase-1 prefixes by increasing depth,
// take the shortest phase-2 completion of each, keep the best total.
// Prefixes reaching a G1 state already tried on this axis are skipped:
// a state has one set of completions, so re-trying it can only waste nodes.
function solveAxis(cube, seedBase, udMoves = null) {
  // State object so the D=13 pass can run later (best-view-only mode).
  const S = {
    cube, seedBase, udMoves,
    tw0: twistOf(cube.co), fl0: flipOf(cube.eo), sl0: sliceOf(cube.ep),
    bestLen: Infinity, bestMoves: null,
    seen: new Set(),
  };
  const lo = h1(S.tw0, S.fl0, S.sl0);
  // Shared prefix handler: try the shortest phase-2 completion of a G1
  // prefix at depth D, keep it if it beats the current best total.
  const makeOnSolution = (D) => (path, state) => {
    if (axisNodes >= NODES_PER_AXIS) return;
    const cap2 = (S.bestLen === Infinity ? 21 : S.bestLen - 1) - D;
    const cp = cpOf(state.cp), eu = epUOf(state.ep), em = epMOf(state.ep);
    const key = cp * 967680 + eu * 24 + em;
    if (S.seen.has(key)) return;
    S.seen.add(key);
    if (h2(cp, eu, em) > cap2) { p2Skipped++; return; }
    const p2 = phase2Search(cp, eu, em, cap2);
    if (p2 === null) return;
    const total = D + p2.length;
    if (total < S.bestLen) {
      S.bestLen = total;
      S.bestMoves = path.concat(p2.map((k) => P2[k]));
      if (DEBUG) console.error(`  improve D=${D} total=${total} nodes=${nodes} axisNodes=${axisNodes}`);
    }
  };
  S.makeOnSolution = makeOnSolution;
  for (let D = lo; D <= MAX_D; D++) {
    if (axisNodes >= NODES_PER_AXIS) break;
    const levelStart = axisNodes;
    enumPhase1(S.tw0, S.fl0, S.sl0, D, P1_PER_DEPTH, makeOnSolution(D), cube, levelStart + NODES_PER_DEPTH, seedBase + D * 7919);
    if (S.bestLen <= 15) break; // at or under par on these cubes: good enough
  }
  // Round 10: the D=13 pass runs inline in 'all' mode; in 'best' mode the
  // caller runs it later, on the best view only (see solveCube).
  if (USE_D13 && D13_VIEWS === 'all') d13Pass(S);
  return S;
}

// Round 10: one extra phase-1 depth (the premove / G1-sandwich depth).
// A single-move premove solution is a two-phase solution whose phase-1
// prefix is MAX_D+1 long and starts (in the original frame) with a U/D
// move, so the extra depth is only enumerated for first moves that unmap
// to U/D, each with its own slice of a dedicated per-view budget.
// Env-gated, default off.
function d13Pass(S) {
  if (S.bestLen === Infinity || S.bestLen <= 15) return;
  const D = MAX_D + 1;
  const fm = D13_FIRST === 'all' ? null : S.udMoves;
  const moves = fm !== null ? fm : [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17];
  const perMove = Math.max(1, (D13_NODES / moves.length) | 0);
  axisNodes = 0; // dedicated budget for this pass in this view
  for (const first of moves) {
    if (axisNodes >= D13_NODES) break;
    const got = enumPhase1(S.tw0, S.fl0, S.sl0, D, P1_PER_DEPTH, S.makeOnSolution(D), S.cube, axisNodes + perMove, S.seedBase + D * 7919, [first], D13_QUOTA);
    if (DEBUG) console.error(`  d13 first=${first} found=${got} axisNodes=${axisNodes} best=${S.bestLen}`);
    if (S.bestLen <= 15) break;
  }
}

// ---------------------------------------------------------------- axis rotation
// A whole-cube rotation relabels the faces. Rotating the cube and renaming
// its colours by the same rotation gives another valid cube state; a solution
// for it maps back to a solution for the original by the inverse renaming.
// Two rotations give the R/L and F/B axes besides the default U/D axis.
// Geometry: x right, y up, z out of F. Each facelet is placed by its face,
// row and column as the kit's net reads them (F at the bottom of U's picture,
// F at the top of D's; R, L, B read from outside).
function faceletGeom() {
  const g = new Array(54);
  for (let face = 0; face < 6; face++) {
    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 3; c++) {
        let x, y, z, nx, ny, nz;
        if (face === 0) { x = c - 1; y = 1; z = r - 1; nx = 0; ny = 1; nz = 0; } // U
        else if (face === 1) { x = 1; y = 1 - r; z = 1 - c; nx = 1; ny = 0; nz = 0; } // R
        else if (face === 2) { x = c - 1; y = 1 - r; z = 1; nx = 0; ny = 0; nz = 1; } // F
        else if (face === 3) { x = c - 1; y = -1; z = 1 - r; nx = 0; ny = -1; nz = 0; } // D
        else if (face === 4) { x = -1; y = 1 - r; z = c - 1; nx = -1; ny = 0; nz = 0; } // L
        else { x = 1 - c; y = 1 - r; z = -1; nx = 0; ny = 0; nz = -1; } // B
        g[face * 9 + r * 3 + c] = { x, y, z, nx, ny, nz };
      }
    }
  }
  return g;
}
// For a rotation (x,y,z)->(x2,y2,z2), build the facelet permutation and the
// colour renaming: perm[i] is where facelet i moves, rho maps each colour
// letter to the face it moves to. relabel(s) is the rotated cube's string
// with colours renamed so its centres read U,R,F,D,L,B again.
function makeRotation(rot) {
  const g = faceletGeom();
  const byKey = new Map();
  for (let i = 0; i < 54; i++) {
    const p = g[i];
    byKey.set(`${p.x},${p.y},${p.z},${p.nx},${p.ny},${p.nz}`, i);
  }
  const perm = new Array(54);
  for (let i = 0; i < 54; i++) {
    const p = g[i];
    const [x, y, z] = rot(p.x, p.y, p.z);
    const [nx, ny, nz] = rot(p.nx, p.ny, p.nz);
    perm[i] = byKey.get(`${x},${y},${z},${nx},${ny},${nz}`);
  }
  // rho: a face's normal after rotation names the face it moved to.
  const rho = {};
  const normals = [[0, 1, 0], [1, 0, 0], [0, 0, 1], [0, -1, 0], [-1, 0, 0], [0, 0, -1]];
  for (let face = 0; face < 6; face++) {
    const [nx, ny, nz] = rot(...normals[face]);
    const to = normals.findIndex((n) => n[0] === nx && n[1] === ny && n[2] === nz);
    rho[FACES[face]] = FACES[to];
  }
  const inv = {};
  for (const k of Object.keys(rho)) inv[rho[k]] = k;
  return {
    relabel(s) {
      const out = new Array(54);
      for (let i = 0; i < 54; i++) out[perm[i]] = rho[s[i]];
      return out.join('');
    },
    // Map a move letter of the rotated cube back to the original cube.
    unmapMove(m) {
      const face = inv[FACES[(m / 3) | 0]];
      return FACES.indexOf(face) * 3 + (m % 3);
    },
  };
}
// rotZ: R -> U (rotate about the F axis). rotX: F -> U (about the R axis).
const ROT_Z = makeRotation((x, y, z) => [-y, x, z]);
const ROT_X = makeRotation((x, y, z) => [x, z, -y]);
// Extra whole-cube rotations: turning about the new up axis keeps the
// phase-1 axis but relabels the side faces, so the same axis is searched
// from a different labelling (a different random enumeration order).
// rotY*: about the U axis; rotX2*: about the R axis; rotZ2*: about the F axis.
function composeRot(a, b) { return (x, y, z) => b(...a(x, y, z)); }
const ROT_Y90 = makeRotation((x, y, z) => [z, y, -x]);
const ROT_Y180 = makeRotation((x, y, z) => [-x, y, -z]);
const ROT_Y270 = makeRotation((x, y, z) => [-z, y, x]);
const ROT_X90 = makeRotation((x, y, z) => [x, -z, y]);
const ROT_X180 = makeRotation((x, y, z) => [x, -y, -z]);
const ROT_X270 = makeRotation((x, y, z) => [x, z, -y]);
// Frames: [axis U/D, axis R/L, axis F/B] x [0, 90, 180, 270 degrees about it].
// The first three are the original axes; the rest add labellings.
const FRAMES = [
  { relabel: (s) => s, unmapMove: (m) => m },
  ROT_Z, ROT_X,
  ROT_Y90, ROT_Y180, ROT_Y270,
  makeRotation(composeRot((x, y, z) => [-y, x, z], (x, y, z) => [x, -z, y])),
  makeRotation(composeRot((x, y, z) => [-y, x, z], (x, y, z) => [x, -y, -z])),
  makeRotation(composeRot((x, y, z) => [-y, x, z], (x, y, z) => [x, z, -y])),
  makeRotation(composeRot((x, y, z) => [x, z, -y], (x, y, z) => [-y, x, z])),
  makeRotation(composeRot((x, y, z) => [x, z, -y], (x, y, z) => [-x, -y, z])),
  makeRotation(composeRot((x, y, z) => [x, z, -y], (x, y, z) => [y, -x, z])),
];
const N_VIEWS = envInt('MAKEFUN_VIEWS', 6); // frames used (x2 with inverse): 6 = original

// ---------------------------------------------------------------- solve one cube
function solveCube(facelets) {
  const cube = fromFacelets(facelets);
  if (cube === null) return null;
  nodes = 0;
  p2Calls = 0; p2Solved = 0; p2Aborted = 0; p2Null = 0; p2Skipped = 0;
  let best = null;
  const nFrames = Math.max(1, Math.min(12, (N_VIEWS / 2) | 0));
  const rotViews = [];
  for (let i = 0; i < nFrames; i++) {
    const fr = FRAMES[i];
    rotViews.push({ cube: fromFacelets(fr.relabel(facelets)), unmap: (m) => fr.unmapMove(m) });
  }
  // Six views: each axis, and the inverse cube on each axis (solving the
  // inverse and inverting the solution sometimes gives a shorter answer).
  const views = [];
  for (let i = 0; i < rotViews.length; i++) {
    const v = rotViews[i];
    if (v.cube === null) continue;
    views.push({ cube: v.cube, unmap: v.unmap, invert: false, seed: 0x12345678 + i * 0x9E3779B9 });
    if (USE_INVERSE) views.push({ cube: invertCube(v.cube), unmap: v.unmap, invert: true, seed: 0x87654321 + i * 0x9E3779B9 });
  }
  const viewStates = [];
  for (let vi = 0; vi < views.length; vi++) {
    const view = views[vi];
    if (nodes >= NODES_PER_CUBE) break;
    axisNodes = 0;
    // Round 10: the moves of this frame that unmap to U/D moves of the
    // original cube (the premove family for the D=13 pass).
    const udMoves = [];
    for (let m = 0; m < 18; m++) {
      const f = (view.unmap(m) / 3) | 0;
      if (f === 0 || f === 3) udMoves.push(m);
    }
    const S = solveAxis(view.cube, view.seed, udMoves);
    viewStates.push({ S, view });
    if (S.bestLen !== Infinity && (best === null || S.bestLen < best.len)) {
      const seq = view.invert ? invertMoves(S.bestMoves) : S.bestMoves;
      best = { len: S.bestLen, moves: seq.map(view.unmap) };
      if (DEBUG) console.error(` view ${vi}${view.invert ? ' inv' : ''} best=${S.bestLen} nodes=${nodes}`);
      if (best.len <= 15) break;
    }
  }
  // Round 10, best-view-only D=13: run the extra depth only in the view
  // that won the direct solve (the premove win sits in that frame).
  if (USE_D13 && D13_VIEWS === 'best' && best !== null && best.len > 15) {
    let bi = -1;
    for (let i = 0; i < viewStates.length; i++) {
      if (viewStates[i].S.bestLen === best.len) { bi = i; break; }
    }
    if (bi >= 0) {
      const { S, view } = viewStates[bi];
      const before = S.bestLen;
      d13Pass(S);
      if (S.bestLen < before) {
        const seq = view.invert ? invertMoves(S.bestMoves) : S.bestMoves;
        best = { len: S.bestLen, moves: seq.map(view.unmap) };
        if (DEBUG) console.error(` view ${bi} d13 best=${S.bestLen} nodes=${nodes}`);
      }
    }
  }
  if (DEBUG) console.error(`cube nodes=${nodes} best=${best === null ? '-' : best.len} p2calls=${p2Calls} p2solved=${p2Solved} p2aborted=${p2Aborted} p2null=${p2Null} p2skipped=${p2Skipped}`);
  return best;
}

// ---------------------------------------------------------------- main
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
buildMoveTables();
buildPruningTables();
for (const id of readdirSync(I).sort()) {
  const facelets = readFileSync(join(I, id, 'cube.txt'), 'utf8').trim();
  const best = solveCube(facelets);
  const moves = best === null ? [] : best.moves;
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'solution.txt'), moves.map(moveName).join(' ') + '\n');
}

// Exports for local testing only; the grader runs this file as a script.
export { fromFacelets, toFacelets, moveName, ROT_Z, ROT_X, solveCube, buildMoveTables, buildPruningTables, twistOf, flipOf, sliceOf, cpOf, epUOf, epMOf, applyMove, applyMoves, isSolved, invertCube, invertMoves };
