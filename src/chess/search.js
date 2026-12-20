/**
 * High-strength PVS alpha-beta chess search with:
 * - Incremental 64-bit Zobrist hashing & 1M-entry ply-normalized Transposition Table
 * - Fast capture-only quiescence with in-check evasions, delta pruning & SEE filtering
 * - Lazy legality validation (skip full move validation on early beta cutoffs)
 * - Root PVS + Aspiration Windows + Principal Variation (PV) extraction
 * - Logarithmic LMR, Adaptive Null-Move Pruning, IIR, Razoring, RFP, Futility, LMP, SEE pruning
 * - Check & 7th-rank passed-pawn extensions
 * - AlphaZero-inspired Policy-Prior move ordering (TT, SEE, killers, countermove, piece-to history gravity)
 * - Zobrist-indexed Master Opening Book & WDL win-probability value scaling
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
  pseudoLegalMoves,
  pseudoLegalTacticalMoves,
} from "./moves.js";
import { probeOpeningBook } from "./openingBook.js";

export const MATE_SCORE = 100000;
export const MATE_BOUND = MATE_SCORE - 1000;
export const INF = 1000000;

const MAX_PLY = 64;
const TT_EXACT = 0;
const TT_ALPHA = 1;
const TT_BETA = 2;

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

export function clearTranspositionTable() {
  TT_KEY_HI.fill(0);
  TT_KEY_LO.fill(0);
  TT_SCORE.fill(0);
  TT_DEPTH.fill(-1);
  TT_FLAG.fill(0);
  TT_AGE.fill(0);
  TT_MOVE.fill(0);
  ttGeneration = 0;
}

// Precomputed logarithmic Late Move Reduction table: LMR_TABLE[depth][moveCount]
const LMR_TABLE = Array.from({ length: 64 }, () => new Int8Array(64));
(() => {
  for (let d = 1; d < 64; d += 1) {
    for (let m = 1; m < 64; m += 1) {
      LMR_TABLE[d][m] = Math.max(0, Math.floor(0.7 + (Math.log(d) * Math.log(m)) / 2.25));
    }
  }
})();

// Late Move Pruning move-count thresholds by depth (depth 1..3)
const LMP_LIMITS = new Int8Array([0, 7, 13, 21]);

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
  for (let i = 0; i < KNIGHT_DELTAS.length; i += 1) {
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
  for (let i = 0; i < BISHOP_DELTAS.length; i += 1) {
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
  for (let i = 0; i < ROOK_DELTAS.length; i += 1) {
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
  for (let i = 0; i < QUEEN_DELTAS.length; i += 1) {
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
  for (let i = 0; i < KING_DELTAS.length; i += 1) {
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

// ---- Policy-Prior Move Ordering & History Gravity ----

const MVV_LVA_TYPE = new Int8Array([0, 1, 3, 3, 5, 9, 99]);
const MAX_HISTORY = 16384;

function updateHistory(table, idx, bonus) {
  const clamped = Math.max(-MAX_HISTORY, Math.min(MAX_HISTORY, bonus));
  const cur = table[idx];
  table[idx] = cur + clamped - Math.trunc((cur * Math.abs(clamped)) / MAX_HISTORY);
}

function isCaptureBeforeMove(board, move) {
  const toSq = moveTo(move);
  if (board.squares[toSq] !== EMPTY) return true;
  if (board.epSquare >= 0 && toSq === board.epSquare) {
    const pt = pieceType(board.squares[moveFrom(move)]);
    if (pt === WP) return true;
  }
  return false;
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
    const victimVal = isEp ? 1 : MVV_LVA_TYPE[pieceType(captured)];
    const attackerVal = MVV_LVA_TYPE[ptAttacker];
    if (s >= 0) {
      return 2000000 + s * 4 + victimVal * 16 - attackerVal;
    }
    return -100000 + s;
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
  return info.pieceHistory[pieceTo] + info.history[fromTo];
}

// Per-ply preallocated score buffers so ordering causes zero allocations.
const PLY_SCORE_BUFS = Array.from({ length: MAX_PLY + 8 }, () => new Int32Array(256));

function prepareScores(board, moves, info, ply, ttMove, prevMove) {
  const buf = PLY_SCORE_BUFS[ply < PLY_SCORE_BUFS.length ? ply : PLY_SCORE_BUFS.length - 1];
  for (let i = 0; i < moves.length; i += 1) {
    buf[i] = scoreMove(board, moves[i], info, ply, ttMove, prevMove);
  }
  return buf;
}

function pickNextMove(moves, scores, startIdx) {
  let bestIdx = startIdx;
  let bestScore = scores[startIdx];
  for (let j = startIdx + 1; j < moves.length; j += 1) {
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
  constructor(timeLimitSeconds, gamePositions) {
    this.startTime = performance.now();
    this.deadline =
      timeLimitSeconds != null ? this.startTime + timeLimitSeconds * 1000 : Number.POSITIVE_INFINITY;
    this.nodes = 0;
    this.stopped = false;
    this.killers = new Int32Array(MAX_PLY * 2);
    this.history = new Int32Array(64 * 64);
    this.pieceHistory = new Int32Array(13 * 64);
    this.countermoves = new Int32Array(64 * 64);
    this.staticEvals = new Int32Array(MAX_PLY + 4);

    // Search path stack for fast O(ply) repetition check
    this.pathHi = new Uint32Array(MAX_PLY + 8);
    this.pathLo = new Uint32Array(MAX_PLY + 8);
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
    if (!this.stopped && performance.now() >= this.deadline) {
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

// ---- Quiescence Search (Capture-Only + In-Check Evasions) ----

function quiesce(board, alphaIn, beta, info, ply) {
  info.nodes += 1;
  if ((info.nodes & 2047) === 0 && info.checkTime()) return 0;

  if (ply >= MAX_PLY) {
    return (board.turnWhite ? 1 : -1) * evaluate(board);
  }

  const inCheck = board.inCheck(board.turnWhite);
  let alpha = alphaIn;
  let standPat = -INF;

  if (!inCheck) {
    standPat = (board.turnWhite ? 1 : -1) * evaluate(board);
    if (standPat >= beta) return beta;
    if (standPat > alpha) alpha = standPat;
  }

  const moves = inCheck ? pseudoLegalMoves(board) : pseudoLegalTacticalMoves(board);
  const scoredMoves = [];
  const moveScores = [];

  for (let i = 0; i < moves.length; i += 1) {
    const m = moves[i];
    if (!inCheck) {
      const isQueenPromo = movePromo(m) === 5;
      if (!isQueenPromo) {
        const cap = board.squares[moveTo(m)];
        const capVal = cap !== EMPTY ? SEE_PIECE_VAL[cap] : 100;
        // Delta pruning
        if (standPat + capVal + 180 < alpha) continue;
      }
      const see = seeScore(board, m);
      if (see < 0) continue;
      scoredMoves.push(m);
      moveScores.push(see + (isQueenPromo ? 900 : 0));
    } else {
      const cap = board.squares[moveTo(m)];
      const sc = cap !== EMPTY ? 10000 + SEE_PIECE_VAL[cap] : info.history[(moveFrom(m) << 6) | moveTo(m)];
      scoredMoves.push(m);
      moveScores.push(sc);
    }
  }

  let legalSearched = 0;
  for (let i = 0; i < scoredMoves.length; i += 1) {
    pickNextMove(scoredMoves, moveScores, i);
    const m = scoredMoves[i];
    board.makeMove(m);
    if (board.inCheck(!board.turnWhite)) {
      board.unmakeMove(m);
      continue;
    }
    legalSearched += 1;
    const score = -quiesce(board, -beta, -alpha, info, ply + 1);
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

// ---- PVS Alpha-Beta ----

function alphaBeta(board, depthIn, alphaIn, beta, info, ply, doNull, prevMove) {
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
    return (board.turnWhite ? 1 : -1) * evaluate(board);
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

  // Transposition Table probe
  let ttMove = 0;
  let ttHit = false;
  const ttIdx = keyLo & TT_MASK;
  if (TT_KEY_HI[ttIdx] === keyHi && TT_KEY_LO[ttIdx] === keyLo) {
    ttHit = true;
    ttMove = TT_MOVE[ttIdx];
    if (!isPv && TT_DEPTH[ttIdx] >= depth) {
      const flag = TT_FLAG[ttIdx];
      const ttVal = scoreFromTT(TT_SCORE[ttIdx], ply);
      if (flag === TT_EXACT) return ttVal;
      if (flag === TT_BETA && ttVal >= beta) return beta;
      if (flag === TT_ALPHA && ttVal <= alpha) return alpha;
    }
  }

  const inCheck = board.inCheck(board.turnWhite);
  if (inCheck && ply < 56) {
    depth += 1;
  }

  if (depth <= 0) {
    return quiesce(board, alpha, beta, info, ply);
  }

  // Internal Iterative Reduction (IIR) when no TT move exists at deep nodes
  if (!ttHit && depth >= 4 && !inCheck) {
    depth -= 1;
  }

  const staticEval = inCheck ? -INF : (board.turnWhite ? 1 : -1) * evaluate(board);
  info.staticEvals[ply] = staticEval;
  const improving = !inCheck && ply >= 2 && staticEval > info.staticEvals[ply - 2];

  if (!isPv && !inCheck) {
    // Reverse Futility Pruning (Static Null Move Pruning)
    if (doNull && depth <= 4 && Math.abs(beta) < MATE_BOUND) {
      const rfpMargin = (improving ? 85 : 115) * depth;
      if (staticEval - rfpMargin >= beta) {
        return staticEval - rfpMargin;
      }
    }

    // Razoring at shallow depths
    if (depth <= 2 && Math.abs(alpha) < MATE_BOUND) {
      const razorMargin = depth === 1 ? 260 : 480;
      if (staticEval + razorMargin <= alpha) {
        const qScore = quiesce(board, alpha, beta, info, ply);
        if (qScore <= alpha) return qScore;
      }
    }

    // Adaptive Null-Move Pruning
    if (doNull && depth >= 3 && staticEval >= beta && hasNonPawnMaterial(board)) {
      const nullR = 2 + Math.floor(depth / 4) + (staticEval - beta > 200 ? 1 : 0);
      board.makeNullMove();
      const score = -alphaBeta(
        board,
        Math.max(0, depth - 1 - nullR),
        -beta,
        -beta + 1,
        info,
        ply + 1,
        false,
        0
      );
      board.unmakeNullMove();
      if (info.stopped) return 0;
      if (score >= beta) {
        return score > MATE_BOUND ? beta : score;
      }
    }
  }

  const moves = pseudoLegalMoves(board);
  const scores = prepareScores(board, moves, info, ply, ttMove, prevMove);

  let bestScore = -INF;
  let bestMove = 0;
  const originalAlpha = alpha;
  let legalMovesSearched = 0;

  const futilityPrunable =
    !isPv &&
    !inCheck &&
    depth <= 3 &&
    alpha > -MATE_BOUND &&
    staticEval + (improving ? 120 : 90) * depth + 80 <= alpha;

  const lmpLimit = !isPv && !inCheck && depth <= 3 ? LMP_LIMITS[depth] + (improving ? 4 : 0) : 999;

  const quietTried = [];
  const quietPieces = [];
  info.pushPath(keyHi, keyLo);

  for (let i = 0; i < moves.length; i += 1) {
    pickNextMove(moves, scores, i);
    const m = moves[i];
    const fromSq = moveFrom(m);
    const toSq = moveTo(m);
    const movingPiece = board.squares[fromSq];
    const isCap = isCaptureBeforeMove(board, m);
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

    board.makeMove(m);
    if (board.inCheck(!board.turnWhite)) {
      board.unmakeMove(m);
      continue;
    }

    const givesCheck = board.inCheck(board.turnWhite);

    // Futility pruning on quiet non-checking moves
    if (futilityPrunable && legalMovesSearched > 0 && isQuiet && !givesCheck) {
      board.unmakeMove(m);
      continue;
    }

    // Passed-pawn push to 7th rank extension
    const toRank = toSq >> 3;
    const isSeventhPush =
      (movingPiece === WP && toRank === 6) || (movingPiece === BP && toRank === 1);
    const extension = isSeventhPush && ply < 50 ? 1 : 0;
    const nextDepth = depth - 1 + extension;

    let score;
    if (legalMovesSearched === 0) {
      score = -alphaBeta(board, nextDepth, -beta, -alpha, info, ply + 1, true, m);
    } else {
      // Logarithmic Late Move Reductions (LMR)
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
        // Reduce less for high-history moves, more for bad-history moves
        const histVal = info.pieceHistory[(movingPiece << 6) | toSq];
        if (histVal > 4000) reduction -= 1;
        else if (histVal < -4000) reduction += 1;
        reduction = Math.max(0, Math.min(nextDepth - 1, reduction));
      }

      score = -alphaBeta(board, nextDepth - reduction, -alpha - 1, -alpha, info, ply + 1, true, m);
      if (reduction > 0 && score > alpha) {
        score = -alphaBeta(board, nextDepth, -alpha - 1, -alpha, info, ply + 1, true, m);
      }
      if (score > alpha && score < beta) {
        score = -alphaBeta(board, nextDepth, -beta, -alpha, info, ply + 1, true, m);
      }
    }

    board.unmakeMove(m);

    if (info.stopped) {
      info.popPath();
      return 0;
    }

    legalMovesSearched += 1;

    if (score > bestScore) {
      bestScore = score;
      bestMove = m;
      if (score > alpha) {
        alpha = score;
      }
    }

    if (alpha >= beta) {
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
        const bonus = depth * depth * 12;
        updateHistory(info.history, (fromSq << 6) | toSq, bonus);
        updateHistory(info.pieceHistory, (movingPiece << 6) | toSq, bonus);
        for (let q = 0; q < quietTried.length; q += 1) {
          const qm = quietTried[q];
          const qp = quietPieces[q];
          updateHistory(info.history, (moveFrom(qm) << 6) | moveTo(qm), -bonus);
          updateHistory(info.pieceHistory, (qp << 6) | moveTo(qm), -bonus);
        }
      }
      break;
    }

    if (isQuiet) {
      quietTried.push(m);
      quietPieces.push(movingPiece);
    }
  }

  info.popPath();

  if (legalMovesSearched === 0) {
    return inCheck ? -MATE_SCORE + ply : 0;
  }

  if (!info.stopped) {
    const matchesExisting = TT_KEY_HI[ttIdx] === keyHi && TT_KEY_LO[ttIdx] === keyLo;
    const isStale = TT_AGE[ttIdx] !== ttGeneration;
    if (!matchesExisting || isStale || depth >= TT_DEPTH[ttIdx] - 1) {
      TT_KEY_HI[ttIdx] = keyHi;
      TT_KEY_LO[ttIdx] = keyLo;
      TT_DEPTH[ttIdx] = depth;
      TT_SCORE[ttIdx] = scoreToTT(bestScore, ply);
      TT_FLAG[ttIdx] =
        bestScore <= originalAlpha ? TT_ALPHA : bestScore >= beta ? TT_BETA : TT_EXACT;
      TT_AGE[ttIdx] = ttGeneration;
      TT_MOVE[ttIdx] = bestMove;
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

// ---- Root Iterative Deepening with Aspiration Windows & Root PVS ----

export function search(board, depth = 10, timeLimitSeconds = null, gamePositions = null) {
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
    };
  }

  // Only one legal move — play instantly after quick eval
  if (moves.length === 1) {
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
    };
  }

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
    };
  }

  ttGeneration = (ttGeneration + 1) & 255;
  const info = new SearchInfo(timeLimitSeconds, gamePositions);

  let bestMove = moves[0];
  let bestScore = 0;
  let completedDepth = 0;
  const rootKeyHi = board.zobristHi;
  const rootKeyLo = board.zobristLo;

  // Check TT for an initial best-move hint from previous search
  const rootTtIdx = rootKeyLo & TT_MASK;
  if (
    TT_KEY_HI[rootTtIdx] === rootKeyHi &&
    TT_KEY_LO[rootTtIdx] === rootKeyLo &&
    moves.includes(TT_MOVE[rootTtIdx])
  ) {
    bestMove = TT_MOVE[rootTtIdx];
  }

  for (let d = 1; d <= depth; d += 1) {
    if (info.checkTime()) break;

    let delta = 28;
    let alpha = d >= 4 && Math.abs(bestScore) < MATE_BOUND ? bestScore - delta : -INF;
    let beta = d >= 4 && Math.abs(bestScore) < MATE_BOUND ? bestScore + delta : INF;

    // Order root moves with current PV bestMove first, followed by policy-prior scores
    const rootScores = prepareScores(board, moves, info, 0, bestMove, 0);
    const rootMoves = moves.slice();
    for (let i = 0; i < rootMoves.length; i += 1) {
      pickNextMove(rootMoves, rootScores, i);
    }

    while (true) {
      let currentBest = 0;
      let currentScore = -INF;
      let curAlpha = alpha;

      info.pushPath(rootKeyHi, rootKeyLo);
      for (let i = 0; i < rootMoves.length; i += 1) {
        const m = rootMoves[i];
        board.makeMove(m);
        let score;
        if (i === 0) {
          score = -alphaBeta(board, d - 1, -beta, -curAlpha, info, 1, true, m);
        } else {
          // Root PVS: zero-window scout search, full re-search only on fail-high
          score = -alphaBeta(board, d - 1, -curAlpha - 1, -curAlpha, info, 1, true, m);
          if (!info.stopped && score > curAlpha && score < beta) {
            score = -alphaBeta(board, d - 1, -beta, -curAlpha, info, 1, true, m);
          }
        }
        board.unmakeMove(m);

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
        // Store root result in TT so PV extraction and next turn reuse it
        TT_KEY_HI[rootTtIdx] = rootKeyHi;
        TT_KEY_LO[rootTtIdx] = rootKeyLo;
        TT_DEPTH[rootTtIdx] = d;
        TT_SCORE[rootTtIdx] = scoreToTT(bestScore, 0);
        TT_FLAG[rootTtIdx] = TT_EXACT;
        TT_AGE[rootTtIdx] = ttGeneration;
        TT_MOVE[rootTtIdx] = bestMove;
      }
      break;
    }

    if (info.stopped) break;
    // Stop early if forced mate is already found
    if (Math.abs(bestScore) > MATE_BOUND && d >= 4) break;
  }

  const scoreForWhite = board.turnWhite ? bestScore : -bestScore;
  const pv = extractPv(board, bestMove, 8);
  return {
    bestMoveUci: bestMove !== 0 ? moveToUci(bestMove) : null,
    score: scoreForWhite,
    winProb: evalToWinProb(scoreForWhite),
    depth: completedDepth,
    nodes: info.nodes,
    fromBook: false,
    pv,
  };
}
