// Turn raw revert data from the harness into a short human reason, unwrapping v4's WrappedError.
import { decodeAbiParameters, hexToString, parseAbiItem, toFunctionSelector, type Hex } from "viem";

// Errors a probe commonly hits. Signature -> display name.
const KNOWN = [
  "HookCallFailed()",
  "CurrencyNotSettled()",
  "PoolNotInitialized()",
  "ManagerLocked()",
  "AlreadyUnlocked()",
  "InvalidHookResponse()",
  "HookDeltaExceedsSwapAmount()",
  "SwapAmountCannotBeZero()",
  "NonzeroNativeValue()",
  "PriceLimitAlreadyExceeded(uint160,uint160)",
  "PriceLimitOutOfBounds(uint160)",
  "NoLiquidityToReceiveFees()",
  "InvalidFeeForExactOut()",
  "TickLiquidityOverflow(int24)",
  "CannotUpdateEmptyPosition()",
  "UnauthorizedDynamicLPFeeUpdate()",
  "LPFeeTooLarge(uint24)",
  "NotEnoughLiquidity(bytes32)",
  "UnexpectedRevertBytes(bytes)",
  "UnexpectedCallSuccess()",
  "QuoteSwap(uint256)",
  "NotPoolManager()",
  "HookNotImplemented()",
  "OnlyManager()",
  "TransferFailed()",
  "SellDisabled()",
  "WithdrawalsPaused()",
  "TransferFromFailed()",
  "InsufficientBalance()",
  "Unauthorized()",
  "NotAllowed()",
  "OwnableUnauthorizedAccount(address)",
  "EnforcedPause()",
];

const BY_SELECTOR = new Map<string, string>(KNOWN.map((sig) => [toFunctionSelector(sig), sig]));
const WRAPPED = "0x90bfb865"; // WrappedError(address,bytes4,bytes,bytes)
const ERROR_STRING = "0x08c379a0";
const PANIC = "0x4e487b71";

export interface DecodedRevert {
  reason: string;
  /** Innermost error signature or message, e.g. "SellDisabled()". */
  inner: string;
  /** Hook address when the revert came from a hook call. */
  target?: Hex;
}

export function decodeRevert(data: Hex | string | undefined | null): DecodedRevert {
  const d = (data ?? "0x").toLowerCase() as Hex;
  if (d === "0x" || d.length < 10) {
    return { reason: "reverted without data (out of gas or bare revert)", inner: "empty revert" };
  }
  const sel = d.slice(0, 10);
  try {
    if (sel === WRAPPED) {
      const [target, , reason, details] = decodeAbiParameters(
        [{ type: "address" }, { type: "bytes4" }, { type: "bytes" }, { type: "bytes" }],
        `0x${d.slice(10)}` as Hex,
      );
      const inner = decodeRevert(reason as Hex);
      const wrap = BY_SELECTOR.get((details as string).slice(0, 10).toLowerCase()) ?? "WrappedError";
      return {
        reason: `${inner.inner} (${wrap.replace("()", "")} from ${target})`,
        inner: inner.inner,
        target: target as Hex,
      };
    }
    if (sel === ERROR_STRING) {
      const [msg] = decodeAbiParameters([{ type: "string" }], `0x${d.slice(10)}` as Hex);
      return { reason: `"${msg}"`, inner: msg as string };
    }
    if (sel === PANIC) {
      const [code] = decodeAbiParameters([{ type: "uint256" }], `0x${d.slice(10)}` as Hex);
      return { reason: `Panic(0x${(code as bigint).toString(16)})`, inner: `Panic(0x${(code as bigint).toString(16)})` };
    }
    const sig = BY_SELECTOR.get(sel);
    if (sig) {
      if (sig === "UnexpectedRevertBytes(bytes)") {
        const [inner] = decodeAbiParameters([{ type: "bytes" }], `0x${d.slice(10)}` as Hex);
        return decodeRevert(inner as Hex);
      }
      return { reason: sig, inner: sig };
    }
  } catch {
    // fall through
  }
  return { reason: `custom error ${sel}`, inner: sel };
}

/** Decode a token symbol from raw `symbol()` return data (string or bytes32). */
export function decodeSymbol(raw: string | undefined): string | undefined {
  if (!raw || raw === "0x") return undefined;
  try {
    if (raw.length >= 2 + 128) {
      const [s] = decodeAbiParameters([{ type: "string" }], raw as Hex);
      return clean(s as string);
    }
    if (raw.length === 66) return clean(hexToString(raw as Hex, { size: 32 }));
  } catch {
    // ignore
  }
  return undefined;
}

export function decodeDecimals(raw: string | undefined): number | undefined {
  if (!raw || raw.length < 66) return undefined;
  const n = Number(BigInt(raw.slice(0, 66)));
  return n <= 255 ? n : undefined;
}

function clean(s: string): string | undefined {
  const t = s.replace(/\0/g, "").replace(/[^\x20-\x7e]/g, "").trim().slice(0, 24);
  return t || undefined;
}

// Keep parseAbiItem referenced for future signature additions without unused-import lint noise.
void parseAbiItem;
