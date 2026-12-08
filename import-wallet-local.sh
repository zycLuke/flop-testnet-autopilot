#!/usr/bin/env bash
# 本地安全导入助记词生成加密 wallet.json（仅在你的本机运行，不上传、不打印、不留历史记录）
# 使用官方 CLI：@flop-labs/cli（默认 latest，可通过 FLOP_CLI_VERSION 指定版本）

set -euo pipefail

CLI_PKG="@flop-labs/cli@${FLOP_CLI_VERSION:-latest}"
OUT_FILE="${1:-./wallet.json}"
KEY_TYPE="${2:-sr25519}" # polkadot{.js} / SubWallet / Talisman 默认均为 sr25519；如需 ed25519 可传第 2 个参数

if [[ -e "${OUT_FILE}" ]]; then
  echo "错误：目标文件 ${OUT_FILE} 已存在。为避免覆盖，请换一个文件名或先移走旧文件。"
  exit 1
fi

echo "将在本机使用官方 ${CLI_PKG} 生成加密 keystore：${OUT_FILE}（密钥类型：${KEY_TYPE}）"
echo "注意：以下输入均已隐藏，不会显示在屏幕上，也不会写入终端命令历史。"
echo ""

read -r -s -p "1/3 请粘贴你的钱包助记词（输入不可见），然后按回车：" FLOP_IMPORTED_SECRET
echo ""
if [[ -z "${FLOP_IMPORTED_SECRET// }" ]]; then
  echo "错误：助记词不能为空。"
  exit 1
fi

read -r -s -p "2/3 请为生成的 wallet.json 设置一个加密密码（输入不可见）：" FLOP_KEY_PASSWORD
echo ""
read -r -s -p "3/3 请再次输入该加密密码确认（输入不可见）：" FLOP_KEY_PASSWORD_CONFIRM
echo ""

if [[ -z "$FLOP_KEY_PASSWORD" ]]; then
  echo "错误：密码不能为空。"
  exit 1
fi
if [[ "$FLOP_KEY_PASSWORD" != "$FLOP_KEY_PASSWORD_CONFIRM" ]]; then
  echo "错误：两次输入的密码不一致。"
  exit 1
fi

export FLOP_IMPORTED_SECRET
export FLOP_KEY_PASSWORD

cleanup() {
  unset FLOP_IMPORTED_SECRET FLOP_KEY_PASSWORD FLOP_KEY_PASSWORD_CONFIRM
}
trap cleanup EXIT

npx --yes "$CLI_PKG" keys import \
  --secret-env FLOP_IMPORTED_SECRET \
  --password-env FLOP_KEY_PASSWORD \
  --type "$KEY_TYPE" \
  --out "$OUT_FILE"

chmod 600 "$OUT_FILE"

echo ""
echo "✅ 加密钱包文件已生成：${OUT_FILE}"
echo "请核对下方生成的钱包地址是否与你的钱包一致："
npx --yes "${CLI_PKG}" keys inspect "${OUT_FILE}"
