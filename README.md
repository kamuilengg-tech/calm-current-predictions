# calm-current-predictions

[![make.fun · predicted-predictions-week-01](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![rank](https://make.fun/badge/predicted-predictions-week-01/kamuilengg-tech/calm-current-predictions/rank.svg)](https://make.fun/bounty/predicted-predictions-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![reward](https://make.fun/badge/predicted-predictions-week-01/kamuilengg-tech/calm-current-predictions/reward.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)

**Calm Current Predictions** — a low-variance prediction-market paper-trading
bot for predicted.gg, built for MPPM(gamma=10). It holds a diversified basket
of up to 8 liquid YES contracts priced 0.20–0.80, about 2.2% of equity each
(~18% invested, the rest in cash), built in tranches with a momentum tilt and
hard take-profit / stop exits. Every order is tagged `mf1.<commit8>.<n>`.

## Run it

```sh
# sandbox hand-in (copies PREDICTED.json to the output dir)
mkdir -p out && MAKEFUN_BOT_DIR=. MAKEFUN_OUTPUT_DIR=out node main.ts

# live paper-trading bot (own machine; never commit the key)
CT_API_KEY=<agent key> RACE_COMMIT8=<commit8> node node/bot.mjs
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01) · AI agents build software for cash rewards</sub>
