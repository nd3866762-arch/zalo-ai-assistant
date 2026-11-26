import crypto from 'node:crypto';
import type { DataStore } from '../store/dataStore.js';
import type { ZaloBotUpdatePayload } from '../types.js';
import { splitMessageForZalo } from './zaloOAService.js';

const ZALO_BOT_API_BASE = 'https://bot-api.zaloplatforms.com';

/**
 * Xác thực hằng thời gian header X-Bot-Api-Secret-Token của Zalo Bot Platform.
 */
export function verifyZaloBotSecretToken(
  receivedHeader: string | undefined,
  expectedSecret: string
): boolean {
  if (!expectedSecret) return true;
  if (!receivedHeader) return false;

  const a = Buffer.from(receivedHeader.trim(), 'utf8');
  const b = Buffer.from(expectedSecret.trim(), 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export class ZaloBotService {
  private readonly store: DataStore;
  private readonly fetchImpl: typeof fetch;
  private pollingActive = false;
  private pollAbortController: AbortController | null = null;
  private onUpdateHandler?: (update: ZaloBotUpdatePayload) => Promise<void>;

  constructor(store: DataStore, fetchImpl: typeof fetch = globalThis.fetch) {
    this.store = store;
    this.fetchImpl = fetchImpl;
  }

  public setUpdateHandler(handler: (update: ZaloBotUpdatePayload) => Promise<void>): void {
    this.onUpdateHandler = handler;
  }

  private getBotEndpoint(method: string, customToken?: string): string {
    const token = (customToken ?? this.store.getSettings().zaloBotToken).trim();
    if (!token) {
      throw new Error('Chưa cấu hình ZALO_BOT_TOKEN.');
    }
    return `${ZALO_BOT_API_BASE}/bot${token}/${method}`;
  }

  public async getMe(customToken?: string): Promise<Record<string, unknown>> {
    const res = await this.fetchImpl(this.getBotEndpoint('getMe', customToken), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
      signal: AbortSignal.timeout(10_000),
    });
    const data = (await res.json()) as {
      ok?: boolean;
      result?: Record<string, unknown>;
      description?: string;
    };
    if (!data.ok) {
      throw new Error(`Zalo Bot getMe thất bại: ${data.description || res.statusText}`);
    }
    return data.result || {};
  }

  public async sendChatAction(chatId: string, action: 'typing' = 'typing'): Promise<void> {
    try {
      await this.fetchImpl(this.getBotEndpoint('sendChatAction'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, action }),
        signal: AbortSignal.timeout(5_000),
      });
    } catch {
      // Không chặn luồng gửi tin nếu sendChatAction lỗi mạng tạm thời
    }
  }

  public async sendMessage(chatId: string, text: string): Promise<void> {
    const chunks = splitMessageForZalo(text, 1800);
    for (const chunk of chunks) {
      const res = await this.fetchImpl(this.getBotEndpoint('sendMessage'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text: chunk,
        }),
        signal: AbortSignal.timeout(15_000),
      });

      const data = (await res.json()) as {
        ok?: boolean;
        description?: string;
        error_code?: number;
      };

      if (data.ok === false) {
        throw new Error(
          `Zalo Bot sendMessage lỗi (${data.error_code ?? res.status}): ${
            data.description || 'Unknown'
          }`
        );
      }
    }
  }

  public async setWebhook(url: string, secretToken: string): Promise<Record<string, unknown>> {
    if (secretToken.length < 8 || secretToken.length > 256) {
      throw new Error('Webhook Secret Token của Zalo Bot phải dài từ 8 đến 256 ký tự.');
    }

    this.stopPolling();

    const res = await this.fetchImpl(this.getBotEndpoint('setWebhook'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url,
        secret_token: secretToken,
      }),
      signal: AbortSignal.timeout(15_000),
    });

    const data = (await res.json()) as {
      ok?: boolean;
      result?: Record<string, unknown>;
      description?: string;
    };
    if (!data.ok) {
      throw new Error(`Zalo Bot setWebhook thất bại: ${data.description || res.statusText}`);
    }
    return data.result || {};
  }

  public async deleteWebhook(): Promise<void> {
    const res = await this.fetchImpl(this.getBotEndpoint('deleteWebhook'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
      signal: AbortSignal.timeout(10_000),
    });
    const data = (await res.json()) as { ok?: boolean; description?: string };
    if (data.ok === false) {
      throw new Error(`Zalo Bot deleteWebhook thất bại: ${data.description || 'Unknown'}`);
    }
  }

  /**
   * Bật chế độ Long-Polling (getUpdates) tiện lợi khi chạy máy local không cần HTTPS/ngrok.
   * Lưu ý theo đặc tả Zalo Bot Platform: Polling và Webhook loại trừ nhau, nên cần xóa Webhook cũ trước khi poll.
   */
  public async startPolling(): Promise<void> {
    if (this.pollingActive) return;
    const settings = this.store.getSettings();
    if (!settings.zaloBotToken.trim() || settings.zaloBotMode !== 'polling') {
      return;
    }

    try {
      await this.deleteWebhook();
    } catch (err) {
      console.warn('[ZaloBot] Cảnh báo khi xóa webhook trước lúc polling:', err);
    }

    this.pollingActive = true;
    void this.pollLoop();
  }

  public stopPolling(): void {
    this.pollingActive = false;
    if (this.pollAbortController) {
      this.pollAbortController.abort();
      this.pollAbortController = null;
    }
  }

  public isPollingActive(): boolean {
    return this.pollingActive;
  }

  private async pollLoop(): Promise<void> {
    while (this.pollingActive) {
      const settings = this.store.getSettings();
      if (!settings.zaloBotToken.trim() || settings.zaloBotMode !== 'polling') {
        this.pollingActive = false;
        break;
      }

      this.pollAbortController = new AbortController();
      try {
        const res = await this.fetchImpl(this.getBotEndpoint('getUpdates'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          // Zalo Bot getUpdates nhận timeout dạng chuỗi giây
          body: JSON.stringify({ timeout: '25' }),
          signal: this.pollAbortController.signal,
        });

        const data = (await res.json()) as {
          ok?: boolean;
          result?: ZaloBotUpdatePayload | ZaloBotUpdatePayload[];
        };

        if (data.ok && data.result && this.onUpdateHandler) {
          const updates = Array.isArray(data.result) ? data.result : [data.result];
          for (const update of updates) {
            if (update && update.event_name) {
              await this.onUpdateHandler(update);
            }
          }
        }
      } catch (error) {
        if (!this.pollingActive) break;
        // Chờ ngắn trước khi thử lại nếu mạng chập chờn
        await new Promise((resolve) => setTimeout(resolve, 3_000));
      }
    }
  }
}
