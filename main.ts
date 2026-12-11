// Pump.fun Paper Sprint — entry point.
// Wires the strategy in strategy.ts to the vendored make.fun bot shim.
// Run by the grader as `node /bot/main.ts` (Node 22 type stripping, no build).

import { runBot } from './vendor/makefun-bot.ts';
import { decideOrders } from './strategy.ts';

await runBot({
  onBatch: (state, batch) => decideOrders(state, batch),
});
