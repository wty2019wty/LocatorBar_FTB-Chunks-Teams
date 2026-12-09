package com.locatorbar.ftb_teams.client;

import com.locatorbar.ftb_teams.LocatorBarMod;
import com.mojang.blaze3d.systems.RenderSystem;
import com.mojang.blaze3d.vertex.PoseStack;
import com.mojang.math.Axis;
import net.minecraft.client.Camera;
import net.minecraft.client.DeltaTracker;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.GuiGraphics;
import net.minecraft.client.gui.LayeredDraw;
import net.minecraft.network.chat.Component;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.util.Mth;
import net.minecraft.world.phys.Vec3;

import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Locale;
import java.util.UUID;

/**
 * 定位条 HUD 渲染器。
 * <p>
 * 中央代表当前视角正前方，左右代表左右方向；超出 ±90° 的玩家会贴在边缘并降低透明度。
 * 方位统一以客户端主相机（{@link Camera}）的位置与朝向计算，因此第三人称和自由视角下
 * 也能准确判别目标在屏幕上的方向；仅距离与最大显示距离仍按本地玩家实体计算，
 * 以免第三人称相机与玩家分离时显示出的距离出现偏移。
 */
public final class LocatorBarRenderer implements LayeredDraw.Layer {
    private static final int BAR_HEIGHT = 9;
    private static final int EDGE_PADDING = 6;
    private static final int MARKER_SIZE = 5;
    private static final int ARROW_SIZE = 20;

    private static final ResourceLocation ARROW_TEXTURE = ResourceLocation.fromNamespaceAndPath(
            LocatorBarMod.MODID, "textures/gui/arrow_right_alt.png");

    private static final int[] PLAYER_COLORS = {
            0xE53935, 0xFB8C00, 0xFDD835, 0x7CB342,
            0x43A047, 0x00ACC1, 0x1E88E5, 0x3949AB,
            0x8E24AA, 0xD81B60, 0x6D4C41, 0x546E7A,
            0xEF5350, 0xFFA726, 0x9CCC65, 0x26C6DA
    };

    @Override
    public void render(GuiGraphics graphics, DeltaTracker deltaTracker) {
        if (!ClientConfig.ENABLED.get()) {
            return;
        }

        Minecraft minecraft = Minecraft.getInstance();
        if (minecraft.player == null || minecraft.level == null || minecraft.options.hideGui) {
            return;
        }

        ClientTeamPositions.Snapshot snapshot = ClientTeamPositions.snapshot();
        if (snapshot.isEmpty()) {
            return;
        }

        int screenWidth = graphics.guiWidth();
        int screenHeight = graphics.guiHeight();
        int barWidth = Math.min(ClientConfig.BAR_WIDTH.get(), Math.max(80, screenWidth - 8));
        int left = (screenWidth - barWidth) / 2;
        int top = screenHeight - 44 + ClientConfig.Y_OFFSET.get();
        int bottom = top + BAR_HEIGHT;

        // 以主相机的实际位置与朝向计算方位：玩家实体朝向只反映角色本体，
        // 在第三人称（尤其是绕角色转视角）与自由视角（模组把相机与玩家分离）下会失真。
        // 相机尚未初始化时回退到玩家实体视图，避免首帧出现全零相机位置。
        Camera camera = minecraft.gameRenderer.getMainCamera();
        float viewYaw;
        double viewX;
        double viewEyeY;
        double viewZ;
        if (camera != null && camera.isInitialized()) {
            Vec3 cameraPosition = camera.getPosition();
            viewYaw = camera.getYRot();
            viewX = cameraPosition.x;
            viewEyeY = cameraPosition.y;
            viewZ = cameraPosition.z;
        } else {
            float partialTick = deltaTracker.getGameTimeDeltaPartialTick(false);
            viewYaw = minecraft.player.getViewYRot(partialTick);
            viewX = minecraft.player.getX();
            viewEyeY = minecraft.player.getEyeY();
            viewZ = minecraft.player.getZ();
        }
        // 距离与最大范围过滤仍以本地玩家实体为原点（见类注释），只改方位参考点
        double playerEyeY = minecraft.player.getEyeY();
        double playerX = minecraft.player.getX();
        double playerZ = minecraft.player.getZ();

        int centerX = left + barWidth / 2;
        int maxOffset = barWidth / 2 - EDGE_PADDING;
        double configuredRange = ClientConfig.MAX_RANGE.get();
        // 0 = 不限制客户端距离，也不做距离淡出
        boolean unlimitedRange = configuredRange <= 0.0D;
        float range = unlimitedRange ? Float.MAX_VALUE : (float) configuredRange;

        List<Marker> markers = new ArrayList<>();
        for (ClientTeamPositions.TrackedPlayer tracked : snapshot.players()) {
            // 距离：以本地玩家实体为原点做最大范围过滤与淡出，并作为界面上显示的直线距离
            double dx = tracked.x() - playerX;
            double dy = tracked.y() - playerEyeY;
            double dz = tracked.z() - playerZ;
            double distance = Math.sqrt(dx * dx + dy * dy + dz * dz);
            if (distance > range) {
                continue;
            }

            // 方位：以视角（相机）位置为原点、相机朝向为基准，自由视角/第三人称下也准确
            double viewDx = tracked.x() - viewX;
            double viewDy = tracked.y() - viewEyeY;
            double viewDz = tracked.z() - viewZ;
            // Minecraft 的 yaw：0 = +Z，90 = -X。目标方位角使用同样的约定。
            float targetYaw = (float) (Math.atan2(-viewDx, viewDz) * (180.0D / Math.PI));
            float relativeAngle = Mth.wrapDegrees(targetYaw - viewYaw);
            float angle = smoothAngle(tracked.id(), relativeAngle);

            boolean behind = Math.abs(angle) > 90.0F;
            float clampedAngle = Mth.clamp(angle, -90.0F, 90.0F);
            int markerCenterX = centerX + Math.round(clampedAngle / 90.0F * maxOffset);

            // 相对高度：目标在上方时标记点上移，反之向下，最多偏移 2 像素；
            // 高度差改按相机高度计算，自由视角在高处俯视时才不会出现上下误判
            int yShift = Mth.clamp((int) Math.round(-viewDy / 24.0D), -2, 2);
            int markerCenterY = top + BAR_HEIGHT / 2 + yShift;

            // 箭头只表示水平方位：正前方朝上，右侧朝右，正后方朝下，左侧朝左
            double theta = Math.toRadians(Mth.wrapDegrees(angle));
            double arrowX = Math.sin(theta);
            double arrowY = -Math.cos(theta);

            float fade = unlimitedRange ? 0.0F : Mth.clamp((float) (distance / range), 0.0F, 1.0F);
            int alpha = (int) (255.0F - fade * 150.0F);
            if (behind) {
                alpha = (int) (alpha * 0.55F);
            }
            if (tracked.longRange()) {
                // FTB Chunks 长距离位置是方块级精度，稍微降低不透明度作为提示
                alpha = (int) (alpha * 0.9F);
            }
            alpha = Mth.clamp(alpha, 55, 255);

            markers.add(new Marker(
                    tracked,
                    markerCenterX - MARKER_SIZE / 2,
                    markerCenterY - MARKER_SIZE / 2,
                    playerColor(tracked.id()),
                    alpha,
                    distance,
                    arrowX,
                    arrowY
            ));
        }

        if (markers.isEmpty()) {
            return;
        }

        resolveOverlaps(markers, left + EDGE_PADDING, left + barWidth - EDGE_PADDING - MARKER_SIZE);

        float scale = ClientConfig.SCALE.get().floatValue();
        PoseStack pose = graphics.pose();
        pose.pushPose();
        if (scale != 1.0F) {
            pose.translate(screenWidth / 2.0F, top + BAR_HEIGHT / 2.0F, 0.0F);
            pose.scale(scale, scale, 1.0F);
            pose.translate(-screenWidth / 2.0F, -(top + BAR_HEIGHT / 2.0F), 0.0F);
        }

        int accent = snapshot.teamColor() == 0 ? 0xFFFFFF : snapshot.teamColor();
        drawBar(graphics, left, top, bottom, barWidth, centerX, accent);

        for (Marker marker : markers) {
            drawMarker(graphics, marker);
        }

        drawLabels(graphics, minecraft, markers, top, screenWidth);

        pose.popPose();
    }

    private static void drawBar(GuiGraphics graphics, int left, int top, int bottom, int barWidth, int centerX, int accent) {
        graphics.fill(left - 1, top - 1, left + barWidth + 1, bottom + 1, 0x44000000);
        graphics.fill(left, top, left + barWidth, bottom, 0x88000000);

        graphics.fill(left, top, left + barWidth, top + 1, withAlpha(accent, 115));
        graphics.fill(left, bottom - 1, left + barWidth, bottom, withAlpha(accent, 80));

        for (int i = 1; i <= 3; i++) {
            if (i == 2) {
                continue;
            }
            int tickX = left + barWidth * i / 4;
            graphics.fill(tickX, top + 2, tickX + 1, bottom - 2, withAlpha(accent, 55));
        }

        graphics.fill(centerX, top + 2, centerX + 1, bottom - 2, withAlpha(accent, 140));
    }

    private static void drawMarker(GuiGraphics graphics, Marker marker) {
        int outlineAlpha = Math.max(80, marker.alpha);
        graphics.fill(marker.x - 1, marker.y - 1, marker.x + MARKER_SIZE + 1, marker.y + MARKER_SIZE + 1,
                withAlpha(0x000000, outlineAlpha));
        graphics.fill(marker.x, marker.y, marker.x + MARKER_SIZE, marker.y + MARKER_SIZE,
                withAlpha(marker.color, marker.alpha));

        drawDirectionArrow(graphics, marker);
    }

    /**
     * 在圆点旁边绘制 Material Symbols 风格的箭头，并让它指向目标在屏幕上的实际方向。
     * <p>
     * 纹理本身指向右侧（+x），通过姿态旋转把它转到目标方向。
     */
    private static void drawDirectionArrow(GuiGraphics graphics, Marker marker) {
        double ux = marker.arrowX;
        double uy = marker.arrowY;
        double length = Math.sqrt(ux * ux + uy * uy);
        if (length < 0.10D) {
            return;
        }
        ux /= length;
        uy /= length;

        int centerX = marker.x + MARKER_SIZE / 2;
        int centerY = marker.y + MARKER_SIZE / 2;

        // 纹理箭头默认指向 +x（向右），屏幕 y 向下，因此用 atan2(uy, ux) 旋转
        float rotation = (float) Math.toDegrees(Math.atan2(uy, ux));

        // 让箭头的尾部从圆点边缘外开始，避免覆盖圆点
        double offset = MARKER_SIZE / 2.0D + ARROW_SIZE / 2.0D - 3.0D;
        double drawX = centerX + ux * offset;
        double drawY = centerY + uy * offset;

        int color = marker.color;
        float red = ((color >> 16) & 0xFF) / 255.0F;
        float green = ((color >> 8) & 0xFF) / 255.0F;
        float blue = (color & 0xFF) / 255.0F;
        float alpha = Math.max(150, marker.alpha) / 255.0F;

        PoseStack pose = graphics.pose();
        pose.pushPose();
        pose.translate(drawX, drawY, 0.0F);
        pose.mulPose(Axis.ZP.rotationDegrees(rotation));
        pose.translate(-ARROW_SIZE / 2.0F, -ARROW_SIZE / 2.0F, 0.0F);

        RenderSystem.setShaderColor(red, green, blue, alpha);
        graphics.blit(ARROW_TEXTURE, 0, 0, 0, 0, ARROW_SIZE, ARROW_SIZE, ARROW_SIZE, ARROW_SIZE);
        RenderSystem.setShaderColor(1.0F, 1.0F, 1.0F, 1.0F);

        pose.popPose();
    }

    private static void drawLabels(GuiGraphics graphics, Minecraft minecraft, List<Marker> markers, int top, int screenWidth) {
        boolean showNames = ClientConfig.SHOW_NAMES.get();
        boolean showDistance = ClientConfig.SHOW_DISTANCE.get();
        if (!showNames && !showDistance) {
            return;
        }

        // 给定位点上方的向量箭头留出空间，避免箭头与名字重叠
        int nameY = top - 24;
        int distanceY = showNames ? top - 34 : top - 24;

        for (Marker marker : markers) {
            int centerX = marker.x + MARKER_SIZE / 2;
            int alpha = Math.min(255, marker.alpha + 25);

            if (showNames) {
                String name = marker.entry.name();
                if (!name.isBlank()) {
                    int textWidth = minecraft.font.width(name);
                    int textX = Mth.clamp(centerX - textWidth / 2, 2, screenWidth - textWidth - 2);
                    graphics.drawString(minecraft.font, name, textX, nameY, withAlpha(0xFFFFFF, alpha), true);
                }
            }

            if (showDistance) {
                Component distanceText = Component.translatable(
                        LocatorBarMod.MODID + ".distance",
                        formatDistance(marker.distance)
                );
                int textWidth = minecraft.font.width(distanceText);
                int textX = Mth.clamp(centerX - textWidth / 2, 2, screenWidth - textWidth - 2);
                graphics.drawString(minecraft.font, distanceText, textX, distanceY, withAlpha(0xFFD54F, alpha), true);
            }
        }
    }

    private static String formatDistance(double distance) {
        if (distance < 10.0D) {
            return String.format(Locale.ROOT, "%.1f", distance);
        }
        return String.format(Locale.ROOT, "%.0f", distance);
    }

    /**
     * 方向相近的玩家不会完全重叠在一起。
     */
    private static void resolveOverlaps(List<Marker> markers, int minLeft, int maxLeft) {
        markers.sort(Comparator.comparingInt(marker -> marker.x));

        for (int i = 0; i < markers.size(); i++) {
            Marker marker = markers.get(i);
            int lowerBound = i == 0 ? minLeft : markers.get(i - 1).x + MARKER_SIZE + 1;
            if (marker.x < lowerBound) {
                marker.x = lowerBound;
            }
        }

        int overflow = markers.get(markers.size() - 1).x - maxLeft;
        if (overflow > 0) {
            for (Marker marker : markers) {
                marker.x -= overflow;
            }
        }

        for (int i = markers.size() - 2; i >= 0; i--) {
            Marker marker = markers.get(i);
            Marker next = markers.get(i + 1);
            int upperBound = next.x - MARKER_SIZE - 1;
            if (marker.x > upperBound) {
                marker.x = upperBound;
            }
        }

        for (Marker marker : markers) {
            marker.x = Mth.clamp(marker.x, minLeft, maxLeft);
        }
    }

    private static float smoothAngle(UUID playerId, float targetAngle) {
        return SmoothAngles.update(playerId, targetAngle);
    }

    private static int playerColor(UUID playerId) {
        return PLAYER_COLORS[Math.floorMod(playerId.hashCode(), PLAYER_COLORS.length)];
    }

    private static int withAlpha(int rgb, int alpha) {
        return (Mth.clamp(alpha, 0, 255) << 24) | (rgb & 0xFFFFFF);
    }

    private static final class Marker {
        private final ClientTeamPositions.TrackedPlayer entry;
        private int x;
        private final int y;
        private final int color;
        private final int alpha;
        private final double distance;
        private final double arrowX;
        private final double arrowY;

        private Marker(ClientTeamPositions.TrackedPlayer entry, int x, int y, int color, int alpha,
                       double distance, double arrowX, double arrowY) {
            this.entry = entry;
            this.x = x;
            this.y = y;
            this.color = color;
            this.alpha = alpha;
            this.distance = distance;
            this.arrowX = arrowX;
            this.arrowY = arrowY;
        }
    }
}
