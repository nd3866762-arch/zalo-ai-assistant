import 'dotenv/config';
import { createApp } from './app.js';

const PORT = Number(process.env.PORT) || 3000;
const context = createApp();

// Tự động làm mới chủ động Zalo OA Access Token mỗi 4 giờ nếu gần hết hạn (< 5 giờ còn lại)
const tokenCheckInterval = setInterval(async () => {
  const tokens = context.store.getZaloOATokens();
  const fiveHoursMs = 5 * 60 * 60 * 1000;
  if (tokens.refreshToken && tokens.expiresAt > 0 && tokens.expiresAt - Date.now() < fiveHoursMs) {
    try {
      await context.zaloOAService.refreshAccessToken();
      console.log('[ZaloOA] Đã tự động làm mới Access Token định kỳ thành công.');
    } catch (error) {
      console.error('[ZaloOA] Lỗi khi làm mới Access Token định kỳ:', error);
    }
  }
}, 4 * 60 * 60 * 1000);
tokenCheckInterval.unref();

const server = context.app.listen(PORT, () => {
  const settings = context.store.getSettings();
  console.log(`============================================================`);
  console.log(`🚀 Trợ lý Zalo AI Assistant đang chạy tại: http://localhost:${PORT}`);
  console.log(`🔗 Zalo OA Webhook URL : http://localhost:${PORT}/api/webhook/zalo-oa`);
  console.log(`🤖 Zalo Bot Webhook URL: http://localhost:${PORT}/api/webhook/zalo-bot`);
  console.log(`🧠 AI Provider         : ${settings.aiProvider.toUpperCase()}`);
  console.log(`============================================================`);

  if (settings.zaloBotMode === 'polling' && settings.zaloBotToken.trim()) {
    console.log('[ZaloBot] Đang khởi chạy chế độ Long-Polling (getUpdates)...');
    void context.zaloBotService.startPolling();
  }
});

const shutdown = (signal: string) => {
  console.log(`\n[${signal}] Đang đóng máy chủ an toàn...`);
  context.zaloBotService.stopPolling();
  server.close(() => {
    process.exit(0);
  });
};

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
