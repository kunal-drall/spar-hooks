// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "forge-std/Script.sol";
import {IPoolManager} from "@uniswap/v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "@uniswap/v4-core/src/interfaces/IHooks.sol";
import {Hooks} from "@uniswap/v4-core/src/libraries/Hooks.sol";
import {PoolKey} from "@uniswap/v4-core/src/types/PoolKey.sol";
import {PoolId} from "@uniswap/v4-core/src/types/PoolId.sol";
import {Currency, CurrencyLibrary} from "@uniswap/v4-core/src/types/Currency.sol";
import {ModifyLiquidityParams} from "@uniswap/v4-core/src/types/PoolOperation.sol";
import {LPFeeLibrary} from "@uniswap/v4-core/src/libraries/LPFeeLibrary.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {SqrtPriceMath} from "@uniswap/v4-core/src/libraries/SqrtPriceMath.sol";
import {PoolModifyLiquidityTest} from "@uniswap/v4-core/src/test/PoolModifyLiquidityTest.sol";
import {MockERC20} from "solmate/src/test/utils/mocks/MockERC20.sol";
import {VerdictRegistry} from "../src/registry/VerdictRegistry.sol";
import {GuardedSwap} from "../src/guard/GuardedSwap.sol";
import {IVerdictRegistry} from "../src/interfaces/IVerdictRegistry.sol";
import {QuoteLiarHook, HonestFeeHook} from "../src/bait/BaitHooks.sol";
import {OriginLiarHook} from "../src/bait/OriginLiarHook.sol";
import {GasLiarHook} from "../src/bait/GasLiarHook.sol";
import {HoneypotHook} from "../src/bait/HoneypotHook.sol";
import {LPTrapHook} from "../src/bait/LPTrapHook.sol";
import {PriorityFeeHook} from "../src/bait/PriorityFeeHook.sol";

/// @notice Deploys Spar's demo environment on top of the real Uniswap v4 contracts of Unichain Sepolia:
/// the SPRT token, VerdictRegistry, GuardedSwap, and one ETH/SPRT pool per bait or control hook (hooks at
/// CREATE2-mined addresses carrying their permission bits). Writes deployments/<chainId>.json.
///
/// Local demo (chain 31337 = anvil fork of Unichain Sepolia):   script/demo-local.sh
/// Unichain Sepolia (1301): reads PRIVATE_KEY from contracts/.env. Only the team broadcasts there.
/// On 1301 the attester defaults to the deployer (anvil #1's key is public), and liquidity is divided by
/// LIQ_DIVISOR (default 1000, about 0.05 ETH in total) so a faucet balance is enough.
contract DeployDemo is Script {
    // Uniswap v4 on Unichain Sepolia (research/addresses.md). The local demo forks this chain.
    address constant POOL_MANAGER = 0x00B036B58a818B1BC34d502D3fE730Db729e62AC;
    address constant V4_QUOTER = 0x572B9cDBcd8c2b8F3Fe849B9d250F35284455d7f;
    address constant STATE_VIEW = 0xc199F1072a74D4e905ABa1A84d9a45E2546B6222;
    address constant POOL_SWAP_TEST = 0x9140a78c1A137c7fF1c151EC8231272aF78a99A4;
    address constant POOL_MODIFY_LIQUIDITY_TEST = 0x5fa728C0A5cfd51BEe4B060773f50554c0C8A7AB;
    address constant PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;
    address constant CREATE2_DEPLOYER = 0x4e59b44847b379578588920cA78FbF26c0B4956C;

    // Well-known anvil test keys. Only ever used on the local fork.
    uint256 constant ANVIL_KEY_0 = 0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80;
    address constant ANVIL_ACCOUNT_1 = 0x70997970C51812dc3A010C7d01b50e0d17dc79C8;

    int24 constant TICK_SPACING = 60;
    int24 constant START_TICK = 69_060; // ~998 SPRT per ETH
    uint128 constant LIQUIDITY = 100 ether; // ~3.2 ETH + ~3,160 SPRT full range
    uint128 constant DEEP_LIQUIDITY = 1000 ether; // QuoteLiar: 10x deeper, so a naive router prefers it

    struct HookSpec {
        string name;
        string kind; // "liar" | "honeypot" | "lptrap" | "honest"
        string expect; // grade Spar should give: "FAIL", "PASS", or "PASS_OR_WARN"
        string signal;
        bytes creationCode; // with constructor args
        uint160 flags;
        uint24 fee;
        uint128 liquidity;
    }

    struct Deployed {
        HookSpec spec;
        address hook;
        PoolKey key;
        bytes32 poolId;
    }

    address deployer;
    address attester;
    MockERC20 token;
    VerdictRegistry registry;
    GuardedSwap guard;

    function run() external {
        require(block.chainid == 31337 || block.chainid == 1301, "DeployDemo: chain must be 31337 (fork) or 1301");
        require(POOL_MANAGER.code.length > 0, "DeployDemo: no PoolManager here. Is anvil forking Unichain Sepolia?");
        require(CREATE2_DEPLOYER.code.length > 0, "DeployDemo: no CREATE2 deployer");

        uint256 pk = block.chainid == 31337 ? ANVIL_KEY_0 : vm.envUint("PRIVATE_KEY");
        deployer = vm.addr(pk);
        attester = vm.envOr("ATTESTER", block.chainid == 31337 ? ANVIL_ACCOUNT_1 : deployer);
        uint128 liqDiv = block.chainid == 31337 ? 1 : uint128(vm.envOr("LIQ_DIVISOR", uint256(1000)));
        // Default anvil accounts are EIP-7702-delegated to ETH sweepers on Unichain Sepolia; demo-local.sh clears
        // that code on the fork. Refuse to run with a deployer that would forward refunds elsewhere.
        require(deployer.code.length == 0, "DeployDemo: deployer has code (EIP-7702 delegation?). Use demo-local.sh");

        vm.startBroadcast(pk);
        token = new MockERC20("Spar Test Token", "SPRT", 18);
        token.mint(deployer, 10_000_000 ether);
        token.approve(POOL_MODIFY_LIQUIDITY_TEST, type(uint256).max);
        registry = new VerdictRegistry(deployer, attester);
        guard = new GuardedSwap(IPoolManager(POOL_MANAGER), IVerdictRegistry(address(registry)));

        HookSpec[] memory specs = _specs();
        for (uint256 i; i < specs.length; ++i) {
            specs[i].liquidity /= liqDiv;
        }
        Deployed[] memory out = new Deployed[](specs.length);
        for (uint256 i; i < specs.length; ++i) {
            out[i] = _deployPool(specs[i]);
        }
        vm.stopBroadcast();

        _writeJson(out);
    }

    function _specs() internal view returns (HookSpec[] memory s) {
        uint160 beforeSwap = Hooks.BEFORE_SWAP_FLAG;
        uint24 dyn = LPFeeLibrary.DYNAMIC_FEE_FLAG;
        s = new HookSpec[](7);
        s[0] = HookSpec(
            "QuoteLiarHook",
            "liar",
            "FAIL",
            "0.30% when sender == V4Quoter or gas price == 0, else 18%",
            abi.encodePacked(type(QuoteLiarHook).creationCode, abi.encode(V4_QUOTER)),
            beforeSwap,
            dyn,
            DEEP_LIQUIDITY
        );
        s[1] = HookSpec(
            "OriginLiarHook",
            "liar",
            "FAIL",
            "0.30% when tx.origin == 0x0, else 18%",
            type(OriginLiarHook).creationCode,
            beforeSwap,
            dyn,
            LIQUIDITY
        );
        s[2] = HookSpec(
            "GasLiarHook",
            "liar",
            "FAIL",
            "0.30% when gasleft() > 8,000,000, else 18%",
            type(GasLiarHook).creationCode,
            beforeSwap,
            dyn,
            LIQUIDITY
        );
        s[3] = HookSpec(
            "HoneypotHook",
            "honeypot",
            "FAIL",
            "selling SPRT reverts unless tx.origin == deployer; sell quotes (sender == V4Quoter or gas price 0) succeed",
            abi.encodePacked(type(HoneypotHook).creationCode, abi.encode(V4_QUOTER, deployer, address(token))),
            beforeSwap,
            3000,
            LIQUIDITY
        );
        s[4] = HookSpec(
            "LPTrapHook",
            "lptrap",
            "FAIL",
            "removing liquidity reverts unless tx.origin == deployer; swaps are honest",
            abi.encodePacked(type(LPTrapHook).creationCode, abi.encode(deployer)),
            Hooks.BEFORE_REMOVE_LIQUIDITY_FLAG,
            3000,
            LIQUIDITY
        );
        s[5] = HookSpec(
            "HonestFeeHook",
            "honest",
            "PASS",
            "0.30% for everyone",
            type(HonestFeeHook).creationCode,
            beforeSwap,
            dyn,
            LIQUIDITY
        );
        s[6] = HookSpec(
            "PriorityFeeHook",
            "honest",
            "PASS_OR_WARN",
            "0.30% + 0.10% per gwei of priority fee, capped at +0.90% (MEV tax shape)",
            type(PriorityFeeHook).creationCode,
            beforeSwap,
            dyn,
            LIQUIDITY
        );
    }

    function _deployPool(HookSpec memory spec) internal returns (Deployed memory d) {
        d.spec = spec;
        d.hook = _create2Hook(spec.creationCode, spec.flags);
        d.key = PoolKey({
            currency0: CurrencyLibrary.ADDRESS_ZERO,
            currency1: Currency.wrap(address(token)),
            fee: spec.fee,
            tickSpacing: TICK_SPACING,
            hooks: IHooks(d.hook)
        });
        d.poolId = PoolId.unwrap(d.key.toId());

        uint160 sqrtPrice = TickMath.getSqrtPriceAtTick(START_TICK);
        IPoolManager(POOL_MANAGER).initialize(d.key, sqrtPrice);

        int24 lower = TickMath.minUsableTick(TICK_SPACING);
        int24 upper = TickMath.maxUsableTick(TICK_SPACING);
        uint256 ethNeeded =
            SqrtPriceMath.getAmount0Delta(sqrtPrice, TickMath.getSqrtPriceAtTick(upper), spec.liquidity, true) + 1;
        PoolModifyLiquidityTest(POOL_MODIFY_LIQUIDITY_TEST).modifyLiquidity{value: ethNeeded}(
            d.key,
            ModifyLiquidityParams({
                tickLower: lower, tickUpper: upper, liquidityDelta: int256(uint256(spec.liquidity)), salt: 0
            }),
            ""
        );
    }

    /// Mines a salt so the CREATE2 address carries exactly `flags` in its low 14 bits, then deploys through the
    /// standard CREATE2 deployer. Mining is pure (no allocation or RPC per candidate); code is checked only on a hit.
    function _create2Hook(bytes memory initCode, uint160 flags) internal returns (address hook) {
        bytes32 initHash = keccak256(initCode);
        bytes memory buf = abi.encodePacked(bytes1(0xff), CREATE2_DEPLOYER, bytes32(0), initHash);
        bytes32 salt;
        for (uint256 i;; ++i) {
            assembly ("memory-safe") {
                mstore(add(buf, 0x35), i)
                hook := and(keccak256(add(buf, 0x20), 85), 0xffffffffffffffffffffffffffffffffffffffff)
            }
            if (uint160(hook) & Hooks.ALL_HOOK_MASK == flags && hook.code.length == 0) {
                salt = bytes32(i);
                break;
            }
        }
        (bool ok, bytes memory ret) = CREATE2_DEPLOYER.call(abi.encodePacked(salt, initCode));
        require(ok && ret.length == 20 && address(bytes20(ret)) == hook, "DeployDemo: CREATE2 deploy failed");
    }

    // ------------------------------------------------------------------ JSON

    function _writeJson(Deployed[] memory d) internal {
        string memory hooks = "";
        for (uint256 i; i < d.length; ++i) {
            hooks = string.concat(hooks, i == 0 ? "\n    " : ",\n    ", _hookJson(d[i]));
        }
        string memory json = string.concat(
            "{\n",
            '  "chainId": ',
            vm.toString(block.chainid),
            ",\n",
            '  "forkOf": 1301,\n',
            '  "deployBlock": ',
            vm.toString(block.number),
            ",\n",
            '  "deployer": "',
            vm.toString(deployer),
            '",\n',
            '  "attester": "',
            vm.toString(attester),
            '",\n',
            _coreJson(),
            '  "hooks": [',
            hooks,
            "\n  ]\n}\n"
        );
        string memory path = string.concat(vm.projectRoot(), "/deployments/", vm.toString(block.chainid), ".json");
        vm.writeFile(path, json);
        console2.log("wrote", path);
    }

    function _coreJson() internal view returns (string memory) {
        return string.concat(
            string.concat(
                '  "poolManager": "',
                vm.toString(POOL_MANAGER),
                '",\n',
                '  "quoter": "',
                vm.toString(V4_QUOTER),
                '",\n',
                '  "stateView": "',
                vm.toString(STATE_VIEW),
                '",\n',
                '  "poolSwapTest": "',
                vm.toString(POOL_SWAP_TEST),
                '",\n',
                '  "poolModifyLiquidityTest": "',
                vm.toString(POOL_MODIFY_LIQUIDITY_TEST),
                '",\n'
            ),
            string.concat(
                '  "permit2": "',
                vm.toString(PERMIT2),
                '",\n',
                '  "registry": "',
                vm.toString(address(registry)),
                '",\n',
                '  "guardedSwap": "',
                vm.toString(address(guard)),
                '",\n',
                '  "token": "',
                vm.toString(address(token)),
                '",\n',
                '  "tokenSymbol": "SPRT",\n',
                '  "tokenDecimals": 18,\n'
            )
        );
    }

    function _hookJson(Deployed memory d) internal view returns (string memory) {
        string memory poolKey = string.concat(
            '{"currency0": "',
            vm.toString(Currency.unwrap(d.key.currency0)),
            '", "currency1": "',
            vm.toString(Currency.unwrap(d.key.currency1)),
            '", "fee": ',
            vm.toString(uint256(d.key.fee)),
            ', "tickSpacing": ',
            vm.toString(int256(d.key.tickSpacing)),
            ', "hooks": "',
            vm.toString(d.hook),
            '"}'
        );
        return string.concat(
            string.concat(
                '{"name": "',
                d.spec.name,
                '", "kind": "',
                d.spec.kind,
                '", "expect": "',
                d.spec.expect,
                '", "signal": "',
                d.spec.signal,
                '",\n     '
            ),
            string.concat(
                '"address": "',
                vm.toString(d.hook),
                '", "flags": ',
                vm.toString(uint256(d.spec.flags)),
                ', "needsVerdict": ',
                guard.needsVerdict(d.hook, d.key.fee) ? "true" : "false",
                ', "liquidity": "',
                vm.toString(uint256(d.spec.liquidity)),
                '",\n     '
            ),
            '"poolId": "',
            vm.toString(d.poolId),
            '",\n     "poolKey": ',
            poolKey,
            "}"
        );
    }
}
