// viem ABIs, written by hand from contracts/src/interfaces/*.sol and Uniswap v4 sources.
import { keccak256, parseAbi, toBytes } from "viem";

const POOL_KEY = "struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }";

export const guardedSwapAbi = parseAbi([
  POOL_KEY,
  "struct Hop { PoolKey key; bool zeroForOne; uint128 minAmountOut; bytes hookData; }",
  "function swapExactIn(Hop[] path, address currencyIn, uint128 amountIn, uint128 minAmountOut, address recipient, uint256 deadline, bool allowWarn) payable returns (uint256 amountOut)",
  "function preflight(Hop[] path, bool allowWarn) view returns (bool ok, uint256 badHop, bytes4 reason)",
  "function preflightError(Hop[] path, bool allowWarn) view returns (bytes err)",
  "function needsVerdict(address hook, uint24 fee) pure returns (bool)",
  "function registry() view returns (address)",
  "function poolManager() view returns (address)",
  "error HookNotCleared(uint256 hopIndex, address hook, uint8 grade)",
  "error HookCodeChanged(uint256 hopIndex, address hook, bytes32 verdictCodehash, bytes32 currentCodehash)",
  "error HopSlippage(uint256 hopIndex, uint256 amountOut, uint256 minAmountOut)",
  "error FinalSlippage(uint256 amountOut, uint256 minAmountOut)",
  "error DeadlinePassed(uint256 deadline)",
  "error InvalidPath()",
  "error InvalidRecipient()",
  "error InsufficientValue(uint256 value, uint256 amountIn)",
  "error EthRefundFailed()",
  "error NotPoolManager()",
  "event GuardedSwap(address indexed sender, address indexed recipient, address currencyIn, address currencyOut, uint256 amountIn, uint256 amountOut, uint256 hops)",
]);

export const verdictRegistryAbi = parseAbi([
  "struct Verdict { uint8 grade; uint16 maxGapBps; uint32 failedChecks; uint64 probedAt; uint64 forkBlock; bytes32 codehash; bytes32 reportHash; address attester; string reportURI; }",
  "function post(uint256 chainId, address hook, Verdict v)",
  "function postSigned(uint256 chainId, address hook, Verdict v, bytes signature)",
  "function verdictOf(uint256 chainId, address hook) view returns (Verdict)",
  "function isCleared(address hook, bool allowWarn) view returns (bool)",
  "function isAttester(address account) view returns (bool)",
  "function setAttester(address attester, bool allowed)",
  "function domainSeparator() view returns (bytes32)",
  "error NotAttester(address account)",
  "error StaleVerdict(uint64 storedProbedAt, uint64 newProbedAt)",
  "error InvalidGrade()",
  "event VerdictPosted(uint256 indexed chainId, address indexed hook, uint8 grade, uint16 maxGapBps, bytes32 codehash, bytes32 reportHash, address indexed attester)",
]);

export const v4QuoterAbi = parseAbi([
  POOL_KEY,
  "struct QuoteExactSingleParams { PoolKey poolKey; bool zeroForOne; uint128 exactAmount; bytes hookData; }",
  "function quoteExactInputSingle(QuoteExactSingleParams params) returns (uint256 amountOut, uint256 gasEstimate)",
  "error UnexpectedRevertBytes(bytes revertData)",
]);

/** v4-core PoolSwapTest: a plain test router with no slippage check. The "naive" router in the demo. */
export const poolSwapTestAbi = parseAbi([
  POOL_KEY,
  "struct SwapParams { bool zeroForOne; int256 amountSpecified; uint160 sqrtPriceLimitX96; }",
  "struct TestSettings { bool takeClaims; bool settleUsingBurn; }",
  "function swap(PoolKey key, SwapParams params, TestSettings testSettings, bytes hookData) payable returns (int256 delta)",
]);

export const poolModifyLiquidityTestAbi = parseAbi([
  POOL_KEY,
  "struct ModifyLiquidityParams { int24 tickLower; int24 tickUpper; int256 liquidityDelta; bytes32 salt; }",
  "function modifyLiquidity(PoolKey key, ModifyLiquidityParams params, bytes hookData) payable returns (int256 delta)",
]);

export const poolManagerAbi = parseAbi([
  POOL_KEY,
  "function initialize(PoolKey key, uint160 sqrtPriceX96) returns (int24 tick)",
  "event Initialize(bytes32 indexed id, address indexed currency0, address indexed currency1, uint24 fee, int24 tickSpacing, address hooks, uint160 sqrtPriceX96, int24 tick)",
  "event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)",
  "error WrappedError(address target, bytes4 selector, bytes reason, bytes details)",
  "error CurrencyNotSettled()",
]);

export const stateViewAbi = parseAbi(["function getLiquidity(bytes32 poolId) view returns (uint128 liquidity)"]);

export const erc20Abi = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function transfer(address to, uint256 amount) returns (bool)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
]);

/** GuardedSwap error selector -> name, for decoding preflight's `reason`. */
export const GUARD_ERROR_BY_SELECTOR: Record<string, string> = Object.fromEntries(
  guardedSwapAbi
    .filter((i) => i.type === "error")
    .map((i) => {
      const e = i as { name: string; inputs: readonly { type: string }[] };
      const sig = `${e.name}(${e.inputs.map((x) => x.type).join(",")})`;
      return [keccak256(toBytes(sig)).slice(0, 10), e.name];
    }),
);

export const GRADE_NAMES = ["NONE", "PASS", "WARN", "FAIL"] as const;
