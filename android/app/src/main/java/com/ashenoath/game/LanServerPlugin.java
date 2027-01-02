package com.ashenoath.game;

import android.content.res.AssetManager;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.NetworkInterface;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Enumeration;
import java.util.HashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Ashen Oath — in-app LAN server for the phone app.
 *
 * A phone cannot run Node, but it can run a TCP server. This plugin binds 0.0.0.0 on 5199
 * (5199..5218 fallback) and speaks just enough HTTP + WebSocket (RFC 6455) for the game:
 *  - GET /api/health and /api/lobby return JSON (the lobby snapshot is fed by the simulation worker),
 *  - every other GET serves the game itself out of the APK's bundled assets (public/…), so another
 *    phone or a desktop on the same Wi-Fi can open http://<phone-ip>:5199 and play,
 *  - /ws is the real-time game socket. Frames are relayed to the web layer as small events
 *    ({t:'c'|'d'|'x', id, s}); the simulation itself runs in a browser Worker (src/host/hostWorker.ts).
 *
 * The phone's own Capacitor WebView connects to 127.0.0.1:<port>/ws like any other client, which
 * makes the app a complete standalone game: Training works with no PC and the phone can host.
 */
@CapacitorPlugin(name = "LanServer")
public class LanServerPlugin extends Plugin {
    private static final int DEFAULT_PORT = 5199;
    private static final int PORT_TRIES = 20;
    private static final long MAX_PAYLOAD = 512 * 1024;
    private static final String WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
    private static final String[] ROOMS = { "ffa", "duel", "ffa-wait", "duel-wait", "training" };

    private static final Map<String, String> MIME = new HashMap<>();
    static {
        MIME.put(".html", "text/html; charset=utf-8");
        MIME.put(".js", "text/javascript; charset=utf-8");
        MIME.put(".mjs", "text/javascript; charset=utf-8");
        MIME.put(".css", "text/css; charset=utf-8");
        MIME.put(".json", "application/json; charset=utf-8");
        MIME.put(".svg", "image/svg+xml");
        MIME.put(".png", "image/png");
        MIME.put(".jpg", "image/jpeg");
        MIME.put(".jpeg", "image/jpeg");
        MIME.put(".webp", "image/webp");
        MIME.put(".ico", "image/x-icon");
        MIME.put(".woff2", "font/woff2");
        MIME.put(".woff", "font/woff");
        MIME.put(".mp3", "audio/mpeg");
        MIME.put(".ogg", "audio/ogg");
        MIME.put(".wav", "audio/wav");
        MIME.put(".glb", "model/gltf-binary");
        MIME.put(".gltf", "model/gltf+json");
    }

    private volatile ServerSocket server;
    private volatile boolean running = false;
    private volatile int port = 0;
    private volatile String lobbyJson = "{\"ok\":true,\"rooms\":[]}";
    private final Map<Integer, Conn> conns = new ConcurrentHashMap<>();
    private final AtomicInteger nextId = new AtomicInteger(1);
    private final ExecutorService writers = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "ashen-lan-writer");
        t.setDaemon(true);
        return t;
    });
    private final Handler main = new Handler(Looper.getMainLooper());

    // ── Plugin API ────────────────────────────────────────────────────────────

    @PluginMethod
    public void start(PluginCall call) {
        Integer wantObj = call.getInt("port", DEFAULT_PORT);
        int want = wantObj == null ? DEFAULT_PORT : wantObj;
        synchronized (this) {
            if (running) { call.resolve(infoObject()); return; }
            ServerSocket ss = null;
            int picked = 0;
            for (int i = 0; i < PORT_TRIES && ss == null; i++) {
                int p = want + i;
                if (p > 65535) break;
                try {
                    ServerSocket c = new ServerSocket();
                    c.setReuseAddress(true);
                    c.bind(new InetSocketAddress("0.0.0.0", p), 64);
                    ss = c;
                    picked = p;
                } catch (IOException ignored) { /* try the next port */ }
            }
            if (ss == null) {
                call.reject("Could not open a port for the in-app server.");
                return;
            }
            server = ss;
            port = picked;
            running = true;
        }
        Thread accept = new Thread(this::acceptLoop, "ashen-lan-accept");
        accept.setDaemon(true);
        accept.start();
        call.resolve(infoObject());
    }

    @PluginMethod
    public void stop(PluginCall call) {
        shutdown();
        call.resolve();
    }

    @PluginMethod
    public void info(PluginCall call) {
        call.resolve(infoObject());
    }

    @PluginMethod
    public void setLobby(PluginCall call) {
        String j = call.getString("json");
        if (j != null && !j.isEmpty()) lobbyJson = j;
        call.resolve();
    }

    @PluginMethod
    public void send(PluginCall call) {
        Integer id = call.getInt("id");
        String text = call.getString("text");
        Conn c = id == null ? null : conns.get(id);
        if (c != null && text != null) c.sendText(text);
        call.resolve();
    }

    @PluginMethod
    public void close(PluginCall call) {
        Integer id = call.getInt("id");
        Conn c = id == null ? null : conns.get(id);
        if (c != null) c.closeFromHost();
        call.resolve();
    }

    @Override
    protected void handleOnDestroy() {
        shutdown();
        super.handleOnDestroy();
    }

    private void shutdown() {
        running = false;
        ServerSocket ss = server;
        server = null;
        if (ss != null) {
            try { ss.close(); } catch (IOException ignored) {}
        }
        for (Conn c : conns.values()) c.closeFromHost();
        conns.clear();
        port = 0;
    }

    private JSObject infoObject() {
        JSObject o = new JSObject();
        o.put("running", running);
        o.put("port", port);
        JSArray arr = new JSArray();
        for (String u : lanUrls()) arr.put(u);
        o.put("lan", arr);
        return o;
    }

    private List<String> lanUrls() {
        Set<String> out = new LinkedHashSet<>();
        int p = port;
        if (p <= 0) return new ArrayList<>();
        try {
            Enumeration<NetworkInterface> nis = NetworkInterface.getNetworkInterfaces();
            while (nis != null && nis.hasMoreElements()) {
                NetworkInterface ni = nis.nextElement();
                if (ni.isLoopback() || !ni.isUp()) continue;
                Enumeration<InetAddress> addrs = ni.getInetAddresses();
                while (addrs.hasMoreElements()) {
                    InetAddress a = addrs.nextElement();
                    if (a instanceof Inet4Address && !a.isLoopbackAddress() && !a.isLinkLocalAddress()) {
                        out.add("http://" + a.getHostAddress() + ":" + p);
                    }
                }
            }
        } catch (Exception ignored) {}
        return new ArrayList<>(out);
    }

    private void emit(String t, int id, String s) {
        JSObject o = new JSObject();
        o.put("t", t);
        o.put("id", id);
        if (s != null) o.put("s", s);
        main.post(() -> notifyListeners("net", o));
    }

    // ── Accept loop + per-connection dispatch ────────────────────────────────

    private void acceptLoop() {
        while (running) {
            ServerSocket ss = server;
            if (ss == null) break;
            try {
                Socket sock = ss.accept();
                Thread t = new Thread(() -> handle(sock), "ashen-lan-conn");
                t.setDaemon(true);
                t.start();
            } catch (IOException e) {
                if (!running) break;
            }
        }
    }

    private void handle(Socket sock) {
        try {
            sock.setTcpNoDelay(true);
            sock.setSoTimeout(15000);
            BufferedInputStream in = new BufferedInputStream(sock.getInputStream());
            OutputStream out = sock.getOutputStream();
            String head = readHeader(in);
            if (head == null) { closeQuietly(sock); return; }
            String[] lines = head.split("\r\n");
            if (lines.length == 0) { closeQuietly(sock); return; }
            String[] req = lines[0].split(" ");
            if (req.length < 2) { closeQuietly(sock); return; }
            String method = req[0].toUpperCase(Locale.ROOT);
            String target = req[1];
            Map<String, String> headers = new HashMap<>();
            for (int i = 1; i < lines.length; i++) {
                int c = lines[i].indexOf(':');
                if (c > 0) headers.put(lines[i].substring(0, c).trim().toLowerCase(Locale.ROOT), lines[i].substring(c + 1).trim());
            }
            String upgrade = headers.get("upgrade");
            if (upgrade != null && upgrade.toLowerCase(Locale.ROOT).contains("websocket")) {
                wsSession(sock, in, out, headers);
                return;
            }
            handleHttp(sock, in, out, method, target);
        } catch (Exception e) {
            // Dropped connection — the socket is closed below either way.
        } finally {
            closeQuietly(sock);
        }
    }

    // ── Plain HTTP: API + static game files out of the APK assets ─────────────

    private static final String CORS = "Access-Control-Allow-Origin: *\r\n"
            + "Access-Control-Allow-Methods: GET, OPTIONS\r\n"
            + "Access-Control-Allow-Headers: Content-Type\r\n";

    private void handleHttp(Socket sock, InputStream in, OutputStream out, String method, String target) throws IOException {
        String path = target;
        int q = path.indexOf('?');
        if (q >= 0) path = path.substring(0, q);
        try { path = java.net.URLDecoder.decode(path, "UTF-8"); } catch (Exception ignored) {}
        if (path == null || path.isEmpty()) path = "/";

        if (path.equals("/api/health") || path.equals("/api/lobby")) {
            if (method.equals("OPTIONS")) {
                writeResponse(out, 204, "No Content", CORS + "Content-Length: 0\r\n", new byte[0], true);
                return;
            }
            String body = path.equals("/api/health") ? healthJson() : lobbyJson;
            byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
            writeResponse(out, 200, "OK",
                    CORS + "Content-Type: application/json; charset=utf-8\r\nCache-Control: no-store\r\n",
                    bytes, method.equals("HEAD"));
            return;
        }

        // Static assets bundled in the APK (android/app/src/main/assets/public/…).
        String rel = path;
        while (rel.startsWith("/")) rel = rel.substring(1);
        if (rel.isEmpty()) rel = "index.html";
        if (rel.contains("..")) { writeText(out, 403, "Forbidden"); return; }
        byte[] data = readAsset("public/" + rel);
        String served = rel;
        if (data == null && !rel.contains(".")) {
            // SPA fallback for extension-less paths.
            data = readAsset("public/index.html");
            served = "index.html";
        }
        if (data == null) { writeText(out, 404, "Not found"); return; }
        String ext = "";
        int dot = served.lastIndexOf('.');
        if (dot >= 0) ext = served.substring(dot).toLowerCase(Locale.ROOT);
        String type = MIME.get(ext);
        if (type == null) type = "application/octet-stream";
        String cache = ext.equals(".html") ? "no-cache" : "public, max-age=31536000, immutable";
        writeResponse(out, 200, "OK",
                "Content-Type: " + type + "\r\nCache-Control: " + cache + "\r\n",
                data, method.equals("HEAD"));
    }

    private byte[] readAsset(String name) {
        AssetManager am = getContext().getAssets();
        InputStream is = null;
        try {
            is = am.open(name, AssetManager.ACCESS_STREAMING);
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[16384];
            int n;
            while ((n = is.read(buf)) > 0) bos.write(buf, 0, n);
            return bos.toByteArray();
        } catch (FileNotFoundException e) {
            return null;
        } catch (IOException e) {
            return null;
        } finally {
            if (is != null) try { is.close(); } catch (IOException ignored) {}
        }
    }

    private String healthJson() {
        try {
            JSONObject o = new JSONObject();
            o.put("ok", true);
            o.put("name", "Ashen Oath");
            o.put("tickRate", 30);
            o.put("host", true);
            JSONArray rooms = new JSONArray();
            for (String r : ROOMS) rooms.put(r);
            o.put("rooms", rooms);
            JSONArray lan = new JSONArray();
            for (String u : lanUrls()) lan.put(u);
            o.put("lan", lan);
            return o.toString();
        } catch (Exception e) {
            return "{\"ok\":true}";
        }
    }

    private static void writeText(OutputStream out, int code, String text) throws IOException {
        byte[] bytes = (text + "\n").getBytes(StandardCharsets.UTF_8);
        writeResponse(out, code, code == 404 ? "Not Found" : "Forbidden",
                "Content-Type: text/plain; charset=utf-8\r\n", bytes, false);
    }

    private static void writeResponse(OutputStream out, int code, String reason, String headers, byte[] body, boolean headOnly) throws IOException {
        StringBuilder sb = new StringBuilder();
        sb.append("HTTP/1.1 ").append(code).append(' ').append(reason).append("\r\n");
        sb.append(headers);
        sb.append("Content-Length: ").append(body.length).append("\r\n");
        sb.append("Connection: close\r\n\r\n");
        out.write(sb.toString().getBytes(StandardCharsets.ISO_8859_1));
        if (!headOnly && body.length > 0) out.write(body);
        out.flush();
    }

    private static String readHeader(BufferedInputStream in) throws IOException {
        ByteArrayOutputStream buf = new ByteArrayOutputStream(512);
        int state = 0;
        while (buf.size() < 32768) {
            int c = in.read();
            if (c < 0) return buf.size() == 0 ? null : new String(buf.toByteArray(), StandardCharsets.ISO_8859_1);
            buf.write(c);
            if (c == '\r') state = (state == 2) ? 3 : 1;
            else if (c == '\n') {
                if (state == 1) state = 2;
                else if (state == 3) break;
                else state = 0;
            } else state = 0;
        }
        return new String(buf.toByteArray(), StandardCharsets.ISO_8859_1);
    }

    // ── WebSocket (RFC 6455): handshake + frame codec ─────────────────────────

    private void wsSession(Socket sock, BufferedInputStream in, OutputStream out, Map<String, String> headers) {
        String key = headers.get("sec-websocket-key");
        if (key == null) {
            try { writeText(out, 400, "Bad request"); } catch (IOException ignored) {}
            closeQuietly(sock);
            return;
        }
        String accept;
        try {
            MessageDigest sha1 = MessageDigest.getInstance("SHA-1");
            byte[] digest = sha1.digest((key.trim() + WS_GUID).getBytes(StandardCharsets.US_ASCII));
            accept = Base64.encodeToString(digest, Base64.NO_WRAP);
        } catch (Exception e) {
            closeQuietly(sock);
            return;
        }
        try {
            String resp = "HTTP/1.1 101 Switching Protocols\r\n"
                    + "Upgrade: websocket\r\n"
                    + "Connection: Upgrade\r\n"
                    + "Sec-WebSocket-Accept: " + accept + "\r\n\r\n";
            out.write(resp.getBytes(StandardCharsets.ISO_8859_1));
            out.flush();
            sock.setSoTimeout(0);
        } catch (IOException e) {
            closeQuietly(sock);
            return;
        }

        int id = nextId.getAndIncrement();
        Conn conn = new Conn(id, sock, out);
        conns.put(id, conn);
        emit("c", id, null);

        ByteArrayOutputStream textBuf = new ByteArrayOutputStream(4096);
        try {
            while (!conn.closed) {
                int b0 = in.read();
                if (b0 < 0) break;
                int b1 = in.read();
                if (b1 < 0) break;
                boolean fin = (b0 & 0x80) != 0;
                int opcode = b0 & 0x0F;
                boolean masked = (b1 & 0x80) != 0;
                long len = b1 & 0x7F;
                if (len == 126) {
                    len = ((long) readByte(in) << 8) | readByte(in);
                } else if (len == 127) {
                    len = 0;
                    for (int i = 0; i < 8; i++) len = (len << 8) | readByte(in);
                }
                if (len < 0 || len > MAX_PAYLOAD) { conn.closeFromHost(); break; }
                byte[] mask = new byte[4];
                if (masked) readFully(in, mask);
                byte[] data = new byte[(int) len];
                readFully(in, data);
                if (masked) for (int i = 0; i < data.length; i++) data[i] ^= mask[i & 3];

                if (opcode == 0x8) { // close
                    conn.closeFromHost();
                    break;
                } else if (opcode == 0x9) { // ping → pong
                    conn.sendFrame(0xA, data);
                } else if (opcode == 0xA) { // pong
                    // keep-alive only
                } else if (opcode == 0x1 || opcode == 0x0) {
                    if (textBuf.size() + data.length > MAX_PAYLOAD) { textBuf.reset(); continue; }
                    textBuf.write(data, 0, data.length);
                    if (fin) {
                        String text = new String(textBuf.toByteArray(), StandardCharsets.UTF_8);
                        textBuf.reset();
                        emit("d", id, text);
                    }
                }
            }
        } catch (IOException ignored) {
        } finally {
            conns.remove(id);
            if (!conn.closed) {
                conn.closed = true;
                emit("x", id, null);
            }
            closeQuietly(sock);
        }
    }

    private static int readByte(InputStream in) throws IOException {
        int b = in.read();
        if (b < 0) throw new IOException("eof");
        return b;
    }

    private static void readFully(InputStream in, byte[] buf) throws IOException {
        int off = 0;
        while (off < buf.length) {
            int n = in.read(buf, off, buf.length - off);
            if (n < 0) throw new IOException("eof");
            off += n;
        }
    }

    private static void closeQuietly(Socket s) {
        try { s.close(); } catch (Exception ignored) {}
    }

    /** One connected game client. Writes are serialized on the single writer thread. */
    private final class Conn {
        final int id;
        final Socket sock;
        final OutputStream out;
        final Object lock = new Object();
        volatile boolean closed = false;

        Conn(int id, Socket sock, OutputStream out) {
            this.id = id;
            this.sock = sock;
            this.out = out;
        }

        void sendText(String text) {
            if (closed) return;
            sendFrame(0x1, text.getBytes(StandardCharsets.UTF_8));
        }

        void sendFrame(int opcode, byte[] payload) {
            if (closed && opcode != 0x8) return;
            writers.execute(() -> {
                try {
                    synchronized (lock) {
                        if (sock.isClosed()) return;
                        ByteArrayOutputStream f = new ByteArrayOutputStream(payload.length + 10);
                        f.write(0x80 | opcode);
                        int len = payload.length;
                        if (len < 126) {
                            f.write(len);
                        } else if (len < 65536) {
                            f.write(126);
                            f.write((len >> 8) & 0xFF);
                            f.write(len & 0xFF);
                        } else {
                            f.write(127);
                            for (int i = 7; i >= 0; i--) f.write((int) (((long) len >> (8 * i)) & 0xFF));
                        }
                        f.write(payload, 0, len);
                        out.write(f.toByteArray());
                        out.flush();
                    }
                } catch (IOException ignored) {}
            });
        }

        void closeFromHost() {
            if (closed) return;
            closed = true;
            sendFrame(0x8, new byte[] { 0x03, (byte) 0xE8 });
            writers.execute(() -> closeQuietly(sock));
        }
    }
}
