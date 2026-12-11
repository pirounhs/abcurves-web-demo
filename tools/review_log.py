#!/usr/bin/env python3
"""Summarise an ABCurves trainer play log (abcurves-play-log-*.json)."""
import base64, json, struct, sys
from collections import Counter
import numpy as np

def col(track, key, dtype):
    return np.frombuffer(base64.b64decode(track[key]), dtype=dtype)

def q(a, p):
    a = sorted(a)
    return round(a[min(len(a) - 1, int(len(a) * p))], 1) if a else None

def review(path):
    d = json.load(open(path))
    env = d['environment']
    print(f"== {path}\n   build {d.get('build')}  runs {len(d['runs'])}  cores {env.get('cores')}  dpr {env.get('device_pixel_ratio')}  viewport {env.get('viewport')}  UA {str(env.get('user_agent'))[:70]}")
    for r in d['runs']:
        m, s, h, f = r['meta'], r['summary'] or {}, r['health'], r['frames']
        ev = r['events']
        kinds = Counter(e[1] for e in ev)
        shots = [e for e in ev if e[1] == 'shot']
        miss = [e for e in shots if not e[2]]
        bs = [e for e in ev if e[1] == 'b']
        rel = Counter(e[2] for e in ev if e[1] == 'release')
        # time from takeover to first entry, and exits after entry
        entry, exits, noentry = [], 0, 0
        for i, e in enumerate(ev):
            if e[1] != 'b': continue
            t0, first, done = e[0], None, False
            for g in ev[i + 1:]:
                if g[1] == 'enter' and first is None: first = g[0] - t0
                elif g[1] == 'exit' and first is not None: exits += 1
                elif g[1] in ('release', 'b'): break
            if first is None: noentry += 1
            else: entry.append(first)
        hist = f['histogram']
        n = max(1, sum(hist))
        slow = sum(hist[6:]) / n
        print(f"-- {m['scenario']:9s} {m['mode']:8s} seed {m['seed']}  {round(m['duration_ms']/1000)} s  rpc {m['radians_per_count']:.6f}  interval {m['assist']['interval_ms']} ms  delay {m['assist'].get('tracking_delay_ms')} ms")
        print(f"   score {s.get('score')}  shots {s.get('shots')}  accuracy {s.get('accuracy') and round(s['accuracy']*100)}%  median time-to-hit {s.get('median_time_to_hit_ms')} ms  takeovers {len(bs)}  misses {len(miss)}")
        print(f"   takeover -> on target: p50 {q(entry,.5)} ms  p90 {q(entry,.9)} ms   never entered {noentry}   left the ball after entering {exits}")
        print(f"   releases {dict(rel)}   break-aways {h.get('breakaways')}   prefix {h.get('prefix')}   gain p50 {q([e[6] for e in bs], .5)}")
        print(f"   frames {f['count']}  max {f['max_ms']} ms  share over 22 ms {slow*100:.1f}%  stalls>=100ms {len(f['stalls'])}   stream: underruns {h['underruns']}  max late {h['maxLateMs']} ms  max compute {h['maxComputeMs']} ms  lead {h.get('lead')} ms  render {h.get('renderScale')}")
        for e in miss[:12]:
            ctx = [g for g in ev if e[0] - 700 <= g[0] <= e[0] and g[1] in ('b', 'enter', 'exit', 'release', 'onset')]
            print(f"   MISS @{e[0]:.0f} ms  focus {e[4]}  offset {e[5]} R  assist {'on' if e[6] else 'off'}   before: " + ' '.join(f"{g[1]}@{g[0]-e[0]:+.0f}" for g in ctx[-6:]))
        tr = r['track']
        t = col(tr, 't_ms_f32', '<f4'); drv = col(tr, 'driver_u8', 'u1')
        rx = col(tr, 'focus_rel_x_counts_f32', '<f4'); ry = col(tr, 'focus_rel_y_counts_f32', '<f4'); rad = col(tr, 'focus_radius_counts_f32', '<f4')
        on = drv == 1
        if on.any():
            err = np.hypot(rx[on], ry[on]) / rad[on]
            err = err[np.isfinite(err)]
            if len(err): print(f"   while the planner drove ({on.mean()*100:.0f}% of the run): on target {np.mean(err <= 1)*100:.0f}% of the time, median offset {np.median(err):.2f} R")
    return d

if __name__ == '__main__':
    for p in sys.argv[1:]: review(p)
