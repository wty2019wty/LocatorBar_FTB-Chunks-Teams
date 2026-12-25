package com.locatorbar.ftb_teams.client;

import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.locatorbar.ftb_teams.LocatorBarMod;
import fi.iki.elonen.NanoHTTPD;
import fi.iki.elonen.NanoHTTPD.IHTTPSession;
import fi.iki.elonen.NanoHTTPD.Method;
import fi.iki.elonen.NanoHTTPD.Response;
import fi.iki.elonen.NanoHTTPD.Response.Status;
import fi.iki.elonen.NanoHTTPD.ResponseException;

import java.io.IOException;
import java.util.Collection;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * 视觉数据源：接收浏览器直播 HUD OCR 脚本推送的坐标。
 * <p>
 * 客户端在 {@link ClientConfig#VISION_PORT} 端口启动一个 NanoHTTPD 服务，浏览器脚本向
 * {@code /position} POST {@code {"player","x","y","z"}}；条目按玩家名（小写）存储，
 * 客户端 tick 通过 {@link #current()} 读取，作为第三优先级的位置来源喂给
 * {@link ClientTeamPositions}（原版实体 → FTB Chunks → 视觉）。
 * <p>
 * 服务线程是守护线程；生命周期由 {@link #sync()} 管理（每个客户端 tick 调用）：
 * 启用时启动、停用时停止、端口变化时重绑、绑定失败后每 10 秒重试。
 */
public final class VisionPositions {
    private static final String ENDPOINT = "/position";

    /**
     * 一条视觉位置。
     *
     * @param player        浏览器脚本声明的玩家名（大小写不敏感匹配）
     * @param x             方块坐标
     * @param y             方块坐标
     * @param z             方块坐标
     * @param receivedAtMs  服务端接收时刻（毫秒），用于超时判定
     * @param src           来源标识（如 stream-hud-ocr），仅调试用
     */
    public record Entry(String player, double x, double y, double z, long receivedAtMs, String src) {
    }

    private static final Map<String, Entry> ENTRIES = new ConcurrentHashMap<>();

    private static VisionServer server;
    private static int serverPort = -1;
    private static int failedPort = -1;
    private static long nextStartAttempt;
    private static long lastWarnLog;

    private VisionPositions() {
    }

    /**
     * 每个客户端 tick 调用：按配置启动 / 停止 / 重绑 HTTP 服务。
     */
    public static void sync() {
        boolean enabled = ClientConfig.USE_VISION.get();
        int port = ClientConfig.VISION_PORT.get();

        if (!enabled) {
            if (server != null) {
                stopServer();
            }
            failedPort = -1;
            return;
        }
        if (server != null) {
            if (serverPort == port) {
                return;
            }
            stopServer();
        }
        // 绑定失败后每 10 秒重试一次，避免每 tick 反复尝试
        if (failedPort == port && System.currentTimeMillis() < nextStartAttempt) {
            return;
        }
        startServer(port);
    }

    /**
     * 所有未超时的视觉位置（过期条目顺带清理）。
     */
    public static Collection<Entry> current() {
        long timeoutMs = ClientConfig.VISION_TIMEOUT_SECONDS.get() * 1000L;
        long now = System.currentTimeMillis();
        ENTRIES.values().removeIf(entry -> now - entry.receivedAtMs() > timeoutMs);
        return ENTRIES.values();
    }

    private static void startServer(int port) {
        try {
            server = new VisionServer(port);
            server.start(2000, true);
            serverPort = port;
            failedPort = -1;
            LocatorBarMod.LOGGER.info("[LocatorBar] 视觉 HTTP 服务已监听端口 {}（POST {}）", port, ENDPOINT);
        } catch (IOException e) {
            server = null;
            serverPort = -1;
            failedPort = port;
            nextStartAttempt = System.currentTimeMillis() + 10000L;
            warn("端口 " + port + " 监听失败：" + e.getMessage());
        }
    }

    private static void stopServer() {
        if (server == null) {
            return;
        }
        try {
            server.stop();
        } catch (Exception e) {
            warn("停止 HTTP 服务出错：" + e.getMessage());
        }
        server = null;
        serverPort = -1;
    }

    private static void warn(String message) {
        long now = System.currentTimeMillis();
        if (now - lastWarnLog < 30000L) {
            return;
        }
        lastWarnLog = now;
        LocatorBarMod.LOGGER.warn("[LocatorBar] " + message);
    }

    /**
     * NanoHTTPD 服务本体：解析浏览器脚本的 JSON 坐标，按玩家名存储。
     */
    private static final class VisionServer extends NanoHTTPD {
        private VisionServer(int port) {
            super(port);
        }

        @Override
        public Response serve(IHTTPSession session) {
            Method method = session.getMethod();

            // CORS 预检：脚本用 text/plain 本可避开预检，这里一并处理以防万一
            if (Method.OPTIONS.equals(method)) {
                Response response = newFixedLengthResponse(Status.NO_CONTENT, MIME_PLAINTEXT, "");
                addCors(response);
                response.addHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
                response.addHeader("Access-Control-Allow-Headers", "Content-Type");
                return response;
            }

            if (!ENDPOINT.equals(session.getUri()) || !Method.POST.equals(method)) {
                Response response = newFixedLengthResponse(
                        Status.NOT_FOUND, MIME_PLAINTEXT, "Not Found: " + session.getUri());
                addCors(response);
                return response;
            }

            Map<String, String> files = new HashMap<>();
            try {
                session.parseBody(files);
            } catch (ResponseException e) {
                return error(e.getStatus(), e.getMessage());
            } catch (IOException e) {
                return error(Status.INTERNAL_ERROR, "读取请求体失败：" + e.getMessage());
            }

            String body = files.get("postData");
            if (body == null || body.isBlank()) {
                return error(Status.BAD_REQUEST, "空请求体");
            }

            JsonObject json;
            try {
                json = JsonParser.parseString(body).getAsJsonObject();
            } catch (Exception e) {
                return error(Status.BAD_REQUEST, "JSON 无效：" + e.getMessage());
            }

            String player;
            double x;
            double y;
            double z;
            try {
                player = json.get("player").getAsString().trim();
                x = json.get("x").getAsDouble();
                y = json.get("y").getAsDouble();
                z = json.get("z").getAsDouble();
            } catch (Exception e) {
                return error(Status.BAD_REQUEST, "缺少或非法的 player/x/y/z：" + e.getMessage());
            }
            if (player.isEmpty()) {
                return error(Status.BAD_REQUEST, "缺少 player");
            }
            String src = json.has("src") ? json.get("src").getAsString() : "?";

            ENTRIES.put(player.toLowerCase(Locale.ROOT),
                    new Entry(player, x, y, z, System.currentTimeMillis(), src));
            if (ClientConfig.LOG_VISION_POSITIONS.get()) {
                LocatorBarMod.LOGGER.info("[LocatorBar] 收到视觉位置：{} ({}, {}, {}) src={}",
                        player, x, y, z, src);
            }

            Response response = newFixedLengthResponse(Status.OK, "application/json", "{\"ok\":true}");
            addCors(response);
            return response;
        }

        private Response error(Status status, String message) {
            Response response = newFixedLengthResponse(status, MIME_PLAINTEXT, message);
            addCors(response);
            return response;
        }

        private static void addCors(Response response) {
            response.addHeader("Access-Control-Allow-Origin", "*");
        }
    }
}