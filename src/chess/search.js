/**
 * High-strength PVS chess search engine with:
 * - Zero-allocation per-ply move & score buffers
 * - Incremental 64-bit Zobrist + Pawn & Non-Pawn hashes
 * - 1M-entry ply-normalized Transposition Table with age/depth replacement
 * - Incremental quantized (768 -> 64)x2 -> 1 SCReLU NNUE blended with PeSTO HCE
 * - Pawn & Non-Pawn Correction History
 * - Singular Extensions (SE) + Multi-Cut, ProbCut, Adaptive Null-Move Pruning
 * - 1-ply / 2-ply / 4-ply Continuation History + Capture History
 * - Check-inclusive Quiescence (ply 0) + Cutnode-aware Logarithmic LMR
 * - Smart Soft/Hard Time Management + Real-Time Multi-PV Streaming + Pondering
 */
import {
  BB,
  BISHOP_DELTAS,
  BK,
  BN,
  BP,
  BQ,
  BR,
  Board,
  EMPTY,
  KING_DELTAS,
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
  moveFrom,
  movePromo,
  moveTo,
  moveToUci,
  pieceType,
} from "./board.js";
import { evalToWinProb, evaluate } from "./evaluation.js";
import {
  isInsufficientMaterial,
  legalMoves,
  pseudoLegalMovesInto,
  pseudoLegalTacticalMovesInto,
} from "./moves.js";
import { NnueAccumulator } from "./nnue.js";
import { probeOpeningBook } from "./openingBook.js";

export const MATE_SCORE = 100000;
export const MATE_BOUND = MATE_SCORE - 1000;
export const INF = 1000000;

const MAX_PLY = 64;
const TT_EXACT = 0;
const TT_ALPHA = 1;
const TT_BETA = 2;

// Residual NNUE weight (0.0 = HCE only, 1.0 = HCE + clamped Residual NNUE delta)
let nnueResidualScale = 1.0;

export function setNnueBlendWeight(weight) {
  nnueResidualScale = Math.max(0, Math.min(1, weight));
}

// 1M transposition table entries (~24 MB flat typed arrays, zero GC).
const TT_SIZE = 1 << 20;
const TT_MASK = TT_SIZE - 1;
const TT_KEY_HI = new Uint32Array(TT_SIZE);
const TT_KEY_LO = new Uint32Array(TT_SIZE);
const TT_SCORE = new Int32Array(TT_SIZE);
const TT_DEPTH = new Int16Array(TT_SIZE);
const TT_FLAG = new Uint8Array(TT_SIZE);
const TT_AGE = new Uint8Array(TT_SIZE);
const TT_MOVE = new Int32Array(TT_SIZE);

TT_DEPTH.fill(-1);
let ttGeneration = 0;

// ---- Persistent Correction History & Continuation / Capture History Tables ----
const CORR_SIZE = 16384;
const CORR_MASK = CORR_SIZE - 1;
const CORR_SCALE = 256;
const CORR_MAX = 16384; // max +/- 64 * 256 -> +/- 64cp..256cp effective
const PAWN_CORR_W = new Int16Array(CORR_SIZE);
const PAWN_CORR_B = new Int16Array(CORR_SIZE);
const NONPAWN_CORR_W = new Int16Array(CORR_SIZE);
const NONPAWN_CORR_B = new Int16Array(CORR_SIZE);

const CONT_SIZE = 32768;
const CONT_MASK = CONT_SIZE - 1;
const CONT_HIST_1 = new Int16Array(CONT_SIZE);
const CONT_HIST_2 = new Int16Array(CONT_SIZE);
const CONT_HIST_4 = new Int16Array(CONT_SIZE);
const CAPT_HIST = new Int16Array(13 * 64 * 7);

export function clearTranspositionTable() {
  TT_KEY_HI.fill(0);
  TT_KEY_LO.fill(0);
  TT_SCORE.fill(0);
  TT_DEPTH.fill(-1);
  TT_FLAG.fill(0);
  TT_AGE.fill(0);
  TT_MOVE.fill(0);
  PAWN_CORR_W.fill(0);
  PAWN_CORR_B.fill(0);
  NONPAWN_CORR_W.fill(0);
  NONPAWN_CORR_B.fill(0);
  CONT_HIST_1.fill(0);
  CONT_HIST_2.fill(0);
  CONT_HIST_4.fill(0);
  CAPT_HIST.fill(0);
  ttGeneration = 0;
}

// Precomputed logarithmic Late Move Reduction table: LMR_TABLE[depth][moveCount]
const LMR_TABLE = Array.from({ length: 64 }, () => new Int8Array(64));
(() => {
  for (let d = 1; d < 64; d += 1) {
    for (let m = 1; m < 64; m += 1) {
      LMR_TABLE[d][m] = Math.max(0, Math.floor(0.75 + (Math.log(d) * Math.log(m)) / 2.2));
    }
  }
})();

// Late Move Pruning move-count thresholds by depth (depth 1..3)
const LMP_LIMITS = new Int8Array([0, 7, 13, 21]);

// Preallocated per-ply move & score buffers (zero GC allocation, zero SE/ProbCut aliasing)
const BUF_STRIDE = MAX_PLY + 16;
const PLY_MOVE_BUFS = Array.from({ length: BUF_STRIDE * 2 }, () => new Int32Array(256));
const PLY_SCORE_BUFS = Array.from({ length: BUF_STRIDE * 2 }, () => new Int32Array(256));
const PLY_QUIET_MOVES = Array.from({ length: BUF_STRIDE * 2 }, () => new Int32Array(256));
const PLY_QUIET_PIECES = Array.from({ length: BUF_STRIDE * 2 }, () => new Uint8Array(256));
const PLY_CAPT_MOVES = Array.from({ length: BUF_STRIDE * 2 }, () => new Int32Array(64));
const PLY_CAPT_PIECES = Array.from({ length: BUF_STRIDE * 2 }, () => new Uint8Array(64));
const PLY_CAPT_VICTIMS = Array.from({ length: BUF_STRIDE * 2 }, () => new Uint8Array(64));
const PLY_PROBCUT_MOVES = Array.from({ length: BUF_STRIDE }, () => new Int32Array(256));
const PLY_PROBCUT_SCORES = Array.from({ length: BUF_STRIDE }, () => new Int32Array(256));

// ---- Mate score TT ply normalization ----

function scoreToTT(score, ply) {
  if (score > MATE_BOUND) return score + ply;
  if (score < -MATE_BOUND) return score - ply;
  return score;
}

function scoreFromTT(score, ply) {
  if (score > MATE_BOUND) return score - ply;
  if (score < -MATE_BOUND) return score + ply;
  return score;
}

// ---- Correction History Helpers ----

function getCorrectionDelta(board) {
  const pIdx = board.pawnLo & CORR_MASK;
  const npIdx = board.nonPawnLo & CORR_MASK;
  if (board.turnWhite) {
    return Math.trunc((PAWN_CORR_W[pIdx] + Math.trunc(NONPAWN_CORR_W[npIdx] / 2)) / 384);
  }
  return Math.trunc((PAWN_CORR_B[pIdx] + Math.trunc(NONPAWN_CORR_B[npIdx] / 2)) / 384);
}

function updateCorrectionHistory(board, depth, diff) {
  const weight = Math.min(depth * depth + 2 * depth + 1, 128);
  const clampedDiff = Math.max(-256, Math.min(256, diff));
  const scaled = clampedDiff * CORR_SCALE;
  const pIdx = board.pawnLo & CORR_MASK;
  const npIdx = board.nonPawnLo & CORR_MASK;

  if (board.turnWhite) {
    const nextP = Math.trunc((PAWN_CORR_W[pIdx] * (256 - weight) + scaled * weight) / 256);
    PAWN_CORR_W[pIdx] = Math.max(-CORR_MAX, Math.min(CORR_MAX, nextP));
    const nextNp = Math.trunc((NONPAWN_CORR_W[npIdx] * (256 - weight) + scaled * weight) / 256);
    NONPAWN_CORR_W[npIdx] = Math.max(-CORR_MAX, Math.min(CORR_MAX, nextNp));
  } else {
    const nextP = Math.trunc((PAWN_CORR_B[pIdx] * (256 - weight) + scaled * weight) / 256);
    PAWN_CORR_B[pIdx] = Math.max(-CORR_MAX, Math.min(CORR_MAX, nextP));
    const nextNp = Math.trunc((NONPAWN_CORR_B[npIdx] * (256 - weight) + scaled * weight) / 256);
    NONPAWN_CORR_B[npIdx] = Math.max(-CORR_MAX, Math.min(CORR_MAX, nextNp));
  }
}

// ---- Continuation & Capture History Helpers ----

const MAX_HISTORY = 16384;

function updateHistory(table, idx, bonus) {
  const clamped = Math.max(-MAX_HISTORY, Math.min(MAX_HISTORY, bonus));
  const cur = table[idx];
  table[idx] = cur + clamped - Math.trunc((cur * Math.abs(clamped)) / MAX_HISTORY);
}

function contIdx(prevPiece, prevTo, curPiece, curTo) {
  const k1 = (prevPiece << 6) | prevTo;
  const k2 = (curPiece << 6) | curTo;
  return (Math.imul(k1, 2654435761) ^ Math.imul(k2, 2246822519)) & CONT_MASK;
}

function captIdx(movingPiece, toSq, victimType) {
  return (((movingPiece << 6) | toSq) * 7) + victimType;
}

function getContinuationScore(info, ply, piece, toSq) {
  let score = 0;
  if (ply >= 1 && info.pieceStack[ply - 1] !== 0) {
    score += CONT_HIST_1[contIdx(info.pieceStack[ply - 1], info.toStack[ply - 1], piece, toSq)];
  }
  if (ply >= 2 && info.pieceStack[ply - 2] !== 0) {
    score += CONT_HIST_2[contIdx(info.pieceStack[ply - 2], info.toStack[ply - 2], piece, toSq)];
  }
  if (ply >= 4 && info.pieceStack[ply - 4] !== 0) {
    score += Math.trunc(
      CONT_HIST_4[contIdx(info.pieceStack[ply - 4], info.toStack[ply - 4], piece, toSq)] / 2
    );
  }
  return score;
}

function updateContinuationHistory(info, ply, piece, toSq, bonus) {
  if (ply >= 1 && info.pieceStack[ply - 1] !== 0) {
    updateHistory(CONT_HIST_1, contIdx(info.pieceStack[ply - 1], info.toStack[ply - 1], piece, toSq), bonus);
  }
  if (ply >= 2 && info.pieceStack[ply - 2] !== 0) {
    updateHistory(CONT_HIST_2, contIdx(info.pieceStack[ply - 2], info.toStack[ply - 2], piece, toSq), bonus);
  }
  if (ply >= 4 && info.pieceStack[ply - 4] !== 0) {
    updateHistory(
      CONT_HIST_4,
      contIdx(info.pieceStack[ply - 4], info.toStack[ply - 4], piece, toSq),
      Math.trunc(bonus / 2)
    );
  }
}

// ---- Hybrid Eval (Texel-tuned PeSTO + Incremental Quantized NNUE) ----

function evaluateHybrid(board, info, useNnue = true) {
  const hceWhite = evaluate(board);
  const hceStm = board.turnWhite ? hceWhite : -hceWhite;
  if (!useNnue || nnueResidualScale <= 0 || !info.nnue) {
    return hceStm;
  }
  let res = info.nnue.evaluateStm(board.turnWhite);
  if (res > 60) res = 60;
  else if (res < -60) res = -60;
  return hceStm + Math.trunc(res * nnueResidualScale);
}

// ---- SEE (Static Exchange Evaluation) ----

const SEE_PIECE_VAL = new Int16Array([0, 100, 320, 330, 500, 900, 20000, 100, 320, 330, 500, 900, 20000]);
const SEE_REMOVED = new Uint8Array(64);
const SEE_GAIN = new Int32Array(32);

let attackerPieceOut = EMPTY;

function findLeastValuableAttacker(squares, targetSq, whiteSide) {
  const tf = targetSq & 7;
  const tr = targetSq >> 3;

  // 1. Pawns
  const pawnR = whiteSide ? tr - 1 : tr + 1;
  const pawnP = whiteSide ? WP : BP;
  if (pawnR >= 0 && pawnR < 8) {
    const base = pawnR << 3;
    if (tf > 0) {
      const sq = base + tf - 1;
      if (!SEE_REMOVED[sq] && squares[sq] === pawnP) {
        attackerPieceOut = pawnP;
        return sq;
      }
    }
    if (tf < 7) {
      const sq = base + tf + 1;
      if (!SEE_REMOVED[sq] && squares[sq] === pawnP) {
        attackerPieceOut = pawnP;
        return sq;
      }
    }
  }

  // 2. Knights
  const knightP = whiteSide ? WN : BN;
  for (let i = 0; i < 8; i += 1) {
    const nf = tf + KNIGHT_DELTAS[i][0];
    const nr = tr + KNIGHT_DELTAS[i][1];
    if (nf >= 0 && nf < 8 && nr >= 0 && nr < 8) {
      const sq = (nr << 3) | nf;
      if (!SEE_REMOVED[sq] && squares[sq] === knightP) {
        attackerPieceOut = knightP;
        return sq;
      }
    }
  }

  // 3. Bishops
  const bishopP = whiteSide ? WB : BB;
  for (let i = 0; i < 4; i += 1) {
    const df = BISHOP_DELTAS[i][0];
    const dr = BISHOP_DELTAS[i][1];
    let nf = tf + df;
    let nr = tr + dr;
    while (nf >= 0 && nf < 8 && nr >= 0 && nr < 8) {
      const sq = (nr << 3) | nf;
      if (!SEE_REMOVED[sq] && squares[sq] !== EMPTY) {
        if (squares[sq] === bishopP) {
          attackerPieceOut = bishopP;
          return sq;
        }
        break;
      }
      nf += df;
      nr += dr;
    }
  }

  // 4. Rooks
  const rookP = whiteSide ? WR : BR;
  for (let i = 0; i < 4; i += 1) {
    const df = ROOK_DELTAS[i][0];
    const dr = ROOK_DELTAS[i][1];
    let nf = tf + df;
    let nr = tr + dr;
    while (nf >= 0 && nf < 8 && nr >= 0 && nr < 8) {
      const sq = (nr << 3) | nf;
      if (!SEE_REMOVED[sq] && squares[sq] !== EMPTY) {
        if (squares[sq] === rookP) {
          attackerPieceOut = rookP;
          return sq;
        }
        break;
      }
      nf += df;
      nr += dr;
    }
  }

  // 5. Queens
  const queenP = whiteSide ? WQ : BQ;
  for (let i = 0; i < 8; i += 1) {
    const df = QUEEN_DELTAS[i][0];
    const dr = QUEEN_DELTAS[i][1];
    let nf = tf + df;
    let nr = tr + dr;
    while (nf >= 0 && nf < 8 && nr >= 0 && nr < 8) {
      const sq = (nr << 3) | nf;
      if (!SEE_REMOVED[sq] && squares[sq] !== EMPTY) {
        if (squares[sq] === queenP) {
          attackerPieceOut = queenP;
          return sq;
        }
        break;
      }
      nf += df;
      nr += dr;
    }
  }

  // 6. King
  const kingP = whiteSide ? WK : BK;
  for (let i = 0; i < 8; i += 1) {
    const nf = tf + KING_DELTAS[i][0];
    const nr = tr + KING_DELTAS[i][1];
    if (nf >= 0 && nf < 8 && nr >= 0 && nr < 8) {
      const sq = (nr << 3) | nf;
      if (!SEE_REMOVED[sq] && squares[sq] === kingP) {
        attackerPieceOut = kingP;
        return sq;
      }
    }
  }

  return -1;
}

export function seeScore(board, move) {
  const sqs = board.squares;
  const fromSq = moveFrom(move);
  const toSq = moveTo(move);
  const promo = movePromo(move);
  const attacker = sqs[fromSq];
  if (attacker === EMPTY) return 0;

  const target = sqs[toSq];
  let initialGain = target !== EMPTY ? SEE_PIECE_VAL[target] : 0;
  if (target === EMPTY && board.epSquare >= 0 && toSq === board.epSquare && pieceType(attacker) === WP) {
    initialGain = 100;
  }
  if (promo) {
    initialGain += SEE_PIECE_VAL[promo] - 100;
  }

  SEE_REMOVED.fill(0);
  SEE_REMOVED[fromSq] = 1;

  let d = 0;
  SEE_GAIN[0] = initialGain;
  let currentVal = promo ? SEE_PIECE_VAL[promo] : SEE_PIECE_VAL[attacker];
  let sideWhite = !board.turnWhite;

  while (d < 30) {
    const sq = findLeastValuableAttacker(sqs, toSq, sideWhite);
    if (sq < 0) break;
    SEE_REMOVED[sq] = 1;
    d += 1;
    SEE_GAIN[d] = currentVal - SEE_GAIN[d - 1];
    if (Math.max(-SEE_GAIN[d - 1], SEE_GAIN[d]) < 0) break;
    currentVal = SEE_PIECE_VAL[attackerPieceOut];
    sideWhite = !sideWhite;
  }

  while (--d >= 0) {
    SEE_GAIN[d] = -Math.max(-SEE_GAIN[d], SEE_GAIN[d + 1]);
  }
  return SEE_GAIN[0];
}

// ---- Policy-Prior Move Ordering (TT, SEE + Capture History, Killers, Counter, Continuation) ----

const MVV_LVA_TYPE = new Int8Array([0, 1, 3, 3, 5, 9, 99]);

function isCaptureBeforeMove(board, move) {
  const toSq = moveTo(move);
  if (board.squares[toSq] !== EMPTY) return true;
  if (board.epSquare >= 0 && toSq === board.epSquare) {
    const pt = pieceType(board.squares[moveFrom(move)]);
    if (pt === WP) return true;
  }
  return false;
}

function capturedPieceType(board, move) {
  const toSq = moveTo(move);
  const cap = board.squares[toSq];
  if (cap !== EMPTY) return pieceType(cap);
  if (board.epSquare >= 0 && toSq === board.epSquare && pieceType(board.squares[moveFrom(move)]) === WP) {
    return WP;
  }
  return 0;
}

function scoreMove(board, move, info, ply, ttMove, prevMove) {
  if (ttMove !== 0 && ttMove === move) return 10000000;

  const fromSq = moveFrom(move);
  const toSq = moveTo(move);
  const promo = movePromo(move);
  const piece = board.squares[fromSq];
  const captured = board.squares[toSq];
  const ptAttacker = pieceType(piece);
  const isEp = captured === EMPTY && board.epSquare >= 0 && toSq === board.epSquare && ptAttacker === WP;

  if (captured !== EMPTY || isEp) {
    const s = seeScore(board, move);
    const victimType = isEp ? WP : pieceType(captured);
    const victimVal = MVV_LVA_TYPE[victimType];
    const attackerVal = MVV_LVA_TYPE[ptAttacker];
    const ch = CAPT_HIST[captIdx(piece, toSq, victimType)];
    if (s >= 0) {
      return 2000000 + s * 4 + victimVal * 32 - attackerVal + Math.trunc(ch / 8);
    }
    return -100000 + s + Math.trunc(ch / 16);
  }

  if (promo) {
    return promo === 5 ? 1800000 : 1400000 + promo * 100;
  }

  if (ply < MAX_PLY) {
    const base = ply * 2;
    if (info.killers[base] === move) return 1200000;
    if (info.killers[base + 1] === move) return 1100000;
  }

  if (prevMove !== 0) {
    const prevKey = (moveFrom(prevMove) << 6) | moveTo(prevMove);
    if (info.countermoves[prevKey] === move) return 1050000;
  }

  const pieceTo = (piece << 6) | toSq;
  const fromTo = (fromSq << 6) | toSq;
  return info.pieceHistory[pieceTo] + info.history[fromTo] + getContinuationScore(info, ply, piece, toSq);
}

function prepareScoresInto(board, moves, moveCount, scores, info, ply, ttMove, prevMove) {
  for (let i = 0; i < moveCount; i += 1) {
    scores[i] = scoreMove(board, moves[i], info, ply, ttMove, prevMove);
  }
}

function pickNextMoveCount(moves, scores, startIdx, count) {
  let bestIdx = startIdx;
  let bestScore = scores[startIdx];
  for (let j = startIdx + 1; j < count; j += 1) {
    if (scores[j] > bestScore) {
      bestScore = scores[j];
      bestIdx = j;
    }
  }
  if (bestIdx !== startIdx) {
    const tmpM = moves[startIdx];
    moves[startIdx] = moves[bestIdx];
    moves[bestIdx] = tmpM;
    const tmpS = scores[startIdx];
    scores[startIdx] = scores[bestIdx];
    scores[bestIdx] = tmpS;
  }
}

// ---- Search Info ----

class SearchInfo {
  constructor(board, timeLimitSeconds, gamePositions, options = {}) {
    this.startTime = performance.now();
    const limitMs = timeLimitSeconds != null ? timeLimitSeconds * 1000 : Number.POSITIVE_INFINITY;
    this.baseLimitMs = limitMs;
    this.softDeadline =
      timeLimitSeconds != null ? this.startTime + limitMs * 0.8 : Number.POSITIVE_INFINITY;
    this.hardDeadline =
      timeLimitSeconds != null ? this.startTime + limitMs : Number.POSITIVE_INFINITY;
    this.maxHardDeadline =
      timeLimitSeconds != null
        ? this.startTime + (options.isPonder ? limitMs : limitMs * 1.45)
        : Number.POSITIVE_INFINITY;

    this.nodes = 0;
    this.stopped = false;
    this.killers = new Int32Array(MAX_PLY * 2);
    this.history = new Int32Array(64 * 64);
    this.pieceHistory = new Int32Array(13 * 64);
    this.countermoves = new Int32Array(64 * 64);
    this.staticEvals = new Int32Array(MAX_PLY + 8);
    this.pieceStack = new Uint8Array(MAX_PLY + 8);
    this.toStack = new Uint8Array(MAX_PLY + 8);

    // Incremental Residual NNUE accumulator stack
    this.nnue = nnueResidualScale > 0 ? new NnueAccumulator() : null;
    if (this.nnue) {
      this.nnue.refresh(board);
    }

    // Search path stack for fast O(ply) repetition check
    this.pathHi = new Uint32Array(MAX_PLY + 16);
    this.pathLo = new Uint32Array(MAX_PLY + 16);
    this.pathLen = 0;

    // Prior game position hashes for threefold repetition avoidance
    this.gameHi = [];
    this.gameLo = [];
    this.gameCount = [];
    if (gamePositions && gamePositions.length > 0) {
      const tmp = new Board();
      for (let i = 0; i < gamePositions.length; i += 1) {
        try {
          tmp.setFen(gamePositions[i]);
          const hi = tmp.zobristHi;
          const lo = tmp.zobristLo;
          let found = false;
          for (let j = 0; j < this.gameHi.length; j += 1) {
            if (this.gameHi[j] === hi && this.gameLo[j] === lo) {
              this.gameCount[j] += 1;
              found = true;
              break;
            }
          }
          if (!found) {
            this.gameHi.push(hi);
            this.gameLo.push(lo);
            this.gameCount.push(1);
          }
        } catch {
          // Ignore malformed history FENs
        }
      }
    }
  }

  checkTime() {
    if (!this.stopped && performance.now() >= this.hardDeadline) {
      this.stopped = true;
    }
    return this.stopped;
  }

  isRepetition(hi, lo) {
    for (let i = this.pathLen - 1; i >= 0; i -= 1) {
      if (this.pathHi[i] === hi && this.pathLo[i] === lo) return true;
    }
    for (let i = 0; i < this.gameHi.length; i += 1) {
      if (this.gameHi[i] === hi && this.gameLo[i] === lo && this.gameCount[i] >= 2) {
        return true;
      }
    }
    return false;
  }

  pushPath(hi, lo) {
    this.pathHi[this.pathLen] = hi;
    this.pathLo[this.pathLen] = lo;
    this.pathLen += 1;
  }

  popPath() {
    if (this.pathLen > 0) this.pathLen -= 1;
  }
}

// ---- Quiescence Search (Capture-Only + Check-Inclusive at qPly 0 + In-Check Evasions) ----

function quiesce(board, alphaIn, beta, info, ply, qPly) {
  info.nodes += 1;
  if ((info.nodes & 2047) === 0 && info.checkTime()) return 0;

  if (ply >= MAX_PLY) {
    return evaluateHybrid(board, info, false);
  }

  const inCheck = board.inCheck(board.turnWhite);
  let alpha = alphaIn;
  let standPat = -INF;

  if (!inCheck) {
    const rawEval = evaluateHybrid(board, info, false);
    standPat = rawEval + getCorrectionDelta(board);
    if (standPat >= beta) return beta;
    if (standPat > alpha) alpha = standPat;
  }

  const bufIdx = ply < BUF_STRIDE ? ply : BUF_STRIDE - 1;
  const moves = PLY_MOVE_BUFS[bufIdx];
  const scores = PLY_SCORE_BUFS[bufIdx];

  const includeChecks = !inCheck && qPly === 0;
  const rawCount = inCheck
    ? pseudoLegalMovesInto(board, moves)
    : pseudoLegalTacticalMovesInto(board, moves, includeChecks);

  let count = 0;
  for (let i = 0; i < rawCount; i += 1) {
    const m = moves[i];
    if (!inCheck) {
      const isCap = isCaptureBeforeMove(board, m);
      const isQueenPromo = movePromo(m) === 5;
      if (isCap || isQueenPromo) {
        if (!isQueenPromo) {
          const cap = board.squares[moveTo(m)];
          const capVal = cap !== EMPTY ? SEE_PIECE_VAL[cap] : 100;
          if (standPat + capVal + 180 < alpha) continue;
        }
        const see = seeScore(board, m);
        if (see < 0) continue;
        moves[count] = m;
        scores[count] = see + (isQueenPromo ? 900 : 100);
        count += 1;
      } else {
        // Quiet checking move at qPly 0: only keep if not hanging the piece
        const see = seeScore(board, m);
        if (see < 0) continue;
        moves[count] = m;
        scores[count] = 50 + see;
        count += 1;
      }
    } else {
      const cap = board.squares[moveTo(m)];
      const sc = cap !== EMPTY ? 10000 + SEE_PIECE_VAL[cap] : info.history[(moveFrom(m) << 6) | moveTo(m)];
      moves[count] = m;
      scores[count] = sc;
      count += 1;
    }
  }

  let legalSearched = 0;
  for (let i = 0; i < count; i += 1) {
    pickNextMoveCount(moves, scores, i, count);
    const m = moves[i];
    board.makeMove(m);
    if (board.inCheck(!board.turnWhite)) {
      board.unmakeMove(m);
      continue;
    }
    legalSearched += 1;
    const score = -quiesce(board, -beta, -alpha, info, ply + 1, qPly + 1);
    board.unmakeMove(m);

    if (info.stopped) return 0;
    if (score >= beta) return beta;
    if (score > alpha) alpha = score;
  }

  if (inCheck && legalSearched === 0) {
    return -MATE_SCORE + ply;
  }
  return alpha;
}

function hasNonPawnMaterial(board) {
  const sideWhite = board.turnWhite;
  const sqs = board.squares;
  for (let sq = 0; sq < 64; sq += 1) {
    const p = sqs[sq];
    if (p === EMPTY) continue;
    if (isWhitePiece(p) !== sideWhite) continue;
    const pt = pieceType(p);
    if (pt === WN || pt === WB || pt === WR || pt === WQ) return true;
  }
  return false;
}

// ---- PVS Alpha-Beta with SE + Multi-Cut, ProbCut, Correction History, Cutnode LMR ----

function alphaBeta(
  board,
  depthIn,
  alphaIn,
  beta,
  info,
  ply,
  doNull,
  prevMove,
  cutNode,
  excludedMove
) {
  info.nodes += 1;
  if ((info.nodes & 2047) === 0 && info.checkTime()) return 0;

  const isPv = beta - alphaIn > 1;
  const keyHi = board.zobristHi;
  const keyLo = board.zobristLo;

  if (ply > 0) {
    if (board.halfmoveClock >= 100 || info.isRepetition(keyHi, keyLo) || isInsufficientMaterial(board)) {
      return 0;
    }
  }

  if (ply >= MAX_PLY) {
    return evaluateHybrid(board, info);
  }

  let depth = depthIn;
  let alpha = alphaIn;

  // Mate distance pruning
  if (ply > 0) {
    const mateAlpha = -MATE_SCORE + ply;
    const mateBeta = MATE_SCORE - ply - 1;
    if (alpha < mateAlpha) alpha = mateAlpha;
    if (beta > mateBeta && mateAlpha >= mateBeta) return mateAlpha;
  }

  // Transposition Table probe (skipped when searching with an excluded singular move)
  let ttMove = 0;
  let ttHit = false;
  let ttDepth = -1;
  let ttFlag = 0;
  let ttVal = 0;
  const ttIdx = keyLo & TT_MASK;
  if (excludedMove === 0 && TT_KEY_HI[ttIdx] === keyHi && TT_KEY_LO[ttIdx] === keyLo) {
    ttHit = true;
    ttMove = TT_MOVE[ttIdx];
    ttDepth = TT_DEPTH[ttIdx];
    ttFlag = TT_FLAG[ttIdx];
    ttVal = scoreFromTT(TT_SCORE[ttIdx], ply);
    if (!isPv && ttDepth >= depth) {
      if (ttFlag === TT_EXACT) return ttVal;
      if (ttFlag === TT_BETA && ttVal >= beta) return beta;
      if (ttFlag === TT_ALPHA && ttVal <= alpha) return alpha;
    }
  }

  const inCheck = board.inCheck(board.turnWhite);
  if (inCheck && ply < 56) {
    depth += 1;
  }

  if (depth <= 0) {
    return quiesce(board, alpha, beta, info, ply, 0);
  }

  // Internal Iterative Reduction (IIR) when no TT move exists at deep nodes
  if (!ttHit && excludedMove === 0 && depth >= 4 && !inCheck) {
    depth -= 1;
  }

  // Static evaluation + Pawn/Non-Pawn Correction History adjustment
  let rawStaticEval = -INF;
  let staticEval = -INF;
  if (!inCheck) {
    rawStaticEval = evaluateHybrid(board, info);
    staticEval = rawStaticEval + getCorrectionDelta(board);
    // Refine staticEval with TT score when consistent with its bound
    if (ttHit && Math.abs(ttVal) < MATE_BOUND) {
      if (
        ttFlag === TT_EXACT ||
        (ttFlag === TT_BETA && ttVal > staticEval) ||
        (ttFlag === TT_ALPHA && ttVal < staticEval)
      ) {
        staticEval = ttVal;
      }
    }
  }
  info.staticEvals[ply] = staticEval;
  const improving = !inCheck && ply >= 2 && staticEval > info.staticEvals[ply - 2];

  if (!isPv && !inCheck && excludedMove === 0) {
    // Reverse Futility Pruning (Static Null Move Pruning)
    if (doNull && depth <= 4 && Math.abs(beta) < MATE_BOUND) {
      const rfpMargin = (improving ? 80 : 110) * depth;
      if (staticEval - rfpMargin >= beta) {
        return staticEval - rfpMargin;
      }
    }

    // Razoring at shallow depths
    if (depth <= 2 && Math.abs(alpha) < MATE_BOUND) {
      const razorMargin = depth === 1 ? 250 : 460;
      if (staticEval + razorMargin <= alpha) {
        const qScore = quiesce(board, alpha, beta, info, ply, 0);
        if (qScore <= alpha) return qScore;
      }
    }

    // Adaptive Null-Move Pruning
    if (doNull && depth >= 3 && staticEval >= beta && hasNonPawnMaterial(board)) {
      const nullR = 2 + Math.floor(depth / 4) + (staticEval - beta > 200 ? 1 : 0);
      info.pieceStack[ply] = 0;
      info.toStack[ply] = 0;
      board.makeNullMove();
      const score = -alphaBeta(
        board,
        Math.max(0, depth - 1 - nullR),
        -beta,
        -beta + 1,
        info,
        ply + 1,
        false,
        0,
        !cutNode,
        0
      );
      board.unmakeNullMove();
      if (info.stopped) return 0;
      if (score >= beta) {
        return score > MATE_BOUND ? beta : score;
      }
    }

    // ProbCut: prune high-depth subtrees when a shallow capture search crushes beta + margin
    if (depth >= 5 && Math.abs(beta) < MATE_BOUND && (!ttHit || ttDepth < depth - 3 || ttVal >= beta + 185)) {
      const probBeta = beta + 185;
      const probDepth = depth - 4;
      const seeThreshold = Math.max(0, probBeta - staticEval);
      const pcMoves = PLY_PROBCUT_MOVES[ply];
      const pcScores = PLY_PROBCUT_SCORES[ply];
      const pcCount = pseudoLegalTacticalMovesInto(board, pcMoves, false);
      let candCount = 0;
      for (let i = 0; i < pcCount; i += 1) {
        const m = pcMoves[i];
        const s = seeScore(board, m);
        if (s >= seeThreshold) {
          pcMoves[candCount] = m;
          pcScores[candCount] = s;
          candCount += 1;
        }
      }
      for (let i = 0; i < candCount; i += 1) {
        pickNextMoveCount(pcMoves, pcScores, i, candCount);
        const m = pcMoves[i];
        const mp = board.squares[moveFrom(m)];
        if (info.nnue) info.nnue.pushMove(board, m);
        board.makeMove(m);
        if (board.inCheck(!board.turnWhite)) {
          board.unmakeMove(m);
          if (info.nnue) info.nnue.popMove();
          continue;
        }
        info.pieceStack[ply] = mp;
        info.toStack[ply] = moveTo(m);
        let pcScore = -quiesce(board, -probBeta, -probBeta + 1, info, ply + 1, 0);
        if (!info.stopped && pcScore >= probBeta) {
          pcScore = -alphaBeta(
            board,
            probDepth,
            -probBeta,
            -probBeta + 1,
            info,
            ply + 1,
            true,
            m,
            !cutNode,
            0
          );
        }
        board.unmakeMove(m);
        if (info.nnue) info.nnue.popMove();
        if (info.stopped) return 0;
        if (pcScore >= probBeta) {
          return pcScore;
        }
      }
    }
  }

  const slot = excludedMove !== 0 ? ply + BUF_STRIDE : ply;
  const moves = PLY_MOVE_BUFS[slot];
  const scores = PLY_SCORE_BUFS[slot];
  const moveCount = pseudoLegalMovesInto(board, moves);
  prepareScoresInto(board, moves, moveCount, scores, info, ply, ttMove, prevMove);

  const ttCapture = ttMove !== 0 && isCaptureBeforeMove(board, ttMove);

  let bestScore = -INF;
  let bestMove = 0;
  let bestMoveIsQuiet = false;
  const originalAlpha = alpha;
  let legalMovesSearched = 0;

  const futilityPrunable =
    !isPv &&
    !inCheck &&
    depth <= 3 &&
    alpha > -MATE_BOUND &&
    staticEval + (improving ? 120 : 90) * depth + 80 <= alpha;

  const lmpLimit = !isPv && !inCheck && depth <= 3 ? LMP_LIMITS[depth] + (improving ? 4 : 0) : 999;

  const quietMoves = PLY_QUIET_MOVES[slot];
  const quietPieces = PLY_QUIET_PIECES[slot];
  let quietCount = 0;

  const captMoves = PLY_CAPT_MOVES[slot];
  const captPieces = PLY_CAPT_PIECES[slot];
  const captVictims = PLY_CAPT_VICTIMS[slot];
  let captCount = 0;

  info.pushPath(keyHi, keyLo);

  for (let i = 0; i < moveCount; i += 1) {
    pickNextMoveCount(moves, scores, i, moveCount);
    const m = moves[i];
    if (m === excludedMove) continue;

    const fromSq = moveFrom(m);
    const toSq = moveTo(m);
    const movingPiece = board.squares[fromSq];
    const isCap = isCaptureBeforeMove(board, m);
    const victimType = isCap ? capturedPieceType(board, m) : 0;
    const promo = movePromo(m);
    const isQuiet = !isCap && promo === 0;

    // Shallow SEE pruning on bad captures (before makeMove)
    if (!isPv && !inCheck && legalMovesSearched > 0 && depth <= 3 && isCap && scores[i] < -50000) {
      if (seeScore(board, m) < -65 * depth) {
        continue;
      }
    }

    // Late Move Pruning (LMP) on quiet moves at low depth
    if (isQuiet && legalMovesSearched >= lmpLimit && scores[i] < 1000000) {
      continue;
    }

    // Singular Extensions (SE) + Multi-Cut on strong TT move
    let extension = 0;
    if (
      ply > 0 &&
      depth >= 7 &&
      m === ttMove &&
      excludedMove === 0 &&
      ttHit &&
      ttDepth >= depth - 3 &&
      ttFlag !== TT_ALPHA &&
      Math.abs(ttVal) < MATE_BOUND
    ) {
      const singularBeta = ttVal - 2 * depth;
      const singularDepth = (depth - 1) >> 1;
      info.popPath();
      const sScore = alphaBeta(
        board,
        singularDepth,
        singularBeta - 1,
        singularBeta,
        info,
        ply,
        false,
        prevMove,
        cutNode,
        m
      );
      info.pushPath(keyHi, keyLo);
      if (info.stopped) {
        info.popPath();
        return 0;
      }
      if (sScore < singularBeta) {
        extension = !isPv && sScore < singularBeta - 75 ? 2 : 1;
      } else if (singularBeta >= beta) {
        // Multi-Cut: another move already beats beta at reduced depth
        info.popPath();
        return singularBeta;
      }
    }

    if (info.nnue) info.nnue.pushMove(board, m);
    board.makeMove(m);
    if (board.inCheck(!board.turnWhite)) {
      board.unmakeMove(m);
      if (info.nnue) info.nnue.popMove();
      continue;
    }

    const givesCheck = board.inCheck(board.turnWhite);

    // Futility pruning on quiet non-checking moves
    if (futilityPrunable && legalMovesSearched > 0 && isQuiet && !givesCheck) {
      board.unmakeMove(m);
      if (info.nnue) info.nnue.popMove();
      continue;
    }

    // Passed-pawn push to 7th rank extension
    const toRank = toSq >> 3;
    const isSeventhPush =
      (movingPiece === WP && toRank === 6) || (movingPiece === BP && toRank === 1);
    if (extension === 0 && isSeventhPush && ply < 50) {
      extension = 1;
    }

    const nextDepth = depth - 1 + extension;
    info.pieceStack[ply] = movingPiece;
    info.toStack[ply] = toSq;

    let score;
    if (legalMovesSearched === 0) {
      score = -alphaBeta(
        board,
        nextDepth,
        -beta,
        -alpha,
        info,
        ply + 1,
        true,
        m,
        isPv ? false : !cutNode,
        0
      );
    } else {
      // TT Cutnode-Aware Logarithmic Late Move Reductions (LMR)
      let reduction = 0;
      if (
        depth >= 3 &&
        legalMovesSearched >= (isPv ? 4 : 2) &&
        isQuiet &&
        !inCheck &&
        !givesCheck &&
        !isSeventhPush
      ) {
        const dIdx = depth < 64 ? depth : 63;
        const mIdx = legalMovesSearched < 64 ? legalMovesSearched : 63;
        reduction = LMR_TABLE[dIdx][mIdx];
        if (isPv) reduction -= 1;
        if (!improving) reduction += 1;
        if (cutNode && !isPv) reduction += 1;
        if (ttCapture) reduction += 1;
        // Adjust by combined piece + continuation history
        const histVal =
          info.pieceHistory[(movingPiece << 6) | toSq] +
          getContinuationScore(info, ply, movingPiece, toSq);
        if (histVal > 6000) reduction -= 1;
        else if (histVal < -6000) reduction += 1;
        reduction = Math.max(0, Math.min(nextDepth - 1, reduction));
      }

      score = -alphaBeta(
        board,
        nextDepth - reduction,
        -alpha - 1,
        -alpha,
        info,
        ply + 1,
        true,
        m,
        true,
        0
      );
      if (reduction > 0 && score > alpha) {
        score = -alphaBeta(
          board,
          nextDepth,
          -alpha - 1,
          -alpha,
          info,
          ply + 1,
          true,
          m,
          !cutNode,
          0
        );
      }
      if (score > alpha && score < beta) {
        score = -alphaBeta(board, nextDepth, -beta, -alpha, info, ply + 1, true, m, false, 0);
      }
    }

    board.unmakeMove(m);
    if (info.nnue) info.nnue.popMove();

    if (info.stopped) {
      info.popPath();
      return 0;
    }

    legalMovesSearched += 1;

    if (score > bestScore) {
      bestScore = score;
      bestMove = m;
      bestMoveIsQuiet = isQuiet;
      if (score > alpha) {
        alpha = score;
      }
    }

    if (alpha >= beta) {
      const bonus = depth * depth * 12;
      if (isQuiet) {
        if (ply < MAX_PLY) {
          const base = ply * 2;
          if (info.killers[base] !== m) {
            info.killers[base + 1] = info.killers[base];
            info.killers[base] = m;
          }
        }
        if (prevMove !== 0) {
          const prevKey = (moveFrom(prevMove) << 6) | moveTo(prevMove);
          info.countermoves[prevKey] = m;
        }
        updateHistory(info.history, (fromSq << 6) | toSq, bonus);
        updateHistory(info.pieceHistory, (movingPiece << 6) | toSq, bonus);
        updateContinuationHistory(info, ply, movingPiece, toSq, bonus);

        for (let q = 0; q < quietCount; q += 1) {
          const qm = quietMoves[q];
          const qp = quietPieces[q];
          const qTo = moveTo(qm);
          updateHistory(info.history, (moveFrom(qm) << 6) | qTo, -bonus);
          updateHistory(info.pieceHistory, (qp << 6) | qTo, -bonus);
          updateContinuationHistory(info, ply, qp, qTo, -bonus);
        }
      } else if (isCap) {
        updateHistory(CAPT_HIST, captIdx(movingPiece, toSq, victimType), bonus);
      }
      // Penalize previously tried captures that didn't cause cutoff
      for (let c = 0; c < captCount; c += 1) {
        const cm = captMoves[c];
        updateHistory(CAPT_HIST, captIdx(captPieces[c], moveTo(cm), captVictims[c]), -Math.trunc(bonus / 2));
      }
      break;
    }

    if (isQuiet && quietCount < 256) {
      quietMoves[quietCount] = m;
      quietPieces[quietCount] = movingPiece;
      quietCount += 1;
    } else if (isCap && captCount < 64) {
      captMoves[captCount] = m;
      captPieces[captCount] = movingPiece;
      captVictims[captCount] = victimType;
      captCount += 1;
    }
  }

  info.popPath();

  if (legalMovesSearched === 0) {
    return excludedMove !== 0 ? alpha : inCheck ? -MATE_SCORE + ply : 0;
  }

  if (!info.stopped && excludedMove === 0) {
    const flag = bestScore <= originalAlpha ? TT_ALPHA : bestScore >= beta ? TT_BETA : TT_EXACT;
    const matchesExisting = TT_KEY_HI[ttIdx] === keyHi && TT_KEY_LO[ttIdx] === keyLo;
    const isStale = TT_AGE[ttIdx] !== ttGeneration;
    if (!matchesExisting || isStale || depth >= TT_DEPTH[ttIdx] - 1) {
      TT_KEY_HI[ttIdx] = keyHi;
      TT_KEY_LO[ttIdx] = keyLo;
      TT_DEPTH[ttIdx] = depth;
      TT_SCORE[ttIdx] = scoreToTT(bestScore, ply);
      TT_FLAG[ttIdx] = flag;
      TT_AGE[ttIdx] = ttGeneration;
      TT_MOVE[ttIdx] = bestMove;
    }

    // Update Pawn & Non-Pawn Correction History on quiet/non-tactical conclusions
    if (
      !inCheck &&
      Math.abs(bestScore) < MATE_BOUND &&
      (bestMove === 0 || bestMoveIsQuiet) &&
      !(flag === TT_BETA && bestScore <= rawStaticEval) &&
      !(flag === TT_ALPHA && bestScore >= rawStaticEval)
    ) {
      updateCorrectionHistory(board, depth, bestScore - rawStaticEval);
    }
  }

  return bestScore;
}

// ---- Principal Variation Extraction from TT ----

function extractPv(board, firstMove, maxLen = 10) {
  const pv = [];
  if (!firstMove) return pv;
  const copy = board.copy();
  const seen = new Set();
  let curMove = firstMove;

  for (let i = 0; i < maxLen && curMove !== 0; i += 1) {
    const legal = legalMoves(copy);
    if (!legal.includes(curMove)) break;
    pv.push(moveToUci(curMove));
    copy.makeMove(curMove);
    const key = `${copy.zobristHi}:${copy.zobristLo}`;
    if (seen.has(key)) break;
    seen.add(key);

    const ttIdx = copy.zobristLo & TT_MASK;
    if (TT_KEY_HI[ttIdx] === copy.zobristHi && TT_KEY_LO[ttIdx] === copy.zobristLo) {
      curMove = TT_MOVE[ttIdx];
    } else {
      break;
    }
  }
  return pv;
}

// ---- Root Iterative Deepening with Aspiration Windows, Smart Time Management & Multi-PV ----

export function search(board, depth = 10, timeLimitSeconds = null, gamePositions = null, options = {}) {
  const moves = legalMoves(board);
  if (moves.length === 0) {
    if (board.inCheck(board.turnWhite)) {
      const mateEval = board.turnWhite ? -MATE_SCORE : MATE_SCORE;
      return {
        bestMoveUci: null,
        score: mateEval,
        winProb: evalToWinProb(mateEval),
        depth: 0,
        nodes: 0,
        fromBook: false,
        pv: [],
        lines: [],
      };
    }
    return {
      bestMoveUci: null,
      score: 0,
      winProb: 0,
      depth: 0,
      nodes: 0,
      fromBook: false,
      pv: [],
      lines: [],
    };
  }

  // Only one legal move — play immediately (unless pondering)
  if (moves.length === 1 && !options.isPonder) {
    const score = evaluate(board);
    const uci = moveToUci(moves[0]);
    return {
      bestMoveUci: uci,
      score,
      winProb: evalToWinProb(score),
      depth: 1,
      nodes: 1,
      fromBook: false,
      pv: [uci],
      lines: [{ move: uci, score, pv: [uci] }],
    };
  }

  if (!options.bypassBook && !options.isPonder) {
    const bookMove = probeOpeningBook(board, moves);
    if (bookMove !== 0) {
      const score = evaluate(board);
      const uci = moveToUci(bookMove);
      return {
        bestMoveUci: uci,
        score,
        winProb: evalToWinProb(score),
        depth: 0,
        nodes: 1,
        fromBook: true,
        pv: [uci],
        lines: [{ move: uci, score, pv: [uci] }],
      };
    }
  }

  ttGeneration = (ttGeneration + 1) & 255;
  const info = new SearchInfo(board, timeLimitSeconds, gamePositions, options);
  const requestedMultiPv = Math.max(1, Math.min(options.multiPv || 1, moves.length));
  const onInfo = typeof options.onInfo === "function" ? options.onInfo : null;

  let bestMove = moves[0];
  let bestScore = 0;
  let completedDepth = 0;
  let prevBestMove = 0;
  let prevBestScore = 0;
  let stabilityCount = 0;
  let topLines = [];

  const rootKeyHi = board.zobristHi;
  const rootKeyLo = board.zobristLo;
  const rootTtIdx = rootKeyLo & TT_MASK;

  if (
    TT_KEY_HI[rootTtIdx] === rootKeyHi &&
    TT_KEY_LO[rootTtIdx] === rootKeyLo &&
    moves.includes(TT_MOVE[rootTtIdx])
  ) {
    bestMove = TT_MOVE[rootTtIdx];
  }

  const rootMoveBuf = new Int32Array(moves.length);
  const rootScoreBuf = new Int32Array(moves.length);
  const rootNodeShare = new Map();

  for (let d = 1; d <= depth; d += 1) {
    if (info.checkTime()) break;

    // Multi-PV on depths 1..6 (fast, populates top 2-3 arrows accurately);
    // full-strength single-PV on depth 7+ to keep maximum tactical depth.
    const activeMultiPv = d <= 6 ? requestedMultiPv : 1;

    if (activeMultiPv > 1) {
      const excluded = new Set();
      const iterLines = [];

      for (let pvIdx = 0; pvIdx < activeMultiPv; pvIdx += 1) {
        let count = 0;
        for (let i = 0; i < moves.length; i += 1) {
          if (!excluded.has(moves[i])) {
            rootMoveBuf[count++] = moves[i];
          }
        }
        if (count === 0) break;

        const hintMove = pvIdx === 0 ? bestMove : (topLines[pvIdx]?.rawMove || 0);
        prepareScoresInto(board, rootMoveBuf, count, rootScoreBuf, info, 0, hintMove, 0);
        for (let i = 0; i < count; i += 1) {
          pickNextMoveCount(rootMoveBuf, rootScoreBuf, i, count);
        }

        let curAlpha = -INF;
        let currentBest = 0;
        let currentScore = -INF;

        info.pushPath(rootKeyHi, rootKeyLo);
        for (let i = 0; i < count; i += 1) {
          const m = rootMoveBuf[i];
          const mp = board.squares[moveFrom(m)];
          if (info.nnue) info.nnue.pushMove(board, m);
          board.makeMove(m);
          info.pieceStack[0] = mp;
          info.toStack[0] = moveTo(m);
          let score;
          if (i === 0) {
            score = -alphaBeta(board, d - 1, -INF, -curAlpha, info, 1, true, m, false, 0);
          } else {
            score = -alphaBeta(board, d - 1, -curAlpha - 1, -curAlpha, info, 1, true, m, true, 0);
            if (!info.stopped && score > curAlpha) {
              score = -alphaBeta(board, d - 1, -INF, -curAlpha, info, 1, true, m, false, 0);
            }
          }
          board.unmakeMove(m);
          if (info.nnue) info.nnue.popMove();
          if (info.stopped) break;

          if (score > currentScore) {
            currentScore = score;
            currentBest = m;
          }
          if (currentScore > curAlpha) {
            curAlpha = currentScore;
          }
        }
        info.popPath();

        if (info.stopped) break;
        if (currentBest !== 0) {
          excluded.add(currentBest);
          const uci = moveToUci(currentBest);
          const whiteCp = board.turnWhite ? currentScore : -currentScore;
          iterLines.push({
            rawMove: currentBest,
            move: uci,
            score: whiteCp,
            pv: extractPv(board, currentBest, 6),
          });
        }
      }

      if (info.stopped) break;
      if (iterLines.length > 0) {
        topLines = iterLines;
        bestMove = iterLines[0].rawMove;
        bestScore = board.turnWhite ? iterLines[0].score : -iterLines[0].score;
        completedDepth = d;
        TT_KEY_HI[rootTtIdx] = rootKeyHi;
        TT_KEY_LO[rootTtIdx] = rootKeyLo;
        TT_DEPTH[rootTtIdx] = d;
        TT_SCORE[rootTtIdx] = scoreToTT(bestScore, 0);
        TT_FLAG[rootTtIdx] = TT_EXACT;
        TT_AGE[rootTtIdx] = ttGeneration;
        TT_MOVE[rootTtIdx] = bestMove;

        if (onInfo && d >= 2) {
          onInfo({
            depth: d,
            nodes: info.nodes,
            lines: topLines.map(({ move, score, pv }) => ({ move, score, pv })),
          });
        }
      }
    } else {
      // Full-strength Single-PV with Aspiration Windows & Smart Time Management
      let delta = 28;
      let alpha = d >= 4 && Math.abs(bestScore) < MATE_BOUND ? bestScore - delta : -INF;
      let beta = d >= 4 && Math.abs(bestScore) < MATE_BOUND ? bestScore + delta : INF;

      for (let i = 0; i < moves.length; i += 1) {
        rootMoveBuf[i] = moves[i];
      }
      prepareScoresInto(board, rootMoveBuf, moves.length, rootScoreBuf, info, 0, bestMove, 0);
      for (let i = 0; i < moves.length; i += 1) {
        pickNextMoveCount(rootMoveBuf, rootScoreBuf, i, moves.length);
      }

      rootNodeShare.clear();
      const iterStartNodes = info.nodes;

      while (true) {
        let currentBest = 0;
        let currentScore = -INF;
        let curAlpha = alpha;

        info.pushPath(rootKeyHi, rootKeyLo);
        for (let i = 0; i < moves.length; i += 1) {
          const m = rootMoveBuf[i];
          const mp = board.squares[moveFrom(m)];
          const beforeNodes = info.nodes;

          if (info.nnue) info.nnue.pushMove(board, m);
          board.makeMove(m);
          info.pieceStack[0] = mp;
          info.toStack[0] = moveTo(m);

          let score;
          if (i === 0) {
            score = -alphaBeta(board, d - 1, -beta, -curAlpha, info, 1, true, m, false, 0);
          } else {
            score = -alphaBeta(board, d - 1, -curAlpha - 1, -curAlpha, info, 1, true, m, true, 0);
            if (!info.stopped && score > curAlpha && score < beta) {
              score = -alphaBeta(board, d - 1, -beta, -curAlpha, info, 1, true, m, false, 0);
            }
          }

          board.unmakeMove(m);
          if (info.nnue) info.nnue.popMove();

          rootNodeShare.set(m, (rootNodeShare.get(m) || 0) + (info.nodes - beforeNodes));

          if (info.stopped) break;

          if (score > currentScore) {
            currentScore = score;
            currentBest = m;
          }
          if (currentScore > curAlpha) {
            curAlpha = currentScore;
          }
          if (curAlpha >= beta) {
            break;
          }
        }
        info.popPath();

        if (info.stopped) break;

        if (currentScore <= alpha && alpha > -INF) {
          alpha = delta > 600 ? -INF : Math.max(-INF, alpha - delta);
          delta *= 2;
          continue;
        }
        if (currentScore >= beta && beta < INF) {
          beta = delta > 600 ? INF : Math.min(INF, beta + delta);
          delta *= 2;
          continue;
        }

        if (currentBest !== 0) {
          bestMove = currentBest;
          bestScore = currentScore;
          completedDepth = d;
          TT_KEY_HI[rootTtIdx] = rootKeyHi;
          TT_KEY_LO[rootTtIdx] = rootKeyLo;
          TT_DEPTH[rootTtIdx] = d;
          TT_SCORE[rootTtIdx] = scoreToTT(bestScore, 0);
          TT_FLAG[rootTtIdx] = TT_EXACT;
          TT_AGE[rootTtIdx] = ttGeneration;
          TT_MOVE[rootTtIdx] = bestMove;

          // Keep Multi-PV lines updated for live arrows without paying deep Multi-PV cost
          const bestUci = moveToUci(bestMove);
          const bestWhiteCp = board.turnWhite ? bestScore : -bestScore;
          const bestPv = extractPv(board, bestMove, 8);
          const others = topLines.filter((l) => l.move !== bestUci).slice(0, Math.max(0, requestedMultiPv - 1));
          topLines = [{ rawMove: bestMove, move: bestUci, score: bestWhiteCp, pv: bestPv }, ...others];

          if (onInfo) {
            onInfo({
              depth: d,
              nodes: info.nodes,
              lines: topLines.map(({ move, score, pv }) => ({ move, score, pv })),
            });
          }
        }
        break;
      }

      if (info.stopped) break;

      // Smart Time Management (Soft + Dynamic Hard Deadlines)
      if (!options.isPonder && Number.isFinite(info.softDeadline) && d >= 5) {
        const now = performance.now();
        const moveChanged = prevBestMove !== 0 && bestMove !== prevBestMove;
        const scoreDrop = d >= 6 ? prevBestScore - bestScore : 0;

        if (moveChanged) {
          stabilityCount = 0;
          // Extend budget slightly when best move shifts late
          info.softDeadline = Math.min(
            info.startTime + info.baseLimitMs * 1.25,
            info.softDeadline + info.baseLimitMs * 0.25
          );
          info.hardDeadline = Math.min(info.maxHardDeadline, info.hardDeadline + info.baseLimitMs * 0.2);
        } else {
          stabilityCount += 1;
        }

        if (scoreDrop > 35) {
          // Score dropped: think longer to resolve tactical danger
          info.softDeadline = Math.min(
            info.startTime + info.baseLimitMs * 1.3,
            info.softDeadline + info.baseLimitMs * 0.28
          );
          info.hardDeadline = Math.min(info.maxHardDeadline, info.hardDeadline + info.baseLimitMs * 0.25);
        }

        const iterNodes = Math.max(1, info.nodes - iterStartNodes);
        const bestShare = (rootNodeShare.get(bestMove) || 0) / iterNodes;
        const earlySoft =
          stabilityCount >= 4 && bestShare > 0.78 && scoreDrop <= 10
            ? info.startTime + info.baseLimitMs * 0.62
            : info.softDeadline;

        if (now >= earlySoft) {
          break;
        }
      }

      prevBestMove = bestMove;
      prevBestScore = bestScore;
    }

    if (info.stopped) break;
    if (Math.abs(bestScore) > MATE_BOUND && d >= 4) break;
  }

  const scoreForWhite = board.turnWhite ? bestScore : -bestScore;
  const pv = extractPv(board, bestMove, 8);
  const finalLines =
    topLines.length > 0
      ? topLines.map(({ move, score, pv: linePv }) => ({ move, score, pv: linePv }))
      : bestMove !== 0
        ? [{ move: moveToUci(bestMove), score: scoreForWhite, pv }]
        : [];

  return {
    bestMoveUci: bestMove !== 0 ? moveToUci(bestMove) : null,
    score: scoreForWhite,
    winProb: evalToWinProb(scoreForWhite),
    depth: completedDepth,
    nodes: info.nodes,
    fromBook: false,
    pv,
    lines: finalLines,
  };
}
