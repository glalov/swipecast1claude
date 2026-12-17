"""Serve a checkout of the site with gzip for text files (like the live site compresses), SPA fallback to index.html."""
import gzip, http.server, os, socketserver, sys
ROOT, PORT = sys.argv[1], int(sys.argv[2])
os.chdir(ROOT)
CACHE = {}
class H(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_GET(self):
        path = self.path.split("?", 1)[0]
        fs = self.translate_path(path)
        if os.path.isdir(fs):
            fs = os.path.join(fs, "index.html")
        if not os.path.exists(fs) and "." not in os.path.basename(path):
            fs = os.path.join(ROOT, "index.html")
        if os.path.isfile(fs) and fs.endswith((".js", ".html", ".css", ".json", ".svg")):
            if fs not in CACHE:
                CACHE[fs] = gzip.compress(open(fs, "rb").read(), 9)
            body = CACHE[fs]
            self.send_response(200)
            self.send_header("Content-Type", self.guess_type(fs))
            self.send_header("Content-Encoding", "gzip")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers(); self.wfile.write(body); return
        if not os.path.exists(fs):
            self.send_error(404); return
        self.path = "/" + os.path.relpath(fs, ROOT)
        return super().do_GET()
class S(socketserver.ThreadingTCPServer):
    allow_reuse_address = True; daemon_threads = True
S(("127.0.0.1", PORT), H).serve_forever()
