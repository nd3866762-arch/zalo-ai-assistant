import type { DataStore } from '../store/dataStore.js';
import type { AIService } from './aiService.js';
import type { ZaloOAService } from './zaloOAService.js';
import type { ZaloBotService } from './zaloBotService.js';
import type {
  ChannelType,
  Conversation,
  KnowledgeItem,
  ZaloBotUpdatePayload,
  ZaloOAWebhookPayload,
} from '../types.js';

export interface ProcessMessageOutcome {
  conversation: Conversation;
  replied: boolean;
  replyText?: string;
  provider?: string;
  matchedKnowledge?: KnowledgeItem[];
  reason?: string;
  latencyMs: number;
}

export class AssistantEngine {
  private readonly store: DataStore;
  private readonly aiService: AIService;
  private readonly zaloOAService: ZaloOAService;
  private readonly zaloBotService: ZaloBotService;
  private readonly processedMessageIds = new Set<string>();

  constructor(deps: {
    store: DataStore;
    aiService: AIService;
    zaloOAService: ZaloOAService;
    zaloBotService: ZaloBotService;
  }) {
    this.store = deps.store;
    this.aiService = deps.aiService;
    this.zaloOAService = deps.zaloOAService;
    this.zaloBotService = deps.zaloBotService;

    this.zaloBotService.setUpdateHandler(async (update) => {
      await this.handleZaloBotUpdate(update, true);
    });
  }

  private markMessageProcessed(uniqueKey: string): boolean {
    if (this.processedMessageIds.has(uniqueKey)) {
      return false;
    }
    this.processedMessageIds.add(uniqueKey);
    if (this.processedMessageIds.size > 2_000) {
      const oldest = this.processedMessageIds.values().next().value;
      if (oldest) this.processedMessageIds.delete(oldest);
    }
    return true;
  }

  /**
   * Xử lý một tin nhắn văn bản từ bất kỳ kênh nào (Zalo OA, Zalo Bot Platform, hoặc Web Simulator).
   */
  public async processIncomingText(params: {
    channel: ChannelType;
    userId: string;
    chatId: string;
    text: string;
    messageId?: string;
    displayName?: string;
    deliverToExternalChannel?: boolean;
  }): Promise<ProcessMessageOutcome> {
    const startedAt = Date.now();
    const {
      channel,
      userId,
      chatId,
      text,
      messageId,
      displayName,
      deliverToExternalChannel = false,
    } = params;

    if (messageId) {
      const isNew = this.markMessageProcessed(`${channel}:${messageId}`);
      if (!isNew) {
        const existingConv = this.store.getOrCreateConversation({
          channel,
          userId,
          chatId,
          displayName,
        });
        return {
          conversation: existingConv,
          replied: false,
          reason: 'duplicate_message_id',
          latencyMs: Date.now() - startedAt,
        };
      }
    }

    const settings = this.store.getSettings();
    const conv = this.store.getOrCreateConversation({
      channel,
      userId,
      chatId,
      displayName,
    });

    const trimmedText = text.trim();
    const previousHistory = [...conv.messages];

    this.store.appendMessage(conv.id, {
      role: 'user',
      text: trimmedText,
      channel,
    });

    // Kiểm tra các câu lệnh điều khiển nhanh (Slash commands & từ khóa tiếng Việt)
    const commandReply = this.evaluateBuiltInCommands(conv.id, trimmedText);
    if (commandReply) {
      this.store.appendMessage(conv.id, {
        role: 'assistant',
        text: commandReply.reply,
        channel,
        provider: 'command',
        latencyMs: Date.now() - startedAt,
      });

      if (deliverToExternalChannel) {
        await this.deliverOutbound(channel, chatId, userId, commandReply.reply);
      }

      return {
        conversation: this.store.getConversation(conv.id)!,
        replied: true,
        replyText: commandReply.reply,
        provider: 'command',
        latencyMs: Date.now() - startedAt,
      };
    }

    // Nếu cuộc trò chuyện đang ở chế độ Nhân viên tư vấn (Human Handoff) hoặc tắt tự động trả lời toàn cục
    const refreshedConv = this.store.getConversation(conv.id)!;
    if (refreshedConv.handoffMode || !settings.autoReplyEnabled) {
      return {
        conversation: refreshedConv,
        replied: false,
        reason: refreshedConv.handoffMode ? 'human_handoff_active' : 'auto_reply_disabled',
        latencyMs: Date.now() - startedAt,
      };
    }

    if (deliverToExternalChannel && channel === 'zalo_bot') {
      await this.zaloBotService.sendChatAction(chatId, 'typing');
    }

    let replyText = settings.fallbackMessage;
    let provider = 'fallback';
    let matchedKnowledge: KnowledgeItem[] = [];

    try {
      const aiResult = await this.aiService.generateReply({
        userMessage: trimmedText,
        history: previousHistory,
        settings,
        knowledgeBase: this.store.getKnowledgeBase(),
        senderName: refreshedConv.displayName,
      });
      replyText = aiResult.reply;
      provider = aiResult.provider;
      matchedKnowledge = aiResult.matchedKnowledge;
    } catch (error) {
      console.error('[AssistantEngine] Lỗi khi sinh câu trả lời AI:', error);
    }

    const latencyMs = Date.now() - startedAt;
    this.store.appendMessage(conv.id, {
      role: 'assistant',
      text: replyText,
      channel,
      provider,
      latencyMs,
    });

    if (deliverToExternalChannel) {
      await this.deliverOutbound(channel, chatId, userId, replyText);
    }

    return {
      conversation: this.store.getConversation(conv.id)!,
      replied: true,
      replyText,
      provider,
      matchedKnowledge,
      latencyMs,
    };
  }

  private evaluateBuiltInCommands(
    conversationId: string,
    text: string
  ): { reply: string } | null {
    const lower = text.toLowerCase().trim();
    const settings = this.store.getSettings();

    if (lower === '/start' || lower === 'bắt đầu' || lower === 'bat dau') {
      this.store.setConversationHandoff(conversationId, false);
      return { reply: settings.welcomeMessage };
    }

    if (lower === '/help' || lower === '/trogiup' || lower === 'trợ giúp') {
      const kbTitles = this.store
        .getKnowledgeBase()
        .slice(0, 5)
        .map((k) => `• ${k.title}`)
        .join('\n');
      return {
        reply: [
          `📋 Danh sách lệnh hỗ trợ nhanh của ${settings.botName}:`,
          '• /start — Lời chào mở đầu',
          '• /reset — Làm mới lịch sử trò chuyện',
          '• /human — Kết nối trực tiếp với Nhân viên tư vấn',
          '• /ai — Bật lại chế độ Trợ lý AI tự động',
          kbTitles ? `\n📚 Chủ đề tra cứu phổ biến:\n${kbTitles}` : '',
        ]
          .filter(Boolean)
          .join('\n'),
      };
    }

    if (lower === '/reset' || lower === '/xoa' || lower === '/clear') {
      this.store.clearConversationMessages(conversationId);
      this.store.setConversationHandoff(conversationId, false);
      return {
        reply: '🔄 Đã xóa ngữ cảnh cuộc trò chuyện trước đó. Anh/Chị muốn bắt đầu chủ đề mới nào ạ?',
      };
    }

    if (
      lower === '/human' ||
      lower === '/nhanvien' ||
      lower === 'gặp nhân viên' ||
      lower === 'gap nhan vien'
    ) {
      this.store.setConversationHandoff(conversationId, true);
      return { reply: settings.handoffMessage };
    }

    if (lower === '/ai' || lower === '/bot') {
      this.store.setConversationHandoff(conversationId, false);
      return { reply: settings.resumeAIMessage };
    }

    return null;
  }

  /**
   * Xử lý sự kiện Webhook từ Zalo Official Account (Zalo OA API v3.0).
   */
  public async handleZaloOAWebhookEvent(
    payload: ZaloOAWebhookPayload,
    signatureValid: boolean,
    deliverReply = true
  ): Promise<void> {
    const startedAt = Date.now();
    const eventName = payload.event_name || 'unknown';
    const senderId = payload.sender?.id || payload.follower?.id || 'unknown';

    try {
      if (eventName === 'follow') {
        const settings = this.store.getSettings();
        const conv = this.store.getOrCreateConversation({
          channel: 'zalo_oa',
          userId: senderId,
          chatId: senderId,
        });
        this.store.appendMessage(conv.id, {
          role: 'assistant',
          text: settings.welcomeMessage,
          channel: 'zalo_oa',
          provider: 'welcome_event',
        });

        if (deliverReply && this.hasZaloOATokenConfigured()) {
          await this.zaloOAService.sendConsultationText({
            userId: senderId,
            text: settings.welcomeMessage,
          });
        }

        this.store.addWebhookLog({
          channel: 'zalo_oa',
          eventName,
          signatureValid,
          senderId,
          summary: 'Người dùng mới quan tâm (Follow) Zalo OA — đã gửi lời chào.',
          status: 'processed',
          latencyMs: Date.now() - startedAt,
        });
        return;
      }

      if (eventName === 'user_send_text' && payload.message?.text) {
        const shouldDeliver = deliverReply && this.hasZaloOATokenConfigured();
        const outcome = await this.processIncomingText({
          channel: 'zalo_oa',
          userId: senderId,
          chatId: senderId,
          text: payload.message.text,
          messageId: payload.message.msg_id,
          deliverToExternalChannel: shouldDeliver,
        });

        this.store.addWebhookLog({
          channel: 'zalo_oa',
          eventName,
          signatureValid,
          senderId,
          summary: outcome.replied
            ? `"${payload.message.text.slice(0, 60)}" → Đã phản hồi (${outcome.provider})`
            : `Bỏ qua phản hồi tự động (${outcome.reason})`,
          status: outcome.replied ? 'processed' : 'ignored',
          latencyMs: Date.now() - startedAt,
        });
        return;
      }

      if (eventName.startsWith('user_send_')) {
        const mediaNote = this.describeNonTextEvent(eventName, payload);
        const shouldDeliver = deliverReply && this.hasZaloOATokenConfigured();
        const outcome = await this.processIncomingText({
          channel: 'zalo_oa',
          userId: senderId,
          chatId: senderId,
          text: mediaNote,
          messageId: payload.message?.msg_id,
          deliverToExternalChannel: shouldDeliver,
        });

        this.store.addWebhookLog({
          channel: 'zalo_oa',
          eventName,
          signatureValid,
          senderId,
          summary: `Tin nhắn đa phương tiện (${eventName})`,
          status: outcome.replied ? 'processed' : 'ignored',
          latencyMs: Date.now() - startedAt,
        });
        return;
      }

      this.store.addWebhookLog({
        channel: 'zalo_oa',
        eventName,
        signatureValid,
        senderId,
        summary: `Đã ghi nhận sự kiện hệ thống (${eventName})`,
        status: 'ignored',
        latencyMs: Date.now() - startedAt,
      });
    } catch (error) {
      this.store.addWebhookLog({
        channel: 'zalo_oa',
        eventName,
        signatureValid,
        senderId,
        summary: `Lỗi xử lý: ${error instanceof Error ? error.message : String(error)}`,
        status: 'error',
        latencyMs: Date.now() - startedAt,
      });
    }
  }

  /**
   * Xử lý sự kiện từ Zalo Bot Platform (Webhook hoặc getUpdates Long-Polling).
   */
  public async handleZaloBotUpdate(
    update: ZaloBotUpdatePayload,
    signatureValid = true,
    deliverReply = true
  ): Promise<void> {
    const startedAt = Date.now();
    const eventName = update.event_name || 'unknown';
    const msg = update.message;
    const chatId = msg?.chat?.id || msg?.from?.id || 'unknown';
    const senderId = msg?.from?.id || chatId;
    const displayName = msg?.from?.display_name;

    if (msg?.from?.is_bot) {
      return;
    }

    try {
      const textContent =
        msg?.text ||
        (eventName.includes('image') || msg?.photo
          ? '[Khách hàng gửi một hình ảnh]'
          : eventName.includes('sticker') || msg?.sticker
          ? '[Khách hàng gửi một nhãn dán Sticker]'
          : '');

      if (!textContent) {
        this.store.addWebhookLog({
          channel: 'zalo_bot',
          eventName,
          signatureValid,
          senderId,
          summary: `Bỏ qua sự kiện không có văn bản (${eventName})`,
          status: 'ignored',
          latencyMs: Date.now() - startedAt,
        });
        return;
      }

      const canDeliver = deliverReply && Boolean(this.store.getSettings().zaloBotToken.trim());
      const outcome = await this.processIncomingText({
        channel: 'zalo_bot',
        userId: senderId,
        chatId,
        text: textContent,
        messageId: msg?.message_id,
        displayName,
        deliverToExternalChannel: canDeliver,
      });

      this.store.addWebhookLog({
        channel: 'zalo_bot',
        eventName,
        signatureValid,
        senderId,
        summary: outcome.replied
          ? `"${textContent.slice(0, 60)}" → Đã phản hồi (${outcome.provider})`
          : `Bỏ qua (${outcome.reason})`,
        status: outcome.replied ? 'processed' : 'ignored',
        latencyMs: Date.now() - startedAt,
      });
    } catch (error) {
      this.store.addWebhookLog({
        channel: 'zalo_bot',
        eventName,
        signatureValid,
        senderId,
        summary: `Lỗi xử lý Zalo Bot: ${error instanceof Error ? error.message : String(error)}`,
        status: 'error',
        latencyMs: Date.now() - startedAt,
      });
    }
  }

  /**
   * Cho phép nhân viên quản trị gửi tin nhắn trả lời trực tiếp từ Bảng điều khiển Web.
   */
  public async sendManualAgentReply(conversationId: string, text: string): Promise<Conversation> {
    const conv = this.store.getConversation(conversationId);
    if (!conv) {
      throw new Error('Không tìm thấy cuộc trò chuyện.');
    }

    const cleanText = text.trim();
    if (!cleanText) {
      throw new Error('Nội dung tin nhắn không được để trống.');
    }

    if (conv.channel === 'zalo_oa' && this.hasZaloOATokenConfigured()) {
      await this.zaloOAService.sendConsultationText({
        userId: conv.userId,
        text: cleanText,
      });
    } else if (conv.channel === 'zalo_bot' && this.store.getSettings().zaloBotToken.trim()) {
      await this.zaloBotService.sendMessage(conv.chatId, cleanText);
    }

    this.store.appendMessage(conv.id, {
      role: 'agent',
      text: cleanText,
      channel: conv.channel,
      provider: 'human_agent',
    });

    return this.store.getConversation(conv.id)!;
  }

  private hasZaloOATokenConfigured(): boolean {
    const tokens = this.store.getZaloOATokens();
    return Boolean(tokens.accessToken || tokens.refreshToken);
  }

  private async deliverOutbound(
    channel: ChannelType,
    chatId: string,
    userId: string,
    replyText: string
  ): Promise<void> {
    if (channel === 'zalo_oa' && this.hasZaloOATokenConfigured()) {
      await this.zaloOAService.sendConsultationText({
        userId,
        text: replyText,
      });
    } else if (channel === 'zalo_bot' && this.store.getSettings().zaloBotToken.trim()) {
      await this.zaloBotService.sendMessage(chatId, replyText);
    }
  }

  private describeNonTextEvent(eventName: string, payload: ZaloOAWebhookPayload): string {
    const firstAttachment = payload.message?.attachments?.[0];
    switch (eventName) {
      case 'user_send_image':
        return '[Khách hàng vừa gửi một hình ảnh qua Zalo. Hãy hỏi lịch sự xem khách cần tư vấn sản phẩm hay kiểm tra lỗi gì liên quan tới hình ảnh đó.]';
      case 'user_send_file':
        return `[Khách hàng vừa gửi tệp đính kèm "${
          firstAttachment?.payload?.name || 'tài liệu'
        }". Hãy xác nhận đã nhận thông tin và hỏi khách cần hỗ trợ gì thêm.]`;
      case 'user_send_location':
        return '[Khách hàng vừa chia sẻ vị trí trên Zalo. Hãy tư vấn về cửa hàng gần nhất hoặc chính sách giao hàng tới khu vực của khách.]';
      case 'user_send_sticker':
        return 'Xin chào!';
      default:
        return `[Khách hàng gửi tin nhắn định dạng ${eventName}]`;
    }
  }
}
