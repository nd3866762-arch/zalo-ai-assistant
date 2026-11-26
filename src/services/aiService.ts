import type { BotSettings, ChatMessage, KnowledgeItem } from '../types.js';

export interface AIGenerationResult {
  reply: string;
  provider: 'gemini' | 'openai' | 'knowledge_fallback';
  matchedKnowledge: KnowledgeItem[];
  latencyMs: number;
}

/**
 * Chuẩn hóa chuỗi tiếng Việt (bỏ dấu, chữ thường) để tìm kiếm tri thức chính xác
 * ngay cả khi người dùng nhắn không dấu trên điện thoại.
 */
export function normalizeVietnamese(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Tìm kiếm các mục Tri thức nội bộ (RAG-lite) phù hợp nhất với câu hỏi của khách.
 */
export function retrieveRelevantKnowledge(
  query: string,
  knowledgeBase: KnowledgeItem[],
  topK = 3
): KnowledgeItem[] {
  const normQuery = normalizeVietnamese(query);
  if (!normQuery) return [];

  const queryTokens = normQuery.split(' ').filter((w) => w.length >= 2);

  const scored = knowledgeBase.map((item) => {
    let score = 0;
    const normTitle = normalizeVietnamese(item.title);
    const normContent = normalizeVietnamese(item.content);
    const normCategory = normalizeVietnamese(item.category);

    for (const kw of item.keywords) {
      const normKw = normalizeVietnamese(kw);
      if (normKw && normQuery.includes(normKw)) {
        score += 6;
      }
    }

    for (const token of queryTokens) {
      if (normTitle.includes(token)) score += 3;
      if (normCategory.includes(token)) score += 2;
      if (normContent.includes(token)) score += 1;
    }

    return { item, score };
  });

  return scored
    .filter((entry) => entry.score >= 2)
    .sort((a, b) => b.score - a.score)
    .slice(0, topK)
    .map((entry) => entry.item);
}

export class AIService {
  private readonly fetchImpl: typeof fetch;

  constructor(fetchImpl: typeof fetch = globalThis.fetch) {
    this.fetchImpl = fetchImpl;
  }

  public async generateReply(params: {
    userMessage: string;
    history: ChatMessage[];
    settings: BotSettings;
    knowledgeBase: KnowledgeItem[];
    senderName?: string;
  }): Promise<AIGenerationResult> {
    const startTime = Date.now();
    const { userMessage, history, settings, knowledgeBase, senderName } = params;

    const matchedKnowledge = retrieveRelevantKnowledge(userMessage, knowledgeBase, 3);
    const fullSystemPrompt = this.buildSystemInstruction(
      settings,
      matchedKnowledge,
      knowledgeBase,
      senderName
    );

    const recentHistory = history
      .filter((m) => m.role === 'user' || m.role === 'assistant' || m.role === 'agent')
      .slice(-Math.max(2, settings.maxHistoryTurns * 2));

    // 1. Ưu tiên nhà cung cấp được chọn nếu có API key
    if (settings.aiProvider === 'gemini' && settings.geminiApiKey.trim()) {
      const reply = await this.callGemini({
        apiKey: settings.geminiApiKey.trim(),
        model: settings.geminiModel || 'gemini-2.5-flash',
        systemPrompt: fullSystemPrompt,
        history: recentHistory,
        userMessage,
        temperature: settings.temperature,
      });
      return {
        reply,
        provider: 'gemini',
        matchedKnowledge,
        latencyMs: Date.now() - startTime,
      };
    }

    if (settings.aiProvider === 'openai' && settings.openaiApiKey.trim()) {
      const reply = await this.callOpenAICompatible({
        apiKey: settings.openaiApiKey.trim(),
        baseUrl: settings.openaiBaseUrl || 'https://api.openai.com/v1',
        model: settings.openaiModel || 'gpt-4o-mini',
        systemPrompt: fullSystemPrompt,
        history: recentHistory,
        userMessage,
        temperature: settings.temperature,
      });
      return {
        reply,
        provider: 'openai',
        matchedKnowledge,
        latencyMs: Date.now() - startTime,
      };
    }

    // 2. Dự phòng chéo nếu nhà cung cấp kia có khóa API
    if (settings.geminiApiKey.trim()) {
      const reply = await this.callGemini({
        apiKey: settings.geminiApiKey.trim(),
        model: settings.geminiModel || 'gemini-2.5-flash',
        systemPrompt: fullSystemPrompt,
        history: recentHistory,
        userMessage,
        temperature: settings.temperature,
      });
      return {
        reply,
        provider: 'gemini',
        matchedKnowledge,
        latencyMs: Date.now() - startTime,
      };
    }

    if (settings.openaiApiKey.trim()) {
      const reply = await this.callOpenAICompatible({
        apiKey: settings.openaiApiKey.trim(),
        baseUrl: settings.openaiBaseUrl || 'https://api.openai.com/v1',
        model: settings.openaiModel || 'gpt-4o-mini',
        systemPrompt: fullSystemPrompt,
        history: recentHistory,
        userMessage,
        temperature: settings.temperature,
      });
      return {
        reply,
        provider: 'openai',
        matchedKnowledge,
        latencyMs: Date.now() - startTime,
      };
    }

    // 3. Chế độ thông minh nội bộ (khi chưa điền GEMINI_API_KEY / OPENAI_API_KEY)
    const fallbackReply = this.generateSmartLocalReply(
      userMessage,
      matchedKnowledge,
      settings,
      senderName
    );
    return {
      reply: fallbackReply,
      provider: 'knowledge_fallback',
      matchedKnowledge,
      latencyMs: Date.now() - startTime,
    };
  }

  private buildSystemInstruction(
    settings: BotSettings,
    matchedKnowledge: KnowledgeItem[],
    allKnowledge: KnowledgeItem[],
    senderName?: string
  ): string {
    const sections: string[] = [
      `Tên trợ lý: ${settings.botName}`,
      settings.systemPrompt,
    ];

    if (senderName) {
      sections.push(`Tên hiển thị của khách hàng hiện tại: ${senderName}`);
    }

    const docsToInclude = matchedKnowledge.length > 0 ? matchedKnowledge : allKnowledge.slice(0, 5);
    if (docsToInclude.length > 0) {
      const kbFormatted = docsToInclude
        .map((k, idx) => `${idx + 1}. [${k.category}] ${k.title}:\n${k.content}`)
        .join('\n\n');
      sections.push(`[CƠ SỞ TRI THỨC NỘI BỘ]\n${kbFormatted}`);
    }

    return sections.join('\n\n');
  }

  private async callGemini(params: {
    apiKey: string;
    model: string;
    systemPrompt: string;
    history: ChatMessage[];
    userMessage: string;
    temperature: number;
  }): Promise<string> {
    const geminiEndpoint = (model: string) =>
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
        model
      )}:generateContent`;

    const contents: Array<{ role: 'user' | 'model'; parts: Array<{ text: string }> }> = [];
    for (const msg of params.history) {
      const mappedRole = msg.role === 'user' ? 'user' : 'model';
      if (contents.length > 0 && contents[contents.length - 1].role === mappedRole) {
        contents[contents.length - 1].parts[0].text += `\n${msg.text}`;
      } else {
        contents.push({
          role: mappedRole,
          parts: [{ text: msg.text }],
        });
      }
    }

    // Gemini yêu cầu lượt đầu tiên trong contents nên là 'user'
    while (contents.length > 0 && contents[0].role !== 'user') {
      contents.shift();
    }

    if (contents.length > 0 && contents[contents.length - 1].role === 'user') {
      contents[contents.length - 1].parts[0].text += `\n${params.userMessage}`;
    } else {
      contents.push({
        role: 'user',
        parts: [{ text: params.userMessage }],
      });
    }

    const requestBody = JSON.stringify({
      systemInstruction: {
        parts: [{ text: params.systemPrompt }],
      },
      contents,
      generationConfig: {
        temperature: params.temperature,
        maxOutputTokens: 4096,
      },
    });

    // Thử model được cấu hình trước; nếu model không tồn tại (404) thì dùng alias mới nhất.
    const modelsToTry = Array.from(new Set([params.model, 'gemini-flash-latest']));
    let response: Response | undefined;
    for (const model of modelsToTry) {
      // Khóa API kiểu mới của Google AI Studio ("AQ.") bắt buộc gửi qua header x-goog-api-key.
      response = await this.fetchImpl(geminiEndpoint(model), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': params.apiKey,
        },
        body: requestBody,
        signal: AbortSignal.timeout(25_000),
      });
      if (response.status !== 404) break;
      console.warn(`[AI] Gemini model "${model}" không khả dụng (404), thử model dự phòng...`);
    }

    if (!response || !response.ok) {
      const errorText = response ? await response.text().catch(() => '') : '';
      throw new Error(`Gemini API lỗi (${response?.status}): ${errorText.slice(0, 240)}`);
    }

    const data = (await response.json()) as {
      candidates?: Array<{
        content?: { parts?: Array<{ text?: string }> };
      }>;
    };

    const text = data.candidates?.[0]?.content?.parts
      ?.map((p) => p.text || '')
      .join('')
      .trim();

    if (!text) {
      throw new Error('Gemini API không trả về nội dung văn bản.');
    }

    return text;
  }

  private async callOpenAICompatible(params: {
    apiKey: string;
    baseUrl: string;
    model: string;
    systemPrompt: string;
    history: ChatMessage[];
    userMessage: string;
    temperature: number;
  }): Promise<string> {
    const cleanBase = params.baseUrl.replace(/\/+$/, '');
    const endpoint = `${cleanBase}/chat/completions`;

    const messages = [
      { role: 'system', content: params.systemPrompt },
      ...params.history.map((m) => ({
        role: m.role === 'user' ? 'user' : 'assistant',
        content: m.text,
      })),
      { role: 'user', content: params.userMessage },
    ];

    const response = await this.fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${params.apiKey}`,
      },
      body: JSON.stringify({
        model: params.model,
        messages,
        temperature: params.temperature,
        max_tokens: 1024,
      }),
      signal: AbortSignal.timeout(25_000),
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      throw new Error(`OpenAI API lỗi (${response.status}): ${errorText.slice(0, 240)}`);
    }

    const data = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };

    const text = data.choices?.[0]?.message?.content?.trim();
    if (!text) {
      throw new Error('OpenAI API không trả về nội dung văn bản.');
    }
    return text;
  }

  private generateSmartLocalReply(
    userMessage: string,
    matchedKnowledge: KnowledgeItem[],
    settings: BotSettings,
    senderName?: string
  ): string {
    const norm = normalizeVietnamese(userMessage);
    const greetingTarget = senderName ? `Anh/Chị ${senderName}` : 'Anh/Chị';

    if (
      /^(xin chao|chao|hi|hello|alo|chao shop|chao ad|hey)\b/.test(norm) &&
      matchedKnowledge.length === 0
    ) {
      return `Dạ xin chào ${greetingTarget}! Em là ${settings.botName}.\n\nEm có thể hỗ trợ tra cứu nhanh về:\n• Giờ làm việc & địa chỉ cửa hàng\n• Chính sách giao hàng & phí vận chuyển\n• Chính sách bảo hành & đổi trả 1-1\n• Phương thức đặt hàng & thanh toán\n\n${greetingTarget} đang quan tâm đến thông tin nào ạ?`;
    }

    if (matchedKnowledge.length > 0) {
      const top = matchedKnowledge[0];
      const extra =
        matchedKnowledge.length > 1
          ? `\n\n📌 Thông tin liên quan (${matchedKnowledge[1].title}):\n${matchedKnowledge[1].content}`
          : '';
      return `Dạ về "${top.title}", em xin gửi thông tin đến ${greetingTarget}:\n\n${top.content}${extra}\n\nCần hỗ trợ thêm chi tiết nào khác, ${greetingTarget} cứ nhắn em hoặc gõ /human để gặp chuyên viên nhé ạ!`;
    }

    return [
      `Dạ cảm ơn ${greetingTarget} đã nhắn tin cho ${settings.botName}!`,
      `Hiện tại hệ thống đang chạy ở chế độ Tri thức nội bộ (chưa cấu hình GEMINI_API_KEY hoặc OPENAI_API_KEY cho câu hỏi mở).`,
      `💡 Anh/Chị có thể hỏi thử về "giờ mở cửa", "phí giao hàng", "chính sách bảo hành", "thanh toán", hoặc vào mục "Huấn luyện AI" trên Bảng điều khiển để nhập khóa Gemini API miễn phí nhé!`,
    ].join('\n\n');
  }
}
