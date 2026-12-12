// Pump.fun 6h Paper Sprint entry: second-wave breadth bot (see strategy.ts).
// The harness sends a hello, then one batch per slot; each batch carries the
// slot's events, marks for held coins, and fills for orders decided earlier.
// We answer every batch with orders: exits for held positions first, then
// breadth-confirmed entries, then a late guardrail probe if needed.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
