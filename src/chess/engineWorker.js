/**
 * Dedicated Web Worker running the PVS + NNUE + Correction History engine
 * off the main UI thread, with real-time Multi-PV streaming and non-blocking
 * sliced pondering on the opponent's clock.
 */
import { Board, uciToMove } from "./board.js";
import { clearTranspositionTable, search } from "./search.js";

let ponderActive = false;
let ponderTimer = null;
let ponderBoard = null;
let ponderHistory = null;
let ponderDepth = 1;
let ponderMaxDepth = 16;

function stopPonder() {
  ponderActive = false;
  if (ponderTimer !== null) {
    clearTimeout(ponderTimer);
    ponderTimer = null;
  }
  ponderBoard = null;
  ponderHistory = null;
}

function schedulePonderSlice() {
  if (!ponderActive || !ponderBoard || ponderDepth > ponderMaxDepth) {
    stopPonder();
    return;
  }
  ponderTimer = setTimeout(() => {
    ponderTimer = null;
    if (!ponderActive || !ponderBoard) return;
    try {
      // Short 35ms slice warms the 1M TT, Correction History, and Continuation History
      // while yielding quickly whenever the user makes a move.
      const res = search(ponderBoard, ponderDepth, 0.035, ponderHistory, {
        isPonder: true,
        bypassBook: true,
        multiPv: 1,
      });
      if (res.depth >= ponderDepth) {
        ponderDepth += 1;
      } else {
        // Time slice capped before finishing next ply — stop pondering cleanly
        stopPonder();
        return;
      }
      schedulePonderSlice();
    } catch {
      stopPonder();
    }
  }, 0);
}

self.onmessage = (event) => {
  const msg = event.data;
  if (!msg || typeof msg !== "object") return;

  if (msg.type === "reset") {
    stopPonder();
    clearTranspositionTable();
    return;
  }

  if (msg.type === "stopPonder") {
    stopPonder();
    return;
  }

  if (msg.type === "ponder") {
    stopPonder();
    try {
      const board = new Board();
      board.setFen(msg.fen);
      // If we have a predicted opponent reply (pv[1]), ponder the position after it;
      // otherwise warm the TT on the current board position.
      if (msg.ponderMove) {
        try {
          const mv = uciToMove(msg.ponderMove);
          board.makeMove(mv);
          if (board.inCheck(!board.turnWhite)) {
            board.unmakeMove(mv);
          }
        } catch {
          // Fallback to pondering current FEN directly
        }
      }
      ponderBoard = board;
      ponderHistory = msg.history || null;
      ponderDepth = 4;
      ponderMaxDepth = Math.min(14, msg.maxDepth || 12);
      ponderActive = true;
      schedulePonderSlice();
    } catch {
      stopPonder();
    }
    return;
  }

  if (msg.type === "search") {
    stopPonder();
    const { requestId, fen, depth, timeLimitSeconds, history, multiPv = 1 } = msg;
    try {
      const board = new Board();
      board.setFen(fen);
      const res = search(board, depth, timeLimitSeconds, history, {
        multiPv,
        onInfo:
          multiPv > 1
            ? (info) => {
                self.postMessage({
                  type: "info",
                  requestId,
                  depth: info.depth,
                  nodes: info.nodes,
                  lines: info.lines,
                });
              }
            : null,
      });
      self.postMessage({
        type: "result",
        requestId,
        bestmove: res.bestMoveUci,
        score: res.score,
        winProb: res.winProb,
        depth: res.depth,
        nodes: res.nodes,
        fromBook: res.fromBook,
        pv: res.pv,
        lines: res.lines,
      });
    } catch (err) {
      self.postMessage({
        type: "error",
        requestId,
        message: err?.message || "Search failed",
      });
    }
  }
};
