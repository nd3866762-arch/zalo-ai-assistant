import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import express, { type Request, type Response, type NextFunction } from 'express';
import cors from 'cors';
import { z } from 'zod';
import { DataStore } from './store/dataStore.js';
import { AIService } from './services/aiService.js';
import {
  ZaloOAService,
  createZaloOASignature,
  verifyZaloOASignature,
} from './services/zaloOAService.js';
import { ZaloBotService, verifyZaloBotSecretToken } from './services/zaloBotService.js';
import { AssistantEngine } from './services/assistantEngine.js';
import type { ZaloBotUpdatePayload, ZaloOAWebhookPayload } from './types.js';

declare global {
  namespace Express {
    interface Request {
      rawBody?: string;
    }
  }
}

function maskSecret(value: string): string {
  if (!value) return '';
  if (value.length <= 8) return '••••••••';
  return `${value.slice(0, 4)}••••${value.slice(-4)}`;
}

function isMaskedPlaceholder(val: string | undefined): boolean {
  return typeof val === 'string' && val.includes('••••');
}

export interface AppContext {
  app: express.Express;
  store: DataStore;
  aiService: AIService;
  zaloOAService: ZaloOAService;
  zaloBotService: ZaloBotService;
  engine: AssistantEngine;
}

export function createApp(options?: {
  store?: DataStore;
  fetchImpl?: typeof fetch;
  adminApiKey?: string;
}): AppContext {
  const store = options?.store ?? new DataStore();
  const fetchImpl = options?.fetchImpl ?? globalThis.fetch;
  const aiService = new AIService(fetchImpl);
  const zaloOAService = new ZaloOAService(store, fetchImpl);
  const zaloBotService = new ZaloBotService(store, fetchImpl);
  const engine = new AssistantEngine({
    store,
    aiService,
    zaloOAService,
    zaloBotService,
  });

  const app = express();
  app.disable('x-powered-by');
  app.use(cors());

  // Lưu rawBody nguyên bản để xác thực chính xác chữ ký SHA-256 X-ZEvent-Signature của Zalo OA
  app.use(
    express.json({
      limit: '2mb',
      verify: (req: Request, _res: Response, buf: Buffer) => {
        req.rawBody = buf.toString('utf8');
      },
    })
  );

  const adminKey = (options?.adminApiKey ?? process.env.ADMIN_API_KEY ?? '').trim();

  const requireAdminAuth = (req: Request, res: Response, next: NextFunction): void => {
    if (!adminKey) {
      next();
      return;
    }
    const headerKey =
      (req.headers['x-admin-key'] as string | undefined) ||
      req.headers.authorization?.replace(/^Bearer\s+/i, '');

    if (!headerKey) {
      res.status(401).json({ error: 'Yêu cầu khóa quản trị (ADMIN_API_KEY).' });
      return;
    }

    const a = Buffer.from(headerKey.trim(), 'utf8');
    const b = Buffer.from(adminKey, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      res.status(403).json({ error: 'Khóa quản trị không hợp lệ.' });
      return;
    }
    next();
  };

  // ==========================================================================
  // 1. HEALTH & PUBLIC WEBHOOK ENDPOINTS (ZALO OA v3.0 & ZALO BOT PLATFORM)
  // ==========================================================================

  app.get('/api/health', (_req: Request, res: Response) => {
    const settings = store.getSettings();
    const tokens = store.getZaloOATokens();
    res.json({
      status: 'ok',
      service: 'zalo-ai-assistant',
      uptimeSec: Math.round(process.uptime()),
      aiConfigured: Boolean(settings.geminiApiKey || settings.openaiApiKey),
      aiProvider: settings.aiProvider,
      zaloOAConfigured: Boolean(tokens.accessToken || tokens.refreshToken),
      zaloBotMode: settings.zaloBotMode,
      zaloBotPolling: zaloBotService.isPollingActive(),
    });
  });

  // Zalo Developer Console kiểm tra kết nối tới Webhook URL bằng GET/POST
  app.get('/api/webhook/zalo-oa', (_req: Request, res: Response) => {
    res.status(200).json({
      status: 'ok',
      channel: 'zalo_oa',
      message: 'Zalo Official Account Webhook is ready.',
    });
  });

  app.post('/api/webhook/zalo-oa', async (req: Request, res: Response) => {
    const settings = store.getSettings();
    const rawBody = req.rawBody ?? JSON.stringify(req.body ?? {});
    const payload = (req.body ?? {}) as ZaloOAWebhookPayload;
    const signatureHeader = req.headers['x-zevent-signature'] as string | undefined;

    let signatureValid = false;
    const shouldEnforceSignature =
      settings.zaloVerifySignature &&
      Boolean(settings.zaloAppId.trim() && settings.zaloOASecretKey.trim());

    if (settings.zaloAppId.trim() && settings.zaloOASecretKey.trim()) {
      signatureValid = verifyZaloOASignature({
        signatureHeader,
        appId: payload.app_id || settings.zaloAppId.trim(),
        rawBody,
        timestamp: payload.timestamp,
        oaSecretKey: settings.zaloOASecretKey.trim(),
      });
    }

    if (shouldEnforceSignature && !signatureValid) {
      store.addWebhookLog({
        channel: 'zalo_oa',
        eventName: payload.event_name || 'invalid_signature',
        signatureValid: false,
        senderId: payload.sender?.id || 'unknown',
        summary: 'Từ chối Webhook do chữ ký X-ZEvent-Signature không hợp lệ.',
        status: 'error',
        latencyMs: 0,
      });
      res.status(401).json({ error: 'Invalid X-ZEvent-Signature' });
      return;
    }

    // Nếu người dùng truyền trống body khi Zalo bấm nút "Test Webhook" trên Developer Console
    if (!payload.event_name) {
      res.status(200).json({ status: 'ok' });
      return;
    }

    const waitSync = req.query.sync === '1';
    if (waitSync) {
      await engine.handleZaloOAWebhookEvent(payload, signatureValid, true);
      res.status(200).json({ status: 'ok', processed: true });
      return;
    }

    // Trả 200 OK ngay lập tức trong vài mili-giây theo khuyến nghị của Zalo để không bị timeout 2s
    res.status(200).json({ status: 'ok' });
    void engine.handleZaloOAWebhookEvent(payload, signatureValid, true);
  });

  // Webhook cho Zalo Bot Platform (bot-api.zaloplatforms.com)
  app.post('/api/webhook/zalo-bot', async (req: Request, res: Response) => {
    const settings = store.getSettings();
    const secretHeader = req.headers['x-bot-api-secret-token'] as string | undefined;

    if (settings.zaloBotWebhookSecret.trim()) {
      const valid = verifyZaloBotSecretToken(secretHeader, settings.zaloBotWebhookSecret.trim());
      if (!valid) {
        store.addWebhookLog({
          channel: 'zalo_bot',
          eventName: 'unauthorized_webhook',
          signatureValid: false,
          senderId: 'unknown',
          summary: 'Từ chối do sai X-Bot-Api-Secret-Token.',
          status: 'error',
          latencyMs: 0,
        });
        res.status(403).json({ error: 'Invalid X-Bot-Api-Secret-Token' });
        return;
      }
    }

    const body = req.body as {
      ok?: boolean;
      result?: ZaloBotUpdatePayload;
      event_name?: string;
      message?: ZaloBotUpdatePayload['message'];
    };

    const update: ZaloBotUpdatePayload = body?.result?.event_name
      ? body.result
      : { event_name: body.event_name, message: body.message };

    if (!update.event_name) {
      res.status(200).json({ message: 'Success' });
      return;
    }

    if (req.query.sync === '1') {
      await engine.handleZaloBotUpdate(update, true, true);
      res.status(200).json({ message: 'Success', processed: true });
      return;
    }

    res.status(200).json({ message: 'Success' });
    void engine.handleZaloBotUpdate(update, true, true);
  });

  // Callback nhận Authorization Code từ Zalo OAuth v4
  app.get('/api/zalo/oauth/callback', async (req: Request, res: Response) => {
    const code = String(req.query.code || '').trim();
    const state = String(req.query.state || '').trim();

    if (!code) {
      res.status(400).send('Thiếu tham số authorization code từ Zalo OAuth v4.');
      return;
    }

    try {
      await zaloOAService.exchangeAuthorizationCode({ code, state });
      res
        .status(200)
        .type('html')
        .send(`<!DOCTYPE html>
<html lang="vi">
<head><meta charset="utf-8"><title>Kết nối Zalo OA thành công</title></head>
<body style="font-family: system-ui, sans-serif; padding: 40px; text-align: center;">
  <h2>✅ Đã liên kết Zalo Official Account thành công!</h2>
  <p>Access Token và Refresh Token đã được lưu an toàn.</p>
  <p><a href="/">Quay lại Bảng điều khiển Zalo AI Assistant</a></p>
</body>
</html>`);
    } catch (error) {
      res
        .status(500)
        .type('html')
        .send(`<!DOCTYPE html>
<html lang="vi">
<head><meta charset="utf-8"><title>Lỗi kết nối Zalo OA</title></head>
<body style="font-family: system-ui, sans-serif; padding: 40px; text-align: center;">
  <h2>❌ Không thể đổi mã ủy quyền Zalo OA</h2>
  <p>${error instanceof Error ? error.message : String(error)}</p>
  <p><a href="/">Quay lại Bảng điều khiển</a></p>
</body>
</html>`);
    }
  });

  // ==========================================================================
  // 2. ADMIN & CONSOLE API ENDPOINTS
  // ==========================================================================

  app.get('/api/status', requireAdminAuth, (_req: Request, res: Response) => {
    const s = store.getSettings();
    const tokens = store.getZaloOATokens();
    const conversations = store.getConversations();
    const handoffCount = conversations.filter((c) => c.handoffMode).length;

    res.json({
      authProtected: Boolean(adminKey),
      settings: {
        ...s,
        geminiApiKey: maskSecret(s.geminiApiKey),
        openaiApiKey: maskSecret(s.openaiApiKey),
        zaloAppSecret: maskSecret(s.zaloAppSecret),
        zaloOASecretKey: maskSecret(s.zaloOASecretKey),
        zaloBotToken: maskSecret(s.zaloBotToken),
      },
      capabilities: {
        hasGeminiKey: Boolean(s.geminiApiKey.trim()),
        hasOpenaiKey: Boolean(s.openaiApiKey.trim()),
        hasZaloAppCredentials: Boolean(s.zaloAppId.trim() && s.zaloAppSecret.trim()),
        hasZaloOASecret: Boolean(s.zaloOASecretKey.trim()),
        hasZaloOAToken: Boolean(tokens.accessToken || tokens.refreshToken),
        zaloOATokenExpiresAt: tokens.expiresAt,
        zaloOATokenUpdatedAt: tokens.updatedAt,
        hasZaloBotToken: Boolean(s.zaloBotToken.trim()),
        zaloBotPollingActive: zaloBotService.isPollingActive(),
      },
      stats: {
        totalConversations: conversations.length,
        handoffConversations: handoffCount,
        knowledgeCount: store.getKnowledgeBase().length,
        webhookEventsCount: store.getWebhookLogs().length,
      },
      webhookLogs: store.getWebhookLogs().slice(0, 30),
    });
  });

  const updateSettingsSchema = z.object({
    botName: z.string().min(1).max(100).optional(),
    systemPrompt: z.string().min(1).max(8000).optional(),
    welcomeMessage: z.string().min(1).max(2000).optional(),
    fallbackMessage: z.string().min(1).max(2000).optional(),
    handoffMessage: z.string().min(1).max(2000).optional(),
    resumeAIMessage: z.string().min(1).max(2000).optional(),
    aiProvider: z.enum(['gemini', 'openai']).optional(),
    geminiApiKey: z.string().optional(),
    geminiModel: z.string().min(1).max(100).optional(),
    openaiApiKey: z.string().optional(),
    openaiBaseUrl: z.string().url().optional(),
    openaiModel: z.string().min(1).max(100).optional(),
    temperature: z.number().min(0).max(2).optional(),
    maxHistoryTurns: z.number().int().min(1).max(30).optional(),
    autoReplyEnabled: z.boolean().optional(),
    zaloAppId: z.string().optional(),
    zaloAppSecret: z.string().optional(),
    zaloOASecretKey: z.string().optional(),
    zaloVerifySignature: z.boolean().optional(),
    zaloBotToken: z.string().optional(),
    zaloBotMode: z.enum(['disabled', 'polling', 'webhook']).optional(),
    zaloBotWebhookUrl: z.string().optional(),
    zaloBotWebhookSecret: z.string().optional(),
  });

  app.put('/api/settings', requireAdminAuth, async (req: Request, res: Response) => {
    const parsed = updateSettingsSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: 'Dữ liệu cấu hình không hợp lệ.',
        details: parsed.error.flatten(),
      });
      return;
    }

    const patch = { ...parsed.data };
    // Không ghi đè chuỗi đã che (••••) lên khóa bí mật thật trong kho lưu trữ
    if (isMaskedPlaceholder(patch.geminiApiKey)) delete patch.geminiApiKey;
    if (isMaskedPlaceholder(patch.openaiApiKey)) delete patch.openaiApiKey;
    if (isMaskedPlaceholder(patch.zaloAppSecret)) delete patch.zaloAppSecret;
    if (isMaskedPlaceholder(patch.zaloOASecretKey)) delete patch.zaloOASecretKey;
    if (isMaskedPlaceholder(patch.zaloBotToken)) delete patch.zaloBotToken;

    const updated = store.updateSettings(patch);

    // Đồng bộ trạng thái Polling của Zalo Bot Platform nếu có thay đổi
    if (updated.zaloBotMode === 'polling' && updated.zaloBotToken.trim()) {
      void zaloBotService.startPolling();
    } else {
      zaloBotService.stopPolling();
    }

    res.json({ ok: true, message: 'Đã lưu cấu hình thành công.' });
  });

  // Giả lập chat trực tiếp trên giao diện Web Simulator
  const simulateSchema = z.object({
    text: z.string().min(1).max(4000),
    userId: z.string().min(1).max(64).default('sim-khach-hang-01'),
    displayName: z.string().min(1).max(80).default('Nguyễn Minh Anh (Giả lập)'),
  });

  app.post('/api/chat/simulate', requireAdminAuth, async (req: Request, res: Response) => {
    const parsed = simulateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Tin nhắn không hợp lệ.' });
      return;
    }

    const outcome = await engine.processIncomingText({
      channel: 'simulator',
      userId: parsed.data.userId,
      chatId: parsed.data.userId,
      text: parsed.data.text,
      displayName: parsed.data.displayName,
      deliverToExternalChannel: false,
    });

    res.json({
      ok: true,
      replied: outcome.replied,
      replyText: outcome.replyText,
      provider: outcome.provider,
      matchedKnowledge: outcome.matchedKnowledge,
      reason: outcome.reason,
      latencyMs: outcome.latencyMs,
      conversation: outcome.conversation,
    });
  });

  // Công cụ kiểm thử luồng Webhook Zalo OA có sinh chữ ký MAC thật
  const testWebhookSchema = z.object({
    text: z.string().min(1).max(2000),
    senderId: z.string().min(1).max(64).default('84912345678'),
    eventName: z.string().default('user_send_text'),
  });

  app.post('/api/webhook/test-oa', requireAdminAuth, async (req: Request, res: Response) => {
    const parsed = testWebhookSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Dữ liệu thử nghiệm không hợp lệ.' });
      return;
    }

    const settings = store.getSettings();
    const appId = settings.zaloAppId.trim() || 'demo_app_id_2026';
    const secret = settings.zaloOASecretKey.trim() || 'demo_oa_secret_key';
    const timestamp = String(Date.now());

    const webhookPayload: ZaloOAWebhookPayload = {
      app_id: appId,
      oa_id: '2948102938471029384',
      event_name: parsed.data.eventName,
      timestamp,
      sender: { id: parsed.data.senderId },
      recipient: { id: '2948102938471029384' },
      message: {
        msg_id: `sim_oa_${crypto.randomUUID().slice(0, 10)}`,
        text: parsed.data.text,
      },
    };

    const rawBody = JSON.stringify(webhookPayload);
    const macSignature = createZaloOASignature(appId, rawBody, timestamp, secret);
    const verified = verifyZaloOASignature({
      signatureHeader: macSignature,
      appId,
      rawBody,
      timestamp,
      oaSecretKey: secret,
    });

    // Chạy qua đúng bộ xử lý sự kiện Zalo OA (không gửi HTTP ra ngoài vì là gói giả lập nội bộ)
    await engine.handleZaloOAWebhookEvent(webhookPayload, verified, false);
    const conv = store.getConversation(`zalo_oa:${parsed.data.senderId}`);

    res.json({
      ok: true,
      signatureHeader: macSignature,
      signatureVerified: verified,
      payloadSent: webhookPayload,
      conversation: conv,
    });
  });

  // Quản lý cơ sở tri thức (Knowledge Base)
  const knowledgeSchema = z.object({
    id: z.string().optional(),
    title: z.string().min(2).max(160),
    category: z.string().min(1).max(80).default('Chung'),
    keywords: z.array(z.string()).default([]),
    content: z.string().min(5).max(5000),
  });

  app.get('/api/knowledge', requireAdminAuth, (_req: Request, res: Response) => {
    res.json({ items: store.getKnowledgeBase() });
  });

  app.post('/api/knowledge', requireAdminAuth, (req: Request, res: Response) => {
    const parsed = knowledgeSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Dữ liệu tri thức không hợp lệ.', details: parsed.error.flatten() });
      return;
    }
    const item = store.upsertKnowledgeItem(parsed.data);
    res.status(201).json({ ok: true, item });
  });

  app.put('/api/knowledge/:id', requireAdminAuth, (req: Request, res: Response) => {
    const parsed = knowledgeSchema.safeParse({ ...req.body, id: req.params.id });
    if (!parsed.success) {
      res.status(400).json({ error: 'Dữ liệu tri thức không hợp lệ.' });
      return;
    }
    const item = store.upsertKnowledgeItem(parsed.data);
    res.json({ ok: true, item });
  });

  app.delete('/api/knowledge/:id', requireAdminAuth, (req: Request, res: Response) => {
    const deleted = store.deleteKnowledgeItem(req.params.id);
    if (!deleted) {
      res.status(404).json({ error: 'Không tìm thấy mục tri thức.' });
      return;
    }
    res.json({ ok: true });
  });

  // Quản lý danh sách Hội thoại & Chuyển tiếp nhân viên (Human Handoff)
  app.get('/api/conversations', requireAdminAuth, (_req: Request, res: Response) => {
    res.json({ conversations: store.getConversations() });
  });

  app.get('/api/conversations/:id', requireAdminAuth, (req: Request, res: Response) => {
    const conv = store.getConversation(req.params.id);
    if (!conv) {
      res.status(404).json({ error: 'Không tìm thấy cuộc trò chuyện.' });
      return;
    }
    res.json({ conversation: conv });
  });

  app.post('/api/conversations/:id/handoff', requireAdminAuth, (req: Request, res: Response) => {
    const handoffMode = Boolean(req.body?.handoffMode);
    const updated = store.setConversationHandoff(req.params.id, handoffMode);
    if (!updated) {
      res.status(404).json({ error: 'Không tìm thấy cuộc trò chuyện.' });
      return;
    }
    res.json({ ok: true, conversation: updated });
  });

  app.post('/api/conversations/:id/reply', requireAdminAuth, async (req: Request, res: Response) => {
    const text = String(req.body?.text || '').trim();
    if (!text) {
      res.status(400).json({ error: 'Nội dung phản hồi không được rỗng.' });
      return;
    }
    try {
      const updated = await engine.sendManualAgentReply(req.params.id, text);
      res.json({ ok: true, conversation: updated });
    } catch (error) {
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Không thể gửi tin nhắn.',
      });
    }
  });

  app.delete('/api/conversations/:id', requireAdminAuth, (req: Request, res: Response) => {
    const ok = store.deleteConversation(req.params.id);
    if (!ok) {
      res.status(404).json({ error: 'Không tìm thấy cuộc trò chuyện.' });
      return;
    }
    res.json({ ok: true });
  });

  // Quản lý Token Zalo OA & PKCE OAuth v4
  app.post('/api/zalo/oauth/url', requireAdminAuth, (req: Request, res: Response) => {
    const redirectUri = String(req.body?.redirectUri || '').trim();
    if (!redirectUri) {
      res.status(400).json({ error: 'Cần cung cấp Callback Redirect URI.' });
      return;
    }
    try {
      const result = zaloOAService.createAuthorizationUrl(redirectUri);
      res.json({ ok: true, ...result });
    } catch (error) {
      res.status(400).json({
        error: error instanceof Error ? error.message : 'Lỗi tạo đường dẫn OAuth v4.',
      });
    }
  });

  app.post('/api/zalo/tokens', requireAdminAuth, (req: Request, res: Response) => {
    const accessToken = String(req.body?.accessToken || '').trim();
    const refreshToken = String(req.body?.refreshToken || '').trim();
    const expiresInHours = Number(req.body?.expiresInHours) || 24;

    if (!accessToken && !refreshToken) {
      res.status(400).json({ error: 'Cần nhập Access Token hoặc Refresh Token.' });
      return;
    }

    const current = store.getZaloOATokens();
    store.saveZaloOATokens({
      accessToken: accessToken || current.accessToken,
      refreshToken: refreshToken || current.refreshToken,
      expiresAt: Date.now() + expiresInHours * 3600 * 1000,
      updatedAt: new Date().toISOString(),
    });

    res.json({ ok: true, message: 'Đã cập nhật cặp Token Zalo OA.' });
  });

  app.post('/api/zalo/refresh-token', requireAdminAuth, async (_req: Request, res: Response) => {
    try {
      const nextTokens = await zaloOAService.refreshAccessToken();
      res.json({
        ok: true,
        expiresAt: nextTokens.expiresAt,
        updatedAt: nextTokens.updatedAt,
      });
    } catch (error) {
      res.status(400).json({
        error: error instanceof Error ? error.message : 'Làm mới Token thất bại.',
      });
    }
  });

  app.post('/api/zalo/bot/webhook', requireAdminAuth, async (req: Request, res: Response) => {
    const action = String(req.body?.action || 'set');
    try {
      if (action === 'delete') {
        await zaloBotService.deleteWebhook();
        res.json({ ok: true, message: 'Đã xóa Webhook trên Zalo Bot Platform.' });
        return;
      }

      const settings = store.getSettings();
      const publicBase = String(req.body?.publicUrl || settings.zaloBotWebhookUrl || '')
        .trim()
        .replace(/\/+$/, '');
      const secret = String(req.body?.secretToken || settings.zaloBotWebhookSecret || '').trim();

      if (!publicBase) {
        res.status(400).json({ error: 'Vui lòng nhập địa chỉ HTTPS công khai.' });
        return;
      }

      const fullWebhookUrl = publicBase.endsWith('/api/webhook/zalo-bot')
        ? publicBase
        : `${publicBase}/api/webhook/zalo-bot`;

      const result = await zaloBotService.setWebhook(fullWebhookUrl, secret);
      store.updateSettings({
        zaloBotMode: 'webhook',
        zaloBotWebhookUrl: publicBase,
        zaloBotWebhookSecret: secret,
      });

      res.json({ ok: true, webhookUrl: fullWebhookUrl, result });
    } catch (error) {
      res.status(400).json({
        error: error instanceof Error ? error.message : 'Không thể cấu hình Webhook Zalo Bot.',
      });
    }
  });

  // ==========================================================================
  // 3. STATIC WEB STUDIO CONSOLE
  // ==========================================================================

  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const publicDir = path.resolve(currentDir, '..', 'public');
  app.use(express.static(publicDir));

  app.get('*', (req: Request, res: Response) => {
    if (req.path.startsWith('/api/')) {
      res.status(404).json({ error: 'API endpoint không tồn tại.' });
      return;
    }
    res.sendFile(path.join(publicDir, 'index.html'));
  });

  return {
    app,
    store,
    aiService,
    zaloOAService,
    zaloBotService,
    engine,
  };
}
