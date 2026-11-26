export type AIProvider = 'gemini' | 'openai';
export type ChannelType = 'zalo_oa' | 'zalo_bot' | 'simulator';
export type ZaloBotMode = 'disabled' | 'polling' | 'webhook';

export interface BotSettings {
  botName: string;
  systemPrompt: string;
  welcomeMessage: string;
  fallbackMessage: string;
  handoffMessage: string;
  resumeAIMessage: string;
  aiProvider: AIProvider;
  geminiApiKey: string;
  geminiModel: string;
  openaiApiKey: string;
  openaiBaseUrl: string;
  openaiModel: string;
  temperature: number;
  maxHistoryTurns: number;
  autoReplyEnabled: boolean;
  zaloAppId: string;
  zaloAppSecret: string;
  zaloOASecretKey: string;
  zaloVerifySignature: boolean;
  zaloBotToken: string;
  zaloBotMode: ZaloBotMode;
  zaloBotWebhookUrl: string;
  zaloBotWebhookSecret: string;
}

export interface KnowledgeItem {
  id: string;
  title: string;
  category: string;
  keywords: string[];
  content: string;
  updatedAt: string;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'agent' | 'system';
  text: string;
  timestamp: string;
  channel: ChannelType;
  provider?: string;
  latencyMs?: number;
}

export interface Conversation {
  id: string;
  channel: ChannelType;
  userId: string;
  chatId: string;
  displayName: string;
  avatarUrl?: string;
  handoffMode: boolean;
  tags: string[];
  messages: ChatMessage[];
  createdAt: string;
  lastActiveAt: string;
}

export interface ZaloOATokenState {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  updatedAt: string;
}

export interface PKCESession {
  state: string;
  codeVerifier: string;
  codeChallenge: string;
  createdAt: number;
}

export interface WebhookEventLog {
  id: string;
  timestamp: string;
  channel: ChannelType;
  eventName: string;
  signatureValid: boolean;
  senderId: string;
  summary: string;
  status: 'processed' | 'ignored' | 'error';
  latencyMs: number;
}

export interface PersistedState {
  settings: BotSettings;
  knowledgeBase: KnowledgeItem[];
  conversations: Record<string, Conversation>;
  zaloOATokens: ZaloOATokenState;
  webhookLogs: WebhookEventLog[];
}

export interface ZaloOAWebhookPayload {
  app_id?: string;
  oa_id?: string;
  user_id_by_app?: string;
  event_name: string;
  timestamp?: string | number;
  sender?: {
    id: string;
  };
  recipient?: {
    id: string;
  };
  follower?: {
    id: string;
  };
  message?: {
    msg_id?: string;
    text?: string;
    quote_msg_id?: string;
    attachments?: Array<{
      type: string;
      payload?: {
        url?: string;
        thumbnail?: string;
        description?: string;
        name?: string;
        id?: string;
        coordinates?: {
          latitude?: string | number;
          longitude?: string | number;
        };
      };
    }>;
  };
}

export interface ZaloBotUpdatePayload {
  event_name?: string;
  message?: {
    message_id?: string;
    date?: number;
    text?: string;
    chat?: {
      id: string;
      chat_type?: 'PRIVATE' | 'GROUP' | string;
    };
    from?: {
      id: string;
      is_bot?: boolean;
      display_name?: string;
    };
    photo?: string;
    sticker?: string;
  };
}
