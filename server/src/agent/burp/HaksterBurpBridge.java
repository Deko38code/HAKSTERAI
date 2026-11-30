package ai.hakster.burp;

import burp.api.montoya.BurpExtension;
import burp.api.montoya.MontoyaApi;
import burp.api.montoya.core.BurpSuiteEdition;
import burp.api.montoya.core.Registration;
import burp.api.montoya.http.HttpService;
import burp.api.montoya.http.handler.HttpHandler;
import burp.api.montoya.http.handler.HttpRequestToBeSent;
import burp.api.montoya.http.handler.HttpResponseReceived;
import burp.api.montoya.http.handler.RequestToBeSentAction;
import burp.api.montoya.http.handler.ResponseReceivedAction;
import burp.api.montoya.http.message.HttpHeader;
import burp.api.montoya.http.message.HttpRequestResponse;
import burp.api.montoya.http.message.requests.HttpRequest;
import burp.api.montoya.http.message.responses.HttpResponse;
import burp.api.montoya.proxy.ProxyHttpRequestResponse;

import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.security.MessageDigest;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.TreeMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;

/**
 * HaksterAI Burp Bridge — a real Montoya extension for Burp Suite.
 *
 * <p>It is not a simulation: Burp loads this class, and everything it exposes is
 * Burp's own engine. Requests are sent through {@code api.http().sendRequest()},
 * history is read from {@code api.proxy().history()}, the site map from
 * {@code api.siteMap()}, and requests are handed to Repeater/Intruder. A
 * registered {@link HttpHandler} captures every message Burp processes.
 *
 * <p>The bridge listens on 127.0.0.1 only and speaks a tiny HTTP/1.1 protocol so
 * an agent (typically over SSH from another box) can drive Burp. It is written
 * against {@code java.base} only — Burp's bundled JRE ships without
 * {@code jdk.httpserver}, so {@code com.sun.net.httpserver} is deliberately not
 * used.
 *
 * <p>System properties (all optional):
 * <ul>
 *   <li>{@code hakster.bridge.port} — first port to try (default 8099; the next 20
 *       are tried if taken).</li>
 *   <li>{@code hakster.bridge.token} — when set, every call must carry a matching
 *       {@code X-Hakster-Token} header.</li>
 *   <li>{@code hakster.bridge.statefile} — where to write the startup record
 *       (default {@code /tmp/hakster-burp-bridge.json}).</li>
 * </ul>
 *
 * <p>Nothing here changes a model, route, rate, plan, or Burp configuration file.
 */
public final class HaksterBurpBridge implements BurpExtension {

    private static final String VERSION = "1.0.0";
    private static final int MAX_CAPTURED = 2000;
    private static final int MAX_BODY_REPLY = 400_000;
    private static final int MAX_REQUEST_BYTES = 8 * 1024 * 1024;

    private MontoyaApi api;
    private volatile ServerSocket serverSocket;
    private volatile boolean running;
    private Thread acceptThread;
    private ExecutorService pool;
    private String token = "";
    private int port = -1;
    private final Instant started = Instant.now();

    private final Object capLock = new Object();
    private final LinkedHashMap<Integer, Capture> captures = new LinkedHashMap<Integer, Capture>(16, 0.75f, false) {
        private static final long serialVersionUID = 1L;

        @Override
        protected boolean removeEldestEntry(Map.Entry<Integer, Capture> eldest) {
            return size() > MAX_CAPTURED;
        }
    };
    private final AtomicInteger capturedCount = new AtomicInteger();
    private final AtomicLong requestBytes = new AtomicLong();
    private final AtomicLong responseBytes = new AtomicLong();
    private final AtomicLong bridgeCalls = new AtomicLong();

    @SuppressWarnings("unused")
    private Registration handlerRegistration;

    // ── lifecycle ────────────────────────────────────────────────────────────

    @Override
    public void initialize(MontoyaApi api) {
        this.api = api;
        try {
            api.extension().setName("HaksterAI Burp Bridge");
        } catch (Throwable ignored) {
            // older loaders may not expose setName; not fatal
        }

        token = System.getProperty("hakster.bridge.token", "").trim();
        int want = Integer.getInteger("hakster.bridge.port", 8099);

        try {
            handlerRegistration = api.http().registerHttpHandler(new CaptureHandler());
        } catch (Throwable t) {
            api.logging().logToError("[hakster-burp] capture handler failed: " + t);
        }

        startServer(want);

        try {
            api.extension().registerUnloadingHandler(this::stopServer);
        } catch (Throwable ignored) {
            // unloading hook is best-effort
        }

        api.logging().logToOutput("[hakster-burp] v" + VERSION + " listening on 127.0.0.1:" + port
                + " · " + editionName() + " · " + versionString()
                + " · token " + (token.isEmpty() ? "off" : "on"));
        writeStateFile();
    }

    private void startServer(int want) {
        IOException last = null;
        for (int p = want; p <= want + 20 && p < 65535; p++) {
            try {
                ServerSocket ss = new ServerSocket();
                ss.setReuseAddress(true);
                ss.bind(new InetSocketAddress(InetAddress.getByName("127.0.0.1"), p), 64);
                serverSocket = ss;
                port = ss.getLocalPort();
                running = true;
                pool = Executors.newFixedThreadPool(4, r -> {
                    Thread t = new Thread(r, "hakster-burp-bridge");
                    t.setDaemon(true);
                    return t;
                });
                acceptThread = new Thread(this::acceptLoop, "hakster-burp-accept");
                acceptThread.setDaemon(true);
                acceptThread.start();
                return;
            } catch (IOException e) {
                last = e;
            }
        }
        api.logging().logToError("[hakster-burp] could not bind a bridge port near " + want + ": " + last);
    }

    private void stopServer() {
        running = false;
        try {
            if (serverSocket != null) {
                serverSocket.close();
            }
        } catch (IOException ignored) {
            // closing anyway
        }
        if (pool != null) {
            pool.shutdownNow();
        }
        try {
            Files.deleteIfExists(stateFile());
        } catch (IOException ignored) {
            // state file may already be gone
        }
    }

    private Path stateFile() {
        return Paths.get(System.getProperty("hakster.bridge.statefile", "/tmp/hakster-burp-bridge.json"));
    }

    private void writeStateFile() {
        String json = "{\"ok\":true,\"version\":" + quoted(VERSION)
                + ",\"port\":" + port
                + ",\"edition\":" + quoted(editionName())
                + ",\"burp\":" + quoted(versionString())
                + ",\"pid\":" + ProcessHandle.current().pid()
                + ",\"at\":" + quoted(Instant.now().toString())
                + ",\"token\":\"" + (token.isEmpty() ? "off" : "on") + "\"}";
        try {
            Files.writeString(stateFile(), json, StandardCharsets.UTF_8);
        } catch (IOException e) {
            if (api != null) {
                api.logging().logToError("[hakster-burp] could not write state file: " + e.getMessage());
            }
        }
    }

    // ── connection handling ──────────────────────────────────────────────────

    private void acceptLoop() {
        while (running) {
            try {
                Socket socket = serverSocket.accept();
                pool.submit(() -> handle(socket));
            } catch (IOException e) {
                if (running && api != null) {
                    api.logging().logToError("[hakster-burp] accept: " + e.getMessage());
                }
            }
        }
    }

    private void handle(Socket socket) {
        try (Socket sock = socket) {
            sock.setSoTimeout(30_000);
            InputStream in = new BufferedInputStream(sock.getInputStream());
            OutputStream out = new BufferedOutputStream(sock.getOutputStream());

            String requestLine = readLine(in);
            if (requestLine == null || requestLine.isEmpty()) {
                return;
            }
            Map<String, String> headers = new TreeMap<>(String.CASE_INSENSITIVE_ORDER);
            String line;
            while ((line = readLine(in)) != null && !line.isEmpty()) {
                int c = line.indexOf(':');
                if (c > 0) {
                    headers.put(line.substring(0, c).trim(), line.substring(c + 1).trim());
                }
            }
            int length = 0;
            String contentLength = headers.get("Content-Length");
            if (contentLength != null) {
                try {
                    length = Integer.parseInt(contentLength.trim());
                } catch (NumberFormatException ignored) {
                    length = 0;
                }
            }
            byte[] body = new byte[0];
            if (length > 0) {
                body = new byte[Math.min(length, MAX_REQUEST_BYTES)];
                int read = 0;
                while (read < body.length) {
                    int n = in.read(body, read, body.length - read);
                    if (n < 0) {
                        break;
                    }
                    read += n;
                }
            }

            bridgeCalls.incrementAndGet();

            if (!token.isEmpty()) {
                String got = headers.get("X-Hakster-Token");
                if (got == null || !constantEquals(got, token)) {
                    respond(out, 401, jsonError("unauthorized: send header X-Hakster-Token"));
                    return;
                }
            }

            String[] parts = requestLine.split(" ");
            String method = parts.length > 0 ? parts[0].toUpperCase(Locale.ROOT) : "GET";
            String target = parts.length > 1 ? parts[1] : "/";

            String path = target;
            Map<String, String> query = new LinkedHashMap<>();
            int q = target.indexOf('?');
            if (q >= 0) {
                path = target.substring(0, q);
                for (String kv : target.substring(q + 1).split("&")) {
                    if (kv.isEmpty()) {
                        continue;
                    }
                    int e = kv.indexOf('=');
                    String k = e < 0 ? kv : kv.substring(0, e);
                    String v = e < 0 ? "" : kv.substring(e + 1);
                    query.put(urlDecode(k), urlDecode(v));
                }
            }

            String response;
            try {
                response = route(method, path, query, headers, new String(body, StandardCharsets.UTF_8));
            } catch (Throwable t) {
                response = jsonError(t.getClass().getSimpleName() + ": " + safeMessage(t));
            }
            respond(out, 200, response);
        } catch (Throwable ignored) {
            // a single bad connection must never hurt Burp
        }
    }

    private String route(String method, String path, Map<String, String> query,
                         Map<String, String> headers, String bodyText) {
        switch (path) {
            case "/":
            case "/help":
                return help();
            case "/status":
            case "/health":
                return status();
            case "/history":
                return history(query);
            case "/captured":
                return capturedJson(query);
            case "/sitemap":
                return siteMapJson(query);
            case "/issues":
                return issues(query);
            case "/scope":
                return scope(query);
            case "/send":
                return send(headers, bodyText);
            case "/repeater":
                return handOff(headers, bodyText, query, "repeater");
            case "/intruder":
                return handOff(headers, bodyText, query, "intruder");
            case "/shutdown":
                Thread t = new Thread(this::stopServer, "hakster-burp-shutdown");
                t.setDaemon(true);
                t.start();
                return "{\"ok\":true,\"shutting_down\":true}";
            default:
                return jsonError("unknown endpoint " + path);
        }
    }

    // ── endpoints ───────────────────────────────────────────────────────────

    private String help() {
        return "{\"ok\":true,\"name\":\"HaksterAI Burp Bridge\",\"version\":" + quoted(VERSION)
                + ",\"endpoints\":["
                + "\"GET /status\",\"GET /history?limit=&host=\",\"GET /captured?limit=\","
                + "\"GET /sitemap?limit=\",\"GET /issues?limit=\","
                + "\"GET /scope?action=check|add|remove&url=\","
                + "\"POST /send  (X-Target-Url required; body = raw request)\","
                + "\"POST /repeater?tab=Name\",\"POST /intruder?tab=Name\",\"GET /shutdown\"]}";
    }

    private String status() {
        StringBuilder sb = new StringBuilder(512);
        sb.append("{\"ok\":true");
        sb.append(",\"version\":").append(quoted(VERSION));
        sb.append(",\"burp\":").append(quoted(versionString()));
        sb.append(",\"edition\":").append(quoted(editionName()));
        sb.append(",\"port\":").append(port);
        sb.append(",\"pid\":").append(ProcessHandle.current().pid());
        sb.append(",\"uptimeSec\":").append(Duration.between(started, Instant.now()).getSeconds());
        sb.append(",\"bridgeCalls\":").append(bridgeCalls.get());
        sb.append(",\"captured\":").append(capturedCount.get());
        sb.append(",\"requestBytes\":").append(requestBytes.get());
        sb.append(",\"responseBytes\":").append(responseBytes.get());
        sb.append(",\"proxyHistoryCount\":").append(proxyHistoryCount());
        sb.append(",\"capabilities\":").append(capabilities());
        sb.append("}");
        return sb.toString();
    }

    private String capabilities() {
        boolean pro = edition() == BurpSuiteEdition.PROFESSIONAL;
        return "{\"sendRequest\":true,\"proxyHistory\":true,\"siteMap\":true,"
                + "\"repeater\":true,\"intruder\":true,\"scope\":true,\"captureHandler\":true,"
                + "\"scanner\":" + pro + ","
                + "\"scannerNote\":" + quoted(pro
                        ? "audit engine available; this bridge does not start audits on its side"
                        : "Burp Community has no audit engine; passive/active scans are Pro-only")
                + ",\"collaborator\":" + pro + "}";
    }

    private String history(Map<String, String> query) {
        int limit = intArg(query.get("limit"), 50, 1, 500);
        String host = query.get("host");
        List<ProxyHttpRequestResponse> all = api.proxy().history();
        if (host != null && !host.isEmpty()) {
            List<ProxyHttpRequestResponse> filtered = new ArrayList<>();
            for (ProxyHttpRequestResponse r : all) {
                if (host.equalsIgnoreCase(String.valueOf(r.host()))) {
                    filtered.add(r);
                }
            }
            all = filtered;
        }
        int total = all.size();
        int from = Math.max(0, total - limit);
        StringBuilder sb = new StringBuilder(1024);
        sb.append("{\"ok\":true,\"total\":").append(total)
                .append(",\"returned\":").append(total - from).append(",\"entries\":[");
        for (int i = from; i < total; i++) {
            ProxyHttpRequestResponse r = all.get(i);
            if (i > from) {
                sb.append(',');
            }
            int status = 0;
            try {
                if (r.response() != null) {
                    status = r.response().statusCode();
                }
            } catch (Throwable ignored) {
                status = 0;
            }
            String mime = "";
            try {
                mime = r.mimeType() == null ? "" : r.mimeType().name();
            } catch (Throwable ignored) {
                mime = "";
            }
            sb.append("{\"id\":").append(r.id())
                    .append(",\"time\":").append(quoted(String.valueOf(r.time())))
                    .append(",\"method\":").append(quoted(String.valueOf(r.method())))
                    .append(",\"url\":").append(quoted(String.valueOf(r.url())))
                    .append(",\"status\":").append(status)
                    .append(",\"mime\":").append(quoted(mime))
                    .append("}");
        }
        sb.append("]}");
        return sb.toString();
    }

    private String siteMapJson(Map<String, String> query) {
        int limit = intArg(query.get("limit"), 100, 1, 1000);
        List<HttpRequestResponse> all = api.siteMap().requestResponses();
        int total = all.size();
        int from = Math.max(0, total - limit);
        StringBuilder sb = new StringBuilder(1024);
        sb.append("{\"ok\":true,\"total\":").append(total)
                .append(",\"returned\":").append(total - from).append(",\"entries\":[");
        for (int i = from; i < total; i++) {
            HttpRequestResponse rr = all.get(i);
            if (i > from) {
                sb.append(',');
            }
            String url = "";
            String method = "";
            try {
                url = String.valueOf(rr.request().url());
                method = String.valueOf(rr.request().method());
            } catch (Throwable ignored) {
                url = "";
            }
            int status = 0;
            try {
                if (rr.hasResponse()) {
                    status = rr.response().statusCode();
                }
            } catch (Throwable ignored) {
                status = 0;
            }
            sb.append("{\"method\":").append(quoted(method))
                    .append(",\"url\":").append(quoted(url))
                    .append(",\"status\":").append(status)
                    .append("}");
        }
        sb.append("]}");
        return sb.toString();
    }

    private String issues(Map<String, String> query) {
        int limit = intArg(query.get("limit"), 100, 1, 500);
        List<?> all;
        try {
            all = api.siteMap().issues();
        } catch (Throwable t) {
            return "{\"ok\":false,\"error\":" + quoted(safeMessage(t)) + ",\"entries\":[]}";
        }
        int total = all.size();
        int from = Math.max(0, total - limit);
        StringBuilder sb = new StringBuilder(512);
        sb.append("{\"ok\":true,\"total\":").append(total).append(",\"entries\":[");
        for (int i = from; i < total; i++) {
            if (i > from) {
                sb.append(',');
            }
            sb.append(quoted(String.valueOf(all.get(i))));
        }
        sb.append("]}");
        return sb.toString();
    }

    private String scope(Map<String, String> query) {
        String url = query.get("url");
        String action = query.getOrDefault("action", "check").toLowerCase(Locale.ROOT);
        if (url == null || url.isEmpty()) {
            return jsonError("missing url parameter");
        }
        switch (action) {
            case "add":
            case "include":
                api.scope().includeInScope(url);
                break;
            case "remove":
            case "exclude":
                api.scope().excludeFromScope(url);
                break;
            default:
                break;
        }
        boolean inScope;
        try {
            inScope = api.scope().isInScope(url);
        } catch (Throwable t) {
            return jsonError(safeMessage(t));
        }
        return "{\"ok\":true,\"url\":" + quoted(url) + ",\"inScope\":" + inScope
                + ",\"action\":" + quoted(action) + "}";
    }

    private String send(Map<String, String> headers, String bodyText) {
        String url = headers.get("X-Target-Url");
        if (url == null || url.trim().isEmpty()) {
            return jsonError("missing X-Target-Url header");
        }
        HttpRequest request;
        if (bodyText != null && !bodyText.isBlank()) {
            HttpService service = HttpService.httpService(serviceHost(url), servicePort(url), serviceSecure(url));
            request = HttpRequest.httpRequest(service, bodyText);
        } else {
            request = HttpRequest.httpRequestFromUrl(url);
            String method = headers.get("X-Method");
            if (method != null && !method.trim().isEmpty()) {
                request = request.withMethod(method.trim().toUpperCase(Locale.ROOT));
            }
        }

        long t0 = System.nanoTime();
        HttpRequestResponse rr = api.http().sendRequest(request);
        long elapsedMs = (System.nanoTime() - t0) / 1_000_000L;

        if (rr == null || !rr.hasResponse()) {
            return "{\"ok\":false,\"error\":\"Burp returned no response\",\"url\":" + quoted(url)
                    + ",\"elapsedMs\":" + elapsedMs + "}";
        }
        HttpResponse response = rr.response();
        String body = response.bodyToString();
        boolean truncated = body.length() > MAX_BODY_REPLY;
        if (truncated) {
            body = body.substring(0, MAX_BODY_REPLY);
        }
        int bodyLength;
        try {
            bodyLength = response.body().length();
        } catch (Throwable t) {
            bodyLength = body.length();
        }
        return "{\"ok\":true,\"url\":" + quoted(url)
                + ",\"status\":" + response.statusCode()
                + ",\"reason\":" + quoted(response.reasonPhrase())
                + ",\"elapsedMs\":" + elapsedMs
                + ",\"bodyLength\":" + bodyLength
                + ",\"bodyTruncated\":" + truncated
                + ",\"headers\":" + headersJson(response.headers())
                + ",\"body\":" + quoted(body)
                + "}";
    }

    private String handOff(Map<String, String> headers, String bodyText,
                           Map<String, String> query, String kind) {
        String url = headers.get("X-Target-Url");
        if (url == null || url.trim().isEmpty()) {
            return jsonError("missing X-Target-Url header");
        }
        HttpRequest request;
        if (bodyText != null && !bodyText.isBlank()) {
            HttpService service = HttpService.httpService(serviceHost(url), servicePort(url), serviceSecure(url));
            request = HttpRequest.httpRequest(service, bodyText);
        } else {
            request = HttpRequest.httpRequestFromUrl(url);
        }
        String tab = query.getOrDefault("tab", "hakster");
        if ("intruder".equals(kind)) {
            api.intruder().sendToIntruder(request, tab);
        } else {
            api.repeater().sendToRepeater(request, tab);
        }
        return "{\"ok\":true,\"sent\":" + quoted(kind) + ",\"tab\":" + quoted(tab)
                + ",\"url\":" + quoted(url) + "}";
    }

    private String capturedJson(Map<String, String> query) {
        int limit = intArg(query.get("limit"), 50, 1, 500);
        List<Capture> snapshot;
        synchronized (capLock) {
            snapshot = new ArrayList<>(captures.values());
        }
        int total = snapshot.size();
        int from = Math.max(0, total - limit);
        StringBuilder sb = new StringBuilder(1024);
        sb.append("{\"ok\":true,\"total\":" ).append(capturedCount.get())
                .append(",\"kept\":").append(total)
                .append(",\"entries\":[");
        for (int i = from; i < total; i++) {
            Capture c = snapshot.get(i);
            if (i > from) {
                sb.append(',');
            }
            sb.append("{\"id\":").append(c.id)
                    .append(",\"at\":").append(quoted(c.at))
                    .append(",\"method\":").append(quoted(String.valueOf(c.method)))
                    .append(",\"url\":").append(quoted(String.valueOf(c.url)))
                    .append(",\"status\":").append(c.status)
                    .append(",\"reqLen\":").append(c.reqLen)
                    .append(",\"respLen\":").append(c.respLen)
                    .append("}");
        }
        sb.append("]}");
        return sb.toString();
    }

    private int proxyHistoryCount() {
        try {
            return api.proxy().history().size();
        } catch (Throwable t) {
            return -1;
        }
    }

    // ── traffic capture ─────────────────────────────────────────────────────

    private final class CaptureHandler implements HttpHandler {
        @Override
        public RequestToBeSentAction handleHttpRequestToBeSent(HttpRequestToBeSent request) {
            try {
                recordRequest(request);
            } catch (Throwable ignored) {
                // capture must never affect the request
            }
            return RequestToBeSentAction.continueWith(request);
        }

        @Override
        public ResponseReceivedAction handleHttpResponseReceived(HttpResponseReceived response) {
            try {
                recordResponse(response);
            } catch (Throwable ignored) {
                // capture must never affect the response
            }
            return ResponseReceivedAction.continueWith(response);
        }
    }

    private void recordRequest(HttpRequestToBeSent request) {
        Capture c = new Capture();
        c.id = request.messageId();
        c.at = Instant.now().toString();
        c.method = request.method();
        c.url = request.url();
        try {
            c.reqLen = request.body().length();
        } catch (Throwable ignored) {
            c.reqLen = 0;
        }
        requestBytes.addAndGet(Math.max(0, c.reqLen));
        synchronized (capLock) {
            captures.put(c.id, c);
        }
        capturedCount.incrementAndGet();
    }

    private void recordResponse(HttpResponseReceived response) {
        int id = response.messageId();
        long len = 0;
        try {
            len = response.body().length();
        } catch (Throwable ignored) {
            len = 0;
        }
        responseBytes.addAndGet(Math.max(0, len));
        synchronized (capLock) {
            Capture c = captures.get(id);
            if (c == null) {
                c = new Capture();
                c.id = id;
                c.at = Instant.now().toString();
                try {
                    c.method = response.initiatingRequest().method();
                    c.url = response.initiatingRequest().url();
                } catch (Throwable ignored) {
                    c.method = "";
                    c.url = "";
                }
                captures.put(id, c);
                capturedCount.incrementAndGet();
            }
            c.status = response.statusCode();
            c.respLen = len;
        }
    }

    private static final class Capture {
        int id;
        String at = "";
        String method = "";
        String url = "";
        int status = 0;
        long reqLen;
        long respLen;
    }

    // ── http plumbing ───────────────────────────────────────────────────────

    private static String readLine(InputStream in) throws IOException {
        ByteArrayOutputStream buffer = new ByteArrayOutputStream(128);
        int c;
        while ((c = in.read()) != -1) {
            if (c == '\n') {
                return buffer.toString(StandardCharsets.ISO_8859_1).replace("\r", "");
            }
            buffer.write(c);
            if (buffer.size() > 65_536) {
                break;
            }
        }
        if (buffer.size() == 0) {
            return null;
        }
        return buffer.toString(StandardCharsets.ISO_8859_1);
    }

    private static void respond(OutputStream out, int status, String json) throws IOException {
        byte[] payload = json.getBytes(StandardCharsets.UTF_8);
        String reason = status == 200 ? "OK" : "Unauthorized";
        String head = "HTTP/1.1 " + status + " " + reason + "\r\n"
                + "Content-Type: application/json; charset=utf-8\r\n"
                + "Content-Length: " + payload.length + "\r\n"
                + "Cache-Control: no-store\r\n"
                + "Connection: close\r\n\r\n";
        out.write(head.getBytes(StandardCharsets.ISO_8859_1));
        out.write(payload);
        out.flush();
    }

    // ── small helpers ──────────────────────────────────────────────────────

    private BurpSuiteEdition edition() {
        try {
            return api.burpSuite().version().edition();
        } catch (Throwable t) {
            return null;
        }
    }

    private String editionName() {
        BurpSuiteEdition e = edition();
        return e == null ? "unknown" : e.displayName();
    }

    private String versionString() {
        try {
            return api.burpSuite().version().name() + " " + api.burpSuite().version().major()
                    + "." + api.burpSuite().version().minor();
        } catch (Throwable t) {
            return "unknown";
        }
    }

    private static URI uri(String url) {
        try {
            return URI.create(url);
        } catch (Throwable t) {
            return null;
        }
    }

    private static boolean serviceSecure(String url) {
        URI u = uri(url);
        return u != null && "https".equalsIgnoreCase(u.getScheme());
    }

    private static String serviceHost(String url) {
        URI u = uri(url);
        return u == null || u.getHost() == null ? "" : u.getHost();
    }

    private static int servicePort(String url) {
        URI u = uri(url);
        if (u != null && u.getPort() > 0) {
            return u.getPort();
        }
        return serviceSecure(url) ? 443 : 80;
    }

    private static String headersJson(List<HttpHeader> headers) {
        StringBuilder sb = new StringBuilder(256);
        sb.append('{');
        boolean first = true;
        for (HttpHeader h : headers) {
            if (!first) {
                sb.append(',');
            }
            first = false;
            sb.append(quoted(h.name())).append(':').append(quoted(h.value()));
        }
        sb.append('}');
        return sb.toString();
    }

    private static String quoted(String s) {
        if (s == null) {
            return "null";
        }
        StringBuilder sb = new StringBuilder(s.length() + 16);
        sb.append('"');
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            switch (c) {
                case '"':
                    sb.append("\\\"");
                    break;
                case '\\':
                    sb.append("\\\\");
                    break;
                case '\n':
                    sb.append("\\n");
                    break;
                case '\r':
                    sb.append("\\r");
                    break;
                case '\t':
                    sb.append("\\t");
                    break;
                default:
                    if (c < 0x20) {
                        sb.append(String.format("\\u%04x", (int) c));
                    } else {
                        sb.append(c);
                    }
            }
        }
        sb.append('"');
        return sb.toString();
    }

    private static String jsonError(String message) {
        return "{\"ok\":false,\"error\":" + quoted(message) + "}";
    }

    private static String safeMessage(Throwable t) {
        String m = t.getMessage();
        return m == null || m.isEmpty() ? t.getClass().getSimpleName() : m;
    }

    private static boolean constantEquals(String a, String b) {
        return MessageDigest.isEqual(a.getBytes(StandardCharsets.UTF_8), b.getBytes(StandardCharsets.UTF_8));
    }

    private static int intArg(String raw, int fallback, int min, int max) {
        if (raw == null) {
            return fallback;
        }
        try {
            int v = Integer.parseInt(raw.trim());
            return Math.max(min, Math.min(max, v));
        } catch (NumberFormatException e) {
            return fallback;
        }
    }

    private static String urlDecode(String s) {
        try {
            return java.net.URLDecoder.decode(s, StandardCharsets.UTF_8);
        } catch (Throwable t) {
            return s;
        }
    }
}
