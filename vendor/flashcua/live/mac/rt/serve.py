"""The reaction page and its log (log.jsonl), on this Mac only:  python3 serve.py [port]"""
import http.server, json, os, sys, time
os.chdir(os.path.dirname(os.path.abspath(__file__)))
class H(http.server.SimpleHTTPRequestHandler):
    def do_POST(self):
        b = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        with open("log.jsonl", "a") as f: f.write(json.dumps(dict(json.loads(b), got=time.time() * 1e3)) + "\n")
        self.send_response(204); self.end_headers()
    def log_message(self, *a): pass
http.server.ThreadingHTTPServer(("127.0.0.1", int(sys.argv[1]) if len(sys.argv) > 1 else 8795), H).serve_forever()
