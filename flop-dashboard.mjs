#!/usr/bin/env node
/**
 * FLOP Testnet 全自动可视化终端看板（TUI Autopilot）
 *
 * 全自动每日闭环：
 *   领水（自动排队/同 nonce 对账）→ 推理刷 Voucher（首笔 1 FLOP 低 gas + 空闲矿工保护）
 *   → 卡单自动超时退款（computeChannel.timeout + 费率保护）→ 24h 冷却倒计时 → 自动续领 10 FLOP
 *
 * 安全边界：
 * - 仅调用官方 @flop-labs/cli（默认 latest）与官方 @flop-labs/sdk（强制校验官方 Testnet genesis hash）
 * - 密码仅在你本机终端隐藏输入（或 FLOP_PW 环境变量），只保存在内存，绝不写入日志或状态文件
 * - --dry-run 模式只读展示完整实时看板，不需要密码，不发送任何交易
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { connectFlopApi, FLOP_NETWORK_PROFILES } from "@flop-labs/sdk";
import { Keyring } from "@polkadot/keyring";
import { cryptoWaitReady } from "@polkadot/util-crypto";

const CLI_VERSION = (process.env.FLOP_CLI_VERSION || "latest").trim();
const CLI_PKG = `@flop-labs/cli@${CLI_VERSION}`;
const NETWORK = "testnet";
const TESTNET_GENESIS = FLOP_NETWORK_PROFILES.testnet.expectedGenesisHash;
const DEFAULT_RPC = FLOP_NETWORK_PROFILES.testnet.rpc; // wss://testnet.flop.network
const FAUCET_ENDPOINT = FLOP_NETWORK_PROFILES.testnet.faucet; // https://faucet.flop.network
const DEFAULT_PICKER_BASE = "https://live.138-201-203-184.sslip.io";
const DEFAULT_MODEL = "auto"; // 按每 FLOP 最高实跑算力 G_n 优先：4b(0.9) > 14b(3.5) > 8b > 1.7b
const AUTO_MODELS = ["qwen/qwen3-4b", "qwen/qwen3-14b", "qwen/qwen3-8b", "qwen/qwen3-1.7b"];
const DEFAULT_MAX_TOKENS = 1024;
const RICH_PROMPTS = [
  "Write a thorough, well-structured technical guide explaining how Raft consensus achieves leader election, log replication, safety guarantees, and split-brain prevention in distributed systems. Include concrete step-by-step message flows, failure recovery edge cases, and a practical comparison with Paxos and PBFT.",
  "Provide a comprehensive deep dive into modern GPU transformer inference optimization. Cover KV-cache memory layout, PagedAttention, continuous batching, speculative decoding, FlashAttention tiling on SRAM versus HBM, and FP8/INT8 quantization trade-offs with concrete numerical examples.",
  "Explain in detail how zero-knowledge proof systems work in practice, comparing Groth16, PLONK, and STARKs. Walk through arithmetic circuits, R1CS versus PLONKish arithmetization, polynomial commitments (KZG vs FRI), trusted setup assumptions, proof sizes, prover costs, and verification latency.",
  "Write an in-depth engineering overview of LSM-tree storage engines such as RocksDB and Pebble compared to B+Tree engines like InnoDB. Explain memtables, WAL durability, SSTable levels, Bloom filters, leveled versus tiered compaction, write/read/space amplification, and tuning strategies under heavy write workloads.",
  "Give a detailed architectural explanation of TCP congestion control evolution from Tahoe and Reno to CUBIC and BBR. Describe slow start, congestion avoidance, fast retransmit, packet pacing, bottleneck bandwidth and RTT estimation, bufferbloat, and how QUIC improves connection migration and head-of-line blocking.",
  "Provide a complete technical tutorial on Linux memory management and virtual memory internals. Explain multi-level page tables, TLB misses, copy-on-write fork, demand paging, huge pages, the page cache, OOM killer scoring, NUMA locality, and how eBPF helps profile latency bottlenecks.",
  "Explain how Substrate and Polkadot-style modular blockchains work under the hood. Cover runtime Wasm upgrades without hard forks, SCALE encoding, storage trie merkle proofs, BABE/GRANDPA consensus finality, transaction weight and dynamic fee multipliers, and state channel dispute resolution.",
  "Write a detailed software architecture guide on building fault-tolerant event-driven microservices. Cover idempotency keys, the transactional outbox pattern, exactly-once versus at-least-once delivery semantics, backpressure, circuit breakers, Saga orchestration versus choreography, and distributed tracing.",
];

function pickRichPrompt() {
  return RICH_PROMPTS[Math.floor(Math.random() * RICH_PROMPTS.length)];
}
const DEFAULT_AGENT_VOUCHER_INSTRUMENT =
  "0x9eeb574d95c5fec6786b691f65a4b78ca519c5241883113a15418f44f7f076ee";

const FLOP_UNIT = 10n ** 18n;
const BUSY_MIN_WAIT_SEC = 45;
const RATE_LIMIT_WAIT_SEC = 20 * 60;
const RECONCILE_WAIT_SEC = 3 * 60;
const MINER_COOLDOWN_STEPS_MIN = [45, 120, 360]; // 连续失败矿工指数冷却：45分钟 -> 2小时 -> 6小时
const HIGH_GAS_WAIT_SEC = 3 * 60; // 高 Gas 时每 3 分钟复查一次
const HIGH_GAS_SPEND_THRESHOLD = 0.15; // 基准 Gas > 0.15 FLOP 时，自动提高单笔托管额以摊薄手续费占比
const HIGH_GAS_SPEND_FLOP = 5.0; // 高 Gas 期默认单笔托管 5 FLOP（开通道约 0.56 FLOP，手续费占比降到 ~11%，同时放大 2x 补领）
const CLI_MAX_FEE_MULTIPLIER = 50; // 官方 @flop-labs/cli 内置 50x 硬上限（runtime >= 1014049）
const CLI_CEILING_WAIT_SEC = 30; // 已低于用户 Gas 上限、仅差一点点跌破官方 50x 时，每 30 秒快速抢窗口
const HIGH_GAS_LOG_INTERVAL_MS = 15 * 60 * 1000; // 高 Gas 日志至少隔 15 分钟或波动 >=20% 才记一次，防刷屏
const RECLAIM_SCAN_INTERVAL_MS = 10 * 60 * 1000;
const CHAIN_REFRESH_INTERVAL_MS = 30 * 1000;

const STATE_FILE = path.resolve(process.cwd(), ".flop-autopilot-state.json");
const LOCK_FILE = path.resolve(process.cwd(), ".flop-autopilot.lock");
const LOG_FILE = path.resolve(process.cwd(), "autopilot.log");

// ANSI 颜色与终端控制
const C = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  cyan: "\x1b[36m",
  brightCyan: "\x1b[96m",
  green: "\x1b[32m",
  brightGreen: "\x1b[92m",
  yellow: "\x1b[33m",
  brightYellow: "\x1b[93m",
  red: "\x1b[31m",
  brightRed: "\x1b[91m",
  magenta: "\x1b[35m",
  blue: "\x1b[34m",
  gray: "\x1b[90m",
  white: "\x1b[97m",
  bgBlue: "\x1b[44m",
};

function stripAnsi(s) {
  return String(s).replace(/\x1b\[[0-9;]*m/g, "");
}

function charDisplayWidth(cp) {
  if (cp === 0) return 0;
  // 常见宽字符：CJK、全角符号、Emoji
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x2300 && cp <= 0x23ff) ||
    (cp >= 0x2600 && cp <= 0x27bf)
  ) {
    return 2;
  }
  return 1;
}

function visualWidth(str) {
  const clean = stripAnsi(str);
  let w = 0;
  for (const ch of clean) {
    w += charDisplayWidth(ch.codePointAt(0));
  }
  return w;
}

function truncateVisual(str, maxW) {
  if (maxW <= 0) return "";
  if (visualWidth(str) <= maxW) return str;
  const clean = stripAnsi(str);
  let out = "";
  let w = 0;
  const target = Math.max(0, maxW - 1);
  for (const ch of clean) {
    const cw = charDisplayWidth(ch.codePointAt(0));
    if (w + cw > target) break;
    out += ch;
    w += cw;
  }
  return `${out}…`;
}

function padRightVisual(str, targetW) {
  const w = visualWidth(str);
  if (w >= targetW) return truncateVisual(str, targetW);
  return str + " ".repeat(targetW - w);
}

function formatFlop(atomsBigInt, digits = 4) {
  if (atomsBigInt === null || atomsBigInt === undefined) return "--";
  const neg = atomsBigInt < 0n;
  const v = neg ? -atomsBigInt : atomsBigInt;
  const whole = v / FLOP_UNIT;
  const frac = (v % FLOP_UNIT).toString().padStart(18, "0").slice(0, digits);
  return `${neg ? "-" : ""}${whole}.${frac}`;
}

function flopToNumber(atomsBigInt) {
  return Number(atomsBigInt) / 1e18;
}

function toBigIntSafe(v) {
  if (v === null || v === undefined) return 0n;
  if (typeof v === "bigint") return v;
  if (typeof v === "number") return BigInt(Math.trunc(v));
  if (typeof v === "object" && typeof v.toBigInt === "function") return v.toBigInt();
  return BigInt(String(v).replace(/,/g, "").trim() || "0");
}

function formatClock(ms) {
  const totalSec = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const pad = (n) => String(n).padStart(2, "0");
  return h > 0 ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function shortAddr(addr) {
  if (!addr || addr.length < 16) return addr || "--";
  return `${addr.slice(0, 10)}...${addr.slice(-6)}`;
}

function randomJitter(min = 5, max = 15) {
  return min + Math.floor(Math.random() * (max - min + 1));
}

function nextBusyNonce(nonce) {
  try {
    const next = (BigInt(nonce) + 1n).toString();
    return next.length <= 19 ? next : "";
  } catch {
    return "";
  }
}

function parseJsonOutput(text) {
  if (!text) return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    // npx 可能在 JSON 前输出 npm warn/notice；从前往后尝试每个 '{'，可正确解析含嵌套对象的外层 JSON
    let pos = trimmed.indexOf("{");
    while (pos !== -1) {
      try {
        const parsed = JSON.parse(trimmed.slice(pos));
        if (parsed && typeof parsed === "object") return parsed;
      } catch {
        // try next '{'
      }
      pos = trimmed.indexOf("{", pos + 1);
    }
    return null;
  }
}

function parseArgs(argv) {
  const opts = {
    keystore: process.env.FLOP_KEYSTORE || "",
    rpc: process.env.FLOP_RPC || DEFAULT_RPC,
    rpcTimeout: Number(process.env.FLOP_RPC_TIMEOUT_MS || "60000"),
    model: DEFAULT_MODEL,
    pickerBase: DEFAULT_PICKER_BASE,
    spendFlop: null, // null = 智能自适应（低 Gas <=0.15 用 1 FLOP 刷满 G_n；高 Gas >0.15 自动升至 5 FLOP 摊薄手续费）
    maxTokens: DEFAULT_MAX_TOKENS,
    minFree: 1.2,
    starterMaxFee: 0.05,
    normalMaxFee: 0.7,
    reclaimMaxFee: 0.15,
    dryRun: false,
    snapshot: false, // 仅渲染一帧并退出（用于测试/查看）
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--keystore" || a === "-k") opts.keystore = argv[++i] || "";
    else if (a === "--rpc") opts.rpc = argv[++i] || DEFAULT_RPC;
    else if (a === "--rpc-timeout") opts.rpcTimeout = Number(argv[++i] || "60000");
    else if (a === "--model") opts.model = argv[++i] || DEFAULT_MODEL;
    else if (a === "--picker") opts.pickerBase = (argv[++i] || DEFAULT_PICKER_BASE).replace(/\/+$/, "");
    else if (a === "--spend-flop") opts.spendFlop = Number(argv[++i]);
    else if (a === "--max-tokens") {
      const n = Math.trunc(Number(argv[++i]));
      opts.maxTokens = Number.isFinite(n) && n > 0 ? n : DEFAULT_MAX_TOKENS;
    } else if (a === "--min-free") opts.minFree = Number(argv[++i] || "1.2");
    else if (a === "--starter-max-fee") opts.starterMaxFee = Number(argv[++i] || "0.05");
    else if (a === "--max-gas") opts.normalMaxFee = Number(argv[++i] || "0.7");
    else if (a === "--reclaim-max-fee") opts.reclaimMaxFee = Number(argv[++i] || "0.15");
    else if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--snapshot") {
      opts.dryRun = true;
      opts.snapshot = true;
    } else if (a === "--help" || a === "-h") {
      console.log(`用法：
  caffeinate -i node ./flop-dashboard.mjs --keystore ./wallet.json [选项]

选项：
  --dry-run                只读预览图形化面板，不输密码、不发任何交易
  --model <模型>           推理模型（默认 ${DEFAULT_MODEL}：按每 FLOP 最高 G_n 优选 4b/14b/8b/1.7b）
  --spend-flop <FLOP>      固定单笔托管额（默认自适应：低 Gas 用 1 FLOP，高 Gas >0.15 自动升至 5 FLOP 摊薄 Gas）
  --max-tokens <数>        单轮最大输出 token 数（默认 ${DEFAULT_MAX_TOKENS}，拉满实跑算力 G_n）
  --min-free <FLOP>        循环刷推理保留的最低余额（默认 1.2 FLOP）
  --max-gas <FLOP>         常规推理基准 gas 上限（默认 0.7 FLOP，同时遵循官方 CLI 50x 硬上限）
  --starter-max-fee <FLOP> 首笔 1 FLOP 保护 gas 上限（默认 0.05 FLOP）
  --reclaim-max-fee <FLOP> 卡单退款 gas 上限（默认 0.15 FLOP，等低峰再退防反薅）
  --rpc <wss://...>        默认官方 ${DEFAULT_RPC}（强制校验官方 Testnet genesis hash）

界面快捷键：
  p  暂停 / 恢复自动循环
  r  立即刷新链上余额、Voucher 与 Gas
  n  跳过当前倒计时，立刻执行下一轮
  c  立即扫描并检查可退款的卡单通道
  q  优雅退出（等待当前操作结束或直接退出）`);
      process.exit(0);
    } else if (!a.startsWith("-") && !opts.keystore) {
      opts.keystore = a;
    }
  }
  return opts;
}

function validateKeystore(inputPath) {
  let target = inputPath;
  if (!target) {
    const def = path.resolve(process.cwd(), "wallet.json");
    if (fs.existsSync(def)) target = def;
  }
  if (!target) {
    console.error("错误：未指定钱包 JSON 文件，请传 --keystore ./wallet.json");
    process.exit(1);
  }
  const resolved = path.resolve(target);
  if (!fs.existsSync(resolved)) {
    console.error(`错误：找不到 keystore 文件：${resolved}`);
    process.exit(1);
  }
  const json = JSON.parse(fs.readFileSync(resolved, "utf8"));
  if (!json?.address || !json?.encoded || !json?.encoding) {
    console.error("错误：不是有效的 Polkadot/FLOP 加密 keystore JSON 文件。");
    process.exit(1);
  }
  return { path: resolved, address: String(json.address), json };
}

function promptHidden(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: true,
    });
    const origWrite = rl._writeToOutput;
    rl._writeToOutput = function _writeToOutput(str) {
      if (str.startsWith(question)) origWrite.call(this, question);
    };
    rl.question(question, (answer) => {
      rl.close();
      process.stdout.write("\n");
      resolve(answer);
    });
  });
}

function acquireLock(address) {
  if (fs.existsSync(LOCK_FILE)) {
    try {
      const info = JSON.parse(fs.readFileSync(LOCK_FILE, "utf8"));
      if (info?.pid) {
        try {
          process.kill(info.pid, 0);
          console.error(`错误：检测到另一个全自动看板正在运行（PID=${info.pid}，地址=${info.address}）。请不要双开！`);
          process.exit(1);
        } catch {
          // stale lock
        }
      }
    } catch {
      // ignore
    }
  }
  fs.writeFileSync(LOCK_FILE, JSON.stringify({ pid: process.pid, address, startedAt: new Date().toISOString() }), "utf8");
  const release = () => {
    try {
      if (fs.existsSync(LOCK_FILE)) {
        const info = JSON.parse(fs.readFileSync(LOCK_FILE, "utf8"));
        if (info?.pid === process.pid) fs.unlinkSync(LOCK_FILE);
      }
    } catch {
      // ignore
    }
  };
  process.on("exit", release);
}

function loadState(keystorePath) {
  const empty = {
    keystore: keystorePath,
    pendingNonce: "",
    pendingGrantBaselineFlop: null,
    nextClaimAt: 0,
    lastGrantAt: 0,
    knownStuckChannels: [],
    stats: {
      faucetAttempts: 0,
      grantsLanded: 0,
      inferSettled: 0,
      inferFailed: 0,
      channelsReclaimed: 0,
    },
  };
  try {
    if (!fs.existsSync(STATE_FILE)) return empty;
    const raw = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    if (raw && raw.keystore === keystorePath) {
      return {
        ...empty,
        ...raw,
        stats: { ...empty.stats, ...(raw.stats || {}) },
        knownStuckChannels: Array.isArray(raw.knownStuckChannels) ? raw.knownStuckChannels : [],
      };
    }
  } catch {
    // ignore corrupt state
  }
  return empty;
}

function saveState(state) {
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), "utf8");
  } catch {
    // ignore
  }
}

function appendFileLog(level, msg, extra = null) {
  try {
    const rec = { ts: new Date().toISOString(), level, msg, ...(extra ? { extra } : {}) };
    fs.appendFileSync(LOG_FILE, `${JSON.stringify(rec)}\n`, "utf8");
  } catch {
    // ignore
  }
}

function spawnAsync(cmd, args, envExtra = {}, timeoutMs = 5 * 60 * 1000) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      env: { ...process.env, ...envExtra },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGTERM");
        setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }, 5000).unref();
      } catch {
        // ignore
      }
      finish({ status: -1, stdout, stderr, error: new Error(`子进程超时（超过 ${Math.round(timeoutMs / 1000)} 秒）`), timedOut: true });
    }, timeoutMs);

    child.stdout.on("data", (d) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
    });
    child.on("error", (err) => {
      finish({ status: -1, stdout, stderr, error: err, timedOut });
    });
    child.on("close", (code) => {
      finish({ status: code ?? -1, stdout, stderr, error: null, timedOut });
    });
  });
}

async function queryChainStatus(rpcUrl, rpcTimeout, address) {
  const api = await connectFlopApi(rpcUrl, undefined, {
    timeoutMs: Math.max(15000, rpcTimeout),
    expectedGenesisHash: TESTNET_GENESIS,
  });
  try {
    const acct = await api.query.system.account(address);
    const freeAtoms = acct.data.free.toBigInt();

    let agentInstrumentId = DEFAULT_AGENT_VOUCHER_INSTRUMENT;
    try {
      const insts = await api.query.ledger.instruments.entries();
      for (const [k, v] of insts) {
        const h = v.toHuman();
        if (h && typeof h === "object" && h.source === "Agent") {
          agentInstrumentId = k.args[0].toHex();
          break;
        }
      }
    } catch {
      // fallback
    }

    let voucherAtoms = 0n;
    try {
      const assetAcc = await api.query.assets.account(agentInstrumentId, address);
      if (assetAcc && assetAcc.isSome) {
        voucherAtoms += assetAcc.unwrap().balance.toBigInt();
      }
    } catch {
      // ignore
    }
    try {
      const rawHold = await api.query.holder.balancesOnHold(agentInstrumentId, address);
      if (rawHold && typeof rawHold.toBigInt === "function") voucherAtoms += rawHold.toBigInt();
      else if (rawHold && rawHold.toString()) voucherAtoms += BigInt(rawHold.toString().replace(/,/g, "") || "0");
    } catch {
      // ignore
    }

    let probeFeeAtoms = null;
    try {
      const feeInfo = await api.tx.computeChannel.timeout("0x" + "00".repeat(32)).paymentInfo(address);
      probeFeeAtoms = feeInfo.partialFee.toBigInt();
    } catch {
      probeFeeAtoms = null;
    }

    let feeMultiplier = null;
    try {
      const rawMult = await api.query.transactionPayment.nextFeeMultiplier();
      if (rawMult != null) {
        feeMultiplier = Number(BigInt(rawMult.toString())) / 1e18;
      }
    } catch {
      feeMultiplier = null;
    }

    const header = await api.rpc.chain.getHeader();
    return {
      bestBlock: header.number.toNumber(),
      freeAtoms,
      freeFlop: flopToNumber(freeAtoms),
      voucherAtoms,
      voucherFlop: flopToNumber(voucherAtoms),
      probeFeeAtoms,
      probeFeeFlop: probeFeeAtoms === null ? null : flopToNumber(probeFeeAtoms),
      feeMultiplier,
      updatedAt: Date.now(),
    };
  } finally {
    await api.disconnect();
  }
}

async function pickReadyMiner(
  pickerBase,
  model,
  maxFlop,
  cooldownMap,
  { requireIdle = false, maxAcceptableEscrow = 1.0, maxTokens = DEFAULT_MAX_TOKENS } = {}
) {
  const candidates = !model || model === "auto" ? AUTO_MODELS : [model];
  let bestFallback = null;

  for (const m of candidates) {
    const url = `${pickerBase}/pick?model=${encodeURIComponent(m)}&flop=${encodeURIComponent(String(maxFlop))}&maxTokens=${encodeURIComponent(String(maxTokens))}`;
    for (let i = 0; i < (candidates.length > 1 ? 2 : 5); i++) {
      let res;
      try {
        res = await fetch(url, { signal: AbortSignal.timeout(15000) });
      } catch {
        break;
      }
      if (!res.ok) break;
      const data = await res.json().catch(() => null);
      if (!data?.miner || !data?.endpoint) break;
      if (!/^https:\/\/[a-zA-Z0-9.-]+/.test(String(data.endpoint))) break;
      if (!data.model || data.model === "auto") data.model = m;

      const coolUntil = cooldownMap.get(data.miner) || 0;
      if (coolUntil > Date.now()) {
        await new Promise((r) => setTimeout(r, 800));
        continue;
      }
      if (requireIdle && typeof data.waiting === "number" && data.waiting > 0) {
        await new Promise((r) => setTimeout(r, 800));
        continue;
      }

      const minEscrow = Number(data.min_escrow_flop || 0);
      // 命中理想低托管（<= maxFlop，如 0.8~1.0 FLOP）直接返回！
      if (!Number.isFinite(minEscrow) || minEscrow <= maxFlop) {
        return data;
      }
      // 否则记录价格最低且在允许上限内的备选矿工，继续查下一个模型看有没有更便宜的
      if (minEscrow <= maxAcceptableEscrow) {
        if (!bestFallback || minEscrow < Number(bestFallback.min_escrow_flop || Infinity)) {
          bestFallback = data;
        }
      }
      break;
    }
  }

  if (bestFallback) return bestFallback;
  throw new Error(requireIdle ? "暂未抽到 waiting=0 的低托管空闲矿工" : `所有候选模型当前最低托管均超过上限(${maxAcceptableEscrow} FLOP)或矿工冷却中`);
}

async function findRecentOpenedChannels(rpcUrl, rpcTimeout, address, startBlock, span = 120) {
  if (!startBlock || !Number.isFinite(startBlock)) return [];
  const api = await connectFlopApi(rpcUrl, undefined, {
    timeoutMs: Math.max(15000, rpcTimeout),
    expectedGenesisHash: TESTNET_GENESIS,
  });
  const found = new Set();
  try {
    const latestBlock = (await api.rpc.chain.getHeader()).number.toNumber();
    const fromB = Math.max(1, startBlock - 5);
    const toB = Math.min(latestBlock, startBlock + span);
    for (let s = fromB; s <= toB; s += 15) {
      const batch = [];
      for (let b = s; b <= Math.min(toB, s + 14); b++) {
        batch.push(
          (async () => {
            const h = await api.rpc.chain.getBlockHash(b);
            const events = await api.query.system.events.at(h);
            for (const rec of events) {
              const { event } = rec;
              if (event.section === "computeChannel" && (event.method === "ForceOpenRequested" || event.method === "ChannelOpened")) {
                const str = JSON.stringify(event.data.toHuman());
                if (str.includes(address)) {
                  const m = str.match(/0x[0-9a-fA-F]{64}/);
                  if (m) found.add(m[0].toLowerCase());
                }
              }
            }
          })().catch(() => {})
        );
      }
      await Promise.all(batch);
    }
  } finally {
    await api.disconnect().catch(() => {});
  }
  return [...found];
}

function parseChannelValue(channelId, rawOpt) {
  if (!rawOpt || rawOpt.isNone) return null;
  const val = rawOpt.isSome ? rawOpt.unwrap() : rawOpt;
  const human = val.toHuman();
  const stateStr =
    typeof human.state === "string"
      ? human.state
      : human.state && typeof human.state === "object"
        ? Object.keys(human.state)[0]
        : String(human.state);
  return {
    channelId,
    agent: String(human.agent || ""),
    miner: String(human.miner || ""),
    state: stateStr,
    escrowAtoms: toBigIntSafe(val.escrow ?? human.escrow),
    openedAt: Number(toBigIntSafe(val.openedAt ?? human.openedAt)),
    maxDuration: Number(toBigIntSafe(val.sla?.maxDuration ?? human.sla?.maxDuration)),
  };
}

async function submitAndWaitFinalized(api, tx, pair, timeoutMs = 3 * 60 * 1000) {
  return new Promise((resolve, reject) => {
    let unsub = null;
    let done = false;
    const finish = (fn, val) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (unsub) {
        try {
          unsub();
        } catch {
          // ignore
        }
      }
      fn(val);
    };
    const timer = setTimeout(() => {
      finish(reject, new Error(`等待交易 finalized 超时（超过 ${Math.round(timeoutMs / 1000)} 秒）`));
    }, timeoutMs);

    tx.signAndSend(pair, (result) => {
      const { status, dispatchError, txHash } = result;
      if (status.isInvalid || status.isDropped || status.isUsurped) {
        finish(reject, new Error(`交易未上链 (${status.type})`));
        return;
      }
      if (status.isFinalized) {
        if (dispatchError) {
          let errText = dispatchError.toString();
          if (dispatchError.isModule) {
            try {
              const d = api.registry.findMetaError(dispatchError.asModule);
              errText = `${d.section}.${d.name}`;
            } catch {
              // ignore
            }
          }
          finish(reject, new Error(`链上执行失败: ${errText}`));
          return;
        }
        finish(resolve, { txHash: txHash.toHex(), blockHash: status.asFinalized.toHex() });
      }
    })
      .then((u) => {
        unsub = u;
        if (done && unsub) unsub();
      })
      .catch((err) => finish(reject, err));
  });
}

// 绘制精美边框卡片
function buildBox(title, lines, width, borderColor = C.cyan) {
  const innerW = Math.max(4, width - 2);
  const titlePart = title ? ` ${title} ` : "";
  const titleW = visualWidth(titlePart);
  const fillW = Math.max(0, innerW - 1 - titleW);
  const top = `${borderColor}╭─${C.reset}${C.bold}${titlePart}${C.reset}${borderColor}${"─".repeat(fillW)}╮${C.reset}`;
  const body = lines.map((line) => {
    const padded = padRightVisual(line, innerW - 2);
    return `${borderColor}│${C.reset} ${padded} ${borderColor}│${C.reset}`;
  });
  const bottom = `${borderColor}╰${"─".repeat(innerW)}╯${C.reset}`;
  return [top, ...body, bottom];
}

function mergeColumns(leftLines, rightLines, gap = 2) {
  const maxH = Math.max(leftLines.length, rightLines.length);
  const leftW = leftLines.length ? visualWidth(leftLines[0]) : 0;
  const rightW = rightLines.length ? visualWidth(rightLines[0]) : 0;
  const out = [];
  for (let i = 0; i < maxH; i++) {
    const l = leftLines[i] ?? " ".repeat(leftW);
    const r = rightLines[i] ?? " ".repeat(rightW);
    out.push(`${l}${" ".repeat(gap)}${r}`);
  }
  return out;
}

function progressBar(ratio, width = 20) {
  const clamped = Math.max(0, Math.min(1, ratio));
  const filled = Math.round(clamped * width);
  return `${C.brightCyan}${"█".repeat(filled)}${C.gray}${"░".repeat(width - filled)}${C.reset}`;
}

class AutopilotDashboard {
  constructor(opts, ks, password, pair) {
    this.opts = opts;
    this.ks = ks;
    this.password = password;
    this.pair = pair;
    this.state = loadState(ks.path);

    this.startedAt = Date.now();
    this.paused = false;
    this.quitting = false;
    this.busyAction = false;
    this.stage = opts.dryRun ? "只读预览 (DRY-RUN)" : "初始化中...";
    this.stageDetail = "正在连接官方 Testnet RPC";
    this.waitStartedAt = 0;
    this.waitUntil = 0;
    this.displayCountdownUntil = 0; // 用于 24h 冷却时保持显示真实总倒计时，同时允许每 10 分钟唤醒巡检卡单
    this.waitReason = "";
    this.wakeResolve = null;
    this.forceNeedSpend = false;
    this.manualReclaimRequested = false;
    this.chainRefreshing = false;
    this.lastReclaimCheckAt = 0;

    this.chain = {
      bestBlock: null,
      freeAtoms: null,
      freeFlop: 0,
      voucherAtoms: null,
      voucherFlop: 0,
      probeFeeAtoms: null,
      probeFeeFlop: null,
      feeMultiplier: null,
      updatedAt: 0,
      error: "",
    };

    this.openChannelsSummary = { count: 0, escrowAtoms: 0n };
    this.lastMiner = null;
    this.cooldownMap = new Map();
    this.minerFailCount = new Map();
    this.lastHighGasLogAt = 0;
    this.lastHighGasValue = 0;
    this.logs = [];
    this.altScreenActive = false;
    this.renderTimer = null;
  }

  addLog(level, msg, extra = null) {
    const t = new Date().toLocaleTimeString("zh-CN", { hour12: false });
    const singleLineMsg = String(msg ?? "").replace(/[\r\n]+/g, " ").replace(/\s{2,}/g, " ").trim();
    const icon =
      level === "ok"
        ? `${C.brightGreen}✅`
        : level === "warn"
          ? `${C.brightYellow}⏳`
          : level === "err"
            ? `${C.brightRed}❌`
            : level === "money"
              ? `${C.brightGreen}🎉`
              : `${C.cyan}•`;
    this.logs.push(`${C.gray}[${t}]${C.reset} ${icon}${C.reset} ${singleLineMsg}`);
    if (this.logs.length > 200) this.logs.shift();
    appendFileLog(level, singleLineMsg, extra);
    if (!this.opts.snapshot) this.render();
  }

  enterScreen() {
    if (this.opts.snapshot) return;
    process.stdout.write("\x1b[?1049h\x1b[?25l");
    this.altScreenActive = true;
  }

  leaveScreen() {
    if (this.renderTimer) {
      clearInterval(this.renderTimer);
      this.renderTimer = null;
    }
    if (process.stdin.isTTY && process.stdin.isRaw) {
      try {
        process.stdin.setRawMode(false);
      } catch {
        // ignore
      }
    }
    try {
      process.stdin.pause();
    } catch {
      // ignore
    }
    if (this.altScreenActive) {
      process.stdout.write("\x1b[?25h\x1b[?1049l");
      this.altScreenActive = false;
    }
  }

  render() {
    if (!this.altScreenActive && !this.opts.snapshot) return;
    const cols = Math.max(76, Math.min((process.stdout.columns || 110) - 1, 140));
    const rows = Math.max(24, process.stdout.rows || 32);
    const now = Date.now();
    const uptime = formatClock(now - this.startedAt);
    const clock = new Date().toLocaleString("zh-CN", { hour12: false });

    const modeBadge = this.opts.dryRun
      ? `${C.brightYellow}[DRY-RUN 只读]${C.reset}`
      : this.quitting
        ? `${C.brightRed}[正在退出]${C.reset}`
        : this.paused
          ? `${C.brightYellow}[已暂停]${C.reset}`
          : `${C.brightGreen}[全自动运行中]${C.reset}`;

    const headerLine1 = `${C.bold}${C.brightCyan}⚡ FLOP TESTNET AUTOPILOT${C.reset}  ${modeBadge}   ${C.dim}${CLI_PKG} | testnet | genesis ✅${C.reset}`;
    const headerLine2 = `${C.dim}运行时间: ${uptime}   当前时间: ${clock}   日志: ./autopilot.log${C.reset}`;
    const headerBox = buildBox("总控面板", [headerLine1, headerLine2], cols, C.brightCyan);

    // 左右双栏
    const gap = 2;
    const leftW = Math.floor((cols - gap) * 0.48);
    const rightW = cols - gap - leftW;

    const freeStr =
      this.chain.freeAtoms === null
        ? `${C.gray}读取中...${C.reset}`
        : `${C.bold}${C.brightGreen}${formatFlop(this.chain.freeAtoms)} FLOP${C.reset}`;
    const voucherStr =
      this.chain.voucherAtoms === null
        ? `${C.gray}读取中...${C.reset}`
        : `${C.bold}${C.brightCyan}${formatFlop(this.chain.voucherAtoms)}${C.reset}`;
    const overCliCap = this.chain.feeMultiplier !== null && this.chain.feeMultiplier > CLI_MAX_FEE_MULTIPLIER;
    const gasColor =
      this.chain.probeFeeFlop === null
        ? C.gray
        : this.chain.probeFeeFlop <= this.opts.starterMaxFee && !overCliCap
          ? C.brightGreen
          : this.chain.probeFeeFlop <= this.opts.normalMaxFee && !overCliCap
            ? C.brightYellow
            : C.brightRed;
    const multNote =
      this.chain.feeMultiplier !== null ? ` ${C.dim}(${this.chain.feeMultiplier.toFixed(1)}x)${C.reset}` : "";
    const gasStr =
      this.chain.probeFeeAtoms === null
        ? `${C.gray}--${C.reset}`
        : `${gasColor}${formatFlop(this.chain.probeFeeAtoms)} FLOP${C.reset}${multNote}`;
    const blockStr = this.chain.bestBlock ? `#${this.chain.bestBlock}` : "--";
    const stuckStr =
      this.openChannelsSummary.count > 0
        ? `${C.brightYellow}${this.openChannelsSummary.count} 条 (${formatFlop(this.openChannelsSummary.escrowAtoms, 2)} FLOP)${C.reset}`
        : `${C.green}0 条${C.reset}`;

    const leftLines = [
      `钱包地址 : ${C.white}${shortAddr(this.ks.address)}${C.reset}`,
      `可用余额 : ${freeStr}`,
      `Agent凭证: ${voucherStr}`,
      `区块/Gas : ${C.cyan}${blockStr}${C.reset} │ ${gasStr}`,
      `Gas 上限 : ${C.dim}推理 <= ${this.opts.normalMaxFee} (CLI≤50x) │ 退款 <= ${this.opts.reclaimMaxFee}${C.reset}`,
      `卡单通道 : ${stuckStr}`,
      `RPC 节点 : ${C.dim}${this.opts.rpc.replace(/^wss:\/\//, "")}${C.reset}`,
    ];

    // 右栏：自动状态机 & 倒计时
    const effectiveTarget = Math.max(this.waitUntil, this.displayCountdownUntil);
    const remainMs = Math.max(0, effectiveTarget - now);
    let countdownLine = `下次动作 : ${C.brightGreen}正在执行 / 就绪${C.reset}`;
    let barLine = `进度     : ${progressBar(this.busyAction ? 0.5 : 1, Math.max(12, Math.min(24, rightW - 18)))}`;
    if (this.paused) {
      countdownLine = `下次动作 : ${C.brightYellow}已暂停（按 p 恢复）${C.reset}`;
      barLine = `进度     : ${C.gray}[PAUSED]${C.reset}`;
    } else if (remainMs > 0) {
      const total = Math.max(1000, effectiveTarget - this.waitStartedAt);
      const ratio = 1 - remainMs / total;
      const eta = new Date(effectiveTarget).toLocaleTimeString("zh-CN", { hour12: false });
      countdownLine = `倒计时   : ${C.brightYellow}${formatClock(remainMs)}${C.reset} ${C.dim}(预计 ${eta})${C.reset}`;
      barLine = `进度     : ${progressBar(ratio, Math.max(12, Math.min(24, rightW - 18)))} ${C.dim}${Math.round(ratio * 100)}%${C.reset}`;
    }

    const nonceStr = this.state.pendingNonce ? `${C.yellow}${this.state.pendingNonce}${C.reset}` : `${C.dim}无待对账 nonce${C.reset}`;
    const minerStr = this.lastMiner
      ? `${C.cyan}${shortAddr(this.lastMiner.miner)}${C.reset} ${C.dim}(min ${this.lastMiner.min_escrow_flop ?? "?"} / w=${this.lastMiner.waiting ?? "?"})${C.reset}`
      : `${C.dim}尚未抽取${C.reset}`;

    let nextClaimStr = `${C.brightGreen}已就绪（冷却已过）${C.reset}`;
    if (this.forceNeedSpend) {
      nextClaimStr = `${C.brightYellow}需先推理消费 (>=0.5 FLOP)${C.reset}`;
    } else if (this.state.nextClaimAt > now) {
      const dt = new Date(this.state.nextClaimAt);
      const mdhm = `${String(dt.getMonth() + 1).padStart(2, "0")}/${String(dt.getDate()).padStart(2, "0")} ${String(dt.getHours()).padStart(2, "0")}:${String(dt.getMinutes()).padStart(2, "0")}`;
      nextClaimStr = `${C.cyan}${mdhm}${C.reset} ${C.dim}(余 ${formatClock(this.state.nextClaimAt - now)})${C.reset}`;
    }

    const rightLines = [
      `当前阶段 : ${C.bold}${C.white}${this.stage}${C.reset}`,
      `阶段说明 : ${C.dim}${this.stageDetail}${C.reset}`,
      countdownLine,
      barLine,
      `下次领水 : ${nextClaimStr}`,
      `领水Nonce: ${nonceStr}`,
      `最近矿工 : ${minerStr}`,
    ];

    const leftBox = buildBox("钱包与链上实时状态", leftLines, leftW, C.green);
    const rightBox = buildBox("自动引擎与倒计时", rightLines, rightW, C.magenta);
    const middle = mergeColumns(leftBox, rightBox, gap);

    // 统计栏
    const activeCooldowns = [...this.cooldownMap.values()].filter((t) => t > now).length;
    const s = this.state.stats;
    const statsLine =
      `领水: ${C.bold}${s.faucetAttempts}${C.reset}次 / ${C.bold}${C.brightGreen}${s.grantsLanded}${C.reset}到账  │  ` +
      `推理: ${C.bold}${C.brightCyan}${s.inferSettled}${C.reset}成 / ${C.bold}${s.inferFailed > 0 ? C.brightYellow : C.gray}${s.inferFailed}${C.reset}败  │  ` +
      `退款: ${C.bold}${s.channelsReclaimed}${C.reset}条  │  ` +
      `冷却矿工: ${C.bold}${activeCooldowns}${C.reset}`;
    const statsBox = buildBox("累计运行统计", [statsLine], cols, C.blue);

    // 日志框自动适配剩余高度
    const usedRows = headerBox.length + middle.length + statsBox.length + 3; // footer + borders
    const logContentRows = Math.max(5, rows - usedRows - 2);
    const visibleLogs = this.logs.slice(-logContentRows);
    while (visibleLogs.length < logContentRows) {
      visibleLogs.push("");
    }
    const logBox = buildBox("实时运行日志", visibleLogs, cols, C.gray);

    const footer = `${C.bgBlue}${C.white}${C.bold} 快捷键 ${C.reset}  ${C.cyan}[p]${C.reset} 暂停/恢复   ${C.cyan}[r]${C.reset} 刷新链上   ${C.cyan}[n]${C.reset} 跳过倒计时   ${C.cyan}[c]${C.reset} 检查退款   ${C.cyan}[q]${C.reset} 退出`;

    const frame = [...headerBox, ...middle, ...statsBox, ...logBox, footer].join("\n");
    if (this.opts.snapshot) {
      process.stdout.write(`${frame}\n`);
    } else {
      process.stdout.write(`\x1b[H\x1b[2J${frame}`);
    }
  }

  wakeNow() {
    this.waitUntil = 0;
    this.displayCountdownUntil = 0;
    if (this.wakeResolve) {
      const r = this.wakeResolve;
      this.wakeResolve = null;
      r();
    }
  }

  async waitSeconds(sec, reason, { displayUntil = 0 } = {}) {
    const ms = Math.max(1000, Math.ceil(sec * 1000));
    if (!displayUntil || this.displayCountdownUntil !== displayUntil) {
      this.waitStartedAt = Date.now();
    }
    this.waitUntil = Date.now() + ms;
    this.displayCountdownUntil = displayUntil;
    this.waitReason = reason;
    this.stageDetail = reason;
    this.render();

    while (!this.quitting && Date.now() < this.waitUntil) {
      await new Promise((resolve) => {
        const step = Math.min(1000, Math.max(100, this.waitUntil - Date.now()));
        const t = setTimeout(() => {
          this.wakeResolve = null;
          resolve();
        }, step);
        this.wakeResolve = () => {
          clearTimeout(t);
          resolve();
        };
      });
      if (this.paused && !this.quitting) {
        // 暂停时推迟到期时间，恢复后再继续
        this.waitUntil += 1000;
        if (this.displayCountdownUntil > 0) this.displayCountdownUntil += 1000;
      }
      if (!this.busyAction && !this.chainRefreshing && Date.now() - this.chain.updatedAt > CHAIN_REFRESH_INTERVAL_MS * 2) {
        this.refreshChain(true).catch(() => {});
      }
    }
    this.waitUntil = 0;
    if (Date.now() >= this.displayCountdownUntil) {
      this.displayCountdownUntil = 0;
    }
  }

  async refreshChain(silent = false) {
    if (this.chainRefreshing) return null;
    this.chainRefreshing = true;
    try {
      const data = await queryChainStatus(this.opts.rpc, this.opts.rpcTimeout, this.ks.address);
      this.chain = { ...data, error: "" };

      // 如果之前有一笔已受理但未 finalized 的领水，而链上余额已经涨了 >= 0.9 FLOP，自动确认到账并累加统计
      if (
        this.state.pendingNonce &&
        typeof this.state.pendingGrantBaselineFlop === "number" &&
        data.freeFlop >= this.state.pendingGrantBaselineFlop + 0.9
      ) {
        const gained = (data.freeFlop - this.state.pendingGrantBaselineFlop).toFixed(2);
        this.state.stats.grantsLanded += 1;
        this.state.pendingNonce = "";
        this.state.pendingGrantBaselineFlop = null;
        this.state.lastGrantAt = Date.now();
        this.state.nextClaimAt = Date.now() + 24 * 60 * 60 * 1000 + 2 * 60 * 1000;
        this.forceNeedSpend = false;
        saveState(this.state);
        this.addLog("money", `检测到领水已链上到账（+${gained} FLOP），当前可用余额 ${formatFlop(data.freeAtoms)} FLOP！`, {
          event: "faucet_landed_onchain",
          gainedFlop: Number(gained),
        });
      }

      if (!silent) {
        const multTxt = data.feeMultiplier !== null ? ` (${data.feeMultiplier.toFixed(1)}x)` : "";
        this.addLog(
          "info",
          `链上刷新完成：余额 ${formatFlop(data.freeAtoms)} FLOP | Voucher ${formatFlop(data.voucherAtoms)} | Gas ${formatFlop(data.probeFeeAtoms)} FLOP${multTxt}`
        );
      } else {
        this.render();
      }
      return data;
    } catch (err) {
      this.chain.error = err.message;
      if (!silent) this.addLog("warn", `链上查询暂时失败：${err.message}`);
      return null;
    } finally {
      this.chainRefreshing = false;
    }
  }

  async checkAndReclaimChannels(forceFullScan = false) {
    // 自动循环只做 O(1) 精确检查已记录的 knownStuckChannels（毫秒级，绝不自动扫全网数万条历史通道卡住流程）
    // 只有用户手动按 c 时才触发全网分页扫描（forceFullScan = true）
    const needFull = forceFullScan;
    if (!needFull && this.state.knownStuckChannels.length === 0) return;

    if (needFull) {
      this.lastReclaimCheckAt = Date.now();
    }

    this.stage = "检查卡单退款 (RECLAIM)";
    this.stageDetail = needFull ? "手动全量扫描本钱包所有 Open 通道..." : `检查已记录的 ${this.state.knownStuckChannels.length} 条待观察通道...`;
    this.busyAction = true;
    this.render();

    let api;
    try {
      api = await connectFlopApi(this.opts.rpc, undefined, {
        timeoutMs: Math.max(15000, this.opts.rpcTimeout),
        expectedGenesisHash: TESTNET_GENESIS,
      });
      const currentBlock = (await api.rpc.chain.getHeader()).number.toNumber();
      let freeAtoms = (await api.query.system.account(this.ks.address)).data.free.toBigInt();

      const openList = [];
      if (needFull) {
        let startKey;
        let scanned = 0;
        const seen = new Set();
        let scanRetries = 0;
        while (!this.quitting) {
          try {
            if (!api || !api.isConnected) {
              if (api) await api.disconnect().catch(() => {});
              api = await connectFlopApi(this.opts.rpc, undefined, {
                timeoutMs: Math.max(15000, this.opts.rpcTimeout),
                expectedGenesisHash: TESTNET_GENESIS,
              });
            }
            const page = await api.query.computeChannel.channels.entriesPaged({
              args: [],
              pageSize: 500,
              startKey,
            });
            scanRetries = 0;
            if (!page.length) break;
            for (const [k, raw] of page) {
              const cid = k.args[0].toHex().toLowerCase();
              if (seen.has(cid)) continue;
              seen.add(cid);
              scanned += 1;
              const ch = parseChannelValue(cid, raw);
              if (ch && ch.agent === this.ks.address && ch.state === "Open") openList.push(ch);
            }
            this.stageDetail = `扫描 Open 通道中（已扫 ${scanned} 条，找到 ${openList.length} 条）...`;
            this.render();
            if (page.length < 500) break;
            startKey = page[page.length - 1][0].toHex();
          } catch (scanErr) {
            scanRetries += 1;
            if (scanRetries > 12 || this.quitting) throw scanErr;
            this.stageDetail = `RPC 断连，从第 ${scanned} 条断点自动续扫（重试 ${scanRetries}/12）...`;
            this.render();
            if (api) await api.disconnect().catch(() => {});
            api = null;
            await new Promise((r) => setTimeout(r, 2500));
          }
        }
        if (this.quitting) return;
        // 若主连接在续扫过程中重连过，确保 api 可用并同步最新区块与余额
        if (!api || !api.isConnected) {
          api = await connectFlopApi(this.opts.rpc, undefined, {
            timeoutMs: Math.max(15000, this.opts.rpcTimeout),
            expectedGenesisHash: TESTNET_GENESIS,
          });
        }
      } else {
        const stillOpen = [];
        for (const cid of this.state.knownStuckChannels) {
          const raw = await api.query.computeChannel.channels(cid);
          const ch = parseChannelValue(cid, raw);
          if (ch && ch.agent === this.ks.address && ch.state === "Open") {
            openList.push(ch);
            stillOpen.push(cid);
          }
        }
        this.state.knownStuckChannels = stillOpen;
        saveState(this.state);
      }

      const totalEscrow = openList.reduce((acc, c) => acc + c.escrowAtoms, 0n);
      this.openChannelsSummary = { count: openList.length, escrowAtoms: totalEscrow };
      this.render();

      if (openList.length === 0) {
        if (forceFullScan) this.addLog("info", "通道检查完成：当前没有卡在 Open 的通道。");
        return;
      }

      const maxFeeAtoms = BigInt(Math.round(this.opts.reclaimMaxFee * 1e6)) * 10n ** 12n;

      for (const ch of openList) {
        const expireBlock = ch.openedAt + ch.maxDuration;
        if (currentBlock <= expireBlock) {
          const remainMin = Math.ceil((expireBlock - currentBlock) / 60);
          this.addLog("info", `Open 通道 ${ch.channelId.slice(0, 12)}... 尚未过期（剩余约 ${remainMin} 分钟）`);
          continue;
        }
        const tx = api.tx.computeChannel.timeout(ch.channelId);
        const feeAtoms = (await tx.paymentInfo(this.ks.address)).partialFee.toBigInt();
        if (feeAtoms >= freeAtoms || feeAtoms > maxFeeAtoms || feeAtoms >= ch.escrowAtoms) {
          this.addLog(
            "warn",
            `过期通道 ${ch.channelId.slice(0, 12)}... 实时 gas=${formatFlop(feeAtoms)} FLOP 不满足安全条件，暂不提交`
          );
          continue;
        }
        if (this.opts.dryRun || !this.pair) {
          this.addLog("info", `[DRY-RUN] 可退款通道 ${ch.channelId.slice(0, 12)}... 托管 ${formatFlop(ch.escrowAtoms, 2)} FLOP，gas ${formatFlop(feeAtoms)}`);
          continue;
        }

        this.addLog("info", `正在对过期通道 ${ch.channelId.slice(0, 12)}... 提交 timeout 退款（预计退回 ${formatFlop(ch.escrowAtoms, 2)} FLOP）...`);
        const receipt = await submitAndWaitFinalized(api, tx, this.pair);
        this.state.stats.channelsReclaimed += 1;
        this.state.knownStuckChannels = this.state.knownStuckChannels.filter((id) => id !== ch.channelId);
        saveState(this.state);
        freeAtoms = (await api.query.system.account(this.ks.address)).data.free.toBigInt();
        this.chain.freeAtoms = freeAtoms;
        this.chain.freeFlop = flopToNumber(freeAtoms);
        this.openChannelsSummary = {
          count: Math.max(0, this.openChannelsSummary.count - 1),
          escrowAtoms: this.openChannelsSummary.escrowAtoms > ch.escrowAtoms ? this.openChannelsSummary.escrowAtoms - ch.escrowAtoms : 0n,
        };
        this.addLog("ok", `通道退款成功！tx=${receipt.txHash.slice(0, 14)}... 当前可用余额 ${formatFlop(freeAtoms)} FLOP`);
      }
    } catch (err) {
      this.addLog("warn", `通道退款检查出错：${err.message}`);
    } finally {
      if (api) await api.disconnect().catch(() => {});
      this.busyAction = false;
      this.render();
    }
  }

  async runFaucetStep() {
    if (Date.now() < this.state.nextClaimAt) {
      const remainSec = Math.ceil((this.state.nextClaimAt - Date.now()) / 1000);
      // 每次最多休眠 10 分钟，唤醒后主循环会巡检卡单通道/最新余额，同时面板保持显示完整 24h 倒计时
      const chunkSec = Math.min(remainSec, 10 * 60);
      this.stage = "24h 冷却等待 (COOLDOWN)";
      await this.waitSeconds(chunkSec, "等待水龙头 24 小时冷却结束自动再领（每 10 分钟巡检一次卡单）", {
        displayUntil: this.state.nextClaimAt,
      });
      return;
    }

    this.stage = "自动领水 (CLAIM)";
    this.stageDetail = this.state.pendingNonce
      ? `复用原 nonce=${this.state.pendingNonce} 发起对账/领取...`
      : "正在向官方水龙头发起领取请求...";
    this.busyAction = true;
    this.state.stats.faucetAttempts += 1;
    saveState(this.state);
    this.render();

    const args = [
      "--yes",
      CLI_PKG,
      "--network",
      NETWORK,
      "--keystore",
      this.ks.path,
      "--password-env",
      "FLOP_PW",
      "faucet",
      "request",
      "--endpoint",
      FAUCET_ENDPOINT,
      "--json",
    ];
    if (this.state.pendingNonce) {
      args.push("--nonce", String(this.state.pendingNonce));
    }

    const res = await spawnAsync("npx", args, { FLOP_PW: this.password }, 3 * 60 * 1000);
    this.busyAction = false;

    if (res.timedOut) {
      this.addLog("warn", "领水请求超时（>3分钟），若此前已有 nonce 将保留对账，3 分钟后重试", {
        event: "faucet_timeout",
        nonce: this.state.pendingNonce,
      });
      await this.waitSeconds(RECONCILE_WAIT_SEC, "领水请求超时，等待 3 分钟后重试");
      return;
    }

    const outJson = parseJsonOutput(res.stdout);
    const errJson = parseJsonOutput(res.stderr);

    if (res.status === 0 && outJson) {
      if (outJson.finalized) {
        const nonceTs = Number(outJson.nonce || this.state.pendingNonce || 0);
        const isHistoricalReconcile =
          Number.isFinite(nonceTs) && nonceTs > 1e12 && Date.now() - nonceTs > 2 * 60 * 60 * 1000;
        this.state.pendingNonce = "";
        this.state.pendingGrantBaselineFlop = null;
        this.state.lastGrantAt = isHistoricalReconcile ? nonceTs : Date.now();
        this.state.nextClaimAt = isHistoricalReconcile
          ? Math.max(this.state.nextClaimAt, nonceTs + 24 * 60 * 60 * 1000 + 2 * 60 * 1000)
          : Date.now() + 24 * 60 * 60 * 1000 + 2 * 60 * 1000;
        this.state.stats.grantsLanded += 1;
        this.forceNeedSpend = false;
        saveState(this.state);
        this.addLog(
          "money",
          isHistoricalReconcile
            ? `历史领水对账已确认（${outJson.amount ?? "?"} FLOP），将立即检查今日新额度！`
            : `领水成功并已确认！获得 ${outJson.amount ?? "?"} FLOP | tx=${String(outJson.tx_hash || "").slice(0, 14)}...`,
          {
            event: "faucet_success",
            historical: isHistoricalReconcile,
            amount: outJson.amount,
            tx_hash: outJson.tx_hash,
            nonce: outJson.nonce,
          }
        );
        await this.refreshChain(false);
        return;
      }

      if (outJson.nonce) {
        this.state.pendingNonce = String(outJson.nonce);
        this.state.pendingGrantBaselineFlop = this.chain.freeFlop;
        saveState(this.state);
      }
      this.addLog("warn", `领水已受理但尚未 finalized，保留原 nonce=${this.state.pendingNonce} 复查`);
      await this.waitSeconds(RECONCILE_WAIT_SEC, "等待链上确认后复用原 nonce 复查");
      return;
    }

    const errObj = errJson || outJson;
    const rawMsg = [errObj?.message, res.stderr, res.stdout].filter(Boolean).join("\n").trim();
    const code = String(errObj?.code || "");
    const reason = String(errObj?.reason || "");
    const returnedNonce = errObj?.nonce ? String(errObj.nonce) : "";
    const retryAfter = Number(errObj?.retry_after_seconds);
    const retryAfterSec = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : 0;

    if (/unable to decode|bad password|passphrase|invalid keystore/i.test(rawMsg)) {
      this.addLog("err", "钱包密码错误或 keystore 解密失败，自动暂停！");
      this.paused = true;
      return;
    }

    // 1. 结果未知 / indexer unavailable -> 保留原 nonce 对账，不换新签名
    if (
      code === "FAUCET_OUTCOME_UNKNOWN" ||
      /indexer.*unavailable|indexer_unavailable|still processing|in flight|timeout|ECONNRESET/i.test(`${reason} ${rawMsg}`)
    ) {
      if (returnedNonce) {
        this.state.pendingNonce = returnedNonce;
        saveState(this.state);
      }
      const w = Math.max(RECONCILE_WAIT_SEC, retryAfterSec);
      this.addLog("warn", `可能仍在处理或 indexer unavailable，保留原 nonce=${this.state.pendingNonce || "无"} 复查`, {
        event: "faucet_reconcile",
        code,
        reason,
        nonce: this.state.pendingNonce,
        message: (errObj?.message || rawMsg).slice(0, 500),
      });
      await this.waitSeconds(w, "保留原 nonce 等待复查对账");
      return;
    }

    // 2. 403 agent_spend_missing -> 需要先花 >= 0.5 FLOP 推理
    if (reason === "agent_spend_missing" || /agent_spend_missing/i.test(rawMsg)) {
      this.forceNeedSpend = true;
      this.state.pendingNonce = "";
      saveState(this.state);
      this.addLog("warn", "水龙头提示 agent_spend_missing（需先完成 >= 0.5 FLOP 已结算推理），自动切回检查余额/推理");
      await this.refreshChain(true);
      if (this.chain.freeFlop < 0.9) {
        await this.checkAndReclaimChannels(true);
        await this.waitSeconds(10 * 60, "余额不足 0.9 FLOP，10 分钟后再检查卡单或状态");
      }
      return;
    }

    // 3. 503 faucet_busy / 排队满 -> 官方确认未扣款未进队列，按服务端 retry_after_seconds（保底 45s + 抖动）重试
    if (
      reason === "faucet_busy" ||
      (errObj?.status === 503 && /queue.*full|queue_full|claim queue|faucet_busy|service unavailable/i.test(`${reason} ${rawMsg}`))
    ) {
      // faucet_busy 明确未入队未出币；清空 pendingNonce 让 45 秒后的新 Date.now() 自然递增且不绕过 /limits 预检
      if (this.state.pendingNonce) {
        this.state.pendingNonce = "";
        this.state.pendingGrantBaselineFlop = null;
        saveState(this.state);
      }
      const w = Math.max(BUSY_MIN_WAIT_SEC, retryAfterSec) + randomJitter(5, 15);
      this.addLog("warn", `503 水龙头排队满（faucet_busy，retry_after=${retryAfterSec || "?"}s），等待 ${formatClock(w * 1000)} 后重试`, {
        event: "faucet_busy",
        status: errObj?.status,
        reason,
        retryAfterSec,
        waitSec: w,
      });
      await this.waitSeconds(w, "水龙头队列已满，按官方建议间隔排队重试");
      return;
    }

    // 3b. 预检 /limits 阶段遇到 502/503/504 等临时网关抖动（nothing was sent to the faucet）-> 不必傻等 20 分钟，按约 60s 重试
    if (
      code === "FAUCET_UNAVAILABLE" &&
      /failed before any claim was sent|nothing was sent to the faucet/i.test(rawMsg)
    ) {
      const m = rawMsg.match(/retry after\s+(\d+)\s*s/i);
      const parsedSec = m ? Number(m[1]) : 0;
      const w = Math.max(60, retryAfterSec, Number.isFinite(parsedSec) ? parsedSec : 0) + randomJitter(5, 15);
      this.addLog("warn", `水龙头 /limits 临时网关抖动（未发单），等待 ${formatClock(w * 1000)} 后重试`, {
        event: "faucet_limits_transient",
        code,
        waitSec: w,
        message: (errObj?.message || rawMsg).slice(0, 400),
      });
      await this.waitSeconds(w, "水龙头 /limits 临时 502/503 抖动，约 1 分钟后重试");
      return;
    }

    // 4. 钱包或 IP 24h 冷却
    if (reason === "agent_daily_cap" || reason === "ip_cooldown" || /ip_cooldown/i.test(rawMsg)) {
      const nextEligibleMs = errObj?.next_eligible_at ? Date.parse(errObj.next_eligible_at) : NaN;
      const targetAt = Number.isFinite(nextEligibleMs)
        ? nextEligibleMs + 60 * 1000
        : Date.now() + Math.max(RATE_LIMIT_WAIT_SEC, retryAfterSec) * 1000;
      this.state.nextClaimAt = targetAt;
      saveState(this.state);
      const w = Math.max(60, Math.ceil((targetAt - Date.now()) / 1000));
      const chunkSec = Math.min(w, 10 * 60);
      this.addLog("warn", `触发 24h 冷却（${reason || "cooldown"}），将于 ${new Date(targetAt).toLocaleString("zh-CN", { hour12: false })} 自动再试`);
      this.stage = "24h 冷却等待 (COOLDOWN)";
      await this.waitSeconds(chunkSec, "等待 24 小时冷却结束后自动领水（每 10 分钟巡检一次卡单）", {
        displayUntil: targetAt,
      });
      return;
    }

    // 5. transfer_failed / nonce_reused -> 清旧 nonce
    if (reason === "transfer_failed" || reason === "transfer_preparation_failed" || reason === "nonce_reused") {
      this.state.pendingNonce = "";
      saveState(this.state);
      this.addLog("warn", `收到 ${reason}，已重置 nonce，20 分钟后重试`);
      await this.waitSeconds(RATE_LIMIT_WAIT_SEC, "重置 nonce 后等待重试");
      return;
    }

    // 6. 429 / daily_cap / FAUCET_NOT_OPEN / 其余可重试错误 -> 等 20 分钟
    if (returnedNonce && code !== "FAUCET_NOT_OPEN") {
      this.state.pendingNonce = returnedNonce;
      saveState(this.state);
    }
    const w = Math.max(RATE_LIMIT_WAIT_SEC, retryAfterSec);
    this.addLog("warn", `领水暂未成功（${code || reason || "error"}）：${(errObj?.message || rawMsg).slice(0, 90)}`, {
      event: "faucet_error",
      code,
      reason,
      status: errObj?.status,
      retryAfterSec,
      nonce: this.state.pendingNonce,
      raw: rawMsg.slice(0, 800),
    });
    await this.waitSeconds(w, "限流或额度已满，等待 20 分钟后重试");
  }

  decideSpendAmount(freeFlop) {
    // 预留开通道所需的实时网络费缓冲（约为 timeout 基准费的 1.35 倍，至少 0.15 FLOP），避免 FundsUnavailable
    const gasBuffer = Math.max(0.15, (this.chain.probeFeeFlop || 0) * 1.35);

    if (this.opts.spendFlop !== null && Number.isFinite(this.opts.spendFlop) && this.opts.spendFlop > 0) {
      if (freeFlop >= this.opts.minFree + gasBuffer + this.opts.spendFlop) {
        return { spend: this.opts.spendFlop, starterProtect: false };
      }
      return { spend: 0, starterProtect: false };
    }

    const spendable = Math.floor((freeFlop - this.opts.minFree - gasBuffer) * 10) / 10;
    if (spendable >= 1.0) {
      const highGasMode = this.chain.probeFeeFlop !== null && this.chain.probeFeeFlop > HIGH_GAS_SPEND_THRESHOLD;
      if (highGasMode) {
        // 高 Gas 期自动提高单笔托管到 5 FLOP（余额不足 5 时用尽可用额度），大幅摊薄手续费占比并做大下次 2x 领水
        const target = Math.floor(Math.min(HIGH_GAS_SPEND_FLOP, spendable) * 10) / 10;
        return { spend: Math.max(1.0, target), starterProtect: false };
      }
      // 低 Gas 期贴底线 1.0 FLOP + 1024-token 长推理，最大化每 FLOP 的真实算力 G_n 产出
      return { spend: 1.0, starterProtect: false };
    }
    // 首笔 1 FLOP 破冰保护仅在全新零 Voucher 钱包或服务端明确报 agent_spend_missing 时触发，避免老钱包误穿 1.2 FLOP 底线
    if (freeFlop >= 0.9 && ((this.chain.voucherFlop === 0 && freeFlop < 1.35) || this.forceNeedSpend)) {
      return { spend: 0.8, starterProtect: true };
    }
    return { spend: 0, starterProtect: false };
  }

  async runInferenceStep(plan) {
    const starterProtect = plan.starterProtect || this.chain.freeFlop < 1.5;
    const feeLimit = starterProtect ? this.opts.starterMaxFee : this.opts.normalMaxFee;

    const overUserGas = this.chain.probeFeeFlop !== null && this.chain.probeFeeFlop > feeLimit;
    const overCliCap = this.chain.feeMultiplier !== null && this.chain.feeMultiplier > CLI_MAX_FEE_MULTIPLIER;

    if (overUserGas || overCliCap) {
      // 高 Gas 暂停推理期间，领水不需要付 Gas！若 24h 冷却已过（或有待对账 nonce），趁机顺手先把今日水龙头领了，不白白浪费每日额度！
      if ((Date.now() >= this.state.nextClaimAt || this.state.pendingNonce) && !this.forceNeedSpend) {
        const reasonTxt = overUserGas
          ? `${formatFlop(this.chain.probeFeeAtoms)} > ${feeLimit}`
          : `${this.chain.feeMultiplier.toFixed(1)}x > 50x`;
        this.addLog(
          "info",
          `高 Gas 暂停推理中（${reasonTxt}），顺手检查/领取水龙头（领水免 Gas）...`
        );
        await this.runFaucetStep();
        return;
      }

      const cliCapOnly = !overUserGas && overCliCap;
      this.stage = cliCapOnly ? "等待跌破 CLI 50x" : "高 Gas 保护等待";
      const curFee = this.chain.probeFeeFlop ?? 0;
      const now = Date.now();
      const bigDelta =
        this.lastHighGasValue > 0 && Math.abs(curFee - this.lastHighGasValue) / this.lastHighGasValue >= 0.2;
      if (!this.lastHighGasLogAt || now - this.lastHighGasLogAt >= HIGH_GAS_LOG_INTERVAL_MS || bigDelta) {
        this.lastHighGasLogAt = now;
        this.lastHighGasValue = curFee;
        if (cliCapOnly) {
          this.addLog(
            "warn",
            `🛡️ 官方 CLI 50x 保护：当前费率 ${this.chain.feeMultiplier.toFixed(1)}x > 50x（Gas ${formatFlop(this.chain.probeFeeAtoms)} <= ${feeLimit}），每 30 秒复查，跌破 50x 立即发单`
          );
        } else {
          const multTxt = this.chain.feeMultiplier !== null ? ` (${this.chain.feeMultiplier.toFixed(1)}x)` : "";
          this.addLog(
            "warn",
            `🛡️ ${starterProtect ? "首笔 1 FLOP 保护" : "高 gas 保护"}：当前基准 gas=${formatFlop(this.chain.probeFeeAtoms)} FLOP${multTxt} > ${feeLimit}，暂停发单（每 3 分钟复查）`
          );
        }
      }
      if (cliCapOnly) {
        await this.waitSeconds(
          CLI_CEILING_WAIT_SEC,
          `费率 ${this.chain.feeMultiplier.toFixed(1)}x > 官方 CLI 50x，30 秒后复查抢窗口`
        );
      } else {
        await this.waitSeconds(
          HIGH_GAS_WAIT_SEC,
          `基准 Gas ${formatFlop(this.chain.probeFeeAtoms)} > ${feeLimit} FLOP，等待低峰回落`
        );
      }
      return;
    }
    this.lastHighGasLogAt = 0;
    this.lastHighGasValue = 0;

    this.stage = "挑选矿工 (PICK)";
    this.stageDetail = starterProtect ? "首笔保护：筛选 waiting=0 且低托管矿工..." : "正在查询在线公网矿工...";
    this.busyAction = true;
    this.render();

    // 余额充足时，若所有模型都涨价，也允许自动兜底接 <= max(4, plan.spend) FLOP 的矿工（始终守住 minFree + gasBuffer 底线）
    const gasBuffer = Math.max(0.15, (this.chain.probeFeeFlop || 0) * 1.35);
    const maxSafeSpend = starterProtect
      ? Math.min(1.0, Math.max(0.8, this.chain.freeFlop - 0.15))
      : Math.min(Math.max(4.0, plan.spend), Math.max(1.0, this.chain.freeFlop - this.opts.minFree - gasBuffer));

    let picked;
    try {
      picked = await pickReadyMiner(this.opts.pickerBase, this.opts.model, plan.spend, this.cooldownMap, {
        requireIdle: starterProtect,
        maxAcceptableEscrow: maxSafeSpend,
        maxTokens: this.opts.maxTokens,
      });
      this.lastMiner = picked;
    } catch (err) {
      this.busyAction = false;
      this.addLog("warn", `挑选矿工暂未成功：${err.message}`);
      await this.waitSeconds(45, "45 秒后重新筛选在线矿工");
      return;
    }

    const minEscrow = Number(picked.min_escrow_flop || 0);
    let actualSpend = plan.spend;
    if (Number.isFinite(minEscrow) && minEscrow > actualSpend) {
      if (minEscrow <= maxSafeSpend) {
        actualSpend = minEscrow;
      } else {
        this.busyAction = false;
        this.addLog("warn", `矿工最低托管 ${minEscrow} FLOP 偏高（安全上限 ${maxSafeSpend.toFixed(2)} FLOP），等待 60 秒重抽`);
        await this.waitSeconds(60, "等待低托管矿工出现");
        return;
      }
    }

    // 仅在执行 session run 时优先使用矿工目录返回的配套直连 wss:// RPC（避开官方公共节点的 Cloudflare WS 长连接踢断；官方 CLI --network testnet 仍会强制校验官方 Genesis Hash）
    const pickedRpc =
      typeof picked.rpc === "string" && /^wss:\/\/[a-zA-Z0-9.-]+/.test(picked.rpc) ? picked.rpc : "";
    const sessionRpc = this.opts.rpc === DEFAULT_RPC && pickedRpc ? pickedRpc : this.opts.rpc;

    const promptText = pickRichPrompt();
    this.stage = "执行推理 (INFER)";
    this.stageDetail = `矿工 ${shortAddr(picked.miner)} | 托管 ${actualSpend} FLOP | ${picked.model} (${this.opts.maxTokens}t)`;
    this.addLog(
      "info",
      `发起推理：矿工 ${shortAddr(picked.miner)} | ${picked.model} | 托管 ${actualSpend} FLOP | maxTokens=${this.opts.maxTokens} | w=${picked.waiting ?? "?"}`
    );
    const openStartBlock = this.chain.bestBlock;

    const args = [
      "--yes",
      CLI_PKG,
      "--network",
      NETWORK,
      "--rpc",
      sessionRpc,
      "--rpc-timeout",
      String(this.opts.rpcTimeout),
      "--keystore",
      this.ks.path,
      "--password-env",
      "FLOP_PW",
      "session",
      "run",
      "--via",
      "force",
      "--miner",
      picked.miner,
      "--endpoint",
      picked.endpoint,
      "--model",
      picked.model || this.opts.model,
      "--max-flop",
      String(actualSpend),
      "--max-duration",
      "1200",
      "--max-tokens",
      String(this.opts.maxTokens),
      "--prompt",
      promptText,
      "--json",
    ];

    // 测试网实际出块约 1.39s/块，1200 块通道寿命约 28~29 分钟，因此硬超时设为 30 分钟绝不误杀慢单
    const res = await spawnAsync("npx", args, { FLOP_PW: this.password }, 30 * 60 * 1000);
    this.busyAction = false;

    const outJson = parseJsonOutput(res.stdout);
    const errJson = parseJsonOutput(res.stderr);
    const rawMsg = [errJson?.message, res.stderr, res.stdout].filter(Boolean).join("\n").trim();

    if (/unable to decode|bad password|passphrase|invalid keystore/i.test(rawMsg)) {
      this.addLog("err", "钱包密码错误，自动暂停！");
      this.paused = true;
      return;
    }

    if (errJson?.code === "FEE_MULTIPLIER_EXCEEDED" || /FEE_MULTIPLIER_EXCEEDED|exceeds ceiling/i.test(rawMsg)) {
      this.addLog("warn", "官方 CLI 50x 费率保护拦下（未开通道、不扣费），30 秒后复查重试", {
        event: "infer_fee_ceiling",
        miner: picked.miner,
        code: errJson?.code || "FEE_MULTIPLIER_EXCEEDED",
      });
      await this.refreshChain(true);
      await this.waitSeconds(CLI_CEILING_WAIT_SEC, "等待链上费率跌破官方 CLI 50x 上限");
      return;
    }

    const settled =
      res.status === 0 && outJson && Boolean(outJson.reply) && Boolean(outJson.settle_tx) && outJson.cooperative === true;

    if (settled) {
      this.state.stats.inferSettled += 1;
      this.forceNeedSpend = false;
      this.minerFailCount.delete(picked.miner);
      saveState(this.state);
      const replyPreview = String(outJson.reply || "").replace(/\s+/g, " ").trim().slice(0, 36);
      const compTokens = outJson.completion_tokens ?? "?";
      const finishReason = outJson.finish_reason ?? "?";
      this.addLog(
        "ok",
        `推理已结算！tokens=${compTokens}(${finishReason}) | tx=${String(outJson.settle_tx).slice(0, 12)}... | "${replyPreview}..."`,
        {
          event: "infer_settled",
          miner: picked.miner,
          endpoint: picked.endpoint,
          model: picked.model,
          spendFlop: actualSpend,
          maxTokens: this.opts.maxTokens,
          completion_tokens: outJson.completion_tokens ?? null,
          finish_reason: outJson.finish_reason ?? null,
          channel: outJson.channel,
          settle_tx: outJson.settle_tx,
          verified_turns: outJson.verified_turns,
        }
      );
      await this.refreshChain(false);
      await this.waitSeconds(15, "推理成功，15 秒后评估下一轮");
    } else {
      this.state.stats.inferFailed += 1;
      const failStreak = (this.minerFailCount.get(picked.miner) || 0) + 1;
      this.minerFailCount.set(picked.miner, failStreak);
      const coolMin = MINER_COOLDOWN_STEPS_MIN[Math.min(failStreak - 1, MINER_COOLDOWN_STEPS_MIN.length - 1)];
      this.cooldownMap.set(picked.miner, Date.now() + coolMin * 60 * 1000);
      const stuckChannel = errJson?.channel || outJson?.channel || null;
      const recoveredIds = [];
      if (stuckChannel && /^0x[0-9a-fA-F]{64}$/.test(stuckChannel)) {
        recoveredIds.push(stuckChannel.toLowerCase());
      } else if (openStartBlock) {
        // 超时/断连未返回 JSON 时，用 5 秒精确区块窗口查事件捞出通道 ID（绝不扫全网百万条历史通道！）
        const foundIds = await findRecentOpenedChannels(this.opts.rpc, this.opts.rpcTimeout, this.ks.address, openStartBlock, 220).catch(
          () => []
        );
        recoveredIds.push(...foundIds);
      }
      for (const norm of recoveredIds) {
        if (!this.state.knownStuckChannels.includes(norm)) {
          this.state.knownStuckChannels.push(norm);
        }
      }
      saveState(this.state);
      const trackedNote =
        recoveredIds.length > 0 ? `（已自动锁定通道 ${recoveredIds[0].slice(0, 12)}... 到期低 Gas 自动退款）` : "";
      this.addLog("warn", `推理未结算，矿工 ${shortAddr(picked.miner)} 连败 ${failStreak} 次冷却 ${coolMin} 分钟${trackedNote}`, {
        event: "infer_failed",
        miner: picked.miner,
        endpoint: picked.endpoint,
        spendFlop: actualSpend,
        failStreak,
        cooldownMinutes: coolMin,
        channel: recoveredIds[0] || stuckChannel,
        code: errJson?.code || null,
        exitStatus: res.status,
        raw: rawMsg.slice(0, 800),
      });
      await this.refreshChain(true);
      await this.waitSeconds(30, "30 秒后换矿工重试");
    }
  }

  setupKeyboard() {
    if (this.opts.snapshot || !process.stdin.isTTY) return;
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding("utf8");

    process.stdin.on("data", (key) => {
      if (key === "\u0003" || key === "q" || key === "Q") {
        if (this.quitting) {
          this.leaveScreen();
          process.exit(130);
        }
        this.quitting = true;
        this.addLog("warn", this.busyAction ? "收到退出指令：等待当前操作完成后安全退出（再按一次 q/Ctrl+C 强退）" : "正在退出...");
        this.wakeNow();
        if (!this.busyAction) {
          this.leaveScreen();
          process.exit(0);
        }
        return;
      }

      if (key === "p" || key === "P") {
        this.paused = !this.paused;
        this.addLog("info", this.paused ? "已手动暂停自动引擎（按 p 恢复）" : "已恢复自动引擎运行");
        if (!this.paused) this.wakeNow();
        return;
      }

      if (key === "r" || key === "R") {
        this.addLog("info", "手动触发链上状态刷新...");
        this.refreshChain(false).catch(() => {});
        return;
      }

      if (key === "n" || key === "N") {
        if (!this.busyAction && !this.paused) {
          this.addLog("info", "手动跳过当前倒计时，立即执行下一轮...");
          this.wakeNow();
        }
        return;
      }

      if (key === "c" || key === "C") {
        if (this.opts.dryRun) {
          if (!this.busyAction) {
            this.addLog("info", "手动触发全量卡单通道扫描（只读预览）...");
            this.checkAndReclaimChannels(true).catch(() => {});
          }
          return;
        }
        this.manualReclaimRequested = true;
        this.addLog("info", this.busyAction ? "已预约：当前操作结束后立即全量扫描卡单通道..." : "立即触发全量卡单通道扫描与退款检查...");
        if (!this.busyAction && !this.paused) this.wakeNow();
      }
    });

    process.stdout.on("resize", () => this.render());
  }

  async start() {
    this.enterScreen();
    this.setupKeyboard();
    if (!this.opts.snapshot) {
      this.renderTimer = setInterval(() => this.render(), 1000);
    }

    this.addLog("info", "FLOP Testnet 全自动可视化引擎已启动（官方 CLI + SDK + genesis 校验）");
    await this.refreshChain(false);

    if (this.opts.dryRun) {
      try {
        this.lastMiner = await pickReadyMiner(this.opts.pickerBase, this.opts.model, 0.8, this.cooldownMap, {
          requireIdle: true,
        });
        this.addLog(
          "ok",
          `[DRY-RUN] 预选空闲矿工 ${shortAddr(this.lastMiner.miner)} (${this.lastMiner.endpoint}, min=${this.lastMiner.min_escrow_flop} FLOP)`
        );
      } catch (err) {
        this.addLog("warn", `[DRY-RUN] 预选矿工失败：${err.message}`);
      }
      this.stage = "只读预览 (DRY-RUN)";
      this.stageDetail = "按 r 刷新链上状态，按 q 退出";
      this.render();

      if (this.opts.snapshot) return;
      // 保持交互预览直到用户按 q
      while (!this.quitting) {
        await this.waitSeconds(30, "只读模式：每 30 秒自动刷新链上数据（按 q 退出）");
        if (!this.quitting) await this.refreshChain(true);
      }
      this.leaveScreen();
      return;
    }

    // 主自动闭环
    while (!this.quitting) {
      if (this.paused) {
        this.stage = "已暂停 (PAUSED)";
        await this.waitSeconds(5, "已暂停，按 p 恢复");
        continue;
      }

      await this.refreshChain(true);
      if (this.chain.freeAtoms === null) {
        this.stage = "等待 RPC 连接";
        this.addLog("warn", "尚未读到链上余额（官方 RPC 暂时波动），15 秒后重试，不盲目发起操作...");
        await this.waitSeconds(15, "等待官方 Testnet RPC 恢复连接");
        continue;
      }

      const forceReclaim = this.manualReclaimRequested;
      this.manualReclaimRequested = false;
      await this.checkAndReclaimChannels(forceReclaim);
      if (this.quitting || this.paused) continue;

      const plan = this.decideSpendAmount(this.chain.freeFlop);
      if (plan.spend > 0) {
        await this.runInferenceStep(plan);
      } else {
        await this.runFaucetStep();
      }
    }

    this.leaveScreen();
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const ks = validateKeystore(opts.keystore);

  let password = "";
  let pair = null;

  if (!opts.dryRun) {
    acquireLock(ks.address);
    password = process.env.FLOP_PW || "";
    if (!password) {
      if (!process.stdin.isTTY) {
        console.error("错误：未设置环境变量 FLOP_PW，且当前非交互式终端。");
        process.exit(1);
      }
      password = await promptHidden("请输入你的钱包 JSON 密码启动全自动可视化看板（输入不可见）：");
      if (!password) {
        console.error("错误：密码不能为空。");
        process.exit(1);
      }
    }

    // 进看板前立即验证密码是否正确（避免进了 TUI 才发现输错密码）
    await cryptoWaitReady();
    const keyring = new Keyring({ ss58Format: 42 });
    pair = keyring.addFromJson(ks.json);
    try {
      pair.decodePkcs8(password);
    } catch (err) {
      console.error(`❌ 钱包 JSON 密码错误或无法解密：${err.message}`);
      process.exit(1);
    }
  }

  const app = new AutopilotDashboard(opts, ks, password, pair);
  process.on("SIGINT", () => {
    app.leaveScreen();
    process.exit(130);
  });
  process.on("uncaughtException", (err) => {
    app.leaveScreen();
    console.error("看板异常退出：", err);
    process.exit(1);
  });

  await app.start();
  process.exit(0);
}

main().catch((err) => {
  console.error("启动失败：", err);
  process.exit(1);
});
