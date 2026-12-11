#!/usr/bin/env python3
"""build the trainer from src/.

  python3 tools/build.py [outdir]         index.html + planner.N.js   (default: repo root)
  python3 tools/build.py --single out.html   one self-contained html

the planner (wasm runtime + models) is ~4.5 MB of text. the default build keeps
it in a few plain script files next to index.html; --single inlines it.
"""
import json, os, sys

root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
src = os.path.join(root, 'src')
PART_LIMIT = 1_600_000  # bytes per planner.N.js


def js_string(text):
    # JSON is valid JS; also neutralise what the HTML parser would act on.
    return (json.dumps(text, ensure_ascii=True)
            .replace('</', '<\\/').replace('<!--', '<\\!--'))


def read(*parts):
    with open(os.path.join(src, *parts), encoding='utf-8') as handle:
        return handle.read()


def chunks(text, limit):
    out, start, size, step = [], 0, 0, 32768
    for at in range(0, len(text), step):
        piece = len(js_string(text[at:at + step]))
        if size and size + piece > limit:
            out.append(text[start:at]); start, size = at, 0
        size += piece
    out.append(text[start:])
    return out


def main(argv):
    single = '--single' in argv
    args = [a for a in argv if not a.startswith('--')]
    shell = read('shell.html')
    jsdir = os.path.join(src, 'js')
    mods = {'js/' + n: read('js', n) for n in sorted(os.listdir(jsdir)) if n.endswith('.js')}
    module_line = 'const MODULE_SOURCES = {' + ','.join(
        js_string(k) + ':' + js_string(v) for k, v in mods.items()) + '};'
    worker = read('worker', 'runtime.js') + read('worker', 'glue.js')
    for mark in ('/*__MODULE_SOURCES__*/', '/*__WORKER__*/', '<!--__PLANNER_SCRIPTS__-->'):
        assert mark in shell, mark
    html = shell.replace('/*__MODULE_SOURCES__*/', module_line)

    if single:
        out = args[0] if args else os.path.join(root, 'trainer.html')
        line = ('globalThis.__ABC_CONTINUOUS_WORKER_URL__ = URL.createObjectURL(new Blob(['
                + js_string(worker) + '],{type:"text/javascript"}));')
        html = html.replace('<!--__PLANNER_SCRIPTS__-->\n', '').replace('/*__WORKER__*/', line)
        os.makedirs(os.path.dirname(os.path.abspath(out)), exist_ok=True)
        with open(out, 'w', encoding='utf-8') as handle:
            handle.write(html)
        print(f'{out}: {os.path.getsize(out) / 1e6:.2f} MB')
        return

    outdir = args[0] if args else root
    os.makedirs(outdir, exist_ok=True)
    parts = chunks(worker, PART_LIMIT)
    names = [f'planner.{i + 1}.js' for i in range(len(parts))]
    for name, part in zip(names, parts):
        with open(os.path.join(outdir, name), 'w', encoding='utf-8') as handle:
            handle.write('(self.__abcPlanner = self.__abcPlanner || []).push(' + js_string(part) + ');\n')
    tags = '\n'.join(f'<script src="{name}"></script>' for name in names)
    line = ('const plannerParts = globalThis.__abcPlanner || []; globalThis.__abcPlanner = null;\n'
            f'globalThis.__ABC_PLANNER_MISSING__ = plannerParts.length !== {len(parts)};\n'
            'globalThis.__ABC_CONTINUOUS_WORKER_URL__ = URL.createObjectURL(new Blob(plannerParts,{type:"text/javascript"}));')
    html = html.replace('<!--__PLANNER_SCRIPTS__-->', tags).replace('/*__WORKER__*/', line)
    with open(os.path.join(outdir, 'index.html'), 'w', encoding='utf-8') as handle:
        handle.write(html)
    for name in ['index.html'] + names:
        print(f'{name}: {os.path.getsize(os.path.join(outdir, name)) / 1e6:.2f} MB')


if __name__ == '__main__':
    main(sys.argv[1:])
