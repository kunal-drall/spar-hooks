#!/usr/bin/env bash
# Spar local demo environment.
#
#   script/demo-local.sh up      start anvil (fork of Unichain Sepolia, chain id 31337, port 8545) and deploy
#   script/demo-local.sh deploy  deploy again onto the running anvil
#   script/demo-local.sh check   print each demo pool's quote and GuardedSwap.preflight verdict
#   script/demo-local.sh verdict <HookName> [PASS|WARN|FAIL]   sign (anvil #1) and post a verdict by hand
#   script/demo-local.sh down    stop the anvil this script started
#
# Env: FORK_URL (default https://sepolia.unichain.org), FORK_BLOCK (optional pin), ATTESTER (default anvil #1).
# Output: contracts/deployments/31337.json. Anvil log and pid: contracts/cache/demo-local/.
# Uses anvil's well-known test key #0 inside DeployDemo; it is only ever used on this local fork.
set -euo pipefail

cd "$(dirname "$0")/.."
FORK_URL="${FORK_URL:-https://sepolia.unichain.org}"
PORT=8545
RPC="http://127.0.0.1:${PORT}"
STATE_DIR="cache/demo-local"
PIDFILE="${STATE_DIR}/anvil.pid"
LOG="${STATE_DIR}/anvil.log"
OUT="deployments/31337.json"

log() { printf '\033[1m[demo-local]\033[0m %s\n' "$*"; }

anvil_up() {
  mkdir -p "$STATE_DIR"
  anvil_down quiet
  if lsof -nP -iTCP:${PORT} -sTCP:LISTEN >/dev/null 2>&1; then
    log "port ${PORT} is busy with a process this script did not start. Stop it first."; exit 1
  fi
  local fork_args=(--fork-url "$FORK_URL" --chain-id 31337 --port "$PORT" --retries 5 --fork-retry-backoff 1000)
  if [[ -n "${FORK_BLOCK:-}" ]]; then fork_args+=(--fork-block-number "$FORK_BLOCK"); fi
  log "starting anvil: fork of ${FORK_URL}${FORK_BLOCK:+ @ ${FORK_BLOCK}}, chain id 31337, port ${PORT}"
  nohup anvil "${fork_args[@]}" >"$LOG" 2>&1 &
  echo $! >"$PIDFILE"
  for _ in $(seq 1 60); do
    if [[ "$(cast chain-id --rpc-url "$RPC" 2>/dev/null || true)" == "31337" ]]; then
      log "anvil is up (pid $(cat "$PIDFILE")), fork block $(cast block-number --rpc-url "$RPC")"
      clear_delegations
      return 0
    fi
    sleep 0.5
  done
  log "anvil did not start; see ${LOG}"; tail -20 "$LOG"; exit 1
}

# On Unichain Sepolia every default anvil account is EIP-7702-delegated to a sweeper contract that forwards any
# ETH it receives. On the fork we clear that code so the accounts are plain EOAs again, and refill them.
ANVIL_ACCOUNTS=(
  0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266 0x70997970C51812dc3A010C7d01b50e0d17dc79C8
  0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC 0x90F79bf6EB2c4f870365E785982E1f101E93b906
  0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65 0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc
  0x976EA74026E726554dB657fA54763abd0C3a0aa9 0x14dC79964da2C08b23698B3D3cc7Ca32193d9955
  0x23618e81E3f5cdF7f54C3d65f7FBc0aBf5B21E8f 0xa0Ee7A142d267C1f36714E4a8F75612F20a79720
)
clear_delegations() {
  for a in "${ANVIL_ACCOUNTS[@]}"; do
    cast rpc anvil_setCode "$a" 0x --rpc-url "$RPC" >/dev/null
    cast rpc anvil_setBalance "$a" 0x21e19e0c9bab2400000 --rpc-url "$RPC" >/dev/null # 10,000 ETH
  done
  # Pin the deployer's nonce so every run deploys to the same addresses, whatever the upstream nonce is.
  cast rpc anvil_setNonce "${ANVIL_ACCOUNTS[0]}" 0xf4240 --rpc-url "$RPC" >/dev/null # 1,000,000
  log "cleared EIP-7702 sweeper delegations on the 10 default anvil accounts, pinned deployer nonce (fork only)"
}

anvil_down() {
  if [[ -f "$PIDFILE" ]]; then
    local pid; pid="$(cat "$PIDFILE")"
    if kill -0 "$pid" 2>/dev/null; then
      kill "$pid" && [[ "${1:-}" == quiet ]] || log "stopped anvil (pid ${pid})"
      for _ in $(seq 1 20); do kill -0 "$pid" 2>/dev/null || break; sleep 0.25; done
    fi
    rm -f "$PIDFILE"
  fi
}

deploy() {
  [[ "$(cast chain-id --rpc-url "$RPC" 2>/dev/null || true)" == "31337" ]] || { log "no chain 31337 at ${RPC}; run: $0 up"; exit 1; }
  log "deploying SPRT, VerdictRegistry, GuardedSwap and 7 hook pools"
  forge script script/DeployDemo.s.sol:DeployDemo --rpc-url "$RPC" --broadcast --slow -q
  log "wrote ${OUT}"
}

check() {
  [[ -f "$OUT" ]] || { log "no ${OUT}; run: $0 up"; exit 1; }
  local guard quoter amt n
  guard=$(jq -r .guardedSwap "$OUT"); quoter=$(jq -r .quoter "$OUT"); amt=10000000000000000 # 0.01 ETH
  n=$(jq '.hooks | length' "$OUT")
  log "0.01 ETH -> SPRT on each pool (quote via V4Quoter as eth_call; preflight via GuardedSwap):"
  printf '  %-16s %-9s %-13s %-20s %s\n' NAME KIND EXPECT QUOTE_SPRT PREFLIGHT
  for i in $(seq 0 $((n - 1))); do
    local name kind expect key q pf
    name=$(jq -r ".hooks[$i].name" "$OUT"); kind=$(jq -r ".hooks[$i].kind" "$OUT"); expect=$(jq -r ".hooks[$i].expect" "$OUT")
    key=$(jq -r ".hooks[$i].poolKey | \"(\(.currency0),\(.currency1),\(.fee),\(.tickSpacing),\(.hooks))\"" "$OUT")
    q=$(cast call "$quoter" "quoteExactInputSingle(((address,address,uint24,int24,address),bool,uint128,bytes))(uint256,uint256)" \
      "(${key},true,${amt},0x)" --rpc-url "$RPC" 2>/dev/null | head -1 | awk '{print $1}' || echo "revert")
    pf=$(cast call "$guard" "preflight(((address,address,uint24,int24,address),bool,uint128,bytes)[],bool)(bool,uint256,bytes4)" \
      "[(${key},true,0,0x)]" false --rpc-url "$RPC" 2>/dev/null | tr '\n' ' ' || echo "error")
    printf '  %-16s %-9s %-13s %-20s %s\n' "$name" "$kind" "$expect" "$(cast from-wei "${q:-0}" 2>/dev/null || echo "$q")" "$pf"
  done
  log "preflight: (ok, badHop, selector). 0x919f72f0 = HookNotCleared (no verdict yet); LPTrapHook needs none (no swap flags, static fee)."
}

verdict() {
  [[ -n "${1:-}" ]] || { echo "usage: $0 verdict <HookName> [PASS|WARN|FAIL]"; exit 2; }
  HOOK_NAME="$1" GRADE="${2:-PASS}" forge script script/PostVerdict.s.sol:PostVerdict --rpc-url "$RPC" --broadcast -q
  local hook reg
  hook=$(jq -r --arg n "$1" '.hooks[] | select(.name == $n) | .address' "$OUT"); reg=$(jq -r .registry "$OUT")
  log "posted ${2:-PASS} for $1 (${hook}); isCleared(allowWarn=false) = $(cast call "$reg" 'isCleared(address,bool)(bool)' "$hook" false --rpc-url "$RPC")"
}

case "${1:-up}" in
  up) anvil_up; deploy; check ;;
  deploy) deploy; check ;;
  check) check ;;
  verdict) shift; verdict "$@" ;;
  down) anvil_down ;;
  *) echo "usage: $0 [up|deploy|check|verdict <HookName> [GRADE]|down]"; exit 2 ;;
esac
