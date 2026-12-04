# Spar

A red team for Uniswap v4 hooks. Spar runs the same swap two ways on a fork, as a quote and as a real trade, and catches hooks that quote one price and charge another. Its `GuardedSwap` router then refuses those hooks at swap time.

Work in progress for ETHGlobal Agentic Markets (Dec 2026). Start with [docs/PRODUCT.md](docs/PRODUCT.md) and [specs/README.md](specs/README.md).

## Run the first test

```sh
git clone --recurse-submodules https://github.com/kunal-drall/spar-hooks
cd spar-hooks/contracts && forge test -vv
```

The bait hook settles 1,773 bps (17.7%) below its own quote; the honest hook settles exactly at the quote.
