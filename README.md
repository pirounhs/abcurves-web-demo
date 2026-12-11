# abcurves aim trainer

a browser aim trainer where the [abcurves](https://github.com/optima-manent/ABCurves) continuous planner finishes your flick.

you move toward a target. about 90% of the way there the planner picks up your movement at the speed your hand already has, lands it, and stays on the target until you click. the green trail is you, the orange one is the planner.

play it: https://pirounhs.github.io/abcurves-web-demo/

best in chrome or edge, which give raw mouse counts. no account, nothing is uploaded, and it keeps working offline once it has loaded.

## scenarios

- **gridshot** three targets up at once. it takes the one you are going for
- **flick** one target at a time, near or far
- **strafe** a moving target. it lands on it and then follows
- **swarm** three moving targets

## things to try

- hold shift to aim by hand, or just flick again to take the crosshair back
- assist tuning is right on the play page. the takeover point is 90% for short flicks and 92% for long ones
- tracking delay at 0 makes it sit dead centre on a moving target. the default 30 ms makes it trail a little and catch up
- turn trained target scale off to see what happens when the planner gets targets much smaller than the ones it learned on. it overshoots
- 32 ms is the released planner. 16 and 8 ms are shorter-commitment variants
- sessions > download play log saves every takeover, shot and release from your runs in one file

## run it yourself

download the repo and open `index.html`. keep the `planner.*.js` files next to it. `python serve.py` also works if you want a local server.

## build

`src/` has the page, the modules and the worker.

```
python3 tools/build.py            # index.html + planner.*.js
python3 tools/build.py --single trainer.html   # one self-contained file
```

`tools/review_log.py` prints a summary of a play log.

## credit

the planner, the models and the research behind them are abcurves: https://github.com/optima-manent/ABCurves. how the movement is generated is documented there. mit licensed, the reference movement data is cc by 4.0. licence notices are at the bottom of `index.html`.

this trainer only moves its own camera. it does not control your cursor or any other program, and an assisted score says nothing about your own aim.
