/**
 * Tapered evaluation combining Texel-tuned PeSTO (Rofchade) midgame/endgame
 * piece-square tables & material values, pawn structure, king safety attack
 * units, mobility, passed-pawn king proximity, and exact endgame recognizers.
 * Returns score in centipawns from White's perspective.
 */
import {
  BB,
  BISHOP_DELTAS,
  BK,
  BN,
  BP,
  BQ,
  BR,
  EMPTY,
  KNIGHT_DELTAS,
  QUEEN_DELTAS,
  ROOK_DELTAS,
  WB,
  WK,
  WN,
  WP,
  WQ,
  WR,
  isWhitePiece,
  pieceType,
} from "./board.js";
import { probeEndgame } from "./endgame.js";

// ---- PeSTO Texel-tuned MG & EG Piece Values ----
// Indexed by pieceType: 0=NONE, 1=P, 2=N, 3=B, 4=R, 5=Q, 6=K
const MG_VAL = new Int16Array([0, 82, 337, 365, 477, 1025, 0]);
const EG_VAL = new Int16Array([0, 94, 281, 297, 512, 936, 0]);
const PIECE_ABS = new Int16Array([0, 100, 320, 330, 500, 900, 0, 100, 320, 330, 500, 900, 0]);
const PHASE_WEIGHT = new Int8Array([0, 0, 1, 1, 2, 4, 0]);

// ---- PeSTO Midgame Piece-Square Tables (row 0 = rank 8 for White) ----
const MG_PAWN_PST = new Int16Array([
    0,   0,   0,   0,   0,   0,   0,   0,
   98, 134,  61,  95,  68, 126,  34, -11,
   -6,   7,  26,  31,  65,  56,  25, -20,
  -14,  13,   6,  21,  23,  12,  17, -23,
  -27,  -2,  -5,  12,  17,   6,  10, -25,
  -26,  -4,  -4, -10,   3,   3,  33, -12,
  -35,  -1, -20, -23, -15,  24,  38, -22,
    0,   0,   0,   0,   0,   0,   0,   0,
]);

const EG_PAWN_PST = new Int16Array([
    0,   0,   0,   0,   0,   0,   0,   0,
  178, 173, 158, 134, 147, 132, 165, 187,
   94, 100,  85,  67,  56,  53,  82,  84,
   32,  24,  13,   5,  -2,   4,  17,  17,
   13,   9,  -3,  -7,  -7,  -8,   3,  -1,
    4,   7,  -6,   1,   0,  -5,  -1,  -8,
   13,   8,   8,  10,  13,   0,   2,  -7,
    0,   0,   0,   0,   0,   0,   0,   0,
]);

const MG_KNIGHT_PST = new Int16Array([
 -167, -89, -34, -49,  61, -97, -15,-107,
  -73, -41,  72,  36,  23,  62,   7, -17,
  -47,  60,  37,  65,  84, 129,  73,  44,
   -9,  17,  19,  53,  37,  69,  18,  22,
  -13,   4,  16,  13,  28,  19,  21,  -8,
  -23,  -9,  12,  10,  19,  17,  25, -16,
  -29, -53, -12,  -3,  -1,  18, -14, -19,
 -105, -21, -58, -33, -17, -28, -19, -23,
]);

const EG_KNIGHT_PST = new Int16Array([
  -58, -38, -13, -28, -31, -27, -63, -99,
  -25,  -8, -25,  -2,  -9, -25, -24, -52,
  -24, -20,  10,   9,  -1,  -9, -19, -41,
  -17,   3,  22,  22,  22,  11,   8, -18,
  -18,  -6,  16,  25,  16,  17,   4, -18,
  -23,  -3,  -1,  15,  10,  -3, -20, -22,
  -42, -20, -10,  -5,  -2, -20, -23, -44,
  -29, -51, -23, -15, -22, -18, -50, -64,
]);

const MG_BISHOP_PST = new Int16Array([
  -29,   4, -82, -37, -25, -42,   7,  -8,
  -26,  16, -18, -13,  30,  59,  18, -47,
  -16,  37,  43,  40,  35,  50,  37,  -2,
   -4,   5,  19,  50,  37,  37,   7,  -2,
   -6,  13,  13,  26,  34,  12,  10,   4,
    0,  15,  15,  15,  14,  27,  18,  10,
    4,  15,  16,   0,   7,  21,  33,   1,
  -33,  -3, -14, -21, -13, -12, -39, -21,
]);

const EG_BISHOP_PST = new Int16Array([
  -14, -21, -11,  -8,  -7,  -9, -17, -24,
   -8,  -4,   7, -12,  -3, -13,  -4, -14,
    2,  -8,   0,  -1,  -2,   6,   0,   4,
   -3,   9,  12,   9,  14,  10,   3,   2,
   -6,   3,  13,  19,   7,  10,  -3,  -9,
  -12,  -3,   8,  10,  13,   3,  -7, -15,
  -14, -18,  -7,  -1,   4,  -9, -15, -27,
  -23,  -9, -23,  -5,  -9, -16,  -5, -17,
]);

const MG_ROOK_PST = new Int16Array([
   32,  42,  32,  51,  63,   9,  31,  43,
   27,  32,  58,  62,  80,  67,  26,  44,
   -5,  19,  26,  36,  17,  45,  61,  16,
  -24, -11,   7,  26,  24,  35,  -8, -20,
  -36, -26, -12,  -1,   9,  -7,   6, -23,
  -45, -25, -16, -17,   3,   0,  -5, -33,
  -44, -16, -20,  -9,  -1,  11,  -6, -71,
  -19, -13,   1,  17,  16,   7, -37, -26,
]);

const EG_ROOK_PST = new Int16Array([
   13,  10,  18,  15,  12,  12,   8,   5,
   11,  13,  13,  11,  -3,   3,   8,   3,
    7,   7,   7,   5,   4,  -3,  -5,  -3,
    4,   3,  13,   1,   2,   1,  -1,   2,
    3,   5,   8,   4,  -5,  -6,  -8, -11,
   -4,   0,  -5,  -1,  -7, -12,  -8, -16,
   -6,  -6,   0,   2,  -9,  -9, -11,  -3,
   -9,   2,   3,  -1,  -5, -13,   4, -20,
]);

const MG_QUEEN_PST = new Int16Array([
  -28,   0,  29,  12,  59,  44,  43,  45,
  -24, -39,  -5,   1, -16,  57,  28,  54,
  -13, -17,   7,   8,  29,  56,  47,  57,
  -27, -27, -16, -16,  -1,  17,  -2,   1,
   -9, -26,  -9, -10,  -2,  -4,   3,  -3,
  -14,   2, -11,  -2,  -5,   2,  14,   5,
  -35,  -8,  11,   2,   8,  15,  -3,   1,
   -1, -18,  -9,  10, -15, -25, -31, -50,
]);

const EG_QUEEN_PST = new Int16Array([
   -9,  22,  22,  27,  27,  19,  10,  20,
  -17,  20,  32,  41,  58,  25,  30,   0,
  -20,   6,   9,  49,  47,  35,  19,   9,
    3,  22,  24,  45,  57,  40,  57,  36,
  -18,  28,  19,  47,  31,  34,  39,  23,
  -16, -27,  15,   6,   9,  17,  10,   5,
  -22, -23, -30, -16, -16, -23, -36, -32,
  -33, -28, -22, -43,  -5, -32, -20, -41,
]);

const MG_KING_PST = new Int16Array([
  -65,  23,  16, -15, -56, -34,   2,  13,
   29,  -1, -20,  -7,  -8,  -4, -38, -29,
   -9,  24,   2, -16, -20,   6,  22, -22,
  -17, -20, -12, -27, -30, -25, -14, -36,
  -49,  -1, -27, -39, -46, -44, -33, -51,
  -14, -14, -22, -46, -44, -30, -15, -27,
    1,   7,  -8, -64, -43, -16,   9,   8,
  -15,  36,  12, -54,   8, -28,  24,  14,
]);

const EG_KING_PST = new Int16Array([
  -74, -35, -18, -18, -11,  15,   4, -17,
  -12,  17,  14,  17,  17,  38,  23,  11,
   10,  17,  23,  15,  20,  45,  44,  13,
   -8,  22,  24,  27,  26,  33,  26,   3,
  -18,  -4,  21,  24,  27,  23,   9, -11,
  -19,  -3,  11,  21,  23,  16,   7,  -9,
  -27, -11,   4,  13,  14,   4,  -5, -17,
  -53, -34, -21, -11, -28, -14, -24, -43,
]);

// Combined piece-square + material lookup tables: [piece 1..12][sq 0..63]
const MG_TABLE = new Int16Array(13 * 64);
const EG_TABLE = new Int16Array(13 * 64);

(() => {
  const mgPsts = [null, MG_PAWN_PST, MG_KNIGHT_PST, MG_BISHOP_PST, MG_ROOK_PST, MG_QUEEN_PST, MG_KING_PST];
  const egPsts = [null, EG_PAWN_PST, EG_KNIGHT_PST, EG_BISHOP_PST, EG_ROOK_PST, EG_QUEEN_PST, EG_KING_PST];

  for (let pt = 1; pt <= 6; pt += 1) {
    for (let sq = 0; sq < 64; sq += 1) {
      const f = sq & 7;
      const r = sq >> 3;
      const wIdx = ((7 - r) << 3) | f;
      const bIdx = (r << 3) | f;
      MG_TABLE[(pt << 6) | sq] = MG_VAL[pt] + mgPsts[pt][wIdx];
      EG_TABLE[(pt << 6) | sq] = EG_VAL[pt] + egPsts[pt][wIdx];
      MG_TABLE[((pt + 6) << 6) | sq] = -(MG_VAL[pt] + mgPsts[pt][bIdx]);
      EG_TABLE[((pt + 6) << 6) | sq] = -(EG_VAL[pt] + egPsts[pt][bIdx]);
    }
  }
})();

// Nonlinear king-safety danger table indexed by total weighted attacker units
const KING_DANGER = new Int16Array([
    0,   0,   2,   5,  10,  17,  26,  37,  50,  65,
   82, 100, 120, 142, 165, 190, 216, 244, 273, 303,
  335, 368, 402, 437, 473, 500, 525, 550, 575, 600,
]);

const PASSED_MG = new Int16Array([0, 6, 12, 22, 40, 72, 120, 0]);
const PASSED_EG = new Int16Array([0, 12, 22, 38, 68, 118, 195, 0]);

// Scratch arrays reused inside synchronous evaluate() calls (zero heap allocation).
const W_FILE_PAWNS = new Int8Array(8);
const B_FILE_PAWNS = new Int8Array(8);
const W_PAWN_MIN_RANK = new Int8Array(8);
const B_PAWN_MAX_RANK = new Int8Array(8);
const W_ROOK_SQ = new Int8Array(10);
const B_ROOK_SQ = new Int8Array(10);
const W_PASSED_FILE = new Int8Array(8);
const B_PASSED_FILE = new Int8Array(8);

export function pieceValueAbs(piece) {
  return PIECE_ABS[piece] || 0;
}

/**
 * AlphaZero-style expected outcome value in [-1, 1] from centipawn score.
 */
export function evalToWinProb(cp) {
  return Math.tanh(cp / 410);
}

function isKnightOutpost(squares, f, r, isWhite) {
  if (isWhite) {
    if (r < 3 || r > 5) return false;
    const base = (r - 1) << 3;
    const supported = (f > 0 && squares[base + f - 1] === WP) || (f < 7 && squares[base + f + 1] === WP);
    if (!supported) return false;
    for (let cr = r + 1; cr < 7; cr += 1) {
      const cbase = cr << 3;
      if (f > 0 && squares[cbase + f - 1] === BP) return false;
      if (f < 7 && squares[cbase + f + 1] === BP) return false;
    }
    return true;
  }
  if (r < 2 || r > 4) return false;
  const base = (r + 1) << 3;
  const supported = (f > 0 && squares[base + f - 1] === BP) || (f < 7 && squares[base + f + 1] === BP);
  if (!supported) return false;
  for (let cr = 1; cr < r; cr += 1) {
    const cbase = cr << 3;
    if (f > 0 && squares[cbase + f - 1] === WP) return false;
    if (f < 7 && squares[cbase + f + 1] === WP) return false;
  }
  return true;
}

function clearBetween(squares, sqA, sqB) {
  const af = sqA & 7;
  const ar = sqA >> 3;
  const bf = sqB & 7;
  const br = sqB >> 3;
  const df = af === bf ? 0 : bf > af ? 1 : -1;
  const dr = ar === br ? 0 : br > ar ? 1 : -1;
  let cf = af + df;
  let cr = ar + dr;
  while (cf !== bf || cr !== br) {
    if (squares[(cr << 3) | cf] !== EMPTY) return false;
    cf += df;
    cr += dr;
  }
  return true;
}

export function evaluate(board) {
  const sqs = board.squares;
  let mgScore = 0;
  let egScore = 0;
  let phase = 0;

  let wp = 0, bp = 0, wn = 0, bn = 0, wb = 0, bb = 0, wr = 0, br = 0, wq = 0, bq = 0;
  let wBishopLight = 0, wBishopDark = 0, bBishopLight = 0, bBishopDark = 0;
  let singlePawnSq = -1;
  let wkSq = board.whiteKingSq;
  let bkSq = board.blackKingSq;

  W_FILE_PAWNS.fill(0);
  B_FILE_PAWNS.fill(0);
  W_PAWN_MIN_RANK.fill(8);
  B_PAWN_MAX_RANK.fill(-1);
  W_PASSED_FILE.fill(0);
  B_PASSED_FILE.fill(0);

  for (let sq = 0; sq < 64; sq += 1) {
    const p = sqs[sq];
    if (p === EMPTY) continue;
    const idx = (p << 6) | sq;
    mgScore += MG_TABLE[idx];
    egScore += EG_TABLE[idx];

    const pt = pieceType(p);
    phase += PHASE_WEIGHT[pt];

    const f = sq & 7;
    const r = sq >> 3;

    switch (p) {
      case WP:
        wp += 1;
        singlePawnSq = sq;
        W_FILE_PAWNS[f] += 1;
        if (r < W_PAWN_MIN_RANK[f]) W_PAWN_MIN_RANK[f] = r;
        break;
      case BP:
        bp += 1;
        singlePawnSq = sq;
        B_FILE_PAWNS[f] += 1;
        if (r > B_PAWN_MAX_RANK[f]) B_PAWN_MAX_RANK[f] = r;
        break;
      case WN: wn += 1; break;
      case BN: bn += 1; break;
      case WB:
        wb += 1;
        if (((f + r) & 1) === 1) wBishopLight += 1;
        else wBishopDark += 1;
        break;
      case BB:
        bb += 1;
        if (((f + r) & 1) === 1) bBishopLight += 1;
        else bBishopDark += 1;
        break;
      case WR: wr += 1; break;
      case BR: br += 1; break;
      case WQ: wq += 1; break;
      case BQ: bq += 1; break;
      case WK: wkSq = sq; break;
      case BK: bkSq = sq; break;
      default: break;
    }
  }

  // Exact endgame recognizers & draw scaling (KBNvK, KP vs K, KQvK, KRvK, OCB, 50-move decay)
  const egProbe = probeEndgame(board, {
    wp, bp, wn, bn, wb, bb, wr, br, wq, bq,
    wkSq, bkSq,
    wBishopLight, wBishopDark, bBishopLight, bBishopDark,
    singlePawnSq,
  });
  if (egProbe.exactScore !== null) {
    return egProbe.exactScore + (board.turnWhite ? 10 : -10);
  }

  if (phase > 24) phase = 24;

  // Tapered bishop pair bonus
  if (wb >= 2) {
    mgScore += 32;
    egScore += 48;
  }
  if (bb >= 2) {
    mgScore -= 32;
    egScore -= 48;
  }

  // Doubled pawns penalty
  for (let f = 0; f < 8; f += 1) {
    if (W_FILE_PAWNS[f] > 1) {
      const extra = W_FILE_PAWNS[f] - 1;
      mgScore -= 12 * extra;
      egScore -= 20 * extra;
    }
    if (B_FILE_PAWNS[f] > 1) {
      const extra = B_FILE_PAWNS[f] - 1;
      mgScore += 12 * extra;
      egScore += 20 * extra;
    }
  }

  const wkF = wkSq >= 0 ? wkSq & 7 : -10;
  const wkR = wkSq >= 0 ? wkSq >> 3 : -10;
  const bkF = bkSq >= 0 ? bkSq & 7 : -10;
  const bkR = bkSq >= 0 ? bkSq >> 3 : -10;

  let wKingAttackers = 0;
  let wKingUnits = 0;
  let bKingAttackers = 0;
  let bKingUnits = 0;
  let wRookCount = 0;
  let bRookCount = 0;

  // Second pass: pawns (passed/isolated/connected/backward) & piece mobility / king attacks
  for (let sq = 0; sq < 64; sq += 1) {
    const p = sqs[sq];
    if (p === EMPTY || p === WK || p === BK) continue;

    const f = sq & 7;
    const r = sq >> 3;
    const isWhite = p <= WK;
    const sign = isWhite ? 1 : -1;
    const pt = isWhite ? p : p - 6;

    if (pt === WP) {
      if (isWhite) {
        // Passed pawn check via max black pawn rank on adjacent/same files (O(1)!)
        const isPassed =
          B_PAWN_MAX_RANK[f] <= r &&
          (f === 0 || B_PAWN_MAX_RANK[f - 1] <= r) &&
          (f === 7 || B_PAWN_MAX_RANK[f + 1] <= r);

        if (isPassed) {
          W_PASSED_FILE[f] = r;
          let pMg = PASSED_MG[r];
          let pEg = PASSED_EG[r];
          const frontSq = ((r + 1) << 3) | f;
          if (r < 7 && sqs[frontSq] === EMPTY) {
            pMg += 8;
            pEg += 16;
          }
          // Protected passer
          const prot =
            (f > 0 && r > 0 && sqs[((r - 1) << 3) | (f - 1)] === WP) ||
            (f < 7 && r > 0 && sqs[((r - 1) << 3) | (f + 1)] === WP);
          if (prot) {
            pMg += 10;
            pEg += 18;
          }
          // King proximity to passed pawn in endgame
          if (r >= 3 && wkSq >= 0 && bkSq >= 0) {
            const ownDist = Math.max(Math.abs(wkF - f), Math.abs(wkR - Math.min(7, r + 1)));
            const oppDist = Math.max(Math.abs(bkF - f), Math.abs(bkR - Math.min(7, r + 1)));
            pEg += (oppDist * 5 - ownDist * 3) * (r - 2);
          }
          mgScore += pMg;
          egScore += pEg;
        }

        const hasAdj = (f > 0 && W_FILE_PAWNS[f - 1] > 0) || (f < 7 && W_FILE_PAWNS[f + 1] > 0);
        if (!hasAdj) {
          mgScore -= 14;
          egScore -= 18;
        } else {
          const sup =
            (f > 0 && ((r > 0 && sqs[((r - 1) << 3) | (f - 1)] === WP) || sqs[(r << 3) | (f - 1)] === WP)) ||
            (f < 7 && ((r > 0 && sqs[((r - 1) << 3) | (f + 1)] === WP) || sqs[(r << 3) | (f + 1)] === WP));
          if (sup) {
            mgScore += 7;
            egScore += 10;
          } else {
            // Backward pawn check: adjacent friendly pawns are all further advanced & stop square attacked by enemy pawn
            const leftAhead = f === 0 || W_PAWN_MIN_RANK[f - 1] > r;
            const rightAhead = f === 7 || W_PAWN_MIN_RANK[f + 1] > r;
            if (leftAhead && rightAhead && r < 6) {
              const stopRank = r + 2;
              const enemyStops =
                (f > 0 && stopRank < 8 && sqs[(stopRank << 3) | (f - 1)] === BP) ||
                (f < 7 && stopRank < 8 && sqs[(stopRank << 3) | (f + 1)] === BP);
              if (enemyStops) {
                mgScore -= 10;
                egScore -= 10;
              }
            }
          }
        }
      } else {
        const isPassed =
          W_PAWN_MIN_RANK[f] >= r &&
          (f === 0 || W_PAWN_MIN_RANK[f - 1] >= r) &&
          (f === 7 || W_PAWN_MIN_RANK[f + 1] >= r);

        if (isPassed) {
          B_PASSED_FILE[f] = r;
          const relRank = 7 - r;
          let pMg = PASSED_MG[relRank];
          let pEg = PASSED_EG[relRank];
          const frontSq = ((r - 1) << 3) | f;
          if (r > 0 && sqs[frontSq] === EMPTY) {
            pMg += 8;
            pEg += 16;
          }
          const prot =
            (f > 0 && r < 7 && sqs[((r + 1) << 3) | (f - 1)] === BP) ||
            (f < 7 && r < 7 && sqs[((r + 1) << 3) | (f + 1)] === BP);
          if (prot) {
            pMg += 10;
            pEg += 18;
          }
          if (relRank >= 3 && wkSq >= 0 && bkSq >= 0) {
            const ownDist = Math.max(Math.abs(bkF - f), Math.abs(bkR - Math.max(0, r - 1)));
            const oppDist = Math.max(Math.abs(wkF - f), Math.abs(wkR - Math.max(0, r - 1)));
            pEg += (oppDist * 5 - ownDist * 3) * (relRank - 2);
          }
          mgScore -= pMg;
          egScore -= pEg;
        }

        const hasAdj = (f > 0 && B_FILE_PAWNS[f - 1] > 0) || (f < 7 && B_FILE_PAWNS[f + 1] > 0);
        if (!hasAdj) {
          mgScore += 14;
          egScore += 18;
        } else {
          const sup =
            (f > 0 && ((r < 7 && sqs[((r + 1) << 3) | (f - 1)] === BP) || sqs[(r << 3) | (f - 1)] === BP)) ||
            (f < 7 && ((r < 7 && sqs[((r + 1) << 3) | (f + 1)] === BP) || sqs[(r << 3) | (f + 1)] === BP));
          if (sup) {
            mgScore -= 7;
            egScore -= 10;
          } else {
            const leftAhead = f === 0 || B_PAWN_MAX_RANK[f - 1] < r;
            const rightAhead = f === 7 || B_PAWN_MAX_RANK[f + 1] < r;
            if (leftAhead && rightAhead && r > 1) {
              const stopRank = r - 2;
              const enemyStops =
                (f > 0 && stopRank >= 0 && sqs[(stopRank << 3) | (f - 1)] === WP) ||
                (f < 7 && stopRank >= 0 && sqs[(stopRank << 3) | (f + 1)] === WP);
              if (enemyStops) {
                mgScore += 10;
                egScore += 10;
              }
            }
          }
        }
      }
    } else if (pt === WN) {
      let mob = 0;
      let kingHits = 0;
      const ekf = isWhite ? bkF : wkF;
      const ekr = isWhite ? bkR : wkR;
      for (let i = 0; i < KNIGHT_DELTAS.length; i += 1) {
        const nf = f + KNIGHT_DELTAS[i][0];
        const nr = r + KNIGHT_DELTAS[i][1];
        if (nf >= 0 && nf < 8 && nr >= 0 && nr < 8) {
          const target = sqs[(nr << 3) | nf];
          if (target === EMPTY || isWhitePiece(target) !== isWhite) mob += 1;
          if (Math.abs(nf - ekf) <= 1 && Math.abs(nr - ekr) <= 1) kingHits += 1;
        }
      }
      mgScore += sign * (mob - 4) * 4;
      egScore += sign * (mob - 4) * 3;
      if (isKnightOutpost(sqs, f, r, isWhite)) {
        mgScore += sign * 26;
        egScore += sign * 18;
      }
      if (kingHits > 0) {
        if (isWhite) {
          bKingAttackers += 1;
          bKingUnits += 2 * kingHits;
        } else {
          wKingAttackers += 1;
          wKingUnits += 2 * kingHits;
        }
      }
    } else if (pt === WB || pt === WR || pt === WQ) {
      let mob = 0;
      let kingHits = 0;
      const ekf = isWhite ? bkF : wkF;
      const ekr = isWhite ? bkR : wkR;
      const deltas = pt === WB ? BISHOP_DELTAS : pt === WR ? ROOK_DELTAS : QUEEN_DELTAS;
      for (let i = 0; i < deltas.length; i += 1) {
        const df = deltas[i][0];
        const dr = deltas[i][1];
        let nf = f + df;
        let nr = r + dr;
        while (nf >= 0 && nf < 8 && nr >= 0 && nr < 8) {
          if (Math.abs(nf - ekf) <= 1 && Math.abs(nr - ekr) <= 1) kingHits += 1;
          const target = sqs[(nr << 3) | nf];
          if (target === EMPTY) {
            mob += 1;
          } else {
            if (isWhitePiece(target) !== isWhite) mob += 1;
            break;
          }
          nf += df;
          nr += dr;
        }
      }

      if (pt === WB) {
        mgScore += sign * (mob - 7) * 4;
        egScore += sign * (mob - 7) * 4;
      } else if (pt === WR) {
        mgScore += sign * (mob - 7) * 2;
        egScore += sign * (mob - 7) * 4;
        const ownP = isWhite ? W_FILE_PAWNS[f] : B_FILE_PAWNS[f];
        const enemyP = isWhite ? B_FILE_PAWNS[f] : W_FILE_PAWNS[f];
        if (ownP === 0 && enemyP === 0) {
          mgScore += sign * 22;
          egScore += sign * 12;
        } else if (ownP === 0) {
          mgScore += sign * 12;
          egScore += sign * 6;
        }
        if (isWhite) {
          if (wRookCount < W_ROOK_SQ.length) W_ROOK_SQ[wRookCount++] = sq;
          if (r === 6 && (bkR === 7 || bp > 0)) {
            mgScore += 20;
            egScore += 32;
          }
        } else {
          if (bRookCount < B_ROOK_SQ.length) B_ROOK_SQ[bRookCount++] = sq;
          if (r === 1 && (wkR === 0 || wp > 0)) {
            mgScore -= 20;
            egScore -= 32;
          }
        }
      } else {
        mgScore += sign * (mob - 14) * 2;
        egScore += sign * (mob - 14) * 3;
      }

      if (kingHits > 0) {
        const w = pt === WB ? 2 : pt === WR ? 3 : 5;
        if (isWhite) {
          bKingAttackers += 1;
          bKingUnits += w * Math.min(2, kingHits);
        } else {
          wKingAttackers += 1;
          wKingUnits += w * Math.min(2, kingHits);
        }
      }
    }
  }

  // Connected rooks + rook behind passed pawn
  if (wRookCount === 2) {
    const a = W_ROOK_SQ[0];
    const b = W_ROOK_SQ[1];
    if (((a & 7) === (b & 7) || (a >> 3) === (b >> 3)) && clearBetween(sqs, a, b)) {
      mgScore += 14;
      egScore += 10;
    }
  }
  if (bRookCount === 2) {
    const a = B_ROOK_SQ[0];
    const b = B_ROOK_SQ[1];
    if (((a & 7) === (b & 7) || (a >> 3) === (b >> 3)) && clearBetween(sqs, a, b)) {
      mgScore -= 14;
      egScore -= 10;
    }
  }

  for (let i = 0; i < wRookCount; i += 1) {
    const rsq = W_ROOK_SQ[i];
    const rf = rsq & 7;
    const rr = rsq >> 3;
    if (W_PASSED_FILE[rf] > 0 && rr < W_PASSED_FILE[rf]) {
      egScore += 18;
    }
    if (B_PASSED_FILE[rf] > 0 && rr > B_PASSED_FILE[rf]) {
      egScore += 12;
    }
  }
  for (let i = 0; i < bRookCount; i += 1) {
    const rsq = B_ROOK_SQ[i];
    const rf = rsq & 7;
    const rr = rsq >> 3;
    if (B_PASSED_FILE[rf] > 0 && rr > B_PASSED_FILE[rf]) {
      egScore -= 18;
    }
    if (W_PASSED_FILE[rf] > 0 && rr < W_PASSED_FILE[rf]) {
      egScore -= 12;
    }
  }

  // King safety (midgame only): pawn shield + open files near king + attack units table
  if (phase >= 6) {
    if (wkSq >= 0) {
      let shield = 0;
      const sr = wkR + 1;
      for (let df = -1; df <= 1; df += 1) {
        const sf = wkF + df;
        if (sf >= 0 && sf < 8) {
          if (sr < 8 && sqs[(sr << 3) | sf] === WP) shield += 14;
          else if (sr + 1 < 8 && sqs[((sr + 1) << 3) | sf] === WP) shield += 6;
          else if (W_FILE_PAWNS[sf] === 0) shield -= 16;
          if (B_FILE_PAWNS[sf] === 0) shield -= 8;
        }
      }
      mgScore += shield;
    }
    if (bkSq >= 0) {
      let shield = 0;
      const sr = bkR - 1;
      for (let df = -1; df <= 1; df += 1) {
        const sf = bkF + df;
        if (sf >= 0 && sf < 8) {
          if (sr >= 0 && sqs[(sr << 3) | sf] === BP) shield += 14;
          else if (sr - 1 >= 0 && sqs[((sr - 1) << 3) | sf] === BP) shield += 6;
          else if (B_FILE_PAWNS[sf] === 0) shield -= 16;
          if (W_FILE_PAWNS[sf] === 0) shield -= 8;
        }
      }
      mgScore -= shield;
    }

    if (bKingAttackers >= 2) {
      const idx = Math.min(KING_DANGER.length - 1, bKingUnits + (wq > 0 ? 3 : 0));
      mgScore += KING_DANGER[idx];
    }
    if (wKingAttackers >= 2) {
      const idx = Math.min(KING_DANGER.length - 1, wKingUnits + (bq > 0 ? 3 : 0));
      mgScore -= KING_DANGER[idx];
    }
  }

  // Smooth tapered interpolation between midgame and endgame
  let score = Math.trunc((mgScore * phase + egScore * (24 - phase)) / 24);

  // Apply drawish endgame / 50-move rule scaling
  if (egProbe.scale < 1.0) {
    score = Math.trunc(score * egProbe.scale);
  }

  // Tempo bonus for side to move
  score += board.turnWhite ? 12 : -12;
  return score;
}
