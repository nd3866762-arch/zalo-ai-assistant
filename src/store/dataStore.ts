import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type {
  BotSettings,
  Conversation,
  KnowledgeItem,
  PersistedState,
  WebhookEventLog,
  ZaloOATokenState,
} from '../types.js';

export function createDefaultSettings(env: NodeJS.ProcessEnv = process.env): BotSettings {
  return {
    botName: 'Trợ lý Zalo AI',
    systemPrompt: [
      'Bạn là trợ lý ảo chăm sóc khách hàng chuyên nghiệp trên Zalo Official Account.',
      'Phong cách giao tiếp: Lịch sự, thân thiện, ngắn gọn, rõ ràng, xưng "Mình" hoặc "Em" và gọi khách hàng là "Anh/Chị".',
      'Ưu tiên dựa vào dữ liệu trong [CƠ SỞ TRI THỨC NỘI BỘ] được cung cấp để trả lời chính xác về sản phẩm, giá cả, chính sách và giờ làm việc.',
      'Nếu câu hỏi nằm ngoài thông tin được cung cấp, hãy trả lời trung thực và gợi ý khách gõ "/human" để kết nối trực tiếp với chuyên viên tư vấn.',
      'Trình bày dễ đọc trên màn hình điện thoại Zalo (dùng gạch đầu dòng ngắn gọn, tránh viết đoạn văn quá dài).',
    ].join('\n'),
    welcomeMessage:
      'Xin chào Anh/Chị! Em là Trợ lý AI thông minh trên Zalo. Anh/Chị cần tư vấn sản phẩm, tra cứu đơn hàng hay hỗ trợ chính sách bảo hành ạ?\n\n💡 Gõ /help để xem các lệnh nhanh hoặc /human để gặp nhân viên tư vấn.',
    fallbackMessage:
      'Hiện tại hệ thống AI đang bận xử lý. Anh/Chị vui lòng thử lại sau ít phút hoặc gõ /human để gặp trực tiếp nhân viên hỗ trợ nhé!',
    handoffMessage:
      '👩‍💼 Đã chuyển cuộc trò chuyện sang chế độ Nhân viên tư vấn. Chuyên viên của chúng tôi sẽ phản hồi Anh/Chị trong giây lát. (Gõ /ai bất kỳ lúc nào để bật lại Trợ lý AI tự động).',
    resumeAIMessage:
      '🤖 Trợ lý AI tự động đã được kích hoạt trở lại! Em có thể giúp gì tiếp theo cho Anh/Chị ạ?',
    aiProvider: env.AI_PROVIDER === 'openai' ? 'openai' : 'gemini',
    geminiApiKey: env.GEMINI_API_KEY || '',
    geminiModel: env.GEMINI_MODEL || 'gemini-2.5-flash',
    openaiApiKey: env.OPENAI_API_KEY || '',
    openaiBaseUrl: env.OPENAI_BASE_URL || 'https://api.openai.com/v1',
    openaiModel: env.OPENAI_MODEL || 'gpt-4o-mini',
    temperature: 0.4,
    maxHistoryTurns: 10,
    autoReplyEnabled: true,
    zaloAppId: env.ZALO_APP_ID || '',
    zaloAppSecret: env.ZALO_APP_SECRET || '',
    zaloOASecretKey: env.ZALO_OA_SECRET_KEY || '',
    zaloVerifySignature: env.ZALO_OA_VERIFY_SIGNATURE !== 'false',
    zaloBotToken: env.ZALO_BOT_TOKEN || '',
    zaloBotMode:
      env.ZALO_BOT_MODE === 'polling' || env.ZALO_BOT_MODE === 'webhook'
        ? env.ZALO_BOT_MODE
        : 'disabled',
    zaloBotWebhookUrl: env.ZALO_BOT_WEBHOOK_PUBLIC_URL || '',
    zaloBotWebhookSecret: env.ZALO_BOT_WEBHOOK_SECRET || '',
  };
}

export function createDefaultKnowledgeBase(): KnowledgeItem[] {
  const now = new Date().toISOString();
  return [
    {
      id: 'kb-hours',
      title: 'Giờ làm việc & Địa chỉ liên hệ',
      category: 'Thông tin chung',
      keywords: ['gio lam viec', 'mo cua', 'dia chi', 'hotline', 'lien he', 'van phong', 'cua hang'],
      content:
        'Thời gian làm việc: Thứ 2 - Thứ 7 (08:00 - 21:00), Chủ nhật (09:00 - 18:00). Hotline hỗ trợ khẩn cấp: 1900 6868. Địa chỉ trụ sở: Tầng 8, Tòa nhà Innovation Hub, Quận 1, TP. Hồ Chí Minh.',
      updatedAt: now,
    },
    {
      id: 'kb-shipping',
      title: 'Chính sách giao hàng & Phí vận chuyển',
      category: 'Vận chuyển',
      keywords: ['giao hang', 'ship', 'van chuyen', 'freeship', 'bao lau', 'nhan hang', 'cod'],
      content:
        'Giao hàng hỏa tốc nội thành TP.HCM & Hà Nội trong 2 giờ (phí 25.000đ). Giao tiêu chuẩn toàn quốc từ 2 - 4 ngày làm việc (đồng giá 30.000đ). Miễn phí vận chuyển (Freeship) cho mọi đơn hàng từ 499.000đ trở lên. Hỗ trợ đồng kiểm và thanh toán khi nhận hàng (COD).',
      updatedAt: now,
    },
    {
      id: 'kb-warranty',
      title: 'Chính sách đổi trả & Bảo hành chính hãng',
      category: 'Bảo hành',
      keywords: ['doi tra', 'bao hanh', 'hoan tien', 'loi', '1 doi 1', 'sua chua'],
      content:
        'Bảo hành chính hãng 12 tháng trên toàn quốc thông qua mã QR điện tử gắn trên sản phẩm. Hỗ trợ 1 đổi 1 miễn phí trong vòng 15 ngày đầu nếu phát sinh lỗi từ nhà sản xuất. Hoàn tiền 100% nếu sản phẩm không đúng mô tả.',
      updatedAt: now,
    },
    {
      id: 'kb-payment',
      title: 'Phương thức đặt hàng & Thanh toán',
      category: 'Thanh toán',
      keywords: ['thanh toan', 'chuyen khoan', 'zalopay', 'tra gop', 'hoa don', 'vat', 'dat hang'],
      content:
        'Hỗ trợ đa dạng phương thức thanh toán: Tiền mặt khi nhận hàng (COD), ví điện tử ZaloPay, chuyển khoản ngân hàng VietQR, thẻ tín dụng Visa/Mastercard và trả góp 0% lãi suất cho đơn hàng từ 3.000.000đ. Có xuất hóa đơn điện tử VAT theo yêu cầu.',
      updatedAt: now,
    },
  ];
}

export class DataStore {
  private readonly filePath: string;
  private state: PersistedState;

  constructor(customFilePath?: string, env: NodeJS.ProcessEnv = process.env) {
    this.filePath =
      customFilePath || path.resolve(process.cwd(), 'data', 'store.json');
    this.state = this.loadOrInitialize(env);
  }

  private loadOrInitialize(env: NodeJS.ProcessEnv): PersistedState {
    const defaults = createDefaultSettings(env);
    const initialTokens: ZaloOATokenState = {
      accessToken: env.ZALO_OA_ACCESS_TOKEN || '',
      refreshToken: env.ZALO_OA_REFRESH_TOKEN || '',
      expiresAt: env.ZALO_OA_ACCESS_TOKEN ? Date.now() + 24 * 60 * 60 * 1000 : 0,
      updatedAt: new Date().toISOString(),
    };

    try {
      if (fs.existsSync(this.filePath)) {
        const raw = fs.readFileSync(this.filePath, 'utf-8');
        const parsed = JSON.parse(raw) as Partial<PersistedState>;
        const mergedSettings: BotSettings = {
          ...defaults,
          ...(parsed.settings || {}),
          // Environment variables take precedence if non-empty and stored value was blank
          geminiApiKey: parsed.settings?.geminiApiKey || defaults.geminiApiKey,
          openaiApiKey: parsed.settings?.openaiApiKey || defaults.openaiApiKey,
          zaloAppId: parsed.settings?.zaloAppId || defaults.zaloAppId,
          zaloAppSecret: parsed.settings?.zaloAppSecret || defaults.zaloAppSecret,
          zaloOASecretKey: parsed.settings?.zaloOASecretKey || defaults.zaloOASecretKey,
          zaloBotToken: parsed.settings?.zaloBotToken || defaults.zaloBotToken,
        };

        return {
          settings: mergedSettings,
          knowledgeBase:
            Array.isArray(parsed.knowledgeBase) && parsed.knowledgeBase.length > 0
              ? parsed.knowledgeBase
              : createDefaultKnowledgeBase(),
          conversations: parsed.conversations || {},
          zaloOATokens:
            parsed.zaloOATokens && (parsed.zaloOATokens.accessToken || parsed.zaloOATokens.refreshToken)
              ? parsed.zaloOATokens
              : initialTokens,
          webhookLogs: Array.isArray(parsed.webhookLogs) ? parsed.webhookLogs.slice(0, 100) : [],
        };
      }
    } catch (error) {
      console.warn('[DataStore] Không thể đọc file dữ liệu cũ, khởi tạo mới:', error);
    }

    const freshState: PersistedState = {
      settings: defaults,
      knowledgeBase: createDefaultKnowledgeBase(),
      conversations: {},
      zaloOATokens: initialTokens,
      webhookLogs: [],
    };
    this.persistSync(freshState);
    return freshState;
  }

  private persistSync(stateToSave: PersistedState = this.state): void {
    const dir = path.dirname(this.filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const tempFile = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tempFile, JSON.stringify(stateToSave, null, 2), 'utf-8');
    fs.renameSync(tempFile, this.filePath);
  }

  public getSettings(): BotSettings {
    return { ...this.state.settings };
  }

  public updateSettings(partial: Partial<BotSettings>): BotSettings {
    this.state.settings = {
      ...this.state.settings,
      ...partial,
    };
    this.persistSync();
    return this.getSettings();
  }

  public getZaloOATokens(): ZaloOATokenState {
    return { ...this.state.zaloOATokens };
  }

  public saveZaloOATokens(tokens: ZaloOATokenState): void {
    // Persist immediately via atomic rename so single-use Zalo refresh_token is never lost
    this.state.zaloOATokens = { ...tokens };
    this.persistSync();
  }

  public getKnowledgeBase(): KnowledgeItem[] {
    return [...this.state.knowledgeBase];
  }

  public upsertKnowledgeItem(
    item: Omit<KnowledgeItem, 'id' | 'updatedAt'> & { id?: string }
  ): KnowledgeItem {
    const now = new Date().toISOString();
    const id = item.id || `kb-${crypto.randomUUID().slice(0, 8)}`;
    const record: KnowledgeItem = {
      id,
      title: item.title.trim(),
      category: item.category.trim() || 'Chung',
      keywords: item.keywords.map((k) => k.trim()).filter(Boolean),
      content: item.content.trim(),
      updatedAt: now,
    };

    const existingIdx = this.state.knowledgeBase.findIndex((k) => k.id === id);
    if (existingIdx >= 0) {
      this.state.knowledgeBase[existingIdx] = record;
    } else {
      this.state.knowledgeBase.unshift(record);
    }
    this.persistSync();
    return record;
  }

  public deleteKnowledgeItem(id: string): boolean {
    const before = this.state.knowledgeBase.length;
    this.state.knowledgeBase = this.state.knowledgeBase.filter((k) => k.id !== id);
    if (this.state.knowledgeBase.length !== before) {
      this.persistSync();
      return true;
    }
    return false;
  }

  public getConversations(): Conversation[] {
    return Object.values(this.state.conversations).sort(
      (a, b) => new Date(b.lastActiveAt).getTime() - new Date(a.lastActiveAt).getTime()
    );
  }

  public getConversation(conversationId: string): Conversation | undefined {
    return this.state.conversations[conversationId];
  }

  public getOrCreateConversation(params: {
    channel: Conversation['channel'];
    userId: string;
    chatId: string;
    displayName?: string;
    avatarUrl?: string;
  }): Conversation {
    const convId = `${params.channel}:${params.chatId}`;
    const now = new Date().toISOString();
    let conv = this.state.conversations[convId];

    if (!conv) {
      conv = {
        id: convId,
        channel: params.channel,
        userId: params.userId,
        chatId: params.chatId,
        displayName: params.displayName || `Khách Zalo #${params.userId.slice(-6)}`,
        avatarUrl: params.avatarUrl,
        handoffMode: false,
        tags: [],
        messages: [],
        createdAt: now,
        lastActiveAt: now,
      };
      this.state.conversations[convId] = conv;
      this.persistSync();
    } else if (params.displayName && conv.displayName.startsWith('Khách Zalo #')) {
      conv.displayName = params.displayName;
      if (params.avatarUrl) conv.avatarUrl = params.avatarUrl;
      this.persistSync();
    }

    return conv;
  }

  public appendMessage(
    conversationId: string,
    message: Omit<Conversation['messages'][number], 'id' | 'timestamp'>
  ): Conversation['messages'][number] {
    const conv = this.state.conversations[conversationId];
    if (!conv) {
      throw new Error(`Conversation ${conversationId} not found`);
    }

    const now = new Date().toISOString();
    const record = {
      ...message,
      id: `msg-${crypto.randomUUID().slice(0, 10)}`,
      timestamp: now,
    };

    conv.messages.push(record);
    if (conv.messages.length > 100) {
      conv.messages = conv.messages.slice(-100);
    }
    conv.lastActiveAt = now;
    this.persistSync();
    return record;
  }

  public clearConversationMessages(conversationId: string): boolean {
    const conv = this.state.conversations[conversationId];
    if (!conv) return false;
    conv.messages = [];
    conv.lastActiveAt = new Date().toISOString();
    this.persistSync();
    return true;
  }

  public setConversationHandoff(conversationId: string, handoffMode: boolean): Conversation | undefined {
    const conv = this.state.conversations[conversationId];
    if (!conv) return undefined;
    conv.handoffMode = handoffMode;
    conv.lastActiveAt = new Date().toISOString();
    this.persistSync();
    return conv;
  }

  public deleteConversation(conversationId: string): boolean {
    if (!this.state.conversations[conversationId]) return false;
    delete this.state.conversations[conversationId];
    this.persistSync();
    return true;
  }

  public addWebhookLog(log: Omit<WebhookEventLog, 'id' | 'timestamp'>): WebhookEventLog {
    const entry: WebhookEventLog = {
      ...log,
      id: `evt-${crypto.randomUUID().slice(0, 8)}`,
      timestamp: new Date().toISOString(),
    };
    this.state.webhookLogs.unshift(entry);
    if (this.state.webhookLogs.length > 100) {
      this.state.webhookLogs = this.state.webhookLogs.slice(0, 100);
    }
    this.persistSync();
    return entry;
  }

  public getWebhookLogs(): WebhookEventLog[] {
    return [...this.state.webhookLogs];
  }
}
