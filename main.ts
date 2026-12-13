// Entrypoint: wires the reserve-crossing strategy to the replay harness.
import { runBot } from './vendor/makefun-bot.ts';
import { ReserveCrossingTrader } from './strategy.ts';

const trader = new ReserveCrossingTrader();

await runBot({
  onBatch: (state, batch) => trader.onBatch(state, batch),
});
