# 🤖 Zalo AI Assistant — Trợ lý AI thông minh cho Zalo OA & Zalo Bot

Giải pháp mã nguồn mở **Trợ lý AI chăm sóc khách hàng trên Zalo** viết bằng **Node.js + TypeScript**, tích hợp chuẩn **Zalo Official Account (OA API v3.0 & OAuth v4)**, **Zalo Bot Platform (`bot-api.zaloplatforms.com`)**, bộ não **Google Gemini / OpenAI**, **Cơ sở tri thức nội bộ (RAG tiếng Việt)** và **Bảng điều khiển Web & Giả lập Chat trực quan**.

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/nd3866762-arch/zalo-ai-assistant)

---

## ✨ Tính năng nổi bật

- **Chuẩn Zalo Official Account (OA API v3.0 & OAuth v4)**:
  - Xác thực chữ ký bảo mật `X-ZEvent-Signature` (`mac=sha256(appId + rawBody + timestamp + oaSecretKey)`) bằng thuật toán so sánh hằng thời gian (`crypto.timingSafeEqual`).
  - Phản hồi Webhook `200 OK` tức thì trong vài mili-giây và xử lý sinh câu trả lời bất đồng bộ kèm bộ lọc chống lặp tin nhắn (`msg_id` deduplication).
  - **Single-Flight Refresh Token Mutex**: Tự động làm mới `access_token` và bảo vệ `refresh_token` dùng một lần của Zalo OAuth v4 khỏi lỗi cháy token (`-14014`) khi có nhiều tin nhắn đồng thời.
  - Công cụ tạo đường dẫn cấp quyền **PKCE (`code_verifier` / `code_challenge`)** ngay trên giao diện Web.
- **Hỗ trợ thêm Zalo Bot Platform (`Zalo Bot Manager`)**:
  - Hỗ trợ cả **Long-Polling (`getUpdates`)** chạy ngay trên máy cá nhân không cần tên miền HTTPS và **Webhook (`X-Bot-Api-Secret-Token`)** cho môi trường Production, hoạt động cho cả chat 1-1 lẫn nhóm Zalo (`zgr-...`).
- **Bộ não AI linh hoạt + RAG tiếng Việt không dấu**:
  - Hỗ trợ **Google Gemini API** (`gemini-2.5-flash` mặc định) và mọi cổng tương thích **OpenAI** (`GPT-4o`, `OpenRouter`, `Groq`, `Ollama`).
  - Tự động chuẩn hóa tiếng Việt (hiểu cả câu hỏi có dấu và không dấu như *"phi ship di tinh"*, *"1 doi 1"*) để trích xuất chính xác thông tin từ **Cơ sở tri thức nội bộ**.
- **Chuyển tiếp Nhân viên tư vấn (Human Handoff)**:
  - Khách hàng gõ `/human` (hoặc *"gặp nhân viên"*) hoặc quản trị viên bấm **Tiếp quản** trên Hộp thư Web → AI tự động tạm dừng cho khách hàng đó để nhân viên chat trực tiếp; gõ `/ai` để bật lại AI.
- **Bảng điều khiển Web & Giả lập Chat Zalo**:
  - Giao diện quản trị trực quan tích hợp sẵn cửa sổ **Giả lập Chat Zalo OA**, trình kiểm thử chữ ký Webhook SHA-256, quản lý Hộp thư, chỉnh sửa Kịch bản AI và Kho tri thức.

---

## 🏗️ Kiến trúc hệ thống

```mermaid
flowchart LR
    User["📱 Người dùng Zalo"] -->|Nhắn tin / Follow| ZaloCloud["☁️ Zalo OA v3.0 / Zalo Bot API"]
    ZaloCloud -->|"Webhook POST (X-ZEvent-Signature)"| Server["⚡ Express + TypeScript Server"]
    Server <-->|"getUpdates (Long-Polling tùy chọn)"| ZaloCloud
    Server --> Engine["🧠 Assistant Engine"]
    Engine -->|"Tra cứu tiếng Việt"| KB["📚 Kho Tri Thức (RAG)"]
    Engine -->|"Ngữ cảnh hội thoại"| LLM["✨ Google Gemini / OpenAI"]
    Engine -->|"Single-Flight OAuth v4"| ZaloSend["📤 Gửi tin tư vấn (/v3.0/oa/message/cs)"]
    ZaloSend --> ZaloCloud
    Admin["👩‍💼 Quản trị viên"] <-->|"Giả lập Chat / Hộp thư / Huấn luyện"| WebUI["🖥️ Bảng điều khiển Web"]
    WebUI <--> Server
```

---

## 🚀 Cài đặt & Chạy nhanh trên máy cá nhân

### Yêu cầu
- **Node.js** `>= 20.0.0` (Khuyên dùng Node.js 22 LTS)
- Khóa API miễn phí từ [Google AI Studio (Gemini)](https://aistudio.google.com/apikey) *(tùy chọn — hệ thống vẫn chạy được chế độ Giả lập & Tri thức nội bộ ngay cả khi chưa nhập khóa API)*

### Các bước thực hiện

```bash
# 1. Sao chép mã nguồn
git clone https://github.com/nd3866762-arch/zalo-ai-assistant.git
cd zalo-ai-assistant

# 2. Cài đặt thư viện
npm install

# 3. Tạo file cấu hình môi trường
cp .env.example .env

# 4. Khởi động máy chủ phát triển
npm run dev
```

Mở trình duyệt truy cập **`http://localhost:3000`** để trải nghiệm ngay cửa sổ **Giả lập Chat Zalo**, cấu hình khóa Gemini API và huấn luyện dữ liệu cho Bot!

---

## 🔗 Hướng dẫn kết nối với Zalo thực tế

### Cách 1 (Khuyên dùng cho Doanh nghiệp / Cửa hàng): Kết nối Zalo Official Account (OA API v3.0)

1. Truy cập [Zalo for Developers](https://developers.zalo.me/), tạo ứng dụng mới và liên kết với tài khoản **Zalo Official Account** của bạn.
2. Lấy `App ID`, `App Secret Key` và `OA Secret Key` điền vào file `.env` hoặc nhập trực tiếp tại mục **"Kết nối Zalo OA & Bot"** trên giao diện Web.
3. Triển khai máy chủ lên môi trường có HTTPS (Render, Railway, VPS hoặc dùng `ngrok http 3000` khi thử nghiệm):
   - Cấu hình **Official Account Callback URL**: `https://<ten-mien-cua-ban>/api/zalo/oauth/callback`
   - Cấu hình **Webhook URL**: `https://<ten-mien-cua-ban>/api/webhook/zalo-oa`
   - Bật các quyền nhận sự kiện tin nhắn (`user_send_text`, `follow`, `user_send_image`, ...).
4. Trên giao diện Web của dự án, nhấn **"Tạo link ủy quyền OAuth v4 (PKCE)"** (hoặc dán cặp `Access Token` + `Refresh Token` lần đầu từ công cụ [Zalo API Explorer](https://developers.zalo.me/tools/explorer)). Từ thời điểm đó, hệ thống sẽ tự động gia hạn Token bền vững.

### Cách 2 (Nhanh gọn cho Cá nhân / Nhóm): Kết nối Zalo Bot Platform

1. Mở ứng dụng Zalo trên điện thoại, tìm Official Account **"Zalo Bot Manager"** → nhấn **Tạo Bot** (ví dụ: `Bot TroLyAI`).
2. Sao chép mã `Bot Token` định dạng `{bot_id}:{secret}` do Zalo gửi về tin nhắn.
3. Mở giao diện Web tại mục **"Kết nối Zalo OA & Bot"**:
   - Dán `Zalo Bot Token`.
   - Chọn chế độ **Long-Polling (`getUpdates`)** nếu bạn đang chạy ngay trên máy tính cá nhân (không cần mở port hay cài đặt HTTPS!), hoặc chọn **Webhook HTTPS** khi đưa lên máy chủ.

---

## 💬 Các câu lệnh điều khiển nhanh trong khung chat

| Câu lệnh | Tác dụng |
| :--- | :--- |
| `/start` hoặc `bắt đầu` | Hiển thị lời chào mở đầu của Trợ lý |
| `/help` hoặc `trợ giúp` | Xem danh sách lệnh và các chủ đề tra cứu phổ biến |
| `/reset` hoặc `/xoa` | Xóa lịch sử ngữ cảnh hội thoại trước đó để bắt đầu chủ đề mới |
| `/human` hoặc `gặp nhân viên` | Tạm dừng AI, chuyển cuộc trò chuyện sang Hộp thư chờ Nhân viên tư vấn |
| `/ai` hoặc `/bot` | Kích hoạt lại chế độ Trợ lý AI tự động phản hồi |

---

## 🐳 Triển khai với Docker

```bash
# Tạo file .env từ mẫu và điền thông tin khóa API
cp .env.example .env

# Khởi chạy container nền kèm lưu trữ dữ liệu bền vững tại ./data
docker compose up -d --build
```

---

## 🧪 Kiểm thử tự động

Dự án đi kèm bộ kiểm thử tự động kiểm tra chuẩn hóa tiếng Việt, chữ ký số SHA-256 `X-ZEvent-Signature`, cơ chế khóa đơn luồng Single-Flight OAuth v4 chống cháy Refresh Token và toàn bộ định tuyến Webhook:

```bash
npm run typecheck
npm test
npm run build
```

---

## 📄 Giấy phép

Phát hành theo giấy phép [MIT License](./LICENSE).
