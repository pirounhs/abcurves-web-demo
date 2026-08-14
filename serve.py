#!/usr/bin/env python3
"""Serve the ABC trainer locally. Python standard library only.

    python serve.py [port]      (default port 8790)

Sends the COOP/COEP headers directly, so the page is cross-origin
isolated (5 us input timestamps) on the very first load and the
coi-sw.js service worker never needs to register. Cache-Control:
no-cache keeps every reload honest about edited files.
"""

import http.server
import os
import sys
import webbrowser

OPEN_BROWSER = '--no-browser' not in sys.argv[1:]
_args = [a for a in sys.argv[1:] if not a.startswith('-')]
PORT = int(_args[0]) if _args else 8790


class Handler(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header('Cross-Origin-Opener-Policy', 'same-origin')
        self.send_header('Cross-Origin-Embedder-Policy', 'require-corp')
        self.send_header('Cross-Origin-Resource-Policy', 'same-origin')
        self.send_header('Cache-Control', 'no-cache')
        super().end_headers()

    def log_message(self, fmt, *args):
        pass  # quiet


if __name__ == '__main__':
    os.chdir(os.path.dirname(os.path.abspath(__file__)))
    url = f'http://localhost:{PORT}/'
    print(f'ABC trainer at {url}  (Ctrl+C to stop)')
    if OPEN_BROWSER:
        try:
            webbrowser.open(url)
        except Exception:
            pass
    http.server.ThreadingHTTPServer(('127.0.0.1', PORT), Handler).serve_forever()
