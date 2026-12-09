# MeetingMind

Monorepo backend của MeetingMind (MVP): core-service, integration-service, api-gateway, ai-service/ai-worker,
bot-worker và hạ tầng. Giao diện web là repo riêng: [Zianggg/meeting-mind-fe](https://github.com/Zianggg/meeting-mind-fe).

- Tổng quan dự án (mục tiêu, phạm vi, phân quyền): [PROJECT_OVERVIEW.md](PROJECT_OVERVIEW.md)
- Kiến trúc: [ARCHITECTURE.md](ARCHITECTURE.md) · Thiết kế CSDL: [DATABASE_DESIGN.md](DATABASE_DESIGN.md)

## Cài đặt & chạy

**Cần có:** Docker + Docker Compose v2, Node.js 22 (để chạy frontend), Git.

```bash
# 1. Backend (thư mục này)
git clone https://github.com/Dinhh-Chan/meetingmind.git && cd meetingmind
cp .env.example .env          # điền key AI nếu cần (để trống thì AI chạy chế độ stub/tắt)
docker compose up -d --build  # lần đầu build lâu; core-service tự tạo bảng (SQL_SYNCHRONIZE=1)

# 2. Frontend (repo riêng, clone vào meeting-mind-fe/ — đã gitignore)
git clone https://github.com/Zianggg/meeting-mind-fe.git && cd meeting-mind-fe
npm install
npm run dev                   # http://localhost:3001, gọi API qua api-gateway :3000
```

Biến trong `.env` (xem `.env.example`): `FPT_AI_API_KEY`, `GROQ_API_KEY`, `ANTHROPIC_API_KEY` cho phiên âm/phân tích
biên bản; `AI_INTERNAL_TOKEN` cho hỏi đáp; Trello/Telegram, Gmail SMTP, Google OAuth là tuỳ chọn. Không có key thì
phiên âm chạy Whisper trên máy, phân tích biên bản chạy chế độ giả lập (stub), hỏi đáp bị tắt; phần còn lại vẫn dùng được.

| Cổng | Dịch vụ |
| --- | --- |
| 3001 | Frontend Next.js (`npm run dev`) |
| 3000 | api-gateway (frontend gọi vào đây) |
| 3010 | core-service (Swagger: `/api`) |
| 3020 | integration-service |
| 8000 | ai-service |
| 5432 · 6379 · 5672 / 15672 | PostgreSQL · Redis · RabbitMQ / giao diện quản lý |
| 9000 / 9001 | MinIO API / console |
| 9090 · 3005 | Prometheus · Grafana |

Dừng: `docker compose down` (thêm `-v` để xoá sạch dữ liệu, kể cả database).

## Dữ liệu mẫu (seed)

Script [`core-service/scripts/seed-demo.js`](core-service/scripts/seed-demo.js) tạo dữ liệu demo trong schema `core`.
Chạy sau khi `docker compose up` xong (core-service đã khởi động một lần để tạo bảng):

```bash
docker compose exec -e SEED_DEMO=1 core-service npm run seed:demo
```

Image core-service dựng trước khi có script này thì build lại trước: `docker compose up -d --build core-service`.

Chạy ngoài Docker (trong `core-service/`, đọc `core-service/.env` hoặc biến `SQL_*` như ứng dụng):

```bash
SEED_DEMO=1 npm run seed:demo
```

- Bắt buộc có `SEED_DEMO=1`, thiếu thì script từ chối chạy.
- Chạy lại bao nhiêu lần cũng được: dữ liệu của workspace demo được xoá rồi tạo lại (về trạng thái ban đầu), tài
  khoản demo được cập nhật theo email. Không đụng tới workspace hay người dùng khác. Cả lần chạy nằm trong một
  transaction: lỗi thì không ghi gì.
- Đổi mật khẩu demo: thêm `-e SEED_DEMO_PASSWORD=...`.

Dữ liệu tạo ra (workspace **MeetingMind Demo**): 5 tài khoản, 2 dự án (*Website bán hàng ShopNow*, *Hệ thống CRM nội
bộ*) kèm thành viên, 7 cuộc họp đủ các giai đoạn — 2 sắp diễn ra (có agenda), 1 đang xử lý, 1 biên bản nháp, 1 chờ
duyệt, 2 đã duyệt — cùng transcript có người nói, biên bản, 4 lô đề xuất AI (21 đề xuất: công việc, quyết định, vấn
đề mở), 10 task đủ trạng thái `todo/in_progress/blocked/done` (4 task quá hạn), 4 quyết định, ghi chú, phụ thuộc task
và 5 cảnh báo rủi ro.

### Dữ liệu trình diễn (workspace "Công ty Phần mềm Ánh Dương")

Script [`core-service/scripts/seed-showcase.js`](core-service/scripts/seed-showcase.js) dựng một công ty phần mềm đã
vận hành vài tháng, dùng tài khoản thật của nhóm làm thành viên chính (tìm theo username, không sửa tài khoản):

```bash
export SEED_SHOWCASE_MEMBERS="admin=<username>,dinh=<username>,my=<username>,giang=<username>"
docker compose exec -e SEED_SHOWCASE=1 -e SEED_SHOWCASE_MEMBERS -e SEED_SHOWCASE_DRY_RUN=1 core-service node scripts/seed-showcase.js  # chạy thử
docker compose exec -e SEED_SHOWCASE=1 -e SEED_SHOWCASE_MEMBERS core-service node scripts/seed-showcase.js
```

Username của tài khoản thật truyền qua `SEED_SHOWCASE_MEMBERS`, không ghi vào repo.

- 6 dự án (1 đã lưu trữ), 27 cuộc họp: 17 đã duyệt, 2 chờ duyệt, 2 biên bản nháp, 6 sắp diễn ra có agenda; 62 task đủ
  trạng thái (có quá hạn, bị chặn, phụ thuộc), 25 quyết định, 26 ghi chú, cảnh báo rủi ro.
- Đồng nghiệp, khách hàng hư cấu có email `@demo.meetingmind.vn` và mật khẩu ngẫu nhiên (không dùng để đăng nhập).
- Phát lệnh lập chỉ mục tri thức qua outbox nên hỏi đáp và bot trả lời được từ dữ liệu này.
- Chạy lại thì workspace này về trạng thái ban đầu (ngày tháng tính lại theo hôm nay); thiếu tài khoản thật nào thì dừng.

## Tài khoản demo

Mật khẩu chung: **`Demo@2026`** (chỉ có sau khi chạy seed).

| Vai trò | Email | Mật khẩu | Quyền chính |
| --- | --- | --- | --- |
| Quản trị viên workspace (OWNER) | `admin@demo.meetingmind.vn` | `Demo@2026` | Toàn quyền workspace: thành viên, dự án, tích hợp, cài đặt; coi như PM ở mọi dự án |
| PM dự án | `pm@demo.meetingmind.vn` | `Demo@2026` | PM cả 2 dự án: tạo/sửa cuộc họp, duyệt biên bản và đề xuất AI, giao và quản lý task |
| Thành viên (Backend) | `member@demo.meetingmind.vn` | `Demo@2026` | Xem cuộc họp mình dự, ghi âm, tạo task, cập nhật task được giao; thư ký cuộc họp Sprint Review |
| Thành viên (Frontend) | `member2@demo.meetingmind.vn` | `Demo@2026` | Như trên; thư ký cuộc họp đang chờ duyệt biên bản |
| Người xem / khách hàng (VIEWER) | `viewer@demo.meetingmind.vn` | `Demo@2026` | Chỉ xem: dự án ShopNow, cuộc họp được mời và biên bản đã duyệt, task của dự án |

Gợi ý thử: đăng nhập `pm@…` để duyệt biên bản *Review thiết kế trang thanh toán* và các đề xuất AI của nó; đăng nhập
`viewer@…` để thấy giới hạn quyền xem.

## Phát triển từng phần

Chỉ chạy hạ tầng: `docker compose -f infrastructure/docker-compose.dev.yml up`, rồi chạy từng service theo README
của service đó (ví dụ [ai-service/README.md](ai-service/README.md)).
