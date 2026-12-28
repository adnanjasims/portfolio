const CHIRP_URL = import.meta.env.VITE_CHIRP_URL || "";
const SMART_SUPPLY_URL = import.meta.env.VITE_SMART_SUPPLY_URL || "";

export const PROJECTS = [
  {
    id: "clear-cursor",
    featured: true,
    label: "CLEARCURSOR",
    title: "ClearCursor, tremor stabilization & clinical PDF",
    description:
      "natHacks 2026 team lead for a system-wide accessibility application that helps Parkinson's patients by smoothing mouse tremors and enlarging clickable UI target boundaries. Post-event, cleaned up the UI and data export pipeline, improved tremor smoothing, and added clinical PDF reports so physicians have objective motor data that can be used to adjust dosages.",
    stack: "Python, FastAPI, React, TypeScript, Tauri, SQLite",
    githubUrl: "https://github.com/adnanjasims/ClearCursor",
  },
  {
    id: "chess-engine",
    featured: true,
    label: "CHESS ENGINE",
    title: "Chess Engine, local Web Worker & UCI engine",
    description:
      "Playable chess engine running in a dedicated browser Web Worker with background pondering and real-time Multi-PV candidate arrows. Uses iterative deepening PVS with aspiration windows, incremental Zobrist + pawn/non-pawn hashes, a 1M-entry transposition table, Singular Extensions + Multi-Cut, ProbCut, 1/2/4-ply Continuation & Capture History, Pawn/Non-Pawn Correction History, cutnode-aware LMR, check-inclusive quiescence, and smart soft/hard time management. Combines a quantized incremental SCReLU NNUE with Texel-tuned PeSTO evaluation, exact endgame recognizers (KBN vs K, KP vs K, opposite-colored bishops), and a Zobrist master opening book.",
    stack: "JavaScript (Web Worker), PyTorch (NNUE), Python, C++, React, UCI",
    liveSectionId: "chess",
  },
  {
    id: "smart-supply",
    featured: true,
    label: "SMART SUPPLY",
    title: "Smart Supply, inventory forecasting",
    description:
      "Inventory optimization using LightGBM demand forecasts on the Walmart M5 dataset. Compares model-based orders to a baseline on waste and stockouts.",
    stack: "Python, LightGBM, Streamlit",
    githubUrl: "https://github.com/adnanjasims/smart-supply",
    liveUrl: SMART_SUPPLY_URL.startsWith("http") ? SMART_SUPPLY_URL : "",
  },
  {
    id: "metal-pbr",
    label: "METALPBR",
    title: "MetalPBR, 3D physically based renderer",
    description:
      "Zero-dependency C++20 and Apple Metal 3D renderer with a matching multi-threaded CPU software rasterizer, BVH frustum culling, hardware instancing, soft shadows, and ACES tone mapping.",
    stack: "C++20, Apple Metal, Objective-C++, CMake",
    githubUrl: "https://github.com/adnanjasims/metal-pbr",
  },
  {
    id: "game-engine",
    label: "C++ GAME ENGINE",
    title: "C++ Game Engine, core engine subsystems",
    description:
      "C++20 engine core featuring a work-stealing task graph, arena frame allocators, 3D frustum culling, a 64-bit sorted render command buffer, ring buffers, and a Chrome-tracing profiler.",
    stack: "C++20, CMake, GoogleTest, SIMD",
    githubUrl: "https://github.com/adnanjasims/game-engine",
  },
  {
    id: "peer-swarm",
    label: "PEERSWARM",
    title: "PeerSwarm, BitTorrent P2P engine",
    description:
      "Zero-dependency BitTorrent-compatible peer-to-peer file distribution engine written in Java 21. Implements raw TCP binary wire framing, UDP tracker discovery, rarest-first piece selection, tit-for-tat choking, CRC32 disk journaling, and SHA-256 verification.",
    stack: "Java 21, TCP/UDP, SHA-256, CRC32",
    githubUrl: "https://github.com/adnanjasims/peer-swarm",
  },
  {
    id: "alberta-grid",
    label: "ALBERTA GRID",
    title: "Alberta Grid, power market lakehouse & forecasting",
    description:
      "Data lakehouse and 1-hour-ahead wholesale electricity price-spike forecasting engine for the Alberta power market. Combines hourly weather data with market load, price, and generator dispatch streams in DuckDB and Parquet.",
    stack: "Python, DuckDB, Parquet, FastAPI, GitHub Actions",
    githubUrl: "https://github.com/adnanjasims/alberta-grid",
  },
  {
    id: "revproxy",
    label: "REVPROXY",
    title: "revproxy, C Linux reverse proxy",
    description:
      "Linux HTTP/1.1 and TCP reverse proxy and load balancer built with libc and pthreads only. Uses an epoll event loop, background backend health checks, and Host/path routing to upstream pools.",
    stack: "C, Linux epoll, pthreads, TCP/HTTP",
    githubUrl: "https://github.com/adnanjasims/revproxy",
  },
  {
    id: "transit-fusion",
    label: "TRANSIT FUSION",
    title: "Transit-Fusion, sensor fusion & track perception",
    description:
      "Software-simulated C++ sensor fusion and perception stack. Streams packed IMU and encoder frames over virtual UART into an Extended Kalman Filter, runs OpenCV track and obstacle detection, and broadcasts telemetry over TCP/UDP.",
    stack: "C++, OpenCV, Extended Kalman Filter, TCP/UDP",
    githubUrl: "https://github.com/adnanjasims/transit-fusion",
  },
  {
    id: "legacy-lift",
    label: "LEGACY LIFT",
    sublabel: "CODE MIGRATION",
    title: "Legacy Lift, verified code migration",
    description:
      "Migrates legacy code in a series of incremental steps. It pins behavior with characterization tests, applies rewrites and marks a file verified once tests pass in an isolated sandbox.",
    stack: "Python, FastAPI, Fastify, React, Postgres, RabbitMQ, Docker",
    githubUrl: "https://github.com/adnanjasims/legacylift",
  },
  {
    id: "doc-intel",
    label: "DOC INTELLIGENCE",
    sublabel: "OCR + DRAWINGS",
    title: "Doc Intelligence, OCR for drawings",
    description:
      "Document intelligence pipeline for engineering PDFs and drawings with extraction of tables and fields with rule checks.",
    stack: "Python, OCR, PDF parsing",
    githubUrl: "https://github.com/adnanjasims/doc-intel",
  },
  {
    id: "rail-interlock",
    label: "RAIL INTERLOCK",
    sublabel: "C SAFETY SYSTEM",
    title: "Railway Interlock, C safety system",
    description:
      "Safety-critical railway interlock and fault detection logic for transit signaling.",
    stack: "C",
    githubUrl: "https://github.com/adnanjasims/rail-interlock-system",
  },
  {
    id: "warehouse-robot",
    label: "WAREHOUSE ROBOT",
    sublabel: "AMR SIMULATOR",
    title: "Warehouse Robot, AMR simulator",
    description:
      "Autonomous mobile robot simulator with mapping, lidar sensing, path planning, and local obstacle avoidance.",
    stack: "Python, simulation, path planning",
    githubUrl: "https://github.com/adnanjasims/warehouse-robot",
  },
  {
    id: "chirp",
    label: "CHIRP",
    sublabel: "FULL-STACK SOCIAL",
    title: "Chirp, full-stack social platform",
    description:
      "Full-stack social app with auth, timelines, and a Twitter-style feed UI.",
    stack: "React, Flask, SQLite",
    liveUrl: CHIRP_URL.startsWith("http") ? CHIRP_URL : "",
  },
  {
    id: "event-lottery",
    label: "EVENT LOTTERY",
    sublabel: "ANDROID APP",
    title: "Event Lottery, Android app",
    description:
      "Android event lottery app (CMPUT 301). Organizers host events and entrants join a waiting list and get drawn in.",
    stack: "Android, Java",
    githubUrl: "https://github.com/adnanjasims/quanti-agents",
  },
  {
    id: "neural-network",
    label: "NEURAL NETWORK",
    sublabel: "C++ MLP ENGINE",
    title: "Neural Network, C++ MLP engine",
    description:
      "Multilayer perceptron inference engine written from scratch, including a custom matrix class and forward propagation.",
    stack: "C++, ReLU, sigmoid",
    githubUrl: "https://github.com/adnanjasims/neural-network",
  },
];

export const TOP_RUNS = [
  { rank: 1, id: "clear-cursor", label: "CLEARCURSOR" },
  { rank: 2, id: "chess-engine", label: "CHESS ENGINE" },
  { rank: 3, id: "smart-supply", label: "SMART SUPPLY" },
  { rank: 4, id: "legacy-lift", label: "LEGACY LIFT" },
  { rank: 5, id: "doc-intel", label: "DOC INTEL" },
];
