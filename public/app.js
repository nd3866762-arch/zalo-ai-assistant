(function () {
  'use strict';

  const VIEW_META = {
    'view-simulator': {
      title: 'Giả lập Chat Zalo & Kiểm thử Webhook',
      desc: 'Trò chuyện trực tiếp với Trợ lý AI và kiểm tra chữ ký MAC X-ZEvent-Signature chuẩn Zalo Official Account.',
    },
    'view-inbox': {
      title: 'Hộp thư khách hàng & Tiếp quản tư vấn',
      desc: 'Quản lý toàn bộ hội thoại từ Zalo OA, Zalo Bot và chuyển đổi linh hoạt giữa AI tự động & Nhân viên.',
    },
    'view-ai': {
      title: 'Huấn luyện AI & Cơ sở tri thức nội bộ',
      desc: 'Thiết lập khóa Google Gemini / OpenAI, kịch bản nhân vật và kho dữ liệu sản phẩm / chính sách.',
    },
    'view-zalo': {
      title: 'Kết nối Zalo Official Account & Zalo Bot Platform',
      desc: 'Thiết lập OAuth v4 PKCE, tự động làm mới Access Token và cấu hình Webhook / Long-Polling.',
    },
  };

  const state = {
    status: null,
    conversations: [],
    selectedConvId: null,
    knowledgeItems: [],
    simulatorUserId: 'sim-khach-hang-01',
    adminKey: localStorage.getItem('zalo_ai_admin_key') || '',
  };

  function showToast(message, type = 'default') {
    const container = document.getElementById('toast-container');
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.textContent = message;
    container.appendChild(el);
    setTimeout(() => {
      el.remove();
    }, 3400);
  }

  async function apiFetch(path, options = {}) {
    const headers = Object.assign(
      { 'Content-Type': 'application/json' },
      options.headers || {}
    );
    if (state.adminKey) {
      headers['x-admin-key'] = state.adminKey;
    }

    const response = await fetch(path, {
      ...options,
      headers,
    });

    if (response.status === 401 || response.status === 403) {
      const entered = window.prompt(
        'Máy chủ yêu cầu khóa quản trị (ADMIN_API_KEY). Vui lòng nhập khóa:'
      );
      if (entered) {
        state.adminKey = entered.trim();
        localStorage.setItem('zalo_ai_admin_key', state.adminKey);
        return apiFetch(path, options);
      }
    }

    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(data.error || `Lỗi HTTP ${response.status}`);
    }
    return data;
  }

  function formatTime(isoString) {
    if (!isoString) return '';
    const d = new Date(isoString);
    return d.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' });
  }

  function escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = str || '';
    return div.innerHTML;
  }

  // ==========================================================================
  // ĐIỀU HƯỚNG TAB
  // ==========================================================================
  function switchView(targetId) {
    document.querySelectorAll('.nav-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.target === targetId);
    });
    document.querySelectorAll('.view-panel').forEach((panel) => {
      panel.classList.toggle('active', panel.id === targetId);
    });

    const meta = VIEW_META[targetId];
    if (meta) {
      document.getElementById('topbar-title').textContent = meta.title;
      document.getElementById('topbar-desc').textContent = meta.desc;
    }

    if (targetId === 'view-inbox') {
      void loadConversations();
    } else if (targetId === 'view-ai') {
      void loadKnowledgeBase();
    }
  }

  // ==========================================================================
  // TẢI TRẠNG THÁI HỆ THỐNG & CÀI ĐẶT
  // ==========================================================================
  async function loadStatus() {
    try {
      const data = await apiFetch('/api/status');
      state.status = data;

      const s = data.settings;
      const cap = data.capabilities;

      // Cập nhật thanh trạng thái bên trái
      const aiPill = document.getElementById('status-ai-pill');
      if (cap.hasGeminiKey) {
        aiPill.textContent = `Gemini (${s.geminiModel})`;
        aiPill.className = 'status-dot ok';
      } else if (cap.hasOpenaiKey) {
        aiPill.textContent = `OpenAI (${s.openaiModel})`;
        aiPill.className = 'status-dot ok';
      } else {
        aiPill.textContent = 'Tri thức nội bộ';
        aiPill.className = 'status-dot warn';
      }

      const oaPill = document.getElementById('status-oa-pill');
      if (cap.hasZaloOAToken) {
        oaPill.textContent = 'Đã kết nối OA';
        oaPill.className = 'status-dot ok';
      } else if (cap.hasZaloBotToken && s.zaloBotMode !== 'disabled') {
        oaPill.textContent = `Bot (${s.zaloBotMode})`;
        oaPill.className = 'status-dot ok';
      } else {
        oaPill.textContent = 'Chế độ Giả lập';
        oaPill.className = 'status-dot warn';
      }

      const autoPill = document.getElementById('status-autoreply-pill');
      autoPill.textContent = s.autoReplyEnabled ? 'Đang bật' : 'Tạm dừng';
      autoPill.className = s.autoReplyEnabled ? 'status-dot ok' : 'status-dot warn';

      document.getElementById('badge-conv-count').textContent = String(
        data.stats.totalConversations
      );
      document.getElementById('badge-kb-count').textContent = String(
        data.stats.knowledgeCount
      );
      document.getElementById('sim-oa-display-name').textContent = s.botName;

      // Điền dữ liệu vào các biểu mẫu cấu hình
      document.getElementById('cfg-bot-name').value = s.botName || '';
      document.getElementById('cfg-ai-provider').value = s.aiProvider || 'gemini';
      document.getElementById('cfg-gemini-key').value = s.geminiApiKey || '';
      document.getElementById('cfg-gemini-model').value = s.geminiModel || 'gemini-2.5-flash';
      document.getElementById('cfg-openai-key').value = s.openaiApiKey || '';
      document.getElementById('cfg-openai-model').value = s.openaiModel || 'gpt-4o-mini';
      document.getElementById('cfg-openai-base').value =
        s.openaiBaseUrl || 'https://api.openai.com/v1';
      document.getElementById('cfg-temperature').value = String(s.temperature ?? 0.4);
      document.getElementById('cfg-autoreply').value = String(Boolean(s.autoReplyEnabled));
      document.getElementById('cfg-system-prompt').value = s.systemPrompt || '';
      document.getElementById('cfg-welcome-msg').value = s.welcomeMessage || '';

      document.getElementById('cfg-zalo-app-id').value = s.zaloAppId || '';
      document.getElementById('cfg-zalo-app-secret').value = s.zaloAppSecret || '';
      document.getElementById('cfg-zalo-oa-secret').value = s.zaloOASecretKey || '';
      document.getElementById('cfg-zalo-verify-sig').value = String(
        Boolean(s.zaloVerifySignature)
      );

      document.getElementById('cfg-zalo-bot-token').value = s.zaloBotToken || '';
      document.getElementById('cfg-zalo-bot-mode').value = s.zaloBotMode || 'disabled';
      document.getElementById('cfg-zalo-bot-webhook-url').value = s.zaloBotWebhookUrl || '';
      document.getElementById('cfg-zalo-bot-secret').value = s.zaloBotWebhookSecret || '';

      const expiryHint = document.getElementById('oa-token-expiry-hint');
      if (cap.hasZaloOAToken && cap.zaloOATokenExpiresAt > 0) {
        const expDate = new Date(cap.zaloOATokenExpiresAt).toLocaleString('vi-VN');
        expiryHint.textContent = `Access Token hiện tại hiệu lực tới: ${expDate}`;
      } else {
        expiryHint.textContent = 'Chưa lưu cặp Access/Refresh Token OA.';
      }

      // Cập nhật URL đầy đủ theo origin hiện tại
      const origin = window.location.origin;
      document.getElementById('url-zalo-oa-webhook').textContent = `${origin}/api/webhook/zalo-oa`;
      document.getElementById(
        'url-zalo-oauth-callback'
      ).textContent = `${origin}/api/zalo/oauth/callback`;

      renderWebhookLogs(data.webhookLogs || []);
    } catch (err) {
      showToast(err.message || 'Không thể tải trạng thái máy chủ', 'error');
    }
  }

  function renderWebhookLogs(logs) {
    const container = document.getElementById('webhook-logs-container');
    if (!logs.length) {
      container.innerHTML =
        '<div class="empty-state">Chưa có sự kiện Webhook nào được ghi nhận.</div>';
      return;
    }

    container.innerHTML = logs
      .map((log) => {
        const badgeClass =
          log.status === 'processed'
            ? 'badge-bot'
            : log.status === 'error'
            ? 'badge-handoff'
            : 'badge-oa';
        return `<div class="log-item">
          <div class="log-item-top">
            <span><strong>${escapeHtml(log.channel.toUpperCase())}</strong> · ${escapeHtml(
          log.eventName
        )}</span>
            <span class="badge ${badgeClass}">${escapeHtml(log.status)} · ${
          log.latencyMs
        }ms</span>
          </div>
          <div>${escapeHtml(log.summary)}</div>
        </div>`;
      })
      .join('');
  }

  // ==========================================================================
  // GIẢ LẬP CHAT ZALO (SIMULATOR)
  // ==========================================================================
  function renderMessagesInto(container, messages, welcomeFallback) {
    if (!messages || messages.length === 0) {
      if (welcomeFallback) {
        container.innerHTML = `
          <div class="msg-row assistant">
            <div class="msg-bubble">${escapeHtml(welcomeFallback)}</div>
            <div class="msg-meta"><span>Trợ lý AI · Lời chào mở đầu</span></div>
          </div>`;
      } else {
        container.innerHTML = '<div class="empty-state">Chưa có tin nhắn nào.</div>';
      }
      return;
    }

    container.innerHTML = messages
      .map((m) => {
        const roleLabel =
          m.role === 'user'
            ? 'Khách hàng'
            : m.role === 'agent'
            ? '👩‍💼 Nhân viên tư vấn'
            : `🤖 Trợ lý AI${m.provider ? ` (${m.provider})` : ''}`;
        const latencyInfo = m.latencyMs ? ` · ${m.latencyMs}ms` : '';
        return `
          <div class="msg-row ${escapeHtml(m.role)}">
            <div class="msg-bubble">${escapeHtml(m.text)}</div>
            <div class="msg-meta">
              <span>${escapeHtml(roleLabel)} · ${formatTime(m.timestamp)}${escapeHtml(
          latencyInfo
        )}</span>
            </div>
          </div>`;
      })
      .join('');

    container.scrollTop = container.scrollHeight;
  }

  async function loadSimulatorConversation() {
    try {
      const convId = `simulator:${state.simulatorUserId}`;
      const res = await fetch(`/api/conversations/${encodeURIComponent(convId)}`, {
        headers: state.adminKey ? { 'x-admin-key': state.adminKey } : {},
      });
      const container = document.getElementById('sim-messages-container');
      const welcome =
        state.status?.settings?.welcomeMessage ||
        'Xin chào Anh/Chị! Em có thể hỗ trợ gì cho mình hôm nay ạ?';

      if (res.ok) {
        const data = await res.json();
        renderMessagesInto(container, data.conversation.messages, welcome);
        updateSimulatorSubheader(data.conversation);
      } else {
        renderMessagesInto(container, [], welcome);
      }
    } catch {
      // Bỏ qua lỗi lần đầu
    }
  }

  function updateSimulatorSubheader(conv) {
    const label = document.getElementById('sim-oa-mode-label');
    if (conv && conv.handoffMode) {
      label.textContent = '👩‍💼 Đang chờ Nhân viên tư vấn (AI tạm dừng — gõ /ai để bật lại)';
    } else {
      label.textContent = 'Official Account • Trợ lý AI tự động';
    }
  }

  async function sendSimulatorMessage(text) {
    const input = document.getElementById('input-sim-message');
    const sendBtn = document.getElementById('btn-sim-send');
    const cleanText = text.trim();
    if (!cleanText) return;

    input.value = '';
    sendBtn.disabled = true;
    sendBtn.textContent = 'Đang xử lý...';

    try {
      const result = await apiFetch('/api/chat/simulate', {
        method: 'POST',
        body: JSON.stringify({
          text: cleanText,
          userId: state.simulatorUserId,
        }),
      });

      const container = document.getElementById('sim-messages-container');
      renderMessagesInto(container, result.conversation.messages);
      updateSimulatorSubheader(result.conversation);
      void loadStatus();
    } catch (err) {
      showToast(err.message || 'Không gửi được tin nhắn giả lập', 'error');
    } finally {
      sendBtn.disabled = false;
      sendBtn.textContent = 'Gửi tin';
      input.focus();
    }
  }

  // ==========================================================================
  // HỘP THƯ KHÁCH HÀNG (INBOX & HUMAN HANDOFF)
  // ==========================================================================
  async function loadConversations() {
    try {
      const data = await apiFetch('/api/conversations');
      state.conversations = data.conversations || [];
      document.getElementById('badge-conv-count').textContent = String(
        state.conversations.length
      );
      renderConversationList();

      if (state.selectedConvId) {
        const found = state.conversations.find((c) => c.id === state.selectedConvId);
        if (found) {
          renderSelectedConversation(found);
        } else {
          state.selectedConvId = null;
          resetInboxDetail();
        }
      } else if (state.conversations.length > 0) {
        state.selectedConvId = state.conversations[0].id;
        renderConversationList();
        renderSelectedConversation(state.conversations[0]);
      }
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  function renderConversationList() {
    const listEl = document.getElementById('inbox-list-container');
    if (!state.conversations.length) {
      listEl.innerHTML =
        '<div class="empty-state">Chưa có hội thoại nào. Hãy thử nhắn tin ở mục Giả lập Chat Zalo!</div>';
      return;
    }

    listEl.innerHTML = state.conversations
      .map((c) => {
        const lastMsg = c.messages[c.messages.length - 1];
        const preview = lastMsg ? lastMsg.text : 'Chưa có tin nhắn';
        const isActive = c.id === state.selectedConvId ? 'active' : '';
        const channelLabel =
          c.channel === 'zalo_oa'
            ? 'Zalo OA'
            : c.channel === 'zalo_bot'
            ? 'Zalo Bot'
            : 'Giả lập';
        const badgeHtml = c.handoffMode
          ? '<span class="badge badge-handoff">Chờ nhân viên</span>'
          : `<span class="badge badge-oa">${channelLabel}</span>`;

        return `<div class="conv-item ${isActive}" data-conv-id="${escapeHtml(c.id)}">
          <div class="conv-item-top">
            <span class="conv-name">${escapeHtml(c.displayName)}</span>
            ${badgeHtml}
          </div>
          <div class="conv-preview">${escapeHtml(preview)}</div>
        </div>`;
      })
      .join('');

    listEl.querySelectorAll('.conv-item').forEach((item) => {
      item.addEventListener('click', () => {
        const id = item.getAttribute('data-conv-id');
        state.selectedConvId = id;
        renderConversationList();
        const conv = state.conversations.find((x) => x.id === id);
        if (conv) renderSelectedConversation(conv);
      });
    });
  }

  function resetInboxDetail() {
    document.getElementById('inbox-active-title').textContent = 'Chọn một cuộc trò chuyện';
    document.getElementById('inbox-active-meta').textContent =
      'Xem lịch sử tin nhắn hoặc tiếp quản trả lời thủ công thay cho AI.';
    document.getElementById('inbox-actions-bar').style.display = 'none';
    document.getElementById('form-agent-reply').style.display = 'none';
    document.getElementById('inbox-messages-container').innerHTML =
      '<div class="empty-state">Chọn một khách hàng ở danh sách bên trái để xem chi tiết.</div>';
  }

  function renderSelectedConversation(conv) {
    document.getElementById('inbox-active-title').textContent = `${conv.displayName} (${conv.userId})`;
    document.getElementById('inbox-active-meta').textContent = conv.handoffMode
      ? '👩‍💼 Chế độ: Nhân viên đang tiếp quản (AI đã tạm dừng cho khách này)'
      : '🤖 Chế độ: AI đang tự động tư vấn';

    document.getElementById('inbox-actions-bar').style.display = 'flex';
    document.getElementById('form-agent-reply').style.display = 'flex';

    const toggleBtn = document.getElementById('btn-toggle-handoff');
    toggleBtn.textContent = conv.handoffMode
      ? 'Bật lại Trợ lý AI'
      : 'Tiếp quản (Tạm dừng AI)';

    const msgContainer = document.getElementById('inbox-messages-container');
    renderMessagesInto(msgContainer, conv.messages);
  }

  // ==========================================================================
  // CƠ SỞ TRI THỨC (KNOWLEDGE BASE)
  // ==========================================================================
  async function loadKnowledgeBase() {
    try {
      const data = await apiFetch('/api/knowledge');
      state.knowledgeItems = data.items || [];
      document.getElementById('badge-kb-count').textContent = String(
        state.knowledgeItems.length
      );
      renderKnowledgeBase();
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  function renderKnowledgeBase() {
    const container = document.getElementById('kb-items-container');
    if (!state.knowledgeItems.length) {
      container.innerHTML =
        '<div class="empty-state">Chưa có mục tri thức nào. Hãy thêm câu hỏi thường gặp ở trên!</div>';
      return;
    }

    container.innerHTML = state.knowledgeItems
      .map((item) => {
        const tags = (item.keywords || [])
          .map((kw) => `<span class="kb-tag">${escapeHtml(kw)}</span>`)
          .join('');
        return `<article class="kb-item">
          <div>
            <span class="badge badge-oa">${escapeHtml(item.category)}</span>
            <h3 class="kb-item-title">${escapeHtml(item.title)}</h3>
            <p class="kb-item-body">${escapeHtml(item.content)}</p>
            <div class="kb-tags">${tags}</div>
          </div>
          <div style="display: flex; justify-content: flex-end">
            <button type="button" class="btn btn-danger btn-sm btn-del-kb" data-kb-id="${escapeHtml(
              item.id
            )}">
              Xóa mục này
            </button>
          </div>
        </article>`;
      })
      .join('');

    container.querySelectorAll('.btn-del-kb').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.getAttribute('data-kb-id');
        try {
          await apiFetch(`/api/knowledge/${encodeURIComponent(id)}`, { method: 'DELETE' });
          showToast('Đã xóa mục tri thức', 'success');
          void loadKnowledgeBase();
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
    });
  }

  // ==========================================================================
  // KHỞI TẠO SỰ KIỆN TƯƠNG TÁC
  // ==========================================================================
  function bindEvents() {
    // Chuyển tab
    document.querySelectorAll('.nav-btn').forEach((btn) => {
      btn.addEventListener('click', () => switchView(btn.dataset.target));
    });

    document.getElementById('btn-refresh-status').addEventListener('click', () => {
      void loadStatus();
      void loadConversations();
      showToast('Đã làm mới dữ liệu hệ thống');
    });

    // Giả lập chat
    document.getElementById('form-sim-chat').addEventListener('submit', (e) => {
      e.preventDefault();
      const input = document.getElementById('input-sim-message');
      void sendSimulatorMessage(input.value);
    });

    document.querySelectorAll('.chip-btn').forEach((chip) => {
      chip.addEventListener('click', () => {
        void sendSimulatorMessage(chip.getAttribute('data-prompt') || '');
      });
    });

    document.getElementById('btn-sim-reset').addEventListener('click', () => {
      void sendSimulatorMessage('/reset');
    });

    // Kiểm thử Webhook Zalo OA ký số
    document.getElementById('form-test-oa-webhook').addEventListener('submit', async (e) => {
      e.preventDefault();
      const senderId = document.getElementById('input-webhook-sender').value.trim();
      const text = document.getElementById('input-webhook-text').value.trim();
      const outEl = document.getElementById('webhook-test-output');

      try {
        const res = await apiFetch('/api/webhook/test-oa', {
          method: 'POST',
          body: JSON.stringify({ senderId, text }),
        });

        outEl.textContent = JSON.stringify(
          {
            'X-ZEvent-Signature': res.signatureHeader,
            signatureVerified: res.signatureVerified,
            payload: res.payloadSent,
            botLastReply:
              res.conversation?.messages?.[res.conversation.messages.length - 1]?.text,
          },
          null,
          2
        );
        showToast('Đã kiểm thử thành công gói tin Webhook OA ký số!', 'success');
        void loadStatus();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    // Hộp thư: Chuyển chế độ Handoff / Gửi tin thủ công / Xóa hội thoại
    document.getElementById('btn-toggle-handoff').addEventListener('click', async () => {
      if (!state.selectedConvId) return;
      const current = state.conversations.find((c) => c.id === state.selectedConvId);
      if (!current) return;
      try {
        await apiFetch(
          `/api/conversations/${encodeURIComponent(state.selectedConvId)}/handoff`,
          {
            method: 'POST',
            body: JSON.stringify({ handoffMode: !current.handoffMode }),
          }
        );
        showToast('Đã cập nhật chế độ tiếp quản hội thoại', 'success');
        await loadConversations();
        await loadSimulatorConversation();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    document.getElementById('form-agent-reply').addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!state.selectedConvId) return;
      const input = document.getElementById('input-agent-reply');
      const text = input.value.trim();
      if (!text) return;

      try {
        await apiFetch(
          `/api/conversations/${encodeURIComponent(state.selectedConvId)}/reply`,
          {
            method: 'POST',
            body: JSON.stringify({ text }),
          }
        );
        input.value = '';
        showToast('Đã gửi phản hồi của nhân viên', 'success');
        await loadConversations();
        await loadSimulatorConversation();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    document.getElementById('btn-delete-conv').addEventListener('click', async () => {
      if (!state.selectedConvId) return;
      try {
        await apiFetch(`/api/conversations/${encodeURIComponent(state.selectedConvId)}`, {
          method: 'DELETE',
        });
        state.selectedConvId = null;
        resetInboxDetail();
        showToast('Đã xóa cuộc trò chuyện', 'success');
        await loadConversations();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    // Lưu cấu hình AI
    document.getElementById('form-ai-settings').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await apiFetch('/api/settings', {
          method: 'PUT',
          body: JSON.stringify({
            botName: document.getElementById('cfg-bot-name').value.trim(),
            aiProvider: document.getElementById('cfg-ai-provider').value,
            geminiApiKey: document.getElementById('cfg-gemini-key').value.trim(),
            geminiModel: document.getElementById('cfg-gemini-model').value.trim(),
            openaiApiKey: document.getElementById('cfg-openai-key').value.trim(),
            openaiModel: document.getElementById('cfg-openai-model').value.trim(),
            openaiBaseUrl: document.getElementById('cfg-openai-base').value.trim(),
            temperature: Number(document.getElementById('cfg-temperature').value),
            autoReplyEnabled: document.getElementById('cfg-autoreply').value === 'true',
            systemPrompt: document.getElementById('cfg-system-prompt').value,
            welcomeMessage: document.getElementById('cfg-welcome-msg').value,
          }),
        });
        showToast('Đã lưu cấu hình AI & kịch bản thành công!', 'success');
        await loadStatus();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    // Thêm mục tri thức
    document.getElementById('form-add-kb').addEventListener('submit', async (e) => {
      e.preventDefault();
      const title = document.getElementById('kb-title').value.trim();
      const category = document.getElementById('kb-category').value.trim() || 'Chung';
      const keywordsRaw = document.getElementById('kb-keywords').value;
      const content = document.getElementById('kb-content').value.trim();

      const keywords = keywordsRaw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

      try {
        await apiFetch('/api/knowledge', {
          method: 'POST',
          body: JSON.stringify({ title, category, keywords, content }),
        });
        document.getElementById('form-add-kb').reset();
        showToast('Đã thêm mục tri thức mới!', 'success');
        await loadKnowledgeBase();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    // Sao chép đường dẫn Webhook
    document.querySelectorAll('[data-copy-target]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const targetId = btn.getAttribute('data-copy-target');
        const text = document.getElementById(targetId)?.textContent || '';
        try {
          await navigator.clipboard.writeText(text);
          showToast('Đã sao chép đường dẫn vào bộ nhớ tạm!', 'success');
        } catch {
          showToast(text);
        }
      });
    });

    // Lưu cấu hình Zalo OA
    document.getElementById('form-zalo-oa-config').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await apiFetch('/api/settings', {
          method: 'PUT',
          body: JSON.stringify({
            zaloAppId: document.getElementById('cfg-zalo-app-id').value.trim(),
            zaloAppSecret: document.getElementById('cfg-zalo-app-secret').value.trim(),
            zaloOASecretKey: document.getElementById('cfg-zalo-oa-secret').value.trim(),
            zaloVerifySignature:
              document.getElementById('cfg-zalo-verify-sig').value === 'true',
          }),
        });
        showToast('Đã lưu thông số Zalo Official Account!', 'success');
        await loadStatus();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    document.getElementById('btn-gen-pkce-url').addEventListener('click', async () => {
      try {
        const redirectUri = `${window.location.origin}/api/zalo/oauth/callback`;
        const res = await apiFetch('/api/zalo/oauth/url', {
          method: 'POST',
          body: JSON.stringify({ redirectUri }),
        });
        window.open(res.url, '_blank', 'noopener,noreferrer');
        showToast('Đã mở trang cấp quyền Zalo OAuth v4 (PKCE)!', 'success');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    document.getElementById('form-zalo-oa-tokens').addEventListener('submit', async (e) => {
      e.preventDefault();
      const accessToken = document.getElementById('input-oa-access-token').value.trim();
      const refreshToken = document.getElementById('input-oa-refresh-token').value.trim();
      try {
        await apiFetch('/api/zalo/tokens', {
          method: 'POST',
          body: JSON.stringify({ accessToken, refreshToken }),
        });
        document.getElementById('form-zalo-oa-tokens').reset();
        showToast('Đã lưu cặp Token Zalo OA an toàn!', 'success');
        await loadStatus();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    document.getElementById('btn-refresh-oa-token').addEventListener('click', async () => {
      try {
        await apiFetch('/api/zalo/refresh-token', { method: 'POST', body: '{}' });
        showToast('Làm mới Access Token Zalo OA thành công!', 'success');
        await loadStatus();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    // Lưu cấu hình Zalo Bot Platform
    document.getElementById('form-zalo-bot-config').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await apiFetch('/api/settings', {
          method: 'PUT',
          body: JSON.stringify({
            zaloBotToken: document.getElementById('cfg-zalo-bot-token').value.trim(),
            zaloBotMode: document.getElementById('cfg-zalo-bot-mode').value,
            zaloBotWebhookUrl: document
              .getElementById('cfg-zalo-bot-webhook-url')
              .value.trim(),
            zaloBotWebhookSecret: document
              .getElementById('cfg-zalo-bot-secret')
              .value.trim(),
          }),
        });
        showToast('Đã lưu cấu hình Zalo Bot Platform!', 'success');
        await loadStatus();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    document
      .getElementById('btn-register-bot-webhook')
      .addEventListener('click', async () => {
        const publicUrl = document
          .getElementById('cfg-zalo-bot-webhook-url')
          .value.trim();
        const secretToken = document.getElementById('cfg-zalo-bot-secret').value.trim();
        try {
          const res = await apiFetch('/api/zalo/bot/webhook', {
            method: 'POST',
            body: JSON.stringify({ action: 'set', publicUrl, secretToken }),
          });
          showToast(`Đã đăng ký Webhook: ${res.webhookUrl}`, 'success');
          await loadStatus();
        } catch (err) {
          showToast(err.message, 'error');
        }
      });
  }

  document.addEventListener('DOMContentLoaded', async () => {
    bindEvents();
    await loadStatus();
    await loadSimulatorConversation();
    await loadKnowledgeBase();
  });
})();
