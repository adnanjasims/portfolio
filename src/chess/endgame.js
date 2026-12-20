/**
 * Specialized endgame knowledge & tablebase-style exact recognizers.
 * Evaluates elementary mates (KBNvK, KQvK, KRvK, KBBvK), KP vs K
 * (rule of the square, opposition, wrong rook-pawn draw), drawish fortress
 * scaling (opposite-colored bishops, KRvKB, KRvKN), and 50-move rule decay.
 */
import { BB, BK, BN, BP, BQ, BR, EMPTY, WB, WK, WN, WP, WQ, WR } from "./board.js";

// Center-to-corner distance table (Manhattan from center) for driving losing king to the edge
const CENTER_MANHATTAN = new Int8Array([
  6, 5, 4, 3, 3, 4, 5, 6,
  5, 4, 3, 2, 2, 3, 4, 5,
  4, 3, 2, 1, 1, 2, 3, 4,
  3, 2, 1, 0, 0, 1, 2, 3,
  3, 2, 1, 0, 0, 1, 2, 3,
  4, 3, 2, 1, 1, 2, 3, 4,
  5, 4, 3, 2, 2, 3, 4, 5,
  6, 5, 4, 3, 3, 4, 5, 6,
]);

// Distance to closest dark corner (a1=0, h8=63) or light corner (h1=7, a8=56) for KBN vs K.
// Square (f, r) is light when ((f + r) & 1) === 1 (e.g., h1: 7+0=7 odd, a8: 0+7=7 odd).
function cornerDistForBishop(sq, bishopIsLight) {
  const f = sq & 7;
  const r = sq >> 3;
  if (bishopIsLight) {
    // Light corners: h1 (7, 0) and a8 (0, 7)
    const d1 = Math.max(7 - f, r);
    const d2 = Math.max(f, 7 - r);
    return Math.min(d1, d2);
  }
  // Dark corners: a1 (0, 0) and h8 (7, 7)
  const d1 = Math.max(f, r);
  const d2 = Math.max(7 - f, 7 - r);
  return Math.min(d1, d2);
}

function kingDistance(sqA, sqB) {
  return Math.abs((sqA & 7) - (sqB & 7)) + Math.abs((sqA >> 3) - (sqB >> 3));
}

function kingChebyshev(sqA, sqB) {
  return Math.max(Math.abs((sqA & 7) - (sqB & 7)), Math.abs((sqA >> 3) - (sqB >> 3)));
}

/**
 * Exact KP vs K recognizer.
 * Returns score from White's perspective, or null if unclear (fallback to tapered eval).
 */
function evaluateKPK(board, wkSq, bkSq, pawnSq, whiteHasPawn) {
  const pf = pawnSq & 7;
  const pr = pawnSq >> 3;
  const winKingSq = whiteHasPawn ? wkSq : bkSq;
  const defKingSq = whiteHasPawn ? bkSq : wkSq;
  const wkf = winKingSq & 7;
  const wkr = winKingSq >> 3;
  const dkf = defKingSq & 7;
  const dkr = defKingSq >> 3;

  // Normalize to White-perspective ranks (pawn moving from rank 1 -> 7)
  const rank = whiteHasPawn ? pr : 7 - pr;
  const wkRank = whiteHasPawn ? wkr : 7 - wkr;
  const dkRank = whiteHasPawn ? dkr : 7 - dkr;
  const promoSq = whiteHasPawn ? (7 << 3) | pf : pf;
  const attackerToMove = board.turnWhite === whiteHasPawn;

  const sign = whiteHasPawn ? 1 : -1;

  // 1. Rook-pawn (a- or h-file) draw check: if defending king controls/reaches corner in front
  if (pf === 0 || pf === 7) {
    const cornerFile = pf;
    if (
      Math.abs(dkf - cornerFile) <= 1 &&
      dkRank >= rank &&
      (dkRank >= 6 || Math.abs(dkf - cornerFile) === 0)
    ) {
      return 0;
    }
  }

  // 2. Rule of the Square: unstoppable pawn race
  const stepsToQueen = rank === 1 ? 5 : 7 - rank;
  const defSteps = kingChebyshev(defKingSq, promoSq) - (attackerToMove ? 0 : 1);
  if (stepsToQueen < defSteps) {
    return sign * (550 + rank * 45);
  }

  // 3. Key squares & opposition for non-rook pawns
  if (pf > 0 && pf < 7) {
    // Winning king directly in front of pawn on 6th+ rank (or 2 ranks ahead on ranks 2-4)
    if (wkRank >= 5 && Math.abs(wkf - pf) <= 1 && wkRank > rank) {
      return sign * (420 + rank * 35 + (7 - kingDistance(winKingSq, pawnSq)) * 8);
    }
    if (rank <= 4 && wkRank === rank + 2 && Math.abs(wkf - pf) <= 1) {
      return sign * (380 + rank * 30);
    }
    // Classic direct opposition directly in front of pawn
    if (dkf === pf && dkRank > rank && Math.abs(wkf - pf) <= 1 && wkRank < dkRank) {
      const sameFile = wkf === dkf;
      const distRanks = dkRank - wkRank;
      if (sameFile && distRanks === 2 && !attackerToMove) {
        // Attacker holds opposition!
        return sign * (340 + rank * 25);
      }
      if (sameFile && distRanks === 2 && attackerToMove && rank <= 4) {
        // Defender holds opposition -> drawish unless flank breakthrough
        return sign * 25;
      }
    }
  }

  // 4. Defender directly blocking pawn and ahead of winning king
  if (dkf === pf && (dkRank === rank + 1 || dkRank === rank + 2) && wkRank <= rank) {
    return sign * 30;
  }

  return null;
}

/**
 * Specialized endgame evaluator.
 * Returns `{ exactScore }` when an exact tablebase-style evaluation applies,
 * or `{ scale }` (in [0, 1]) to scale down drawish endgames (OCB, KRvKB, etc.).
 */
export function probeEndgame(board, info) {
  const {
    wp, bp, wn, bn, wb, bb, wr, br, wq, bq,
    wkSq, bkSq,
    wBishopLight, wBishopDark,
    bBishopLight, bBishopDark,
    singlePawnSq,
  } = info;

  const wPawns = wp;
  const bPawns = bp;
  const totalPawns = wPawns + bPawns;
  const wMinors = wn + wb;
  const bMinors = bn + bb;
  const wMajors = wr + wq;
  const bMajors = br + bq;
  const wNonKing = wPawns + wMinors + wMajors;
  const bNonKing = bPawns + bMinors + bMajors;

  // 1. Exact insufficient material draws
  if (totalPawns === 0 && wMajors === 0 && bMajors === 0) {
    // KvK, KNvK, KBvK, KNNvK
    if (wMinors <= 1 && bMinors <= 1) {
      return { exactScore: 0 };
    }
    if ((wn === 2 && wb === 0 && bMinors === 0) || (bn === 2 && bb === 0 && wMinors === 0)) {
      return { exactScore: 0 };
    }
    // Same-color single bishops (e.g. KB vs KB same color)
    if (
      wn === 0 && bn === 0 &&
      ((wBishopLight > 0 && wBishopDark === 0 && bBishopLight > 0 && bBishopDark === 0) ||
        (wBishopDark > 0 && wBishopLight === 0 && bBishopDark > 0 && bBishopLight === 0))
    ) {
      return { exactScore: 0 };
    }
  }

  // 2. KBN vs K — exact corner mating table (light vs dark bishop corner)
  if (bNonKing === 0 && totalPawns === 0 && wMajors === 0 && wb === 1 && wn === 1) {
    const cornerDist = cornerDistForBishop(bkSq, wBishopLight > 0);
    const kDist = kingDistance(wkSq, bkSq);
    return {
      exactScore: 650 + (7 - cornerDist) * 45 + (14 - kDist) * 12,
    };
  }
  if (wNonKing === 0 && totalPawns === 0 && bMajors === 0 && bb === 1 && bn === 1) {
    const cornerDist = cornerDistForBishop(wkSq, bBishopLight > 0);
    const kDist = kingDistance(wkSq, bkSq);
    return {
      exactScore: -(650 + (7 - cornerDist) * 45 + (14 - kDist) * 12),
    };
  }

  // 3. Elementary mates: KQ vs K, KR vs K, KBB vs K (lone king)
  if (bNonKing === 0 && totalPawns === 0 && (wMajors > 0 || (wBishopLight > 0 && wBishopDark > 0))) {
    const mat = wq * 936 + wr * 512 + wb * 297 + wn * 281;
    const edgePush = CENTER_MANHATTAN[bkSq] * 22;
    const proximity = (14 - kingDistance(wkSq, bkSq)) * 10;
    return { exactScore: mat + edgePush + proximity + 200 };
  }
  if (wNonKing === 0 && totalPawns === 0 && (bMajors > 0 || (bBishopLight > 0 && bBishopDark > 0))) {
    const mat = bq * 936 + br * 512 + bb * 297 + bn * 281;
    const edgePush = CENTER_MANHATTAN[wkSq] * 22;
    const proximity = (14 - kingDistance(wkSq, bkSq)) * 10;
    return { exactScore: -(mat + edgePush + proximity + 200) };
  }

  // 4. KP vs K exact recognizer
  if (wMajors === 0 && bMajors === 0 && wMinors === 0 && bMinors === 0 && totalPawns === 1) {
    const kpk = evaluateKPK(board, wkSq, bkSq, singlePawnSq, wPawns === 1);
    if (kpk !== null) {
      return { exactScore: kpk };
    }
  }

  // 5. Scaling factors for known drawish endgames
  let scale = 1.0;

  // Opposite-colored bishops + pawns (pure OCB endgame)
  if (
    wMajors === 0 &&
    bMajors === 0 &&
    wn === 0 &&
    bn === 0 &&
    wb === 1 &&
    bb === 1 &&
    wBishopLight !== bBishopLight
  ) {
    scale = totalPawns <= 2 ? 0.42 : 0.56;
  }

  // KR vs KB or KR vs KN with no pawns (theoretical draw unless defender trapped)
  if (
    totalPawns === 0 &&
    wq === 0 &&
    bq === 0 &&
    ((wr === 1 && wMinors === 0 && br === 0 && bMinors === 1) ||
      (br === 1 && bMinors === 0 && wr === 0 && wMinors === 1))
  ) {
    scale = Math.min(scale, 0.25);
  }

  // 50-move rule decay: avoid shuffling into a draw when winning
  if (board.halfmoveClock >= 50) {
    const decay = Math.max(0.15, (100 - board.halfmoveClock) / 50);
    scale *= decay;
  }

  return { exactScore: null, scale };
}

/**
 * Helper to gather exact material summary from board squares for endgame probing.
 */
export function collectMaterialSummary(board) {
  const sqs = board.squares;
  let wp = 0, bp = 0, wn = 0, bn = 0, wb = 0, bb = 0, wr = 0, br = 0, wq = 0, bq = 0;
  let wBishopLight = 0, wBishopDark = 0, bBishopLight = 0, bBishopDark = 0;
  let singlePawnSq = -1;

  for (let sq = 0; sq < 64; sq += 1) {
    const p = sqs[sq];
    if (p === EMPTY) continue;
    switch (p) {
      case WP: wp += 1; singlePawnSq = sq; break;
      case BP: bp += 1; singlePawnSq = sq; break;
      case WN: wn += 1; break;
      case BN: bn += 1; break;
      case WB:
        wb += 1;
        if ((((sq & 7) + (sq >> 3)) & 1) === 1) wBishopLight += 1;
        else wBishopDark += 1;
        break;
      case BB:
        bb += 1;
        if ((((sq & 7) + (sq >> 3)) & 1) === 1) bBishopLight += 1;
        else bBishopDark += 1;
        break;
      case WR: wr += 1; break;
      case BR: br += 1; break;
      case WQ: wq += 1; break;
      case BQ: bq += 1; break;
      default: break;
    }
  }

  return {
    wp, bp, wn, bn, wb, bb, wr, br, wq, bq,
    wkSq: board.whiteKingSq,
    bkSq: board.blackKingSq,
    wBishopLight, wBishopDark, bBishopLight, bBishopDark,
    singlePawnSq,
  };
}
