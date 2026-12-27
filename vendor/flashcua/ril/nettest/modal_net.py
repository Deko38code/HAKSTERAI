"""Loopback transfer of an 8.4 MB HTTP request body inside a Modal container (no GPU): where do 40 ms steps come from?"""
import modal

app = modal.App("rt-nettest", image=modal.Image.debian_slim(python_version="3.12").pip_install("uvicorn[standard]"))

SERVER = r'''
import sys, time, socket, uvicorn
QUICK = len(sys.argv) > 2 and sys.argv[2] == "quickack"
async def app(scope, receive, send):
    if scope["type"] != "http":
        return
    t0 = time.monotonic_ns(); n = 0
    while True:
        m = await receive()
        n += len(m.get("body", b""))
        if not m.get("more_body"):
            break
    ms = (time.monotonic_ns() - t0) / 1e6
    body = f"{ms:.2f}".encode()
    await send({"type": "http.response.start", "status": 200, "headers": [(b"content-length", str(len(body)).encode())]})
    await send({"type": "http.response.body", "body": body})
kw = dict(uds=sys.argv[1][4:]) if sys.argv[1].startswith("uds:") else dict(host="127.0.0.1", port=int(sys.argv[1]))
uvicorn.run(app, log_level="error", **kw)
'''

CLIENT = r'''
import http.client, socket, sys, time, statistics as st
mode, target, idle = sys.argv[1], sys.argv[2], float(sys.argv[3])
body = b"x" * 8_370_000
class UDS(http.client.HTTPConnection):
    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM); self.sock.connect(target[4:])
conn = UDS("localhost") if target.startswith("uds:") else http.client.HTTPConnection("127.0.0.1", int(target), timeout=60)
res = []
for i in range(12):
    time.sleep(idle)
    t = time.monotonic_ns()
    if mode == "one":          # headers and body in one send
        conn.connect() if conn.sock is None else None
        req = b"POST /v1/chat/completions HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: %d\r\n\r\n" % len(body)
        conn.sock.sendall(req + body)
        r = http.client.HTTPResponse(conn.sock, method="POST"); r.begin(); srv = float(r.read())
    else:
        conn.request("POST", "/v1/chat/completions", body=body, headers={"Content-Type": "application/json"})
        srv = float(conn.getresponse().read())
    res.append(((time.monotonic_ns() - t) / 1e6, srv))
c = sorted(x for x, _ in res[2:]); s = sorted(y for _, y in res[2:])
print(f"{mode:8s} {target[:4]:5s} idle {idle:4.2f}s: client round trip median {st.median(c):7.1f} ms (min {c[0]:.1f}, max {c[-1]:.1f}); server body receive median {st.median(s):7.1f} ms; all server: {[round(y) for _, y in res]}")
'''


@app.function(cpu=8, memory=8192, timeout=600)
def run() -> str:
    import pathlib, subprocess, sys, time
    pathlib.Path("/tmp/s.py").write_text(SERVER); pathlib.Path("/tmp/c.py").write_text(CLIENT)
    out = [subprocess.run("uname -r; cat /proc/sys/net/ipv4/tcp_slow_start_after_idle 2>&1; cat /proc/sys/net/ipv4/tcp_rmem 2>&1; dmesg 2>/dev/null | head -3; ls /proc/sys/net/ipv4 2>/dev/null | wc -l",
                          shell=True, capture_output=True, text=True).stdout.replace("\n", " | ")]
    for target in ("8101", "uds:/tmp/s.sock"):
        srv = subprocess.Popen([sys.executable, "/tmp/s.py", target])
        time.sleep(2.5)
        for mode in ("request", "one"):
            for idle in (0.0, 0.5):
                p = subprocess.run([sys.executable, "/tmp/c.py", mode, target, str(idle)], capture_output=True, text=True)
                out.append((p.stdout + p.stderr[-600:]).strip())
        srv.terminate(); srv.wait()
    return "\n".join(out)


@app.local_entrypoint()
def main():
    print(run.remote())
