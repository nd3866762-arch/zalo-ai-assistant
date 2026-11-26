import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

import { DataStore } from '../src/store/dataStore.js';
import {
  normalizeVietnamese,
  retrieveRelevantKnowledge,
} from '../src/services/aiService.js';
import {
  ZaloOAService,
  createZaloOASignature,
  generateZaloPKCE,
  splitMessageForZalo,
  verifyZaloOASignature,
} from '../src/services/zaloOAService.js';
import { createApp } from '../src/app.js';

function createTempStorePath(): string {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zalo-ai-test-'));
  return path.join(tmpDir, 'store.json');
}

test('normalizeVietnamese & retrieveRelevantKnowledge match unaccented Vietnamese queries', () => {
  assert.equal(normalizeVietnamese('Đổi trả & Bảo hành 12 tháng!'), 'doi tra bao hanh 12 thang');

  const store = new DataStore(createTempStorePath(), {});
  const kb = store.getKnowledgeBase();

  const shippingMatches = retrieveRelevantKnowledge('phi ship di tinh bao nhieu shop oi', kb);
  assert.ok(shippingMatches.length > 0);
  assert.equal(shippingMatches[0].id, 'kb-shipping');

  const warrantyMatches = retrieveRelevantKnowledge('san pham loi co duoc 1 doi 1 khong', kb);
  assert.ok(warrantyMatches.length > 0);
  assert.equal(warrantyMatches[0].id, 'kb-warranty');
});

test('Zalo OA MAC signature verification & PKCE generator follow Zalo specs', () => {
  const appId = '4567891230';
  const oaSecret = 'oa_super_secret_key';
  const timestamp = '1795000123456';
  const rawBody = JSON.stringify({
    app_id: appId,
    event_name: 'user_send_text',
    timestamp,
    sender: { id: '84901234567' },
    message: { msg_id: 'm1', text: 'Xin chào OA' },
  });

  const validSig = createZaloOASignature(appId, rawBody, timestamp, oaSecret);
  assert.ok(validSig.startsWith('mac='));

  assert.equal(
    verifyZaloOASignature({
      signatureHeader: validSig,
      appId,
      rawBody,
      timestamp,
      oaSecretKey: oaSecret,
    }),
    true
  );

  // Giả mạo nội dung JSON phải bị từ chối
  assert.equal(
    verifyZaloOASignature({
      signatureHeader: validSig,
      appId,
      rawBody: rawBody.replace('Xin chào OA', 'Hack'),
      timestamp,
      oaSecretKey: oaSecret,
    }),
    false
  );

  const pkce = generateZaloPKCE();
  assert.equal(pkce.codeVerifier.length, 43);
  assert.match(pkce.codeVerifier, /^[A-Za-z0-9]{43}$/);
  assert.ok(pkce.codeChallenge.length >= 40);

  const chunks = splitMessageForZalo('Đoạn 1.\n\n'.repeat(300), 500);
  assert.ok(chunks.length > 3);
  assert.ok(chunks.every((c) => c.length <= 500));
});

test('ZaloOAService single-flight mutex prevents concurrent refresh_token burn & retries -216', async () => {
  const storePath = createTempStorePath();
  const store = new DataStore(storePath, {
    ZALO_APP_ID: 'app_123',
    ZALO_APP_SECRET: 'secret_456',
    ZALO_OA_ACCESS_TOKEN: 'expired_access_token',
    ZALO_OA_REFRESH_TOKEN: 'single_use_refresh_token_1',
  });

  let oauthRefreshCalls = 0;
  let sendMessageCalls = 0;

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.includes('oauth.zaloapp.com/v4/oa/access_token')) {
      oauthRefreshCalls += 1;
      await new Promise((r) => setTimeout(r, 40));
      return new Response(
        JSON.stringify({
          access_token: `fresh_access_${oauthRefreshCalls}`,
          refresh_token: `fresh_refresh_${oauthRefreshCalls}`,
          expires_in: 90000,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url.includes('openapi.zalo.me/v3.0/oa/message/cs')) {
      sendMessageCalls += 1;
      const headers = init?.headers as Record<string, string>;
      if (headers.access_token === 'expired_access_token') {
        return new Response(
          JSON.stringify({ error: -216, message: 'Access token has expired' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({ error: 0, message: 'Success', data: { message_id: 'zalo_msg_99' } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    throw new Error(`Unexpected URL: ${url}`);
  };

  const oaService = new ZaloOAService(store, mockFetch);

  // Gọi đồng thời 5 yêu cầu làm mới Token -> chỉ được phép gửi đúng 1 HTTP request lên Zalo OAuth
  const concurrentResults = await Promise.all([
    oaService.refreshAccessToken(),
    oaService.refreshAccessToken(),
    oaService.refreshAccessToken(),
    oaService.refreshAccessToken(),
    oaService.refreshAccessToken(),
  ]);

  assert.equal(oauthRefreshCalls, 1);
  assert.equal(concurrentResults[0].accessToken, 'fresh_access_1');
  assert.equal(store.getZaloOATokens().refreshToken, 'fresh_refresh_1');

  // Kiểm thử tự động làm mới khi gặp mã lỗi -216 lúc gửi tin nhắn
  store.saveZaloOATokens({
    accessToken: 'expired_access_token',
    refreshToken: 'fresh_refresh_1',
    expiresAt: Date.now() + 3600_000,
    updatedAt: new Date().toISOString(),
  });

  const sendRes = await oaService.sendConsultationText({
    userId: 'user_abc',
    text: 'Xin chào khách hàng!',
  });

  assert.deepEqual(sendRes.messageIds, ['zalo_msg_99']);
  assert.equal(sendMessageCalls, 2);
  assert.equal(oauthRefreshCalls, 2);
});

test('HTTP Server: Simulator, Human Handoff, Signed Zalo OA Webhook & Zalo Bot Webhook', async () => {
  const storePath = createTempStorePath();
  const store = new DataStore(storePath, {
    GEMINI_API_KEY: 'test_gemini_key',
    ZALO_APP_ID: 'oa_app_999',
    ZALO_APP_SECRET: 'oa_app_secret_999',
    ZALO_OA_SECRET_KEY: 'oa_webhook_secret_999',
    ZALO_OA_ACCESS_TOKEN: 'valid_oa_token',
    ZALO_BOT_TOKEN: '12345:botsecret',
    ZALO_BOT_WEBHOOK_SECRET: 'my_bot_webhook_secret_token',
  });

  const outboundCalls: Array<{ url: string; body: unknown }> = [];

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const parsedBody = init?.body ? JSON.parse(String(init.body)) : {};

    if (url.includes('generativelanguage.googleapis.com')) {
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [{ text: 'Dạ shop hỗ trợ freeship cho đơn từ 499.000đ ạ!' }],
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url.includes('openapi.zalo.me/v3.0/oa/message/cs')) {
      outboundCalls.push({ url, body: parsedBody });
      return new Response(
        JSON.stringify({ error: 0, message: 'Success', data: { message_id: 'oa_out_1' } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url.includes('bot-api.zaloplatforms.com')) {
      outboundCalls.push({ url, body: parsedBody });
      return new Response(
        JSON.stringify({ ok: true, result: { message_id: 'bot_out_1' } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    throw new Error(`Unhandled fetch URL in test: ${url}`);
  };

  const { app } = createApp({ store, fetchImpl: mockFetch });
  const server = app.listen(0);
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Health endpoint
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = (await healthRes.json()) as { status: string; aiConfigured: boolean };
    assert.equal(healthJson.status, 'ok');
    assert.equal(healthJson.aiConfigured, true);

    // 2. Simulator chat + /human handoff + /ai resume
    const sim1 = await fetch(`${baseUrl}/api/chat/simulate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: 'u_sim', text: 'Phí giao hàng thế nào?' }),
    });
    const sim1Json = (await sim1.json()) as { replied: boolean; replyText: string; provider: string };
    assert.equal(sim1Json.replied, true);
    assert.equal(sim1Json.provider, 'gemini');
    assert.match(sim1Json.replyText, /499\.000đ/);

    // Bật chế độ gặp nhân viên (/human)
    await fetch(`${baseUrl}/api/chat/simulate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: 'u_sim', text: '/human' }),
    });

    // Khi đang ở chế độ Nhân viên tư vấn, AI không tự động trả lời chèn ngang
    const simPaused = await fetch(`${baseUrl}/api/chat/simulate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: 'u_sim', text: 'Alo nhân viên ơi' }),
    });
    const simPausedJson = (await simPaused.json()) as { replied: boolean; reason: string };
    assert.equal(simPausedJson.replied, false);
    assert.equal(simPausedJson.reason, 'human_handoff_active');

    // 3. Zalo OA Webhook từ chối chữ ký sai (401) và chấp nhận chữ ký đúng (200)
    const oaEvent = {
      app_id: 'oa_app_999',
      event_name: 'user_send_text',
      timestamp: '1795000999000',
      sender: { id: 'zalo_user_777' },
      message: { msg_id: 'unique_msg_001', text: 'Tư vấn ship hàng giúp mình' },
    };
    const rawOaBody = JSON.stringify(oaEvent);

    const badWebhookRes = await fetch(`${baseUrl}/api/webhook/zalo-oa?sync=1`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-ZEvent-Signature': 'mac=0000000000000000000000000000000000000000000000000000000000000000',
      },
      body: rawOaBody,
    });
    assert.equal(badWebhookRes.status, 401);

    const validSig = createZaloOASignature(
      'oa_app_999',
      rawOaBody,
      oaEvent.timestamp,
      'oa_webhook_secret_999'
    );
    const goodWebhookRes = await fetch(`${baseUrl}/api/webhook/zalo-oa?sync=1`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-ZEvent-Signature': validSig,
      },
      body: rawOaBody,
    });
    assert.equal(goodWebhookRes.status, 200);
    assert.equal(outboundCalls.length, 1);
    assert.ok(outboundCalls[0].url.includes('openapi.zalo.me/v3.0/oa/message/cs'));

    // Gửi trùng msg_id lần 2 không được gửi đúp tin nhắn ra Zalo OA
    await fetch(`${baseUrl}/api/webhook/zalo-oa?sync=1`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-ZEvent-Signature': validSig,
      },
      body: rawOaBody,
    });
    assert.equal(outboundCalls.length, 1);

    // 4. Zalo Bot Platform Webhook kiểm tra X-Bot-Api-Secret-Token
    const botWebhookForbidden = await fetch(`${baseUrl}/api/webhook/zalo-bot?sync=1`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Bot-Api-Secret-Token': 'wrong_token',
      },
      body: JSON.stringify({
        ok: true,
        result: {
          event_name: 'message.text.received',
          message: {
            message_id: 'b_msg_1',
            chat: { id: 'zgr-group-123', chat_type: 'GROUP' },
            from: { id: 'u_member_1', is_bot: false, display_name: 'Trần Bình' },
            text: '@Bot Phí ship thế nào?',
          },
        },
      }),
    });
    assert.equal(botWebhookForbidden.status, 403);

    const botWebhookOk = await fetch(`${baseUrl}/api/webhook/zalo-bot?sync=1`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Bot-Api-Secret-Token': 'my_bot_webhook_secret_token',
      },
      body: JSON.stringify({
        ok: true,
        result: {
          event_name: 'message.text.received',
          message: {
            message_id: 'b_msg_1',
            chat: { id: 'zgr-group-123', chat_type: 'GROUP' },
            from: { id: 'u_member_1', is_bot: false, display_name: 'Trần Bình' },
            text: '@Bot Phí ship thế nào?',
          },
        },
      }),
    });
    assert.equal(botWebhookOk.status, 200);

    // Kiểm tra phản hồi được gửi đúng tới chat.id của nhóm ('zgr-group-123')
    const sendMsgCall = outboundCalls.find((c) => c.url.includes('/sendMessage'));
    assert.ok(sendMsgCall);
    assert.equal((sendMsgCall.body as { chat_id: string }).chat_id, 'zgr-group-123');
  } finally {
    server.close();
  }
});
