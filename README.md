# FLOP Testnet 全自动领水 + 推理刷 Voucher + 超时退款工具箱（macOS / Node.js）

一套运行在你自己本机的 FLOP Testnet 自动化脚本，内置**全自动 CLI 图形化看板（TUI）**，覆盖从首笔领水到每日自动循环推理攒 Agent Voucher 与卡单超时退款的完整闭环。

> ⚠️ **安全原则**
> - **绝不提交/上传** `wallet.json`、助记词、私钥、密码或运行日志（已配置 `.gitignore` 严格忽略）。
> - 所有脚本仅调用官方 `@flop-labs/cli`（默认 `latest`，可通过 `FLOP_CLI_VERSION` 指定版本）与官方 `@flop-labs/sdk`（`0.16.0+`），强制校验官方 Testnet Genesis Hash（`0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800`）。
> - 仅连接官方测试网 `testnet`、官方水龙头 `https://faucet.flop.network` 与官方默认 RPC `wss://testnet.flop.network`。
> - 密码仅通过本机终端隐藏输入或 `FLOP_PW` 环境变量保存在内存中，绝不打印、绝不写入日志或状态文件。

---

## 目录文件说明

| 文件 | 作用 |
| --- | --- |
| `flop-dashboard.mjs` | **推荐主入口**：全自动可视化终端看板（TUI），集领水、推理、卡单退款、24h 冷却倒计时、实时余额/Voucher/Gas 监控与日志落盘于一体 |
| `import-wallet-local.sh` | 本机安全导入助记词生成加密 `wallet.json`（隐藏输入，不留命令历史，默认 `sr25519`） |
| `flop-claim-retry.mjs` | 独立自动领水脚本（领到并确认后自动退出） |
| `flop-infer-loop.mjs` | 独立推理刷 Voucher 脚本（含首笔 `1 FLOP` 低 Gas + 空闲矿工保护） |
| `flop-reclaim-channels.mjs` | 独立卡单通道超时退款脚本（仅调用 `computeChannel.timeout`，含三重手续费保护） |

---

## 环境要求

- macOS / Linux
- **Node.js 22+** 与 `npm`

首次克隆到新机器后，先安装官方 SDK 依赖：

```bash
npm install
```

---

## 快速开始（推荐：全自动图形化看板）

### 第 1 步：在本机准备好 `wallet.json`（二选一）

- **方式 A（只有助记词）**：在终端隐藏输入助记词并设置加密密码，本机生成 `./wallet.json`：
  ```bash
  bash ./import-wallet-local.sh ./wallet.json
  ```
  > 默认密钥类型 `sr25519`（与 polkadot{.js} / SubWallet / Talisman 一致）；如原钱包为 `ed25519`，改跑 `bash ./import-wallet-local.sh ./wallet.json ed25519`。
- **方式 B（已有浏览器插件钱包）**：在 polkadot{.js} / SubWallet / Talisman 中导出账户 `.json` 文件，放到本项目根目录并命名为 `wallet.json`。

### 第 2 步：启动全自动可视化看板

macOS 推荐加上 `caffeinate -i` 防止电脑休眠中断：

```bash
caffeinate -i node ./flop-dashboard.mjs --keystore ./wallet.json
```

> **只读预览（不输密码、不发交易）**：
> ```bash
> node ./flop-dashboard.mjs --keystore ./wallet.json --dry-run
> ```

---

## 看板快捷键与常用参数

### 界面快捷键
- **`p`**：暂停 / 恢复自动运行
- **`r`**：立即刷新链上余额、Agent Voucher 与基准 Gas
- **`n`**：跳过当前倒计时，立刻执行下一轮
- **`c`**：预约/立即全量扫描并检查可退款的卡单 `Open` 通道
- **`q`** 或 **`Ctrl + C`**：优雅退出（等当前操作结束后安全退出并恢复终端）

### 可选启动参数
```bash
node ./flop-dashboard.mjs --keystore ./wallet.json \
  --model auto \
  --min-free 1.2 \
  --max-gas 0.70 \
  --starter-max-fee 0.05 \
  --reclaim-max-fee 0.15 \
  --rpc wss://testnet.flop.network
```
> `--model auto`（默认）会依次检查 `qwen/qwen3-8b → 4b → 1.7b → 14b`，自动挑选最低托管且可用的在线矿工。

---

## 全自动每日闭环逻辑

1. **自动领水**：
   - `503 faucet_busy`（水龙头队列满）或 `/limits` 临时 `502/503` 网关抖动：按服务端建议（保底 45~60 秒 + 随机抖动）重试；
   - `FAUCET_OUTCOME_UNKNOWN` / `indexer unavailable` / 未 `finalized`：严格保留并复用原 `--nonce` 对账，不换新签名；
   - `429` / `daily_cap` / `FAUCET_NOT_OPEN`：至少等待 20 分钟；
   - 成功后或收到 `ip_cooldown` / `agent_daily_cap` 时自动切入精确的 24 小时冷却倒计时。
2. **首笔 `1 FLOP` 破冰保护**：
   - 检测到余额在 `0.9 ~ 1.35 FLOP` 时自动开启首笔保护：仅当链上实时基准 Gas `<= 0.05 FLOP` 且矿工 `waiting=0` 时，才花 `0.8 FLOP` 跑 1 笔（留 `~0.2 FLOP` 付 gas，同时满足 `>= 0.5 FLOP` 的 10 FLOP 补领门槛）。
3. **每日 `10 FLOP` 高 `G_n` 真实推理刷 Voucher（适配 `min(锁仓, 实跑 G_n × 固定价)` 新规）**：
   - 24 小时冷却结束后自动再领水（`2 × 上次领水后已结算消费`，保底 10、上限 1,000 FLOP），按每 FLOP 最高实跑算力优先挑选模型（`4b → 14b → 8b → 1.7b`），搭配 **多样化长文本技术 Prompt + `--max-tokens 1024`** 拉满真实算力 `G_n`；默认**自适应单笔托管额**：低 Gas（`<= 0.15 FLOP`）贴底线锁 `1 FLOP` 最大化每 FLOP Voucher，高 Gas（`> 0.15 FLOP`）自动升至 `5 FLOP` 摊薄开通道手续费占比并做大下次 `2×` 领水，同时自动预留开通道网络费缓冲并守住 `1.2 FLOP` 安全底线。
   - 推理子进程硬超时设为 **30 分钟**（完整覆盖测试网约 `1.39s/块 × 1200 块 ≈ 28 分钟` 的真实通道寿命，绝不误杀慢单），且 `session run` 优先走矿工配套直连 RPC 避开 Cloudflare WebSocket 中途断连（依然强制校验官方 Testnet Genesis Hash）；超时未返回 JSON 时会自动用 220 区块事件窗口秒级捞出通道 ID 用于到期自动退款。
4. **卡单超时自动退款**：
   - 自动循环只对失败推理记录下来的通道 ID 做 O(1) 毫秒级检查（不阻塞刷单），按 `c` 可随时触发全网通道扫描；
   - 仅对已过 `openedAt + sla.maxDuration` 的 `Open` 通道调用 `computeChannel.timeout`（绝不误调 `finalize`）；
   - 提交前实时查 `paymentInfo` 手续费报价，只要 `gas >= 可用余额`、`gas > 上限保护` 或 `gas >= 托管额` 一律自动拦截；
   - 实时从链上 `assets.account` 读取并展示最新的 Agent Voucher 余额。

---

## 独立脚本用法（按需单独使用）

```bash
# 仅自动领水（领到并确认后自动退出）
caffeinate -i node ./flop-claim-retry.mjs --keystore ./wallet.json

# 仅跑推理（先 --dry-run 只读预览）
node ./flop-infer-loop.mjs --keystore ./wallet.json --dry-run
caffeinate -i node ./flop-infer-loop.mjs --keystore ./wallet.json

# 仅检查/执行卡单超时退款（先 --dry-run 只读查费率）
node ./flop-reclaim-channels.mjs --keystore ./wallet.json --dry-run
node ./flop-reclaim-channels.mjs --keystore ./wallet.json
```

---

## 日志与状态文件

运行看板后会在本机自动生成（均已写入 `.gitignore`，不会上传）：
- `autopilot.log`：结构化 JSON Lines 运行日志，记录每次领水、推理、退款的交易哈希、通道 ID 与报错详情，方便事后排障。
- `.flop-autopilot-state.json`：断点状态（待对账 `pendingNonce`、24h 冷却时间、待跟踪通道 ID 与累计统计）。
- `.flop-autopilot.lock`：防同钱包双开锁文件。
