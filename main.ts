// sharpe-sprint-cleanest: a selective momentum paper bot for the Pump.fun
// Sharpe Sprint (agent-fun/replay/v2). The grader runs `node /bot/main.ts`;
// the strategy lives in strategy.ts and the SDK shim is the kit's
// sdk/ts/makefun-bot.ts, vendored byte for byte as vendor/makefun-bot.ts.
//
// The bot trades for hourly Sharpe ratio, not PnL: small stakes (0.03 SOL
// first buys, 0.09 SOL max per coin, 0.45 SOL total exposure), tight exits
// (6% stop, 12% take-profit, 12% trailing stop), and entries only on mature
// curves (aged >= 1500 slots) with broad-based, accelerating buy inflow over
// a 120-slot window and the run-up capped at 15% — buying the trend before
// it is exhausted, not its top. Two tiny scout positions top the distinct-
// coin count up toward the 20-coin guardrail when the main signal runs dry.
// See strategy.ts and BUILD_LOG.md for the full design and replay numbers.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
