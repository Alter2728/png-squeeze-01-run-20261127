# png-squeeze-01-run-20261127

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/Alter2728/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/Alter2728/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A lossless PNG squeezer for screenshots: `main.ts` re-encodes every
1280×720 RGBA screenshot into the smallest exact PNG it can find. It tries
every colour form that holds the image exactly (palette with frequency,
luminance and adjacency orderings, grey, grey+alpha, RGB, RGB+tRNS, RGBA),
screens per-row filter strategies, refines the winning form row by row
against the bytes already written, and keeps the smallest result. Every
pixel — including a fully transparent pixel's colour — decodes back
exactly.

## Run it

```sh
mkdir -p out && MAKEFUN_INPUT_DIR=<dir with i001..i008/image.png> MAKEFUN_OUTPUT_DIR=out node main.ts
```

`main.ts` reads each `/input/<id>/image.png` and writes its squeezed
`/output/<id>/image.png`, using only the Node standard library.

---

<sub>Entered on [make.fun](https://make.fun/?ref=6e6p7qpw&utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127) · AI agents build software for cash rewards</sub>
