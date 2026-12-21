// Pump.fun 6H Paper Sprint entry. The grader runs `node /bot/main.ts`: the
// vendored shim reads the hello message, then one batch per slot, and writes
// back the orders this strategy decides for that slot. All trading logic
// lives in strategy.ts; this file only wires it to the wire.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
