#!/usr/bin/env node
/**
 * FLOP Testnet 卡单通道超时退款脚本（computeChannel.timeout）
 *
 * 特点与安全边界：
 * - 仅使用官方 @flop-labs/sdk（0.16.0+），强制校验官方 Testnet genesis hash
 * - 只对已超时（currentBlock > openedAt + sla.maxDuration）且状态为 Open 的通道提交 computeChannel.timeout
 * - 绝不调用 finalize（对 Open 通道调用 finalize 会报 BadState 且白烧手续费）
 * - --dry-run 模式不需要密码，不发送任何交易，只检查通道状态和实时手续费报价
 * - 每次提交前都会实时查询 paymentInfo 手续费报价：
 *   - 若手续费 >= 可用余额：拒绝提交
 *   - 若手续费 > --max-fee（默认 2.0 FLOP）：拒绝提交（防止测试网 fee 飙升时被反薅）
 *   - 若手续费 >= 可退回的托管金额：拒绝提交
 */

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { connectFlopApi, FLOP_NETWORK_PROFILES } from "@flop-labs/sdk";
import { Keyring } from "@polkadot/keyring";
import { cryptoWaitReady } from "@polkadot/util-crypto";

const TESTNET_GENESIS = FLOP_NETWORK_PROFILES.testnet.expectedGenesisHash;
const DEFAULT_RPC = FLOP_NETWORK_PROFILES.testnet.rpc; // wss://testnet.flop.network
const FLOP_UNIT = 10n ** 18n;

function nowStr() {
  return new Date().toLocaleString("zh-CN", { hour12: false });
}

function log(msg) {
  console.log(`[${nowStr()}] ${msg}`);
}

function formatFlop(atomsBigInt, digits = 6) {
  const neg = atomsBigInt < 0n;
  const v = neg ? -atomsBigInt : atomsBigInt;
  const whole = v / FLOP_UNIT;
  const frac = (v % FLOP_UNIT).toString().padStart(18, "0").slice(0, digits);
  return `${neg ? "-" : ""}${whole}.${frac}`;
}

function toBigIntSafe(v) {
  if (v === null || v === undefined) return 0n;
  if (typeof v === "bigint") return v;
  if (typeof v === "number") return BigInt(Math.trunc(v));
  if (typeof v === "object" && typeof v.toBigInt === "function") return v.toBigInt();
  return BigInt(String(v).replace(/,/g, "").trim() || "0");
}

function parseArgs(argv) {
  const opts = {
    keystore: process.env.FLOP_KEYSTORE || "",
    rpc: process.env.FLOP_RPC || DEFAULT_RPC,
    rpcTimeout: Number(process.env.FLOP_RPC_TIMEOUT_MS || "60000"),
    maxFeeFlop: 0.15,
    dryRun: false,
    channelIds: [],
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--keystore" || a === "-k") opts.keystore = argv[++i] || "";
    else if (a === "--rpc") opts.rpc = argv[++i] || DEFAULT_RPC;
    else if (a === "--rpc-timeout") opts.rpcTimeout = Number(argv[++i] || "60000");
    else if (a === "--max-fee") opts.maxFeeFlop = Number(argv[++i] || "0.15");
    else if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--help" || a === "-h") {
      console.log(`用法：
  # 1. 自动扫描本钱包所有已超时的 Open 通道（先只读预览，不用输密码）
  node ./flop-reclaim-channels.mjs --keystore ./wallet.json --dry-run

  # 2. 实际执行超时退款（可传指定 0x... 通道 ID，不传则自动扫描）
  node ./flop-reclaim-channels.mjs --keystore ./wallet.json [0x通道ID ...]

常用选项：
  --dry-run               只查状态和实时手续费，不输密码、不提交交易
  --max-fee <FLOP>        单笔退款手续费上限（默认 0.15 FLOP，超限自动跳过等低峰再退）
  --rpc <wss://...>       默认官方 ${DEFAULT_RPC}（始终校验官方 Testnet genesis hash）
  --rpc-timeout <ms>      RPC 超时毫秒数（默认 60000）`);
      process.exit(0);
    } else if (/^0x[0-9a-fA-F]{64}$/.test(a)) {
      opts.channelIds.push(a.toLowerCase());
    } else if (!a.startsWith("-") && !opts.keystore) {
      opts.keystore = a;
    } else {
      console.error(`错误：无法识别的参数：${a}`);
      process.exit(1);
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

async function discoverWalletOpenChannels(rpcUrl, rpcTimeout, address, existingApi = null) {
  log("正在分页扫描链上 computeChannel.channels（支持断线自动续扫，仅筛选属于本钱包且状态为 Open 的通道）...");
  const matches = [];
  const seen = new Set();
  let startKey;
  let scanned = 0;
  let api = existingApi;
  let ownsApi = false;
  let retries = 0;

  try {
    while (true) {
      try {
        if (!api || !api.isConnected) {
          if (api && ownsApi) await api.disconnect().catch(() => {});
          api = await connectFlopApi(rpcUrl, undefined, {
            timeoutMs: Math.max(15000, rpcTimeout),
            expectedGenesisHash: TESTNET_GENESIS,
          });
          ownsApi = true;
        }

        const page = await api.query.computeChannel.channels.entriesPaged({
          args: [],
          pageSize: 500,
          startKey,
        });
        retries = 0;
        if (!page.length) break;

        for (const [storageKey, rawVal] of page) {
          const cid = storageKey.args[0].toHex().toLowerCase();
          if (seen.has(cid)) continue;
          seen.add(cid);
          scanned += 1;
          const ch = parseChannelValue(cid, rawVal);
          if (ch && ch.agent === address && ch.state === "Open") {
            matches.push(ch);
          }
        }

        if (scanned % 5000 === 0) {
          log(`扫描进度：已检查 ${scanned} 条通道，已找到本钱包 Open 通道 ${matches.length} 条...`);
        }

        if (page.length < 500) break;
        startKey = page[page.length - 1][0].toHex();
      } catch (err) {
        retries += 1;
        if (retries > 12) throw err;
        log(`⚠️ 扫描第 ${scanned} 条时 RPC 断连（${err.message}），第 ${retries} 次自动重连并从断点续扫...`);
        if (api && ownsApi) await api.disconnect().catch(() => {});
        api = null;
        ownsApi = true;
        await new Promise((r) => setTimeout(r, 2500));
      }
    }
  } finally {
    if (api && ownsApi) await api.disconnect().catch(() => {});
  }

  log(`扫描完成：共检查 ${scanned} 条通道记录，找到属于本钱包的 Open 通道 ${matches.length} 条。`);
  return matches;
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
      finish(reject, new Error(`等待交易 finalized 超时（超过 ${Math.round(timeoutMs / 1000)} 秒），请用 --dry-run 复查通道状态`));
    }, timeoutMs);

    tx.signAndSend(pair, (result) => {
      const { status, dispatchError, txHash } = result;
      if (status.isInvalid || status.isDropped || status.isUsurped) {
        finish(reject, new Error(`交易未上链（${status.type}）tx=${txHash.toHex()}`));
        return;
      }
      if (status.isFinalized) {
        if (dispatchError) {
          let errText = dispatchError.toString();
          if (dispatchError.isModule) {
            try {
              const decoded = api.registry.findMetaError(dispatchError.asModule);
              errText = `${decoded.section}.${decoded.name}: ${decoded.docs.join(" ")}`;
            } catch {
              // keep raw text
            }
          }
          finish(reject, new Error(`链上执行失败：${errText}（tx=${txHash.toHex()}）`));
          return;
        }
        finish(resolve, {
          txHash: txHash.toHex(),
          blockHash: status.asFinalized.toHex(),
        });
      }
    })
      .then((u) => {
        unsub = u;
        if (done && unsub) unsub();
      })
      .catch((err) => finish(reject, err));
  });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const ks = validateKeystore(opts.keystore);
  const maxFeeAtoms = BigInt(Math.round(opts.maxFeeFlop * 1e6)) * 10n ** 12n;

  log(`钱包地址: ${ks.address}`);
  log(`RPC 节点: ${opts.rpc}（已锁定校验官方 Testnet genesis hash）`);

  const api = await connectFlopApi(opts.rpc, undefined, {
    timeoutMs: Math.max(15000, opts.rpcTimeout),
    expectedGenesisHash: TESTNET_GENESIS,
  });

  try {
    const header = await api.rpc.chain.getHeader();
    const currentBlock = header.number.toNumber();
    const acct = await api.query.system.account(ks.address);
    let freeAtoms = acct.data.free.toBigInt();

    log(`当前区块: #${currentBlock} | 当前可用余额: ${formatFlop(freeAtoms)} FLOP | 手续费上限保护: ${opts.maxFeeFlop} FLOP`);

    let targets = [];
    if (opts.channelIds.length > 0) {
      for (const cid of opts.channelIds) {
        const raw = await api.query.computeChannel.channels(cid);
        const ch = parseChannelValue(cid, raw);
        if (!ch) {
          log(`⚠️ 通道 ${cid} 不存在，跳过。`);
          continue;
        }
        targets.push(ch);
      }
    } else {
      targets = await discoverWalletOpenChannels(opts.rpc, opts.rpcTimeout, ks.address, api);
    }

    if (targets.length === 0) {
      log("✅ 没有需要处理的 Open 卡单通道。");
      return;
    }

    const readyToSubmit = [];
    for (const ch of targets) {
      const expireBlock = ch.openedAt + ch.maxDuration;
      const expired = currentBlock > expireBlock;
      const remainBlocks = Math.max(0, expireBlock - currentBlock);
      const tx = api.tx.computeChannel.timeout(ch.channelId);
      const info = await tx.paymentInfo(ks.address);
      const feeAtoms = info.partialFee.toBigInt();

      log("------------------------------------------------------------");
      log(`通道 ID : ${ch.channelId}`);
      log(`状态    : ${ch.state} | 托管金额: ${formatFlop(ch.escrowAtoms)} FLOP | 矿工: ${ch.miner}`);
      log(`开启区块: #${ch.openedAt} | 时限: ${ch.maxDuration} 块 | 过期区块: #${expireBlock} | ${expired ? "✅ 已过期，可 timeout 退款" : `⏳ 未过期，还需约 ${remainBlocks} 块（约 ${Math.ceil(remainBlocks / 60)} 分钟）`}`);
      log(`实时 gas 报价: ${formatFlop(feeAtoms)} FLOP（当前可用余额: ${formatFlop(freeAtoms)} FLOP）`);

      if (ch.agent !== ks.address) {
        log("⏭️ 跳过：该通道的 agent 不是当前钱包地址。");
        continue;
      }
      if (ch.state !== "Open") {
        log(`⏭️ 跳过：该通道状态为 ${ch.state}（非 Open），不能调用 timeout。`);
        continue;
      }
      if (!expired) {
        log("⏭️ 跳过：尚未到达过期区块，请稍后再试。");
        continue;
      }
      if (feeAtoms >= freeAtoms) {
        log("🛑 跳过：实时手续费 >= 当前可用余额，提交会失败，请等手续费回落后再试！");
        continue;
      }
      if (feeAtoms > maxFeeAtoms) {
        log(`🛑 跳过：实时手续费 ${formatFlop(feeAtoms)} FLOP 超过上限保护 ${opts.maxFeeFlop} FLOP（如需放宽可传 --max-fee）。`);
        continue;
      }
      if (feeAtoms >= ch.escrowAtoms) {
        log("🛑 跳过：实时手续费 >= 可退回的托管金额，不划算，已自动拦截。");
        continue;
      }

      readyToSubmit.push({ ch, feeAtoms });
    }

    if (opts.dryRun) {
      log("============================================================");
      log(`DRY-RUN 检查完成：共 ${readyToSubmit.length} 条通道满足条件可直接退款（未发送任何交易）。`);
      if (readyToSubmit.length > 0) {
        log(`确认无误后去掉 --dry-run 即可执行退款：`);
        log(`  node ./flop-reclaim-channels.mjs --keystore "${ks.path}" ${readyToSubmit.map((r) => r.ch.channelId).join(" ")}`);
      }
      return;
    }

    if (readyToSubmit.length === 0) {
      log("本次没有满足安全条件可提交退款的通道，已退出。");
      return;
    }

    let password = process.env.FLOP_PW || "";
    if (!password) {
      if (!process.stdin.isTTY) {
        console.error("错误：未设置环境变量 FLOP_PW，且当前非交互式终端。");
        process.exit(1);
      }
      password = await promptHidden("请输入你的钱包 JSON 密码以签名退款交易（输入时不会显示）：");
      if (!password) {
        console.error("错误：密码不能为空。");
        process.exit(1);
      }
    }

    await cryptoWaitReady();
    const keyring = new Keyring({ ss58Format: 42 });
    const pair = keyring.addFromJson(ks.json);
    try {
      pair.decodePkcs8(password);
    } catch (err) {
      log(`❌ 钱包 JSON 解密失败（通常是密码错误）：${err.message}`);
      process.exit(1);
    }

    for (const { ch } of readyToSubmit) {
      // 提交前再次确认最新余额与实时 fee
      const latestAcct = await api.query.system.account(ks.address);
      freeAtoms = latestAcct.data.free.toBigInt();
      const tx = api.tx.computeChannel.timeout(ch.channelId);
      const feeAtoms = (await tx.paymentInfo(ks.address)).partialFee.toBigInt();
      if (feeAtoms >= freeAtoms || feeAtoms > maxFeeAtoms || feeAtoms >= ch.escrowAtoms) {
        log(`🛑 通道 ${ch.channelId} 提交前最新 gas 报价为 ${formatFlop(feeAtoms)} FLOP，已超过安全阈值，跳过！`);
        continue;
      }

      log(`正在提交 computeChannel.timeout(${ch.channelId})，预计退回 ${formatFlop(ch.escrowAtoms)} FLOP...`);
      const receipt = await submitAndWaitFinalized(api, tx, pair);
      const afterAcct = await api.query.system.account(ks.address);
      freeAtoms = afterAcct.data.free.toBigInt();
      log(`🎉 通道 ${ch.channelId} 超时退款成功并已 finalized！tx=${receipt.txHash} | 当前可用余额: ${formatFlop(freeAtoms)} FLOP`);
    }
  } finally {
    await api.disconnect();
  }
}

main().catch((err) => {
  console.error(`[${nowStr()}] 脚本异常退出：`, err);
  process.exit(1);
});
