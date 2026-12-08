#!/usr/bin/env node
/**
 * FLOP Testnet 官方水龙头自动重试领取脚本（macOS / Node.js）
 *
 * 严格约束：
 * - 仅使用官方 CLI：@flop-labs/cli（默认使用 latest，也可通过 FLOP_CLI_VERSION 指定版本）
 * - 仅连接官方测试网水龙头：https://faucet.flop.network（network: testnet）
 * - 本地读取加密 keystore JSON，密码通过环境变量 FLOP_PW 或终端隐藏输入提供
 * - 不打印、不保存密码、私钥或助记词
 * - 排队满 / 限流 / 额度满时默认等待 20 分钟再试（不高频狂点）
 * - 遇到“可能仍在处理 / FAUCET_OUTCOME_UNKNOWN / indexer unavailable / 未最终确认”时，
 *   保留并复用同一个 --nonce 重新查询/对账，不换新签名
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const CLI_VERSION = (process.env.FLOP_CLI_VERSION || "latest").trim();
const CLI_PKG = `@flop-labs/cli@${CLI_VERSION}`;
const NETWORK = "testnet";
const FAUCET_ENDPOINT = "https://faucet.flop.network";

const QUEUE_WAIT_SECONDS = 20 * 60; // 429 限流 / 每日额度满 / 水龙头未开放 默认等 20 分钟
const BUSY_MIN_WAIT_SECONDS = 45; // 503 faucet_busy / 排队满 按服务端 retry_after_seconds，保底 45 秒 + 随机抖动
const RECONCILE_WAIT_SECONDS = 5 * 60; // 交易可能在处理 / indexer unavailable 默认等 5 分钟
const STATE_FILE = path.resolve(process.cwd(), ".flop-claim-nonce.json");

function randomJitter(min = 5, max = 15) {
  return min + Math.floor(Math.random() * (max - min + 1));
}

function nowStr() {
  return new Date().toLocaleString("zh-CN", { hour12: false });
}

function log(msg) {
  console.log(`[${nowStr()}] ${msg}`);
}

function parseArgs(argv) {
  let keystore = process.env.FLOP_KEYSTORE || "";
  let nonce = "";

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--keystore" || arg === "-k") {
      keystore = argv[++i] || "";
    } else if (arg === "--nonce") {
      nonce = argv[++i] || "";
    } else if (arg === "--help" || arg === "-h") {
      console.log(`用法：
  node ./flop-claim-retry.mjs --keystore ./wallet.json [--nonce <旧nonce>]

说明：
  1. 密码优先读取环境变量 FLOP_PW；如果未设置，会提示你在终端隐藏输入（不会显示也不会留历史记录）。
  2. --keystore 必须填写钱包导出的 .json 文件路径，不要填钱包地址。
  3. 本脚本固定使用 ${CLI_PKG} + ${NETWORK} + ${FAUCET_ENDPOINT}。`);
      process.exit(0);
    } else if (!arg.startsWith("-") && !keystore) {
      keystore = arg;
    }
  }
  return { keystore, nonce };
}

function validateKeystorePath(inputPath) {
  let target = inputPath;
  if (!target) {
    const defaultLocal = path.resolve(process.cwd(), "wallet.json");
    if (fs.existsSync(defaultLocal)) {
      target = defaultLocal;
    }
  }

  if (!target) {
    console.error("错误：未指定钱包 JSON 文件路径。");
    console.error("请使用：node ./flop-claim-retry.mjs --keystore /你的路径/wallet.json");
    process.exit(1);
  }

  const resolved = path.resolve(target);
  if (!fs.existsSync(resolved)) {
    console.error(`错误：找不到 keystore 文件：${resolved}`);
    if (/^[1-9A-HJ-NP-Za-km-z]{46,50}$/.test(target.trim())) {
      console.error("提示：你填的好像是钱包地址！--keystore 必须填导出的 .json 文件路径，而不是钱包地址。");
    }
    process.exit(1);
  }

  if (!resolved.toLowerCase().endsWith(".json")) {
    console.error(`错误：${resolved} 不是 .json 文件，请确认传入的是钱包导出的 JSON 文件。`);
    process.exit(1);
  }

  try {
    const parsed = JSON.parse(fs.readFileSync(resolved, "utf8"));
    if (!parsed || typeof parsed !== "object" || !parsed.encoded || !parsed.encoding) {
      console.error("错误：该 JSON 文件不是有效的 Polkadot/FLOP 加密 keystore 文件。");
      process.exit(1);
    }
  } catch (err) {
    console.error(`错误：无法解析 JSON 文件：${err.message}`);
    process.exit(1);
  }

  return resolved;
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
      if (str.startsWith(question)) {
        origWrite.call(this, question);
      }
    };
    rl.question(question, (answer) => {
      rl.close();
      process.stdout.write("\n");
      resolve(answer);
    });
  });
}

function loadSavedNonce(keystorePath) {
  try {
    if (!fs.existsSync(STATE_FILE)) return "";
    const data = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    if (data && data.keystore === keystorePath && typeof data.nonce === "string" && /^\d+$/.test(data.nonce)) {
      return data.nonce;
    }
  } catch {
    // ignore corrupt state file
  }
  return "";
}

function saveNonce(keystorePath, nonce) {
  try {
    if (!nonce) {
      if (fs.existsSync(STATE_FILE)) fs.unlinkSync(STATE_FILE);
      return;
    }
    fs.writeFileSync(
      STATE_FILE,
      JSON.stringify({ keystore: keystorePath, nonce: String(nonce), updatedAt: new Date().toISOString() }, null, 2),
      "utf8"
    );
  } catch {
    // ignore state write error
  }
}

function parseJsonOutput(text) {
  if (!text) return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    // npx 可能在前面输出 npm warn/notice；从前往后尝试每个 '{'，可正确解析含嵌套对象的外层 JSON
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

function sleep(seconds) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(1, Math.ceil(seconds)) * 1000));
}

function formatDuration(seconds) {
  const s = Math.max(0, Math.ceil(seconds));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m === 0) return `${rem} 秒`;
  if (rem === 0) return `${m} 分钟`;
  return `${m} 分 ${rem} 秒`;
}

function nextBusyNonce(nonce) {
  try {
    const next = (BigInt(nonce) + 1n).toString();
    return next.length <= 19 ? next : "";
  } catch {
    return "";
  }
}

function runClaimOnce(keystorePath, password, nonce) {
  const args = [
    "--yes",
    CLI_PKG,
    "--network",
    NETWORK,
    "--keystore",
    keystorePath,
    "--password-env",
    "FLOP_PW",
    "faucet",
    "request",
    "--endpoint",
    FAUCET_ENDPOINT,
    "--json",
  ];

  if (nonce) {
    args.push("--nonce", String(nonce));
  }

  const res = spawnSync("npx", args, {
    encoding: "utf8",
    env: {
      ...process.env,
      FLOP_PW: password,
    },
    maxBuffer: 10 * 1024 * 1024,
    timeout: 3 * 60 * 1000,
  });

  return res;
}

async function main() {
  const { keystore: rawKeystore, nonce: cliNonce } = parseArgs(process.argv.slice(2));
  const keystorePath = validateKeystorePath(rawKeystore);

  let password = process.env.FLOP_PW || "";
  if (!password) {
    if (!process.stdin.isTTY) {
      console.error("错误：未设置环境变量 FLOP_PW，且当前非交互式终端，无法输入密码。");
      process.exit(1);
    }
    password = await promptHidden("请输入你的钱包 JSON 密码（输入时不会显示）：");
    if (!password) {
      console.error("错误：密码不能为空。");
      process.exit(1);
    }
  }

  let pendingNonce = cliNonce || loadSavedNonce(keystorePath);

  log(`启动 FLOP Testnet 自动领水脚本`);
  log(`CLI 版本: ${CLI_PKG}`);
  log(`网络: ${NETWORK} | 水龙头: ${FAUCET_ENDPOINT}`);
  log(`Keystore: ${keystorePath}`);
  if (pendingNonce) {
    log(`检测到待对账的旧 nonce: ${pendingNonce}（将继续复用该 nonce，不换新签名）`);
  }

  let attempt = 0;
  while (true) {
    attempt += 1;
    log(
      pendingNonce
        ? `第 ${attempt} 次尝试：使用原 nonce=${pendingNonce} 发起查询/领取...`
        : `第 ${attempt} 次尝试：发起新的 testnet 领水请求...`
    );

    const res = runClaimOnce(keystorePath, password, pendingNonce);

    if (res.error) {
      log(`执行 npx 出错：${res.error.message}`);
      log(`等待 ${formatDuration(RECONCILE_WAIT_SECONDS)} 后重试...`);
      await sleep(RECONCILE_WAIT_SECONDS);
      continue;
    }

    const outJson = parseJsonOutput(res.stdout);
    const errJson = parseJsonOutput(res.stderr);

    // 1. 命令成功退出
    if (res.status === 0 && outJson) {
      if (outJson.finalized) {
        saveNonce(keystorePath, "");
        log("🎉 领取成功且链上已最终确认（finalized）！");
        console.log(JSON.stringify(outJson, null, 2));
        log(`可在区块浏览器查询到账：https://testnet.flopscan.io （地址：${outJson.address || "见上方 JSON"}）`);
        process.exit(0);
      }

      // 已提交但尚未 finalized -> 保留同一个 nonce 复查
      if (outJson.nonce) {
        pendingNonce = String(outJson.nonce);
        saveNonce(keystorePath, pendingNonce);
      }
      log(`请求已受理（tx_hash=${outJson.tx_hash || "未知"}），但尚未 finalized。保留原 nonce=${pendingNonce}，${formatDuration(RECONCILE_WAIT_SECONDS)} 后复查...`);
      await sleep(RECONCILE_WAIT_SECONDS);
      continue;
    }

    // 2. 命令失败，解析结构化 JSON 错误
    const errObj = errJson || outJson;
    const rawMsg = [errObj?.message, res.stderr, res.stdout].filter(Boolean).join("\n").trim();
    const code = String(errObj?.code || "");
    const reason = String(errObj?.reason || "");
    const action = String(errObj?.action || "");
    const returnedNonce = errObj?.nonce ? String(errObj.nonce) : "";
    const retryAfter = Number(errObj?.retry_after_seconds);
    const retryAfterSec = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : 0;

    // 密码错误或 keystore 解密失败 -> 立即停止，不要死循环
    if (/unable to decode|bad password|passphrase|invalid keystore|ENOENT|unexpected token/i.test(rawMsg)) {
      log("❌ 钱包 JSON 解密失败（通常是密码错误或文件损坏），脚本已停止。");
      console.error(rawMsg);
      process.exit(1);
    }

    // 情况 A：交易可能还在处理 / 结果未知 / indexer unavailable -> 必须保留原 nonce 重试，不换新签名！
    const isUnknownOrIndexer =
      code === "FAUCET_OUTCOME_UNKNOWN" ||
      /indexer.*unavailable|indexer_unavailable|still processing|in flight|处理|timeout|timed out|ECONNRESET|socket hang up/i.test(
        `${reason} ${rawMsg}`
      );

    if (isUnknownOrIndexer) {
      if (returnedNonce) {
        pendingNonce = returnedNonce;
        saveNonce(keystorePath, pendingNonce);
      }
      const waitSec = Math.max(RECONCILE_WAIT_SECONDS, retryAfterSec);
      log(
        `⚠️ 提示可能仍在处理或 indexer unavailable（code=${code || "N/A"}, reason=${reason || "N/A"}）。` +
          `保留原 nonce=${pendingNonce || "无"} 不换新签名，${formatDuration(waitSec)} 后再试。`
      );
      if (errObj?.message) log(`详情：${errObj.message}`);
      await sleep(waitSec);
      continue;
    }

    // 情况 B：明确提示转账失败或 nonce 已被用 -> 按官方 CLI 提示清除旧 nonce，等 20 分钟后重新领
    if (reason === "transfer_failed" || reason === "transfer_preparation_failed" || reason === "nonce_reused") {
      log(`⚠️ 收到 reason=${reason}（${errObj?.message || rawMsg}）。按官方规则清除旧 nonce，${formatDuration(QUEUE_WAIT_SECONDS)} 后重新发起。`);
      pendingNonce = "";
      saveNonce(keystorePath, "");
      await sleep(QUEUE_WAIT_SECONDS);
      continue;
    }

    // 情况 C：503 水龙头繁忙 / 排队满（faucet_busy / queue_full）-> 官方说明未扣款，按服务端 retry_after_seconds（保底 45s + 随机抖动）重试
    const isBusy503 =
      reason === "faucet_busy" ||
      (errObj?.status === 503 && /queue.*full|queue_full|claim queue|faucet_busy|service unavailable/i.test(`${reason} ${rawMsg}`));

    if (isBusy503) {
      // faucet_busy 明确未入队未出币，清空 pendingNonce 让下次按当前时间生成递增 nonce 且保留 /limits 预检
      if (pendingNonce) {
        pendingNonce = "";
        saveNonce(keystorePath, "");
      }
      const jitter = randomJitter(5, 15);
      const waitSec = Math.max(BUSY_MIN_WAIT_SECONDS, retryAfterSec) + jitter;
      log(
        `⏳ 水龙头当前排队满（503 ${reason || "faucet_busy"}），未出币。` +
          `按服务端建议（retry_after=${retryAfterSec || "未提供"}s）等待 ${formatDuration(waitSec)} 后再试...`
      );
      if (errObj?.message) log(`详情：${errObj.message}`);
      await sleep(waitSec);
      continue;
    }

    // 情况 C1：预检 /limits 遇到 502/503 临时网关抖动（尚未发送任何 claim）-> 按 ~60s 重试，不必傻等 20 分钟
    if (
      code === "FAUCET_UNAVAILABLE" &&
      /failed before any claim was sent|nothing was sent to the faucet/i.test(rawMsg)
    ) {
      const m = rawMsg.match(/retry after\s+(\d+)\s*s/i);
      const parsedSec = m ? Number(m[1]) : 0;
      const waitSec = Math.max(60, retryAfterSec, Number.isFinite(parsedSec) ? parsedSec : 0) + randomJitter(5, 15);
      log(`⏳ 水龙头 /limits 临时网关抖动（未发单），等待 ${formatDuration(waitSec)} 后重试...`);
      if (errObj?.message) log(`详情：${errObj.message}`);
      await sleep(waitSec);
      continue;
    }

    // 情况 C2：403 agent_spend_missing -> 上次领水后尚未完成 >= 0.5 FLOP 的已结算推理，不能靠死等领水解决
    if (reason === "agent_spend_missing" || /agent_spend_missing/i.test(rawMsg)) {
      log("❌ 尚未满足补领条件（agent_spend_missing）：自上次领水后，需要先完成至少 0.5 FLOP 的已结算推理消费才能再领 10 FLOP。");
      log("请先运行：node ./flop-infer-loop.mjs --keystore ./wallet.json");
      if (errObj?.message) console.error(errObj.message);
      process.exit(1);
    }

    // 情况 D：429 限流 / 公共额度满 / 水龙头未开放 / IP 或钱包 24h 冷却 -> 至少等 20 分钟，避免触发更严格限流
    const isQueueOrRateLimited =
      code === "FAUCET_NOT_OPEN" ||
      code === "RATE_LIMITED" ||
      code === "FAUCET_UNAVAILABLE" ||
      reason === "daily_cap" ||
      reason === "daily_cap_reached" ||
      reason === "agent_daily_cap" ||
      reason === "ip_cooldown" ||
      reason === "queue_full" ||
      action === "retry_later" ||
      errObj?.status === 429 ||
      errObj?.retryable === true ||
      /too many requests|ip_cooldown/i.test(`${reason} ${rawMsg}`);

    if (isQueueOrRateLimited) {
      // 如果服务端已经关联了 nonce 且提示 retry_later / daily_cap，保留该 nonce 避免重复签名
      if (returnedNonce && code !== "FAUCET_NOT_OPEN") {
        pendingNonce = returnedNonce;
        saveNonce(keystorePath, pendingNonce);
      }
      const waitSec = Math.max(QUEUE_WAIT_SECONDS, retryAfterSec);
      log(`⏳ 水龙头排队满/限流或暂未开放（code=${code || "N/A"}, reason=${reason || errObj?.faucet_status || "N/A"}）。`);
      if (errObj?.message) log(`详情：${errObj.message}`);
      log(`将等待 ${formatDuration(waitSec)} 后再重试（不会高频狂点）...`);
      await sleep(waitSec);
      continue;
    }

    // 情况 E：不可重试的业务拒绝（例如：已领过 1 FLOP 但未完成官方推理就来领 10 FLOP）
    log("❌ 收到不可自动重试的错误，脚本停止。请把以下报错原文发给我帮你排查：");
    console.error(rawMsg || `exit code = ${res.status}`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(`[${nowStr()}] 脚本异常退出：`, err);
  process.exit(1);
});
