/**
 * Zobrist-indexed Grandmaster opening repertoire built lazily from UCI move lines.
 * Automatically handles transpositions across Ruy Lopez, Italian, Scotch, Petrov,
 * Sicilian (Najdorf/Dragon/Classical/Sveshnikov/Taimanov/Alapin), French, Caro-Kann,
 * QGD, Slav, QGA, Nimzo-Indian, Queen's Indian, King's Indian, Grunfeld, London,
 * English, and Reti lines.
 */
import { Board, START_FEN, uciToMove } from "./board.js";

// [uciMovesString, weight] — higher weight = played more frequently in weighted book sampling.
const MASTER_LINES = [
  // ---- 1.e4 e5: Ruy Lopez (Morphy, Closed, Berlin, Exchange) ----
  ["e2e4 e7e5 g1f3 b8c6 f1b5 a7a6 b5a4 g8f6 e1g1 f8e7 f1e1 b7b5 a4b3 d7d6 c2c3 e8g8", 6],
  ["e2e4 e7e5 g1f3 b8c6 f1b5 a7a6 b5a4 g8f6 e1g1 f8e7 f1e1 b7b5 a4b3 e8g8 c2c3 d7d5", 3],
  ["e2e4 e7e5 g1f3 b8c6 f1b5 a7a6 b5a4 g8f6 e1g1 f6e4 d2d4 b7b5 a4b3 d7d5 d4e5 c8e6", 3],
  ["e2e4 e7e5 g1f3 b8c6 f1b5 g8f6 e1g1 f6e4 d2d4 f8e7 d1e2 e4d6 b5c6 b7c6 d4e5 d6b7", 4],
  ["e2e4 e7e5 g1f3 b8c6 f1b5 g8f6 d2d3 f8c5 c2c3 e8g8 e1g1 d7d6", 3],
  ["e2e4 e7e5 g1f3 b8c6 f1b5 a7a6 b5c6 d7c6 e1g1 f7f6 d2d4 e5d4 f3d4 c6c5", 2],

  // ---- 1.e4 e5: Italian Game (Giuoco Piano / Two Knights) ----
  ["e2e4 e7e5 g1f3 b8c6 f1c4 f8c5 c2c3 g8f6 d2d3 d7d6 e1g1 a7a6 a2a4 e8g8", 5],
  ["e2e4 e7e5 g1f3 b8c6 f1c4 f8c5 c2c3 g8f6 d2d4 e5d4 c3d4 c5b4 b1c3 f6e4 e1g1", 3],
  ["e2e4 e7e5 g1f3 b8c6 f1c4 g8f6 d2d3 f8c5 c2c3 d7d6 e1g1 e8g8", 4],
  ["e2e4 e7e5 g1f3 b8c6 f1c4 g8f6 f3g5 d7d5 e4d5 c6a5 c4b5 c7c6 d5c6 b7c6 b5e2", 3],

  // ---- 1.e4 e5: Scotch & Petrov ----
  ["e2e4 e7e5 g1f3 b8c6 d2d4 e5d4 f3d4 g8f6 d4c6 b7c6 e4e5 d8e7 d1e2 f6d5", 3],
  ["e2e4 e7e5 g1f3 b8c6 d2d4 e5d4 f3d4 f8c5 c1e3 d8f6 c2c3 g8e7", 3],
  ["e2e4 e7e5 g1f3 g8f6 f3e5 d7d6 e5f3 f6e4 d2d4 d6d5 f1d3 f8d6 e1g1 e8g8", 3],

  // ---- 1.e4 c5: Sicilian Defense (Najdorf, Dragon, Classical, Sveshnikov, Taimanov, Alapin) ----
  ["e2e4 c7c5 g1f3 d7d6 d2d4 c5d4 f3d4 g8f6 b1c3 a7a6 c1e3 e7e5 d4b3 c8e6 f2f3 f8e7", 6],
  ["e2e4 c7c5 g1f3 d7d6 d2d4 c5d4 f3d4 g8f6 b1c3 a7a6 f1e2 e7e5 d4b3 f8e7 e1g1 e8g8", 4],
  ["e2e4 c7c5 g1f3 d7d6 d2d4 c5d4 f3d4 g8f6 b1c3 a7a6 c1g5 e7e6 f2f4 f8e7 d1f3", 4],
  ["e2e4 c7c5 g1f3 d7d6 d2d4 c5d4 f3d4 g8f6 b1c3 g7g6 c1e3 f8g7 f2f3 e8g8 d1d2 b8c6", 4],
  ["e2e4 c7c5 g1f3 d7d6 d2d4 c5d4 f3d4 g8f6 b1c3 b8c6 c1g5 e7e6 d1d2 a7a6 e1c1", 3],
  ["e2e4 c7c5 g1f3 b8c6 d2d4 c5d4 f3d4 g8f6 b1c3 e7e5 d4b5 d7d6 c1g5 a7a6 b5a3 b7b5", 4],
  ["e2e4 c7c5 g1f3 b8c6 f1b5 g7g6 e1g1 f8g7 f1e1 g8f6 c2c3 e8g8 d2d4", 3],
  ["e2e4 c7c5 g1f3 e7e6 d2d4 c5d4 f3d4 b8c6 b1c3 d8c7 c1e3 a7a6 f1e2 g8f6", 4],
  ["e2e4 c7c5 c2c3 g8f6 e4e5 f6d5 d2d4 c5d4 g1f3 b8c6 c3d4 d7d6", 3],
  ["e2e4 c7c5 b1c3 b8c6 g2g3 g7g6 f1g2 f8g7 d2d3 d7d6", 2],

  // ---- 1.e4 e6: French Defense (Classical, Winawer, Tarrasch, Advance) ----
  ["e2e4 e7e6 d2d4 d7d5 b1c3 g8f6 e4e5 f6d7 f2f4 c7c5 g1f3 b8c6 c1e3", 4],
  ["e2e4 e7e6 d2d4 d7d5 b1c3 f8b4 e4e5 c7c5 a2a3 b4c3 b2c3 g8e7 d1g4", 4],
  ["e2e4 e7e6 d2d4 d7d5 b1d2 g8f6 e4e5 f6d7 f1d3 c7c5 c2c3 b8c6 g1e2", 4],
  ["e2e4 e7e6 d2d4 d7d5 e4e5 c7c5 c2c3 b8c6 g1f3 d8b6 a2a3 c5c4", 3],
  ["e2e4 e7e6 d2d4 d7d5 e4d5 e6d5 g1f3 g8f6 f1d3 f8d6 e1g1 e8g8", 2],

  // ---- 1.e4 c6: Caro-Kann (Classical, Advance, Two Knights, Panov) ----
  ["e2e4 c7c6 d2d4 d7d5 b1c3 d5e4 c3e4 c8f5 e4g3 f5g6 h2h4 h7h6 g1f3 b8d7", 4],
  ["e2e4 c7c6 d2d4 d7d5 e4e5 c8f5 g1f3 e7e6 f1e2 c6c5 c1e3 c5d4 f3d4", 4],
  ["e2e4 c7c6 d2d4 d7d5 e4d5 c6d5 c2c4 g8f6 b1c3 e7e6 g1f3 f8e7", 3],
  ["e2e4 c7c6 b1c3 d7d5 g1f3 c8g4 h2h3 g4f3 d1f3 e7e6", 2],

  // ---- 1.e4 d5 / d6: Scandinavian & Pirc ----
  ["e2e4 d7d5 e4d5 d8d5 b1c3 d5a5 d2d4 g8f6 g1f3 c7c6 f1c4 c8f5", 2],
  ["e2e4 d7d6 d2d4 g8f6 b1c3 g7g6 f2f4 f8g7 g1f3 e8g8 f1d3", 2],

  // ---- 1.d4 d5: Queen's Gambit (QGD, Slav, Semi-Slav, QGA, London) ----
  ["d2d4 d7d5 c2c4 e7e6 b1c3 g8f6 c4d5 e6d5 c1g5 f8e7 e2e3 e8g8 f1d3 c7c6", 6],
  ["d2d4 d7d5 c2c4 e7e6 b1c3 g8f6 g1f3 f8e7 c1g5 h7h6 g5h4 e8g8 e2e3 b7b6", 4],
  ["d2d4 d7d5 c2c4 c7c6 g1f3 g8f6 b1c3 d5c4 a2a4 c8f5 e2e3 e7e6 f1c4 f8b4", 5],
  ["d2d4 d7d5 c2c4 c7c6 g1f3 g8f6 b1c3 e7e6 e2e3 b8d7 f1d3 d5c4 d3c4 b7b5", 4],
  ["d2d4 d7d5 c2c4 d5c4 g1f3 g8f6 e2e3 e7e6 f1c4 c7c5 e1g1 a7a6", 3],
  ["d2d4 d7d5 c1f4 g8f6 e2e3 c7c5 c2c3 b8c6 b1d2 e7e6 g1f3 f8d6", 4],
  ["d2d4 d7d5 g1f3 g8f6 c2c4 e7e6 g2g3 f8e7 f1g2 e8g8 e1g1 d5c4", 3],

  // ---- 1.d4 Nf6: Nimzo-Indian, Queen's Indian, King's Indian, Grunfeld, Benoni ----
  ["d2d4 g8f6 c2c4 e7e6 b1c3 f8b4 e2e3 e8g8 f1d3 d7d5 g1f3 c7c5 e1g1 b8c6", 6],
  ["d2d4 g8f6 c2c4 e7e6 b1c3 f8b4 d1c2 e8g8 a2a3 b4c3 c2c3 b7b6 c1g5 c8b7", 4],
  ["d2d4 g8f6 c2c4 e7e6 g1f3 b7b6 g2g3 c8a6 b2b3 f8b4 c1d2 b4e7 f1g2", 4],
  ["d2d4 g8f6 c2c4 g7g6 b1c3 f8g7 e2e4 d7d6 g1f3 e8g8 f1e2 e7e5 e1g1 b8c6", 5],
  ["d2d4 g8f6 c2c4 g7g6 b1c3 d7d5 c4d5 f6d5 e2e4 d5c3 b2c3 f8g7 g1f3 c7c5", 4],
  ["d2d4 g8f6 c2c4 c7c5 d4d5 e7e6 b1c3 e6d5 c4d5 d7d6 e2e4 g7g6 g1f3 f8g7", 3],
  ["d2d4 g8f6 c1f4 d7d5 e2e3 c7c5 c2c3 b8c6 b1d2 e7e6 g1f3 f8d6", 3],

  // ---- 1.c4 (English) & 1.Nf3 (Reti) ----
  ["c2c4 e7e5 b1c3 g8f6 g1f3 b8c6 g2g3 d7d5 c4d5 f6d5 f1g2 d5b6 e1g1 f8e7", 4],
  ["c2c4 c7c5 b1c3 b8c6 g2g3 g7g6 f1g2 f8g7 g1f3 g8f6 e1g1 e8g8", 3],
  ["c2c4 g8f6 b1c3 e7e6 e2e4 d7d5 e4e5 d5d4 e5f6 d4c3 b2c3 d8f6", 2],
  ["g1f3 d7d5 g2g3 g8f6 f1g2 e7e6 e1g1 f8e7 c2c4 e8g8 b2b3 c7c5", 3],
  ["g1f3 g8f6 c2c4 g7g6 b1c3 f8g7 e2e4 d7d6 d2d4 e8g8 f1e2", 3],
];

let bookMap = null;

function buildBookMap() {
  const map = new Map();
  const board = new Board();

  for (let i = 0; i < MASTER_LINES.length; i += 1) {
    const [lineStr, weight] = MASTER_LINES[i];
    const moves = lineStr.split(" ");
    board.setFen(START_FEN);

    for (let ply = 0; ply < moves.length; ply += 1) {
      const move = uciToMove(moves[ply]);
      const key = `${board.zobristHi}:${board.zobristLo}`;
      let entry = map.get(key);
      if (!entry) {
        entry = [];
        map.set(key, entry);
      }

      let found = false;
      for (let j = 0; j < entry.length; j += 1) {
        if (entry[j].move === move) {
          entry[j].weight += weight;
          found = true;
          break;
        }
      }
      if (!found) {
        entry.push({ move, weight });
      }

      board.makeMove(move);
    }
  }
  return map;
}

/**
 * Probes the Zobrist-keyed opening book using weighted master frequencies.
 * Returns an encoded move integer or 0 if out of book.
 */
export function probeOpeningBook(board, legal) {
  if (board.fullmoveNumber > 10) return 0;
  if (!bookMap) {
    bookMap = buildBookMap();
  }
  const key = `${board.zobristHi}:${board.zobristLo}`;
  const entries = bookMap.get(key);
  if (!entries || entries.length === 0) return 0;

  let totalWeight = 0;
  const candidates = [];
  for (let i = 0; i < entries.length; i += 1) {
    if (legal.includes(entries[i].move)) {
      candidates.push(entries[i]);
      totalWeight += entries[i].weight;
    }
  }
  if (candidates.length === 0 || totalWeight <= 0) return 0;

  let r = Math.random() * totalWeight;
  for (let i = 0; i < candidates.length; i += 1) {
    r -= candidates[i].weight;
    if (r <= 0) return candidates[i].move;
  }
  return candidates[0].move;
}
