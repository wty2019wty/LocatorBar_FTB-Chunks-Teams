package com.locatorbar.ftb_teams.client;

import net.neoforged.neoforge.common.ModConfigSpec;

import java.util.List;

/**
 * 纯客户端配置。
 */
public final class ClientConfig {
    private static final ModConfigSpec.Builder BUILDER = new ModConfigSpec.Builder();

    public static final ModConfigSpec.BooleanValue ENABLED = BUILDER
            .comment("是否渲染定位条。", "Whether to render the locator bar.")
            .define("enabled", true);

    public static final ModConfigSpec.IntValue MAX_RANGE = BUILDER
            .comment("定位条显示的最大距离（单位：方块）。0 表示不限制。",
                    "Maximum distance in blocks at which players are shown.",
                    "0 means no client-side distance limit. The actual range is still",
                    "limited by what the server/FTB Chunks has synchronized to the client.")
            .defineInRange("maxRange", 0, 0, 1000000);

    public static final ModConfigSpec.BooleanValue ONLY_SAME_TEAM = BUILDER
            .comment("是否只显示同一 FTB Teams 队伍的玩家。",
                    "If true, only players in the same FTB Teams team are shown.",
                    "Set to false to show every player known to the client.")
            .define("onlySameTeam", true);

    public static final ModConfigSpec.BooleanValue USE_FTB_CHUNKS = BUILDER
            .comment("如果安装了 FTB Chunks，是否使用它的长距离玩家追踪位置。",
                    "When FTB Chunks is installed, use its long-range tracked player positions.",
                    "This allows showing teammates outside vanilla entity tracking range.",
                    "Disable to use only loaded vanilla player entities.")
            .define("useFtbChunks", true);

    public static final ModConfigSpec.BooleanValue USE_VISION = BUILDER
            .comment("是否接收浏览器直播 HUD OCR 脚本推送的坐标（视觉数据源，第三优先级）。",
                    "Whether to accept coordinates pushed by the browser stream-HUD OCR script (vision source).",
                    "Vanilla entities and FTB Chunks take precedence; vision positions only fill the gaps they don't cover.")
            .define("useVision", true);

    public static final ModConfigSpec.IntValue VISION_PORT = BUILDER
            .comment("视觉数据源 HTTP 服务（NanoHTTPD）的监听端口。",
                    "Port of the vision HTTP server (NanoHTTPD).",
                    "The browser script POSTs to http://127.0.0.1:<port>/position. Changing it rebinds the server automatically.")
            .defineInRange("visionPort", 25585, 1024, 65535);

    public static final ModConfigSpec.IntValue VISION_TIMEOUT_SECONDS = BUILDER
            .comment("视觉位置多久没有刷新后视为过期并丢弃。",
                    "Seconds a vision position stays fresh without updates; stale entries are dropped.",
                    "Entity/FTB Chunks data takes over meanwhile. Stream latency is typically 3-20 seconds.")
            .defineInRange("visionTimeoutSeconds", 30, 5, 600);

    public static final ModConfigSpec.BooleanValue LOG_VISION_POSITIONS = BUILDER
            .comment("是否在日志中记录每条收到的视觉位置。浏览器脚本约每秒推送一次，开启后会持续刷屏，仅建议调试 OCR 时开启。",
                    "Whether to log every received vision position. The browser script pushes about once per second,",
                    "so enabling this floods the log; only turn it on while debugging OCR coordinates.")
            .define("logVisionPositions", false);

    public static final ModConfigSpec.BooleanValue SHOW_NAMES = BUILDER
            .comment("是否在定位点上方显示玩家名字。", "Whether to show player names above the markers.")
            .define("showNames", true);

    public static final ModConfigSpec.BooleanValue SHOW_DISTANCE = BUILDER
            .comment("是否在玩家名字上方显示直线相对距离。",
                    "Whether to show the straight-line distance above the player name.")
            .define("showDistance", true);

    public static final ModConfigSpec.IntValue BAR_WIDTH = BUILDER
            .comment("定位条宽度（单位：GUI 像素）。", "Width of the locator bar in GUI pixels.")
            .defineInRange("barWidth", 182, 80, 400);

    public static final ModConfigSpec.IntValue Y_OFFSET = BUILDER
            .comment("定位条的垂直偏移（正数向下，负数向上）。",
                    "Vertical offset of the locator bar. Positive values move it down.")
            .defineInRange("yOffset", 0, -100, 100);

    public static final ModConfigSpec.DoubleValue SCALE = BUILDER
            .comment("定位条整体缩放比例。", "Scale of the locator bar.")
            .defineInRange("scale", 1.0D, 0.5D, 2.0D);

    public static final ModConfigSpec.BooleanValue DEBUG = BUILDER
            .comment("在日志中输出定位条调试信息（队伍成员数、可见玩家数、FTB Chunks 位置数）。",
                    "Log locator bar diagnostics: team member count, visible players, FTB Chunks positions.")
            .define("debug", false);

    public static final ModConfigSpec.ConfigValue<List<? extends String>> HIDDEN_PLAYERS = BUILDER
            .comment("要隐藏的玩家列表。每项可以是玩家名、UUID，或 \"UUID|玩家名\"。",
                    "List of players hidden from the locator bar. Each entry may be a player name,",
                    "a UUID, or \"UUID|playerName\". Names are case-insensitive; UUIDs are exact.",
                    "The in-game player filter screen writes entries as \"UUID|playerName\".")
            .defineListAllowEmpty("hiddenPlayers", List.<String>of(), () -> "",
                    element -> element instanceof String value && !value.isBlank());

    public static final ModConfigSpec SPEC = BUILDER.build();

    private ClientConfig() {
    }
}
