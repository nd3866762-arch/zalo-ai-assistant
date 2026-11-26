import crypto from 'node:crypto';
import type { DataStore } from '../store/dataStore.js';
import type { PKCESession, ZaloOATokenState } from '../types.js';

const ZALO_OAUTH_TOKEN_URL = 'https://oauth.zaloapp.com/v4/oa/access_token';
const ZALO_OAUTH_PERMISSION_URL = 'https://oauth.zaloapp.com/v4/oa/permission';
const ZALO_OPENAPI_V3_BASE = 'https://openapi.zalo.me/v3.0/oa';

/**
 * Tạo chữ ký MAC chuẩn của Zalo Official Account Webhook:
 * mac = sha256(appId + rawBody + timestamp + oaSecretKey)
 */
export function createZaloOASignature(
  appId: string,
  rawBody: string,
  timestamp: string | number,
  oaSecretKey: string
): string {
  const payload = `${appId}${rawBody}${timestamp}${oaSecretKey}`;
  const hex = crypto.createHash('sha256').update(payload, 'utf8').digest('hex');
  return `mac=${hex}`;
}

/**
 * Kiểm tra chữ ký X-ZEvent-Signature từ Zalo OA bằng thuật toán so sánh hằng thời gian
 * chống tấn công timing side-channel.
 */
export function verifyZaloOASignature(params: {
  signatureHeader: string | undefined;
  appId: string;
  rawBody: string;
  timestamp: string | number | undefined;
  oaSecretKey: string;
}): boolean {
  const { signatureHeader, appId, rawBody, timestamp, oaSecretKey } = params;
  if (!signatureHeader || !appId || timestamp === undefined || !oaSecretKey) {
    return false;
  }

  const normalizedReceived = signatureHeader.trim().startsWith('mac=')
    ? signatureHeader.trim().slice(4)
    : signatureHeader.trim();

  const expectedFull = createZaloOASignature(appId, rawBody, timestamp, oaSecretKey);
  const expectedHex = expectedFull.slice(4);

  if (normalizedReceived.length !== expectedHex.length) {
    return false;
  }

  try {
    return crypto.timingSafeEqual(
      Buffer.from(normalizedReceived, 'utf8'),
      Buffer.from(expectedHex, 'utf8')
    );
  } catch {
    return false;
  }
}

/**
 * Chia nhỏ phản hồi dài thành các đoạn văn <= maxLength ký tự để tương thích giới hạn 2000 ký tự của Zalo OA.
 */
export function splitMessageForZalo(text: string, maxLength = 1800): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.length <= maxLength) return [trimmed];

  const chunks: string[] = [];
  let remaining = trimmed;

  while (remaining.length > maxLength) {
    let splitIdx = remaining.lastIndexOf('\n\n', maxLength);
    if (splitIdx < maxLength * 0.4) {
      splitIdx = remaining.lastIndexOf('\n', maxLength);
    }
    if (splitIdx < maxLength * 0.4) {
      splitIdx = remaining.lastIndexOf('. ', maxLength);
      if (splitIdx > 0) splitIdx += 1;
    }
    if (splitIdx < maxLength * 0.4) {
      splitIdx = maxLength;
    }

    chunks.push(remaining.slice(0, splitIdx).trim());
    remaining = remaining.slice(splitIdx).trim();
  }

  if (remaining) {
    chunks.push(remaining);
  }
  return chunks;
}

/**
 * Sinh bộ khóa PKCE (code_verifier dài đúng 43 ký tự gồm chữ hoa, chữ thường, số)
 * tuân thủ đặc tả Zalo OAuth v4.
 */
export function generateZaloPKCE(): PKCESession {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = crypto.randomBytes(43);
  let verifier = '';
  for (let i = 0; i < 43; i++) {
    verifier += alphabet[bytes[i] % alphabet.length];
  }
  // Đảm bảo có ít nhất 1 chữ hoa, 1 chữ thường, 1 chữ số theo yêu cầu Zalo OAuth v4
  verifier = `Za1${verifier.slice(3)}`;

  const challenge = crypto
    .createHash('sha256')
    .update(verifier, 'ascii')
    .digest('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

  return {
    state: crypto.randomBytes(12).toString('hex'),
    codeVerifier: verifier,
    codeChallenge: challenge,
    createdAt: Date.now(),
  };
}

export class ZaloOAService {
  private readonly store: DataStore;
  private readonly fetchImpl: typeof fetch;
  // Khóa đơn luồng (Single-flight Mutex) bảo vệ Refresh Token dùng 1 lần của Zalo OAuth v4
  private refreshPromise: Promise<ZaloOATokenState> | null = null;
  private pkceSessions = new Map<string, PKCESession>();

  constructor(store: DataStore, fetchImpl: typeof fetch = globalThis.fetch) {
    this.store = store;
    this.fetchImpl = fetchImpl;
  }

  public createAuthorizationUrl(redirectUri: string): {
    url: string;
    state: string;
    codeVerifier: string;
    codeChallenge: string;
  } {
    const settings = this.store.getSettings();
    if (!settings.zaloAppId) {
      throw new Error('Chưa cấu hình ZALO_APP_ID.');
    }

    const pkce = generateZaloPKCE();
    this.pkceSessions.set(pkce.state, pkce);

    // Dọn dẹp session PKCE cũ hơn 30 phút
    const cutoff = Date.now() - 30 * 60 * 1000;
    for (const [key, session] of this.pkceSessions.entries()) {
      if (session.createdAt < cutoff) {
        this.pkceSessions.delete(key);
      }
    }

    const url = new URL(ZALO_OAUTH_PERMISSION_URL);
    url.searchParams.set('app_id', settings.zaloAppId);
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('code_challenge', pkce.codeChallenge);
    url.searchParams.set('state', pkce.state);

    return {
      url: url.toString(),
      state: pkce.state,
      codeVerifier: pkce.codeVerifier,
      codeChallenge: pkce.codeChallenge,
    };
  }

  public async exchangeAuthorizationCode(params: {
    code: string;
    state?: string;
    codeVerifier?: string;
  }): Promise<ZaloOATokenState> {
    const settings = this.store.getSettings();
    if (!settings.zaloAppId || !settings.zaloAppSecret) {
      throw new Error('Cần cấu hình đầy đủ ZALO_APP_ID và ZALO_APP_SECRET.');
    }

    const storedSession = params.state ? this.pkceSessions.get(params.state) : undefined;
    const verifier = params.codeVerifier || storedSession?.codeVerifier;

    const body = new URLSearchParams({
      app_id: settings.zaloAppId,
      code: params.code,
      grant_type: 'authorization_code',
    });
    if (verifier) {
      body.set('code_verifier', verifier);
    }

    const response = await this.fetchImpl(ZALO_OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        secret_key: settings.zaloAppSecret,
      },
      body: body.toString(),
      signal: AbortSignal.timeout(15_000),
    });

    const data = (await response.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: string | number;
      error?: number;
      error_name?: string;
      error_description?: string;
    };

    if (!data.access_token || !data.refresh_token) {
      throw new Error(
        `Đổi Authorization Code thất bại: ${
          data.error_description || data.error_name || JSON.stringify(data)
        }`
      );
    }

    if (params.state) {
      this.pkceSessions.delete(params.state);
    }

    const expiresInSec = Number(data.expires_in) || 90_000;
    const tokenState: ZaloOATokenState = {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresAt: Date.now() + expiresInSec * 1000,
      updatedAt: new Date().toISOString(),
    };

    this.store.saveZaloOATokens(tokenState);
    return tokenState;
  }

  /**
   * Làm mới Access Token bằng cơ chế Single-Flight Mutex:
   * Nếu nhiều request đồng thời phát hiện token hết hạn, chỉ duy nhất 1 HTTP request
   * được gửi tới Zalo OAuth v4, tránh lỗi -14014 làm hỏng Refresh Token dùng 1 lần.
   */
  public async refreshAccessToken(): Promise<ZaloOATokenState> {
    if (this.refreshPromise) {
      return this.refreshPromise;
    }

    this.refreshPromise = this.performRefreshInternal().finally(() => {
      this.refreshPromise = null;
    });

    return this.refreshPromise;
  }

  private async performRefreshInternal(): Promise<ZaloOATokenState> {
    const settings = this.store.getSettings();
    const currentTokens = this.store.getZaloOATokens();

    if (!settings.zaloAppId || !settings.zaloAppSecret) {
      throw new Error('Thiếu ZALO_APP_ID hoặc ZALO_APP_SECRET để làm mới Access Token.');
    }
    if (!currentTokens.refreshToken) {
      throw new Error('Không có ZALO_OA_REFRESH_TOKEN để làm mới.');
    }

    const body = new URLSearchParams({
      app_id: settings.zaloAppId,
      refresh_token: currentTokens.refreshToken,
      grant_type: 'refresh_token',
    });

    const response = await this.fetchImpl(ZALO_OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        secret_key: settings.zaloAppSecret,
      },
      body: body.toString(),
      signal: AbortSignal.timeout(15_000),
    });

    const data = (await response.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: string | number;
      error?: number;
      error_name?: string;
      error_description?: string;
    };

    if (!data.access_token || !data.refresh_token) {
      throw new Error(
        `Làm mới Zalo OA Token thất bại (${data.error ?? response.status}): ${
          data.error_description || data.error_name || 'Unknown error'
        }`
      );
    }

    const expiresInSec = Number(data.expires_in) || 90_000;
    const nextState: ZaloOATokenState = {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresAt: Date.now() + expiresInSec * 1000,
      updatedAt: new Date().toISOString(),
    };

    // Ghi bền vững ngay lập tức trước khi trả kết quả
    this.store.saveZaloOATokens(nextState);
    return nextState;
  }

  public async getValidAccessToken(): Promise<string> {
    const tokens = this.store.getZaloOATokens();
    const safetyWindowMs = 10 * 60 * 1000; // Làm mới sớm trước 10 phút

    if (tokens.accessToken && (!tokens.expiresAt || tokens.expiresAt - Date.now() > safetyWindowMs)) {
      return tokens.accessToken;
    }

    if (tokens.refreshToken) {
      const refreshed = await this.refreshAccessToken();
      return refreshed.accessToken;
    }

    if (tokens.accessToken) {
      return tokens.accessToken;
    }

    throw new Error('Chưa cấu hình ZALO_OA_ACCESS_TOKEN hoặc ZALO_OA_REFRESH_TOKEN.');
  }

  /**
   * Gửi tin nhắn Tư vấn (Customer Service - /v3.0/oa/message/cs) tới người dùng Zalo OA.
   * Tự động chia đoạn nếu dài quá 1800 ký tự và tự động thử lại nếu Access Token vừa hết hạn (-216).
   */
  public async sendConsultationText(params: {
    userId: string;
    text: string;
    quoteMessageId?: string;
  }): Promise<{ messageIds: string[] }> {
    const chunks = splitMessageForZalo(params.text, 1800);
    const messageIds: string[] = [];

    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      const msgId = await this.sendSingleTextChunk({
        userId: params.userId,
        text: chunk,
        quoteMessageId: i === 0 ? params.quoteMessageId : undefined,
      });
      if (msgId) messageIds.push(msgId);
    }

    return { messageIds };
  }

  private async sendSingleTextChunk(
    params: { userId: string; text: string; quoteMessageId?: string },
    retried = false
  ): Promise<string | undefined> {
    const accessToken = await this.getValidAccessToken();
    const payload: Record<string, unknown> = {
      recipient: { user_id: params.userId },
      message: {
        text: params.text,
        ...(params.quoteMessageId ? { quote_message_id: params.quoteMessageId } : {}),
      },
    };

    const response = await this.fetchImpl(`${ZALO_OPENAPI_V3_BASE}/message/cs`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        access_token: accessToken,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15_000),
    });

    const result = (await response.json()) as {
      error?: number;
      message?: string;
      data?: { message_id?: string };
    };

    // Mã lỗi -216 của Zalo OA: Access Token hết hạn -> tự động làm mới 1 lần rồi gửi lại
    if (result.error === -216 && !retried && this.store.getZaloOATokens().refreshToken) {
      await this.refreshAccessToken();
      return this.sendSingleTextChunk(params, true);
    }

    if (result.error && result.error !== 0) {
      throw new Error(`Zalo OA sendMessage lỗi (${result.error}): ${result.message || 'Unknown'}`);
    }

    return result.data?.message_id;
  }

  public async getOAProfile(): Promise<Record<string, unknown>> {
    const accessToken = await this.getValidAccessToken();
    const response = await this.fetchImpl(`${ZALO_OPENAPI_V3_BASE}/getoa`, {
      method: 'GET',
      headers: { access_token: accessToken },
      signal: AbortSignal.timeout(10_000),
    });
    const result = (await response.json()) as {
      error?: number;
      message?: string;
      data?: Record<string, unknown>;
    };
    if (result.error && result.error !== 0) {
      throw new Error(`Zalo OA getoa lỗi (${result.error}): ${result.message}`);
    }
    return result.data || {};
  }
}
