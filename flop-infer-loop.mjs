#!/usr/bin/env node
/**
 * FLOP Testnet 本机推理刷 Voucher 脚本（macOS / Node.js）
 *
 * 特点与安全边界：
 * - 仅调用官方 @flop-labs/cli（默认 latest，可通过 FLOP_CLI_VERSION 指定）和官方 @flop-labs/sdk
 * - 默认连接官方测试网 RPC（wss://testnet.flop.network），并强制校验 Testnet genesis hash
 * - --dry-run 模式只读查询余额、Voucher 和待选矿工，不需要输入密码，不发任何链上交易
 * - 首次只有 1 FLOP 时，自动用 0.8 FLOP 托管跑 1 笔（留 ~0.2 FLOP 付 gas，满足 >= 0.5 FLOP 补领门槛）
 * - 余额充足（如领到 10 FLOP 后）默认每笔 1 FLOP 循环跑，可用余额低于 1.2 FLOP 时自动停止，绝不花光
 * - 每次开会话前实时获取在线公网矿工 endpoint，失败矿工自动冷却 45 分钟
 * - 防双开锁（.flop-infer.lock）+ 按一次 Ctrl+C 优雅等当前会话结束后退出
 * - 绝不打印或保存密码、私钥或助记词
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { connectFlopApi, FLOP_NETWORK_PROFILES } from "@flop-labs/sdk";

const CLI_VERSION = (process.env.FLOP_CLI_VERSION || "latest").trim();
const CLI_PKG = `@flop-labs/cli@${CLI_VERSION}`;
const NETWORK = "testnet";
const TESTNET_GENESIS = FLOP_NETWORK_PROFILES.testnet.expectedGenesisHash;
const DEFAULT_RPC = FLOP_NETWORK_PROFILES.testnet.rpc; // wss://testnet.flop.network
const DEFAULT_PICKER_BASE = "https://live.138-201-203-184.sslip.io";
const DEFAULT_MODEL = "auto"; // 按每 FLOP 最高实跑算力 G_n 优先：4b(0.9) > 14b(3.5) > 8b > 1.7b
const AUTO_MODELS = ["qwen/qwen3-4b", "qwen/qwen3-14b", "qwen/qwen3-8b", "qwen/qwen3-1.7b"];
const DEFAULT_PROMPT =
  "Write a thorough, well-structured technical guide explaining how Raft consensus achieves leader election, log replication, safety guarantees, and split-brain prevention in distributed systems. Include concrete step-by-step message flows, failure recovery edge cases, and a practical comparison with Paxos and PBFT.";
const DEFAULT_AGENT_VOUCHER_INSTRUMENT =
  "0x9eeb574d95c5fec6786b691f65a4b78ca519c5241883113a15418f44f7f076ee";

const FLOP_UNIT = 10n ** 18n;
const MINER_COOLDOWN_MS = 45 * 60 * 1000; // 失败矿工冷却 45 分钟
const LOG_FILE = path.resolve(process.cwd(), "spender.log");
const LOCK_FILE = path.resolve(process.cwd(), ".flop-infer.lock");

function nowStr() {
  return new Date().toLocaleString("zh-CN", { hour12: false });
}

function log(msg) {
  console.log(`[${nowStr()}] ${msg}`);
}

function formatFlop(atomsBigInt, digits = 4) {
  const neg = atomsBigInt < 0n;
  const v = neg ? -atomsBigInt : atomsBigInt;
  const whole = v / FLOP_UNIT;
  const frac = (v % FLOP_UNIT).toString().padStart(18, "0").slice(0, digits);
  return `${neg ? "-" : ""}${whole}.${frac}`;
}

function flopToNumber(atomsBigInt) {
  return Number(atomsBigInt) / 1e18;
}

function parseArgs(argv) {
  const opts = {
    keystore: process.env.FLOP_KEYSTORE || "",
    rpc: process.env.FLOP_RPC || DEFAULT_RPC,
    rpcTimeout: Number(process.env.FLOP_RPC_TIMEOUT_MS || "60000"),
    model: DEFAULT_MODEL,
    pickerBase: DEFAULT_PICKER_BASE,
    maxFlop: null, // null = 自动按余额决定（首笔 1 FLOP 用 0.8，充足余额用 1）
    minFree: 1.2,
    maxDuration: 1200,
    maxTokens: 1024,
    prompt: DEFAULT_PROMPT,
    dryRun: false,
    once: false,
    delaySeconds: 15,
    starterMaxFee: 0.05, // 余额 < 1.5 FLOP 时的首笔保护：链上实时基准 gas 必须 <= 0.05 FLOP
    normalMaxFee: 0.60, // 余额充足时基准 gas > 0.60 FLOP（约 44x，接近官方 50x 硬上限）即暂停等待
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--keystore" || a === "-k") opts.keystore = argv[++i] || "";
    else if (a === "--rpc") opts.rpc = argv[++i] || DEFAULT_RPC;
    else if (a === "--rpc-timeout") opts.rpcTimeout = Number(argv[++i] || "60000");
    else if (a === "--model") opts.model = argv[++i] || DEFAULT_MODEL;
    else if (a === "--picker") opts.pickerBase = (argv[++i] || DEFAULT_PICKER_BASE).replace(/\/+$/, "");
    else if (a === "--max-flop") opts.maxFlop = Number(argv[++i]);
    else if (a === "--min-free") opts.minFree = Number(argv[++i]);
    else if (a === "--max-duration") opts.maxDuration = Number(argv[++i]);
    else if (a === "--max-tokens") opts.maxTokens = Number(argv[++i]);
    else if (a === "--prompt") opts.prompt = argv[++i] || opts.prompt;
    else if (a === "--delay") opts.delaySeconds = Number(argv[++i] || "15");
    else if (a === "--starter-max-fee") opts.starterMaxFee = Number(argv[++i] || "0.05");
    else if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--once") opts.once = true;
    else if (a === "--help" || a === "-h") {
      console.log(`用法：
  node ./flop-infer-loop.mjs --keystore ./wallet.json [选项]

常用选项：
  --dry-run               只查余额、Voucher 和待选矿工，不输密码、不发交易
  --once                  成功结算 1 笔推理后就停止（适合首次 1 FLOP 解锁 10 FLOP 补领）
  --max-flop <数>         单笔推理托管 FLOP（不填则自动：首笔 1 FLOP 用 0.8，余额充足用 1）
  --min-free <数>         循环模式下保留的最低可用余额（默认 1.2 FLOP）
  --model <模型名>        默认 ${DEFAULT_MODEL}
  --rpc <wss://...>       默认官方 ${DEFAULT_RPC}（始终校验官方 Testnet genesis hash）
  --rpc-timeout <ms>      RPC 超时毫秒数（默认 60000）`);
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
  return { path: resolved, address: String(json.address) };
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

function parseJsonOutput(text) {
  if (!text) return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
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

function appendLog(record) {
  try {
    fs.appendFileSync(LOG_FILE, `${JSON.stringify({ ts: new Date().toISOString(), ...record })}\n`, "utf8");
  } catch {
    // ignore log write errors
  }
}

function acquireLock(address) {
  if (fs.existsSync(LOCK_FILE)) {
    try {
      const info = JSON.parse(fs.readFileSync(LOCK_FILE, "utf8"));
      if (info?.pid) {
        try {
          process.kill(info.pid, 0);
          console.error(`错误：检测到另一个推理脚本正在运行（PID=${info.pid}，地址=${info.address}）。请不要对同一个钱包双开！`);
          process.exit(1);
        } catch {
          // stale lock
        }
      }
    } catch {
      // ignore corrupt lock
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
      // fallback to known testnet agent instrument id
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
      if (rawHold && typeof rawHold.toBigInt === "function") {
        voucherAtoms += rawHold.toBigInt();
      } else if (rawHold && rawHold.toString()) {
        voucherAtoms += BigInt(rawHold.toString().replace(/,/g, "") || "0");
      }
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

    const header = await api.rpc.chain.getHeader();
    return {
      bestBlock: header.number.toNumber(),
      freeAtoms,
      freeFlop: flopToNumber(freeAtoms),
      voucherAtoms,
      voucherFlop: flopToNumber(voucherAtoms),
      probeFeeAtoms,
      probeFeeFlop: probeFeeAtoms === null ? null : flopToNumber(probeFeeAtoms),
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
  { requireIdle = false, maxAcceptableEscrow = 1.0, maxTokens = 1024 } = {}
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
        const remainMin = Math.ceil((coolUntil - Date.now()) / 60000);
        log(`选到的矿工 ${data.miner.slice(0, 10)}... 正在冷却中（剩余约 ${remainMin} 分钟），重抽...`);
        await new Promise((r) => setTimeout(r, 800));
        continue;
      }
      if (requireIdle && typeof data.waiting === "number" && data.waiting > 0) {
        log(`首笔保护：矿工 ${data.miner.slice(0, 10)}... 当前有 ${data.waiting} 人排队，重抽空闲矿工...`);
        await new Promise((r) => setTimeout(r, 800));
        continue;
      }

      const minEscrow = Number(data.min_escrow_flop || 0);
      if (!Number.isFinite(minEscrow) || minEscrow <= maxFlop) {
        return data;
      }
      if (minEscrow <= maxAcceptableEscrow) {
        if (!bestFallback || minEscrow < Number(bestFallback.min_escrow_flop || Infinity)) {
          bestFallback = data;
        }
      }
      break;
    }
  }

  if (bestFallback) return bestFallback;
  throw new Error(requireIdle ? "暂未抽到 waiting=0 的低托管空闲矿工，稍后再试。" : `所有候选模型最低托管均超过上限(${maxAcceptableEscrow} FLOP)或冷却中。`);
}

function runSessionOnce({ keystorePath, password, rpc, rpcTimeout, miner, endpoint, model, maxFlop, maxDuration, maxTokens, prompt }) {
  const args = [
    "--yes",
    CLI_PKG,
    "--network",
    NETWORK,
    "--rpc",
    rpc,
    "--rpc-timeout",
    String(rpcTimeout),
    "--keystore",
    keystorePath,
    "--password-env",
    "FLOP_PW",
    "session",
    "run",
    "--via",
    "force",
    "--miner",
    miner,
    "--endpoint",
    endpoint,
    "--model",
    model,
    "--max-flop",
    String(maxFlop),
    "--max-duration",
    String(maxDuration),
    "--max-tokens",
    String(maxTokens),
    "--prompt",
    prompt,
    "--json",
  ];

  return spawnSync("npx", args, {
    encoding: "utf8",
    env: {
      ...process.env,
      FLOP_PW: password,
    },
    maxBuffer: 10 * 1024 * 1024,
    timeout: 30 * 60 * 1000,
  });
}

function sleep(seconds) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(1, Math.ceil(seconds)) * 1000));
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const ks = validateKeystore(opts.keystore);

  log(`钱包地址: ${ks.address}`);
  log(`RPC 节点: ${opts.rpc}（已锁定校验官方 Testnet genesis hash）`);

  const status = await queryChainStatus(opts.rpc, opts.rpcTimeout, ks.address);
  const feeText = status.probeFeeAtoms === null ? "未知" : `${formatFlop(status.probeFeeAtoms)} FLOP`;
  log(`当前链上状态 | 区块 #${status.bestBlock} | 可用余额: ${formatFlop(status.freeAtoms)} FLOP | Agent Vouchers: ${formatFlop(status.voucherAtoms)} | 基准 gas: ${feeText}`);

  // 决定托管金额（自动适配首笔 1 FLOP 与后续 10 FLOP）
  const decideSpend = (freeFlop, voucherFlop = 0) => {
    if (opts.maxFlop !== null && Number.isFinite(opts.maxFlop) && opts.maxFlop > 0) {
      return { spend: opts.maxFlop, isStarterSingleShot: false };
    }
    const available = Math.floor((freeFlop - opts.minFree) * 10) / 10;
    if (available >= 1.0) {
      return { spend: 1.0, isStarterSingleShot: false };
    }
    if (freeFlop >= 0.9 && freeFlop < 1.35 && voucherFlop === 0) {
      // 首次领水 1 FLOP 场景：用 0.8 FLOP 跑 1 笔（留 ~0.2 FLOP 付 gas，满足 >= 0.5 FLOP 补领门槛）
      return { spend: 0.8, isStarterSingleShot: true };
    }
    return { spend: 0, isStarterSingleShot: false };
  };

  const cooldownMap = new Map();

  if (opts.dryRun) {
    const plan = decideSpend(status.freeFlop, status.voucherFlop);
    const probeFlop = plan.spend > 0 ? plan.spend : 0.8;
    const starterProtect = status.freeFlop < 1.5;
    if (starterProtect) {
      const gasOk = status.probeFeeFlop !== null && status.probeFeeFlop <= opts.starterMaxFee;
      log(`首笔 1 FLOP 保护已启用：要求基准 gas <= ${opts.starterMaxFee} FLOP（当前 ${feeText}：${gasOk ? "✅ 达标" : "⚠️ 偏高"}）且矿工 waiting=0`);
    }
    try {
      const picked = await pickReadyMiner(opts.pickerBase, opts.model, probeFlop, cooldownMap, { requireIdle: starterProtect });
      log(`DRY-RUN 预选矿工: ${picked.miner}`);
      log(`DRY-RUN 矿工地址: ${picked.endpoint} | 模型: ${picked.model} | 最低托管: ${picked.min_escrow_flop ?? "未知"} FLOP | waiting=${picked.waiting ?? "?"} in_progress=${picked.in_progress ?? "?"}`);
      if (plan.spend <= 0) {
        log(`提示：当前可用余额 ${formatFlop(status.freeAtoms)} FLOP 偏低（建议至少 0.9 FLOP 才能跑 0.8 FLOP 首笔推理）。`);
      } else {
        log(`DRY-RUN 计划单笔托管: ${plan.spend} FLOP${plan.isStarterSingleShot ? "（首次 1 FLOP 模式：跑完 1 笔自动停止，留足 gas）" : ""}`);
      }
    } catch (err) {
      log(`DRY-RUN 抽取矿工失败：${err.message}`);
    }
    process.exit(0);
  }

  acquireLock(ks.address);

  let password = process.env.FLOP_PW || "";
  if (!password) {
    if (!process.stdin.isTTY) {
      console.error("错误：未设置环境变量 FLOP_PW，且当前非交互式终端。");
      process.exit(1);
    }
    password = await promptHidden("请输入你的钱包 JSON 密码（输入时不会显示）：");
    if (!password) {
      console.error("错误：密码不能为空。");
      process.exit(1);
    }
  }

  let stopRequested = false;
  process.on("SIGINT", () => {
    if (stopRequested) {
      log("收到第二次 Ctrl+C，立即退出。");
      process.exit(130);
    }
    stopRequested = true;
    log("收到 Ctrl+C，将在当前这笔推理完成后优雅退出（再按一次 Ctrl+C 立即强退）...");
  });

  let round = 0;
  let settledCount = 0;

  while (!stopRequested) {
    round += 1;
    let cur;
    try {
      cur = round === 1 ? status : await queryChainStatus(opts.rpc, opts.rpcTimeout, ks.address);
    } catch (err) {
      log(`⚠️ 查询链上状态暂时失败（${err.message}），30 秒后重试...`);
      await sleep(30);
      continue;
    }
    const plan = decideSpend(cur.freeFlop, cur.voucherFlop);

    const curFeeText = cur.probeFeeAtoms === null ? "未知" : `${formatFlop(cur.probeFeeAtoms)} FLOP`;
    log(`--- 第 ${round} 轮 | 可用余额: ${formatFlop(cur.freeAtoms)} FLOP | Agent Vouchers: ${formatFlop(cur.voucherAtoms)} | 基准 gas: ${curFeeText} ---`);

    if (plan.spend <= 0) {
      log(`可用余额 ${formatFlop(cur.freeAtoms)} FLOP 已低于安全阈值（循环保留 ${opts.minFree} FLOP，首笔最低 0.9 FLOP），自动停止。`);
      break;
    }

    const starterProtect = cur.freeFlop < 1.5;
    const feeLimit = starterProtect ? opts.starterMaxFee : opts.normalMaxFee;
    if (cur.probeFeeFlop !== null && cur.probeFeeFlop > feeLimit) {
      log(
        `🛡️ ${starterProtect ? "首笔 1 FLOP 保护" : "高 gas 保护"}触发：当前链上基准 gas 为 ${curFeeText}，高于上限 ${feeLimit} FLOP。` +
          `为防烧光手续费，暂停发单，3 分钟后重新检测...`
      );
      await sleep(180);
      continue;
    }

    const maxSafeSpend = starterProtect
      ? Math.min(1.0, Math.max(0.8, cur.freeFlop - 0.15))
      : Math.min(4.0, Math.max(1.0, cur.freeFlop - opts.minFree - 0.15));

    let picked;
    try {
      picked = await pickReadyMiner(opts.pickerBase, opts.model, plan.spend, cooldownMap, {
        requireIdle: starterProtect,
        maxAcceptableEscrow: maxSafeSpend,
        maxTokens: opts.maxTokens,
      });
    } catch (err) {
      log(`⚠️ 抽取在线矿工失败：${err.message}，60 秒后重试...`);
      await sleep(60);
      continue;
    }

    const minEscrow = Number(picked.min_escrow_flop || 0);
    let actualSpend = plan.spend;
    if (Number.isFinite(minEscrow) && minEscrow > actualSpend) {
      if (minEscrow <= maxSafeSpend) {
        actualSpend = minEscrow;
      } else {
        log(`⚠️ 当前矿工要求最低托管 ${minEscrow} FLOP，大于安全上限 ${maxSafeSpend.toFixed(2)} FLOP，跳过并等 60 秒后重抽...`);
        await sleep(60);
        continue;
      }
    }

    const pickedRpc =
      typeof picked.rpc === "string" && /^wss:\/\/[a-zA-Z0-9.-]+/.test(picked.rpc) ? picked.rpc : "";
    const sessionRpc = opts.rpc === DEFAULT_RPC && pickedRpc ? pickedRpc : opts.rpc;

    log(`选中矿工: ${picked.miner} | endpoint: ${picked.endpoint} | 模型: ${picked.model} | 托管: ${actualSpend} FLOP | sessionRpc: ${sessionRpc}`);

    const res = runSessionOnce({
      keystorePath: ks.path,
      password,
      rpc: sessionRpc,
      rpcTimeout: opts.rpcTimeout,
      miner: picked.miner,
      endpoint: picked.endpoint,
      model: picked.model || opts.model,
      maxFlop: actualSpend,
      maxDuration: opts.maxDuration,
      maxTokens: opts.maxTokens,
      prompt: opts.prompt,
    });

    const outJson = parseJsonOutput(res.stdout);
    const errJson = parseJsonOutput(res.stderr);
    const rawMsg = [errJson?.message, res.stderr, res.stdout].filter(Boolean).join("\n").trim();

    if (/unable to decode|bad password|passphrase|invalid keystore/i.test(rawMsg)) {
      log("❌ 钱包 JSON 密码错误或文件无法解密，立即停止。");
      console.error(rawMsg);
      process.exit(1);
    }

    const settled =
      res.status === 0 &&
      outJson &&
      Boolean(outJson.reply) &&
      Boolean(outJson.settle_tx) &&
      outJson.cooperative === true;

    if (settled) {
      settledCount += 1;
      const after = await queryChainStatus(opts.rpc, opts.rpcTimeout, ks.address).catch(() => null);
      log(
        `✅ 第 ${settledCount} 笔推理已结算！reply="${String(outJson.reply).trim()}" | channel=${outJson.channel} | settle_tx=${outJson.settle_tx} | verified_turns=${outJson.verified_turns ?? "?"}`
      );
      if (after) {
        log(`结算后余额: ${formatFlop(after.freeAtoms)} FLOP | Agent Vouchers: ${formatFlop(after.voucherAtoms)}`);
      }
      appendLog({
        ok: true,
        miner: picked.miner,
        endpoint: picked.endpoint,
        spendFlop: actualSpend,
        channel: outJson.channel,
        settle_tx: outJson.settle_tx,
        cooperative: outJson.cooperative,
        verified_turns: outJson.verified_turns,
        freeFlopAfter: after?.freeFlop ?? null,
        vouchersAfter: after?.voucherFlop ?? null,
      });

      if (opts.once || plan.isStarterSingleShot) {
        log("🎉 已完成本轮单次推理并链上结算！24 小时后可以运行领水脚本领 10 FLOP。");
        break;
      }
    } else {
      cooldownMap.set(picked.miner, Date.now() + MINER_COOLDOWN_MS);
      const stuckChannel = errJson?.channel || outJson?.channel || null;
      log(`⚠️ 本轮推理未完成结算，已将矿工 ${picked.miner} 加入 45 分钟冷却名单。`);
      if (errJson?.message) log(`详情：${errJson.message}`);
      else if (rawMsg) log(`详情：${rawMsg.slice(0, 400)}`);

      if (stuckChannel) {
        log(`💡 如 20 分钟后该通道仍卡在 Open，可用下面命令先查费率并退款回收：`);
        log(`   node ./flop-reclaim-channels.mjs --keystore "${ks.path}" --dry-run ${stuckChannel}`);
      }

      appendLog({
        ok: false,
        miner: picked.miner,
        endpoint: picked.endpoint,
        spendFlop: actualSpend,
        channel: stuckChannel,
        code: errJson?.code || null,
        message: errJson?.message || rawMsg.slice(0, 500),
      });

      if (opts.once) {
        log("已指定 --once，本轮失败后退出。");
        process.exit(1);
      }
    }

    if (!stopRequested) {
      log(`等待 ${opts.delaySeconds} 秒后开始下一轮...`);
      await sleep(opts.delaySeconds);
    }
  }

  log(`脚本已正常退出，本次共完成已结算推理：${settledCount} 笔。日志见：${LOG_FILE}`);
}

main().catch((err) => {
  console.error(`[${nowStr()}] 脚本异常退出：`, err);
  process.exit(1);
});
