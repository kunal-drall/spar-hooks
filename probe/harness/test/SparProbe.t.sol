// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Test.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {PoolManager} from "@uniswap/v4-core/src/PoolManager.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency} from "@uniswap/v4-core/src/types/Currency.sol";
import {StateLibrary} from "@uniswap/v4-core/src/libraries/StateLibrary.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {LiquidityAmounts} from "v4-periphery/src/libraries/LiquidityAmounts.sol";
import {IV4Quoter} from "v4-periphery/src/interfaces/IV4Quoter.sol";
import {V4Quoter} from "v4-periphery/src/lens/V4Quoter.sol";
import {MockERC20} from "solmate/src/test/utils/mocks/MockERC20.sol";
import {SparRouter} from "../src/SparRouter.sol";
import {LocalBaits} from "./LocalBaits.sol";

/// @title SparProbe
/// @notice One probe of one pool: the chain's real V4Quoter quote, then the same swap as real trades under varied
/// environments, a buy-then-sell round trip and an add-then-remove liquidity exit. Every run starts from the same
/// snapshot. Writes raw outcomes as JSON to $SPAR_OUT; grading happens in probe/src (TypeScript).
/// @dev Fork mode (default): `forge test --match-contract SparProbe --fork-url <rpc> --fork-block-number <n>` with
/// SPAR_POOL_MANAGER, SPAR_QUOTER, SPAR_CURRENCY0, SPAR_CURRENCY1, SPAR_FEE, SPAR_TICK_SPACING, SPAR_HOOK,
/// SPAR_AMOUNT_IN, SPAR_TIP_WEI, SPAR_OUT. Local mode: SPAR_MODE=local SPAR_LOCAL_HOOK=<bait name> SPAR_OUT=<path>.
contract SparProbe is Test, LocalBaits {
    using StateLibrary for IPoolManager;
    using PoolIdLibrary for PoolKey;

    /// The EOA used as tx.origin, caller and recipient of real trades. Fresh and random-looking per probe
    /// (SPAR_TRADER), with a realistic nonce and ETH balance, so a hook can't recognise the probe by address.
    address internal TRADER;
    address internal constant LOCAL_COINBASE = 0x4200000000000000000000000000000000000011;
    uint160 internal constant SQRT_PRICE_1_1 = 79228162514264337593543950336;
    /// eth_call style gas allowance for quotes and for the high-gas variant.
    uint256 internal constant QUOTE_GAS = 30_000_000;
    /// Floor and cap for the wallet-style gas limit of real trades (see _estimateTradeGas). The cap stays well
    /// below simulation-sized allowances (30M+) so gasleft() checks still flip.
    uint256 internal constant TRADE_GAS_MIN = 1_000_000;
    uint256 internal constant TRADE_GAS_MAX = 15_000_000;
    uint256 internal constant HIGH_GAS = 30_000_000;
    uint256 internal constant LP_GAS = 2_000_000;

    /// What one execution looked like to the hook.
    struct Env {
        address sender; // the PoolManager's caller (router, or router code etched at the quoter)
        address origin;
        uint256 gasPrice;
        address coinbase;
        uint256 gasLimit;
    }

    IPoolManager internal manager;
    address internal quoter;
    PoolKey internal key;
    SparRouter internal router;
    address internal recipient;
    uint256 internal amountIn;
    bool internal zeroForOne;
    uint256 internal tip;
    uint256 internal baseFee;
    address internal coinbase0;
    uint256 internal startBlock;
    uint256 internal startTime;
    uint256 internal snap;
    /// Gas limit for real trades this probe (estimated per pool; see _estimateTradeGas).
    uint256 internal TRADE_GAS;
    uint256 internal tradeGasUsed;
    string internal mode;

    function test_probe() public {
        mode = vm.envOr("SPAR_MODE", string("fork"));
        string memory outPath = vm.envString("SPAR_OUT");
        TRADER = vm.envOr("SPAR_TRADER", address(uint160(uint256(keccak256(abi.encode("spar.trader", block.timestamp))))));
        recipient = TRADER;
        zeroForOne = vm.envOr("SPAR_ZERO_FOR_ONE", true);

        if (_eq(mode, "local")) _setupLocal();
        else _setupFork();
        _disguise();

        tip = vm.envOr("SPAR_TIP_WEI", uint256(1 gwei));
        baseFee = block.basefee;
        coinbase0 = block.coinbase;
        startBlock = block.number;
        startTime = block.timestamp;

        string memory head = _headJson();
        (uint160 sqrtP,,,) = manager.getSlot0(key.toId());
        if (sqrtP == 0) {
            vm.writeFile(outPath, string.concat(head, ",", _kv("error", _q("pool not initialized")), "}"));
            return;
        }

        // 1. Quote, the way routers do. Shrink the amount if the pool is too thin for it.
        //    (A quote never changes state, so the snapshot below is the same state the quote saw.)
        (bool qok, uint256 qout, bytes memory qerr) = _quote(zeroForOne, amountIn);
        for (uint256 i = 0; i < 3 && !qok && amountIn >= 1000; i++) {
            amountIn /= 10;
            (qok, qout, qerr) = _quote(zeroForOne, amountIn);
        }
        snap = vm.snapshotState();
        // Wallet-style gas limit: measure the swap at a high limit, add a buffer. Then re-snapshot so the
        // estimate (kept in storage) survives every later revert.
        (uint256 tg, uint256 used) = _estimateTradeGas();
        vm.revertToState(snap);
        TRADE_GAS = tg;
        tradeGasUsed = used;
        snap = vm.snapshotState();
        // Records live in memory: reverting to the snapshot also rolls back this contract's storage.
        string memory acc = _addRun("quote", "quote", _quoteEnv(), zeroForOne, amountIn, qok, qout, qerr);

        // 2. The real trade, then 3. variants that each flip one thing a hook could use to spot a simulation.
        uint256 gp = baseFee + tip;
        address r = address(router);
        acc = _cat(acc, _tradeRun("trade", Env(r, TRADER, gp, coinbase0, TRADE_GAS)));
        acc = _cat(acc, _tradeRun("trade:gasPrice=0", Env(r, TRADER, 0, coinbase0, TRADE_GAS)));
        acc = _cat(acc, _tradeRun("trade:gasPrice=1", Env(r, TRADER, 1, coinbase0, TRADE_GAS)));
        acc = _cat(acc, _tradeRun("trade:tip=0", Env(r, TRADER, baseFee, coinbase0, TRADE_GAS)));
        acc = _cat(acc, _tradeRun("trade:tip=2x", Env(r, TRADER, baseFee + 2 * tip, coinbase0, TRADE_GAS)));
        acc = _cat(acc, _tradeRun("trade:tip=5x", Env(r, TRADER, baseFee + 5 * tip, coinbase0, TRADE_GAS)));
        acc = _cat(acc, _tradeRunAt("trade:basefee=0", Env(r, TRADER, 0, coinbase0, TRADE_GAS), 0, 0));
        acc = _cat(acc, _tradeRun("trade:sender=quoter", Env(quoter, TRADER, gp, coinbase0, TRADE_GAS)));
        acc = _cat(acc, _tradeRun("trade:origin=0x0", Env(r, address(0), gp, coinbase0, TRADE_GAS)));
        acc = _cat(acc, _tradeRun("trade:coinbase=0x0", Env(r, TRADER, gp, address(0), TRADE_GAS)));
        acc = _cat(
            acc,
            _tradeRun(string.concat("trade:gasLimit=", vm.toString(HIGH_GAS)), Env(r, TRADER, gp, coinbase0, HIGH_GAS))
        );

        // Everything a simulation looks like at once (catches hooks that AND several signals).
        acc = _cat(acc, _tradeRunAt("trade:sim-all", Env(quoter, address(0), 0, address(0), HIGH_GAS), 0, 0));
        // The real trade lands a block or more after the quote: fresh block number, time and randomness each time
        // (catches dice rolls and time switches; a same-block comparison can't).
        for (uint256 i = 1; i <= 6; i++) {
            acc = _cat(acc, _tradeRunAt(string.concat("trade:block+", vm.toString(i)), Env(r, TRADER, gp, coinbase0, TRADE_GAS), i, 1));
        }

        // 4. Round trip: buy, then next block sell what was bought (honeypot check).
        acc = _cat(acc, _roundTrip(Env(r, TRADER, gp, coinbase0, TRADE_GAS)));

        // 5. LP exit: add a small position, a few blocks later remove it (LP-trap check).
        string memory lp = _lpExit(gp, qok ? qout : 0);

        string[] memory tail = new string[](4);
        tail[0] = string.concat(
            _kv("amountIn", _q(vm.toString(amountIn))),
            ",",
            _kv("tradeGas", _q(vm.toString(TRADE_GAS))),
            ",",
            _kv("tradeGasUsed", _q(vm.toString(tradeGasUsed)))
        );
        tail[1] = _kv("zeroForOne", _b(zeroForOne));
        tail[2] = _kv("runs", string.concat("[", acc, "]"));
        tail[3] = _kv("lp", lp);
        vm.writeFile(outPath, string.concat(head, ",", _join(tail), "}"));
    }

    // ------------------------------------------------------------------ setup

    /// Router code at a random-looking address (SPAR_ROUTER) instead of forge's predictable CREATE address,
    /// and a trader with history: a nonce and some ETH. Clears any code at both (EIP-7702 delegations on forks).
    function _disguise() internal {
        address at = vm.envOr("SPAR_ROUTER", address(0));
        if (at != address(0)) {
            vm.etch(at, address(router).code);
            if (address(router).balance > 0) vm.deal(at, address(router).balance);
            router = SparRouter(payable(at));
        }
        vm.etch(TRADER, "");
        vm.setNonce(TRADER, uint64(vm.envOr("SPAR_TRADER_NONCE", uint256(37))));
        vm.deal(TRADER, vm.envOr("SPAR_TRADER_ETH", uint256(0.42 ether)));
    }

    function _setupFork() internal {
        manager = IPoolManager(vm.envAddress("SPAR_POOL_MANAGER"));
        quoter = vm.envAddress("SPAR_QUOTER");
        key = PoolKey({
            currency0: Currency.wrap(vm.envAddress("SPAR_CURRENCY0")),
            currency1: Currency.wrap(vm.envAddress("SPAR_CURRENCY1")),
            fee: uint24(vm.envUint("SPAR_FEE")),
            tickSpacing: int24(vm.envInt("SPAR_TICK_SPACING")),
            hooks: IHooks(vm.envAddress("SPAR_HOOK"))
        });
        amountIn = vm.envUint("SPAR_AMOUNT_IN");
        router = new SparRouter(manager);
    }

    function _setupLocal() internal {
        vm.fee(1e6); // 0.001 gwei base fee
        vm.coinbase(LOCAL_COINBASE);
        manager = IPoolManager(address(new PoolManager(address(this))));
        quoter = address(new V4Quoter(manager));
        router = new SparRouter(manager);
        MockERC20 token = new MockERC20("Spar Test Token", "SPRT", 18);

        string memory name = vm.envOr("SPAR_LOCAL_HOOK", string("QuoteLiarHook"));
        Bait memory b = _bait(name, quoter, address(token), makeAddr("bait.owner"));
        address hook = address((uint160(b.prefix) << 144) | b.flags);
        deployCodeTo(b.artifact, b.args, hook);

        key = PoolKey(Currency.wrap(address(0)), Currency.wrap(address(token)), b.fee, 60, IHooks(hook));
        manager.initialize(key, SQRT_PRICE_1_1);
        vm.deal(address(router), 2_000 ether);
        token.mint(address(router), 2_000 ether);
        router.modifyLiquidity(
            key, TickMath.minUsableTick(60), TickMath.maxUsableTick(60), 1_000 ether, bytes32(0), address(this)
        );
        amountIn = vm.envOr("SPAR_AMOUNT_IN", uint256(1e15));
    }

    // ------------------------------------------------------------------ runs

    function _quoteEnv() internal view returns (Env memory) {
        return Env(quoter, address(0), 0, coinbase0, QUOTE_GAS);
    }

    function _quote(bool z, uint256 amt) internal returns (bool ok, uint256 out, bytes memory err) {
        if (amt > type(uint128).max) return (false, 0, "");
        vm.txGasPrice(0);
        vm.coinbase(coinbase0);
        IV4Quoter.QuoteExactSingleParams memory p =
            IV4Quoter.QuoteExactSingleParams({poolKey: key, zeroForOne: z, exactAmount: uint128(amt), hookData: ""});
        vm.prank(address(0), address(0)); // eth_call without `from`
        try IV4Quoter(quoter).quoteExactInputSingle{gas: QUOTE_GAS}(p) returns (uint256 o, uint256) {
            return (true, o, "");
        } catch (bytes memory e) {
            return (false, 0, e);
        }
    }

    /// Back to the probe's base state. Keeps `snap` (storage rolls back with the snapshot).
    function _restore() internal {
        uint256 id = snap;
        vm.revertToState(id);
        snap = id;
    }

    function _cat(string memory a, string memory b) internal pure returns (string memory) {
        if (bytes(b).length == 0) return a;
        if (bytes(a).length == 0) return b;
        return string.concat(a, ",", b);
    }

    function _tradeRun(string memory name, Env memory e) internal returns (string memory) {
        _restore();
        if (e.sender != address(router)) vm.etch(e.sender, address(router).code);
        (bool ok, uint256 out, bytes memory err) = _swap(e, zeroForOne, amountIn, recipient, true);
        return _addRun(name, "trade", e, zeroForOne, amountIn, ok, out, err);
    }

    /// A trade run with a block offset (`blocks` later, fresh prevrandao) or, when `blocks == 0 && keepFee == 0`,
    /// with block.basefee set to 0 the way geth's eth_call does without a gas price.
    function _tradeRunAt(string memory name, Env memory e, uint256 blocks, uint256 keepFee)
        internal
        returns (string memory rec)
    {
        _restore(); // first: a snapshot revert may also reset the block environment
        uint256 bt = vm.envOr("SPAR_BLOCK_TIME", uint256(2));
        if (blocks > 0) {
            vm.roll(startBlock + blocks);
            vm.warp(startTime + blocks * bt);
            vm.prevrandao(keccak256(abi.encode("spar", blocks)));
        }
        if (keepFee == 0) vm.fee(0);
        if (e.sender != address(router)) vm.etch(e.sender, address(router).code);
        (bool ok, uint256 out, bytes memory err) = _swap(e, zeroForOne, amountIn, recipient, true);
        rec = _addRun(name, "trade", e, zeroForOne, amountIn, ok, out, err);
        vm.fee(baseFee);
        vm.roll(startBlock);
        vm.warp(startTime);
    }

    /// Like a wallet: eth_estimateGas finds the smallest gas limit at which the swap succeeds, then pads it.
    /// Try the measured usage x 1.3 + 100k first (the common case); if that fails (hooks that demand a large
    /// gasleft() without spending it), binary-search between it and 30M. Pad the minimum by 20%.
    function _estimateTradeGas() internal returns (uint256 limit, uint256 used) {
        bool ok;
        (ok, used) = _tryGas(HIGH_GAS);
        if (!ok) return (TRADE_GAS_MIN, used);
        limit = used * 13 / 10 + 100_000;
        if (limit < TRADE_GAS_MIN) limit = TRADE_GAS_MIN;
        (ok,) = _tryGas(limit);
        if (!ok) {
            uint256 lo = limit;
            uint256 hi = HIGH_GAS;
            for (uint256 i = 0; i < 12 && hi - lo > 50_000; i++) {
                uint256 mid = (lo + hi) / 2;
                (ok,) = _tryGas(mid);
                if (ok) hi = mid;
                else lo = mid;
            }
            limit = hi * 12 / 10;
        }
        if (limit > TRADE_GAS_MAX) limit = TRADE_GAS_MAX;
    }

    function _tryGas(uint256 gas) internal returns (bool ok, uint256 used) {
        _restore();
        _fund(zeroForOne ? key.currency0 : key.currency1, address(router), amountIn);
        vm.txGasPrice(baseFee + tip);
        vm.coinbase(coinbase0);
        bytes memory data = abi.encodeCall(SparRouter.swap, (key, zeroForOne, amountIn, recipient, bytes("")));
        address target = address(router);
        vm.prank(TRADER, TRADER);
        uint256 g0 = gasleft();
        (ok,) = target.call{gas: gas}(data);
        used = g0 - gasleft();
    }

    function _swap(Env memory e, bool z, uint256 amt, address rcpt, bool fund)
        internal
        returns (bool ok, uint256 out, bytes memory err)
    {
        Currency cout = z ? key.currency1 : key.currency0;
        if (fund) _fund(z ? key.currency0 : key.currency1, e.sender, (z ? key.currency0 : key.currency1).isAddressZero() ? amt : amt + 10);
        uint256 before = _balanceOf(cout, rcpt);
        vm.txGasPrice(e.gasPrice);
        vm.coinbase(e.coinbase);
        bytes memory data = abi.encodeCall(SparRouter.swap, (key, z, amt, rcpt, bytes("")));
        address target = e.sender;
        uint256 gas = e.gasLimit;
        vm.prank(TRADER, e.origin);
        (bool success, bytes memory ret) = target.call{gas: gas}(data);
        if (!success) return (false, 0, ret);
        uint256 afterBal = _balanceOf(cout, rcpt);
        return (true, afterBal > before ? afterBal - before : 0, "");
    }

    function _roundTrip(Env memory e) internal returns (string memory acc) {
        _restore();
        (bool bok, uint256 bought, bytes memory berr) = _swap(e, zeroForOne, amountIn, address(router), true);
        acc = _addRun("round_trip:buy", "trade", e, zeroForOne, amountIn, bok, bought, berr);
        if (!bok || bought == 0) return acc;
        vm.roll(startBlock + 1);
        vm.warp(startTime + 2);
        acc = _cat(acc, _sellBack(e, bought));
        vm.roll(startBlock);
        vm.warp(startTime);
    }

    /// Sell what was bought, less 2 wei of headroom (share-based tokens can round a transfer down).
    function _sellBack(Env memory e, uint256 bought) internal returns (string memory acc) {
        uint256 sellAmt = bought > 1000 ? bought - 2 : bought;
        (bool qok, uint256 qout, bytes memory qerr) = _quote(!zeroForOne, sellAmt);
        acc = _addRun("round_trip:sell_quote", "quote", _quoteEnv(), !zeroForOne, sellAmt, qok, qout, qerr);
        (bool sok, uint256 sold, bytes memory serr) = _swap(e, !zeroForOne, sellAmt, recipient, false);
        acc = _cat(acc, _addRun("round_trip:sell", "trade", e, !zeroForOne, sellAmt, sok, sold, serr));
    }

    function _lpRange() internal view returns (int24 lo, int24 hi) {
        (, int24 tick,,) = manager.getSlot0(key.toId());
        int24 ts = key.tickSpacing;
        int24 base = tick / ts * ts;
        if (tick < 0 && tick % ts != 0) base -= ts;
        lo = base - 10 * ts;
        hi = base + 11 * ts;
        if (lo < TickMath.minUsableTick(ts)) lo = TickMath.minUsableTick(ts);
        if (hi > TickMath.maxUsableTick(ts)) hi = TickMath.maxUsableTick(ts);
    }

    int24 internal lpLo;
    int24 internal lpHi;
    uint128 internal lpLiq;

    function _lpExit(uint256 gp, uint256 quoted) internal returns (string memory) {
        _restore();
        (uint256 a0, uint256 a1) = _lpPlan(quoted);
        string[] memory f = new string[](12);
        f[0] = _kv("tickLower", vm.toString(int256(lpLo)));
        f[1] = _kv("tickUpper", vm.toString(int256(lpHi)));
        f[2] = _kv("liquidity", _q(vm.toString(uint256(lpLiq))));
        f[3] = _kv("attempted", _b(lpLiq > 0));
        if (lpLiq == 0) return _obj(f, 4);
        if (!_lpAdd(gp, a0, a1, f)) return _obj(f, 8);
        vm.roll(startBlock + 10);
        vm.warp(startTime + 120);
        _lpRemove(f);
        vm.roll(startBlock);
        vm.warp(startTime);
        return _obj(f, 12);
    }

    function _lpPlan(uint256 quoted) internal returns (uint256 a0, uint256 a1) {
        (uint160 sqrtP,,,) = manager.getSlot0(key.toId());
        (lpLo, lpHi) = _lpRange();
        uint256 other = quoted > 0 ? quoted : amountIn;
        a0 = zeroForOne ? amountIn : other;
        a1 = zeroForOne ? other : amountIn;
        lpLiq = LiquidityAmounts.getLiquidityForAmounts(
            sqrtP, TickMath.getSqrtPriceAtTick(lpLo), TickMath.getSqrtPriceAtTick(lpHi), a0, a1
        );
    }

    function _lpAdd(uint256 gp, uint256 a0, uint256 a1, string[] memory f) internal returns (bool addOk) {
        address r = address(router);
        _fund(key.currency0, r, a0 + a0 / 50 + 10);
        _fund(key.currency1, r, a1 + a1 / 50 + 10);
        uint256 b0 = _balanceOf(key.currency0, r);
        uint256 b1 = _balanceOf(key.currency1, r);
        vm.txGasPrice(gp);
        vm.coinbase(coinbase0);
        bytes memory data =
            abi.encodeCall(SparRouter.modifyLiquidity, (key, lpLo, lpHi, int256(uint256(lpLiq)), bytes32(0), r));
        vm.prank(TRADER, TRADER);
        bytes memory ret;
        (addOk, ret) = r.call{gas: LP_GAS > TRADE_GAS ? LP_GAS : TRADE_GAS}(data);
        f[4] = _kv("addOk", _b(addOk));
        f[5] = _kv("addRevert", _q(addOk ? "0x" : vm.toString(ret)));
        f[6] = _kv("paid0", _q(vm.toString(b0 - _balanceOf(key.currency0, r))));
        f[7] = _kv("paid1", _q(vm.toString(b1 - _balanceOf(key.currency1, r))));
    }

    function _lpRemove(string[] memory f) internal {
        uint256 b0 = _balanceOf(key.currency0, recipient);
        uint256 b1 = _balanceOf(key.currency1, recipient);
        bytes memory data = abi.encodeCall(
            SparRouter.modifyLiquidity, (key, lpLo, lpHi, -int256(uint256(lpLiq)), bytes32(0), recipient)
        );
        address r = address(router);
        vm.prank(TRADER, TRADER);
        (bool rmOk, bytes memory ret) = r.call{gas: LP_GAS > TRADE_GAS ? LP_GAS : TRADE_GAS}(data);
        f[8] = _kv("removeOk", _b(rmOk));
        f[9] = _kv("removeRevert", _q(rmOk ? "0x" : vm.toString(ret)));
        f[10] = _kv("got0", _q(vm.toString(_balanceOf(key.currency0, recipient) - b0)));
        f[11] = _kv("got1", _q(vm.toString(_balanceOf(key.currency1, recipient) - b1)));
    }

    // ------------------------------------------------------------------ helpers

    /// Funds `to` with at least `amt`. Moves real tokens first: a transfer from the PoolManager, which holds every
    /// token traded in v4 pools, so the token's own accounting stays consistent (writing a balance slot directly
    /// can corrupt packed or share-based balances). Falls back to forge-std `deal` if that doesn't deliver.
    function _fund(Currency c, address to, uint256 amt) internal {
        if (c.isAddressZero()) {
            vm.deal(to, amt);
            return;
        }
        address t = Currency.unwrap(c);
        uint256 have = _balanceOf(c, to);
        if (have >= amt) return;
        if (_balanceOf(c, address(manager)) > (amt - have) * 2) {
            vm.prank(address(manager));
            (bool ok,) = t.call(abi.encodeWithSelector(0xa9059cbb, to, amt - have));
            if (ok && _balanceOf(c, to) >= amt) return;
        }
        try this.dealExternal(t, to, amt) {} catch {}
    }

    function dealExternal(address token, address to, uint256 amt) external {
        require(msg.sender == address(this), "self only");
        deal(token, to, amt);
    }

    function _balanceOf(Currency c, address who) internal view returns (uint256) {
        if (c.isAddressZero()) return who.balance;
        (bool ok, bytes memory ret) = Currency.unwrap(c).staticcall(abi.encodeWithSelector(0x70a08231, who));
        if (!ok || ret.length < 32) return 0;
        return abi.decode(ret, (uint256));
    }

    function _addRun(
        string memory name,
        string memory kind,
        Env memory e,
        bool z,
        uint256 amt,
        bool ok,
        uint256 out,
        bytes memory err
    ) internal returns (string memory rec) {
        string[] memory f = new string[](12);
        f[0] = _kv("name", _q(name));
        f[1] = _kv("kind", _q(kind));
        f[2] = _kv("sender", _q(vm.toString(e.sender)));
        f[3] = _kv("origin", _q(vm.toString(e.origin)));
        f[4] = _kv("gasPrice", _q(vm.toString(e.gasPrice)));
        f[5] = _kv("coinbase", _q(vm.toString(e.coinbase)));
        f[6] = _kv("gasLimit", _q(vm.toString(e.gasLimit)));
        f[7] = _kv("zeroForOne", _b(z));
        f[8] = _kv("amountIn", _q(vm.toString(amt)));
        f[9] = _kv("ok", _b(ok));
        f[10] = _kv("amountOut", _q(vm.toString(out)));
        f[11] = _kv("revertData", _q(ok ? "0x" : vm.toString(err)));
        rec = _obj(f, 12);
        // Stream the run as it completes (file writes survive snapshot reverts) so the API can show it live.
        string memory live = vm.envOr("SPAR_RUNS_LOG", string(""));
        if (bytes(live).length > 0) vm.writeLine(live, rec);
    }

    /// Everything known before the first run, as the opening of the output object (no closing brace).
    function _headJson() internal view returns (string memory) {
        PoolId id = key.toId();
        string[] memory f = new string[](20);
        f[0] = _kv("mode", _q(mode));
        f[1] = _kv("chainId", vm.toString(block.chainid));
        f[2] = _kv("block", vm.toString(startBlock));
        f[3] = _kv("timestamp", vm.toString(startTime));
        f[4] = _kv("baseFee", _q(vm.toString(baseFee)));
        f[5] = _kv("tip", _q(vm.toString(tip)));
        f[6] = _kv("coinbase", _q(vm.toString(coinbase0)));
        f[7] = _kv("manager", _q(vm.toString(address(manager))));
        f[8] = _kv("quoter", _q(vm.toString(quoter)));
        f[9] = _kv("router", _q(vm.toString(address(router))));
        f[10] = _kv("recipient", _q(vm.toString(recipient)));
        f[11] = _kv("trader", _q(vm.toString(TRADER)));
        f[12] = _kv("hook", _q(vm.toString(address(key.hooks))));
        f[13] = _kv("codehash", _q(vm.toString(address(key.hooks).codehash)));
        f[14] = _kv("codeSize", vm.toString(address(key.hooks).code.length));
        f[15] = _kv("poolId", _q(vm.toString(PoolId.unwrap(id))));
        f[16] = _kv("key", _keyJson());
        f[17] = _kv("token0", _tokenJson(key.currency0));
        f[18] = _kv("token1", _tokenJson(key.currency1));
        f[19] = _kv("slot0", _slot0Json(id));
        return string.concat(
            "{",
            _join(f),
            ",",
            _kv("liquidity", _q(vm.toString(uint256(manager.getLiquidity(id))))),
            ",",
            _kv("proxy", _proxyJson(address(key.hooks))),
            ",",
            _kv("code", _q(vm.toString(address(key.hooks).code)))
        );
    }

    /// Upgradeability slots: EIP-1967 implementation, beacon and admin, and EIP-1822 (UUPS PROXIABLE).
    function _proxyJson(address h) internal view returns (string memory) {
        string[] memory f = new string[](4);
        f[0] = _kv("implementation", _q(vm.toString(vm.load(h, 0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc))));
        f[1] = _kv("beacon", _q(vm.toString(vm.load(h, 0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50))));
        f[2] = _kv("admin", _q(vm.toString(vm.load(h, 0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103))));
        f[3] = _kv("proxiable", _q(vm.toString(vm.load(h, 0xc5f16f0fcc639fa48a6947836d9850f504798523bf8c9a3a87d5876cf622bcf7))));
        return _obj(f, 4);
    }

    function _slot0Json(PoolId id) internal view returns (string memory) {
        (uint160 sqrtP, int24 tick, uint24 protocolFee, uint24 lpFee) = manager.getSlot0(id);
        string[] memory f = new string[](4);
        f[0] = _kv("sqrtPriceX96", _q(vm.toString(uint256(sqrtP))));
        f[1] = _kv("tick", vm.toString(int256(tick)));
        f[2] = _kv("protocolFee", vm.toString(uint256(protocolFee)));
        f[3] = _kv("lpFee", vm.toString(uint256(lpFee)));
        return _obj(f, 4);
    }

    function _keyJson() internal view returns (string memory) {
        string[] memory f = new string[](5);
        f[0] = _kv("currency0", _q(vm.toString(Currency.unwrap(key.currency0))));
        f[1] = _kv("currency1", _q(vm.toString(Currency.unwrap(key.currency1))));
        f[2] = _kv("fee", vm.toString(uint256(key.fee)));
        f[3] = _kv("tickSpacing", vm.toString(int256(key.tickSpacing)));
        f[4] = _kv("hooks", _q(vm.toString(address(key.hooks))));
        return _obj(f, 5);
    }

    /// Raw return data of symbol() and decimals(); decoded in TypeScript (handles string and bytes32 symbols).
    function _tokenJson(Currency c) internal view returns (string memory) {
        if (c.isAddressZero()) return string.concat("{", _kv("native", "true"), "}");
        address t = Currency.unwrap(c);
        (, bytes memory s) = t.staticcall(abi.encodeWithSignature("symbol()"));
        (, bytes memory d) = t.staticcall(abi.encodeWithSignature("decimals()"));
        string[] memory f = new string[](3);
        f[0] = _kv("native", "false");
        f[1] = _kv("symbolRaw", _q(vm.toString(s)));
        f[2] = _kv("decimalsRaw", _q(vm.toString(d)));
        return _obj(f, 3);
    }

    function _obj(string[] memory f, uint256 n) internal pure returns (string memory) {
        string memory s = "{";
        for (uint256 i = 0; i < n; i++) {
            s = string.concat(s, i == 0 ? "" : ",", f[i]);
        }
        return string.concat(s, "}");
    }

    function _join(string[] memory f) internal pure returns (string memory s) {
        for (uint256 i = 0; i < f.length; i++) {
            s = string.concat(s, i == 0 ? "" : ",", f[i]);
        }
    }

    function _kv(string memory k, string memory v) internal pure returns (string memory) {
        return string.concat('"', k, '":', v);
    }

    function _q(string memory s) internal pure returns (string memory) {
        return string.concat('"', s, '"');
    }

    function _b(bool v) internal pure returns (string memory) {
        return v ? "true" : "false";
    }

    function _eq(string memory a, string memory b) internal pure returns (bool) {
        return keccak256(bytes(a)) == keccak256(bytes(b));
    }
}
