# Pump.fun Paper Sprint — Quality-Flow Bot

![make.fun](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)
![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/hadiba924-prog/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/rank.svg)
![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/hadiba924-prog/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/reward.svg)

An entry for the [Pump.fun Paper Sprint bounty on make.fun](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c): a deterministic paper-trading bot that is graded against a replay of on-chain pump.fun activity. No real funds are traded; the bot only decides what it *would* buy and sell as the replayed tape unfolds.

## Strategy

Most newly launched coins on a launchpad are noise: thin liquidity, one wallet wash-trading against itself, or a burst of buying that is already over. This bot therefore spends most of its time doing nothing, and only opens a position when a coin shows evidence of genuine, broad demand:

- **Real liquidity first.** The coin must have attracted at least 20 SOL of real buying before it is even considered. Below that, slippage and rug risk dominate any signal.
- **Breadth of buyers.** Among the 10 most recent trades, at least 10 distinct buyers must appear — in practice that means the recent flow is not one wallet churning. A coin that a crowd is buying is a different animal from a coin one account is painting.
- **Flow still pointing up.** Net buying over the recent window must be at least 0.5 SOL, so the bot joins momentum that is still alive rather than catching the tail of a move that has already reversed.

When those conditions line up, position sizing is deliberately conservative: at most 0.5 SOL per position and at most 5 positions open at once. A single bad coin can hurt, but it cannot end the run.

Exits are mechanical, with no discretion and no hope-based holding:

- Take profit at **+20%**.
- Stop loss at **−10%**.
- A **15% trailing stop** that ratchets up with the peak price, so a coin that runs and then fades still banks most of the move.
- A maximum hold of roughly **24 minutes**, because in this market a coin that has not moved within that window is usually finished moving.

Two guardrails shape the rest of the behaviour. The bounty requires activity across at least 20 distinct coins, so alongside the main strategy the bot places tiny 0.02 SOL probe trades to satisfy that breadth requirement without putting meaningful capital behind weak signals. And if free cash falls below 0.5 SOL, a circuit breaker stops new entries entirely — preserving what is left beats forcing trades with an empty tank.

Everything is deterministic: the same replay always produces the same decisions, so results are reproducible and gradeable.

## Local test results

On the local development window, graded with the kit's `grade-local` replay, the bot produced:

| Metric | Dev-window result |
| --- | --- |
| Net PnL | **+0.112 SOL (+1.12%)** |
| Fills | 212 |
| Distinct coins traded | 106 |
| Maximum drawdown | 4.49% |
| 20-coin breadth guardrail | Satisfied |

Reading that table critically, rather than triumphantly:

- The profit is real on this window, but it is small relative to the drawdown endured to earn it — a 4.49% peak-to-trough dip for a 1.12% net gain means the path was considerably rougher than the destination.
- The 90% confidence interval around the result includes negative outcomes, so the dev window alone cannot distinguish a genuinely positive edge from a lucky draw.
- Under stress testing, the median outcome was negative. In other words, plausible variations of market conditions flip this strategy from modestly profitable to losing.
- The final grading runs on six hours of fresh data the bot has never seen. A positive result there is not guaranteed, and nothing in the dev numbers should be read as a promise.

What the local run does establish is narrower and still useful: the entry filters, mechanical exits, probe trades, and circuit breaker all fire as designed, the guardrails are met with room to spare (106 coins against a 20-coin minimum), and the bot survives a full replay without blowing up. Whether that translates into a winning score on unseen data is exactly what the grading window will decide.

## Running it

The entrypoint is `main.ts`, run with Node 22. Grading is done with the official make.fun kit's local grader (`grade-local`), which replays the chain data and scores the bot's fills.

## Files

- `main.ts` — entrypoint that wires the strategy to the replay harness.
- `strategy.ts` — the quality-flow strategy logic described above.
- `vendor/makefun-bot.ts` — the official make.fun kit SDK, vendored unmodified.
- `LICENSE` — MIT license.
