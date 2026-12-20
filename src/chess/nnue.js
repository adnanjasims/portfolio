/**
 * Quantized (768 -> 64)x2 -> 1 SCReLU NNUE evaluator with lazy O(1) push/pop
 * incremental accumulator stack updates. Accumulator math is deferred until
 * evaluateStm() is actually called, skipping work on TT hits, illegal moves,
 * and pruned subtrees.
 */
import { BK, BP, EMPTY, WK, WP, moveFrom, movePromo, moveTo } from "./board.js";
import {
  NNUE_HIDDEN,
  NNUE_OUT_BIAS,
  NNUE_QA,
  NNUE_QB,
  NNUE_SCALE,
  NNUE_WEIGHTS_B64,
} from "./nnueWeights.js";

const H = NNUE_HIDDEN;
const QA = NNUE_QA;
const QB = NNUE_QB;
const SCALE = NNUE_SCALE;
const INV_DENOM = SCALE / (QA * QB);
const MAX_STACK = 96;

let ftWeights = null; // Int16Array(768 * H)
let ftBias = null; // Int16Array(H)
let outWeights = null; // Int16Array(2 * H)

function decodeWeights() {
  if (ftWeights) return;
  let bytes;
  if (typeof atob === "function") {
    const bin = atob(NNUE_WEIGHTS_B64);
    bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      bytes[i] = bin.charCodeAt(i);
    }
  } else {
    const buf = globalThis.Buffer.from(NNUE_WEIGHTS_B64, "base64");
    bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const i16 = new Int16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >> 1);
  const ftLen = 768 * H;
  ftWeights = i16.subarray(0, ftLen);
  ftBias = i16.subarray(ftLen, ftLen + H);
  outWeights = i16.subarray(ftLen + H, ftLen + H + H * 2);
}

function featWhite(piece, sq) {
  return ((piece - 1) << 6) | sq;
}

function featBlack(piece, sq) {
  const slot = piece <= 6 ? piece + 5 : piece - 7;
  return (slot << 6) | (sq ^ 56);
}

/**
 * Lazy incremental perspective accumulator stack maintained parallel to search ply.
 */
export class NnueAccumulator {
  constructor() {
    decodeWeights();
    this.wAcc = new Int16Array(MAX_STACK * H);
    this.bAcc = new Int16Array(MAX_STACK * H);
    this.dirty = new Uint8Array(MAX_STACK);

    // Compact delta descriptors recorded in O(1) on pushMove()
    this.dPiece = new Uint8Array(MAX_STACK);
    this.dFrom = new Uint8Array(MAX_STACK);
    this.dPlaced = new Uint8Array(MAX_STACK);
    this.dTo = new Uint8Array(MAX_STACK);
    this.dCap = new Uint8Array(MAX_STACK);
    this.dCapSq = new Uint8Array(MAX_STACK);
    this.dRook = new Uint8Array(MAX_STACK);
    this.dRookFrom = new Uint8Array(MAX_STACK);
    this.dRookTo = new Uint8Array(MAX_STACK);
    this.top = 0;
  }

  refresh(board) {
    this.top = 0;
    this.dirty[0] = 0;
    const wAcc = this.wAcc;
    const bAcc = this.bAcc;
    for (let i = 0; i < H; i += 1) {
      wAcc[i] = ftBias[i];
      bAcc[i] = ftBias[i];
    }
    const sqs = board.squares;
    for (let sq = 0; sq < 64; sq += 1) {
      const p = sqs[sq];
      if (p === EMPTY) continue;
      const wOff = featWhite(p, sq) * H;
      const bOff = featBlack(p, sq) * H;
      for (let i = 0; i < H; i += 1) {
        wAcc[i] += ftWeights[wOff + i];
        bAcc[i] += ftWeights[bOff + i];
      }
    }
  }

  /**
   * O(1) deferred accumulator push — records only the changed piece indices
   * BEFORE board.makeMove(move) mutates board.squares.
   */
  pushMove(board, move) {
    const idx = this.top + 1;
    this.top = idx;
    this.dirty[idx] = 1;

    const fromSq = moveFrom(move);
    const toSq = moveTo(move);
    const promo = movePromo(move);
    const sqs = board.squares;
    const piece = sqs[fromSq];
    const placed = promo ? (board.turnWhite ? promo : promo + 6) : piece;

    this.dPiece[idx] = piece;
    this.dFrom[idx] = fromSq;
    this.dPlaced[idx] = placed;
    this.dTo[idx] = toSq;

    let capSq = toSq;
    let captured = sqs[toSq];
    if ((piece === WP || piece === BP) && board.epSquare >= 0 && toSq === board.epSquare) {
      capSq = piece === WP ? board.epSquare - 8 : board.epSquare + 8;
      captured = sqs[capSq];
    }
    this.dCap[idx] = captured;
    this.dCapSq[idx] = capSq;

    if ((piece === WK || piece === BK) && Math.abs(toSq - fromSq) === 2) {
      const kingSide = toSq > fromSq;
      const rookFrom = kingSide ? fromSq + 3 : fromSq - 4;
      const rookTo = kingSide ? fromSq + 1 : fromSq - 1;
      this.dRook[idx] = sqs[rookFrom];
      this.dRookFrom[idx] = rookFrom;
      this.dRookTo[idx] = rookTo;
    } else {
      this.dRook[idx] = EMPTY;
    }
  }

  popMove() {
    if (this.top > 0) this.top -= 1;
  }

  _materialize() {
    const top = this.top;
    if (this.dirty[top] === 0) return;

    // Find highest already-computed ancestor
    let clean = top - 1;
    while (clean > 0 && this.dirty[clean] !== 0) {
      clean -= 1;
    }

    const wAcc = this.wAcc;
    const bAcc = this.bAcc;

    for (let ply = clean + 1; ply <= top; ply += 1) {
      const prevBase = (ply - 1) * H;
      const nextBase = ply * H;

      const wSub = featWhite(this.dPiece[ply], this.dFrom[ply]) * H;
      const wAdd = featWhite(this.dPlaced[ply], this.dTo[ply]) * H;
      const bSub = featBlack(this.dPiece[ply], this.dFrom[ply]) * H;
      const bAdd = featBlack(this.dPlaced[ply], this.dTo[ply]) * H;

      const cap = this.dCap[ply];
      const rook = this.dRook[ply];

      if (cap === EMPTY && rook === EMPTY) {
        // Most common fast path: single quiet move
        for (let i = 0; i < H; i += 1) {
          wAcc[nextBase + i] = wAcc[prevBase + i] + ftWeights[wAdd + i] - ftWeights[wSub + i];
          bAcc[nextBase + i] = bAcc[prevBase + i] + ftWeights[bAdd + i] - ftWeights[bSub + i];
        }
      } else if (cap !== EMPTY && rook === EMPTY) {
        // Capture path: 3 features updated in a single fused loop
        const capSq = this.dCapSq[ply];
        const wCap = featWhite(cap, capSq) * H;
        const bCap = featBlack(cap, capSq) * H;
        for (let i = 0; i < H; i += 1) {
          wAcc[nextBase + i] = wAcc[prevBase + i] + ftWeights[wAdd + i] - ftWeights[wSub + i] - ftWeights[wCap + i];
          bAcc[nextBase + i] = bAcc[prevBase + i] + ftWeights[bAdd + i] - ftWeights[bSub + i] - ftWeights[bCap + i];
        }
      } else {
        // Castling path: king + rook updated in one fused loop
        const wRSub = featWhite(rook, this.dRookFrom[ply]) * H;
        const wRAdd = featWhite(rook, this.dRookTo[ply]) * H;
        const bRSub = featBlack(rook, this.dRookFrom[ply]) * H;
        const bRAdd = featBlack(rook, this.dRookTo[ply]) * H;
        for (let i = 0; i < H; i += 1) {
          wAcc[nextBase + i] =
            wAcc[prevBase + i] + ftWeights[wAdd + i] - ftWeights[wSub + i] + ftWeights[wRAdd + i] - ftWeights[wRSub + i];
          bAcc[nextBase + i] =
            bAcc[prevBase + i] + ftWeights[bAdd + i] - ftWeights[bSub + i] + ftWeights[bRAdd + i] - ftWeights[bRSub + i];
        }
      }

      this.dirty[ply] = 0;
    }
  }

  /**
   * Evaluates current accumulator from side-to-move's perspective in centipawns.
   */
  evaluateStm(turnWhite) {
    this._materialize();
    const base = this.top * H;
    const stm = turnWhite ? this.wAcc : this.bAcc;
    const opp = turnWhite ? this.bAcc : this.wAcc;
    let sum = 0;
    for (let i = 0; i < H; i += 1) {
      let vs = stm[base + i];
      if (vs > 0) {
        if (vs > QA) vs = QA;
        sum += vs * vs * outWeights[i];
      }
      let vo = opp[base + i];
      if (vo > 0) {
        if (vo > QA) vo = QA;
        sum += vo * vo * outWeights[H + i];
      }
    }
    return Math.trunc((sum / QA + NNUE_OUT_BIAS) * INV_DENOM);
  }
}

/**
 * Stateless single-position NNUE evaluation (returns centipawns from White's perspective).
 */
export function evaluateNnueStateless(board) {
  decodeWeights();
  const acc = new NnueAccumulator();
  acc.refresh(board);
  const stmScore = acc.evaluateStm(board.turnWhite);
  return board.turnWhite ? stmScore : -stmScore;
}
