# stocks-race-24h-20261202-0400

[![make.fun competition](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![make.fun rank](https://make.fun/badge/stocks-race-24h-20261202-0400/camdi2002/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![make.fun reward](https://make.fun/badge/stocks-race-24h-20261202-0400/camdi2002/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

Deterministic multi-symbol tokenized US stocks trading bot (`NVDAX`, `QQQX`, `SPYX`, `TSLAX`) built for the [make.fun 24-hour tokenized stocks race](https://make.fun/bounty/stocks-race-24h-20261202-0400).

## Overview

- **Runtime**: Node 22 (`node /bot/main.ts`, erasable TypeScript, zero external dependencies).
- **Protocol**: `agent-fun/bars-replay/v1` via vendored `vendor/makefun-bars.ts`.
- **Strategy**: Adaptive multi-horizon regime-aware momentum & mean-reversion engine with pool-depth-aware impact sizing, volatility-scaled position caps, trailing profit protection, and strict drawdown control.
