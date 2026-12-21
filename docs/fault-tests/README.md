# Thử nghiệm lỗi (fault injection)

Chạy ngày 20/12/2026 trên máy dev (Docker, Linux), dữ liệu demo `seed-demo.js`.
Số liệu gốc từng yêu cầu nằm trong `results/*.json`.

## Cách chạy lại

```bash
# 1. Dựng hệ thống kèm Telegram giả (không gửi tin thật, tắt Trello)
export COMPOSE_FILE=docker-compose.yml:docs/fault-tests/docker-compose.test.yml
# Máy chưa có ảnh MinIO cũ (quay.io đã ngừng phát công khai):
export MINIO_IMAGE=cgr.dev/chainguard/minio:latest
docker compose up -d --build
docker compose exec -e SEED_DEMO=1 core-service node scripts/seed-demo.js

# 2. Kịch bản A: trước (tắt retry + circuit breaker) và sau (mặc định)
RESILIENCE_ENABLED=0 docker compose up -d core-service
python3 docs/fault-tests/fault_test.py a --label before
docker compose up -d core-service
python3 docs/fault-tests/fault_test.py a --label after

# 3. Kịch bản B
python3 docs/fault-tests/fault_test.py b

# 4. Kịch bản C (bản hiện tại). "before" đo trên integration-service build từ commit trước khi sửa.
python3 docs/fault-tests/fault_test.py c --label after
```

Nếu cổng 3000 bận, thêm một tệp override đổi cổng gateway và đặt `MM_BASE=http://localhost:<cổng>`.

## A. ai-service treo (`docker pause`), 20 yêu cầu `GET /workflow/knowledge/sources` qua gateway

Core gọi ai-service với timeout 8 s (`AI_KNOWLEDGE_TIMEOUT_MS=8000` trong lớp phủ thử nghiệm).

| Chỉ số | Trước: `RESILIENCE_ENABLED=0` | Sau: retry 2 lần + circuit breaker (ngưỡng 5, mở 15 s) |
|---|---|---|
| Tổng thời gian 20 yêu cầu | **160,8 s** | **41,8 s** |
| Trung vị (p50) | 8 032 ms | **19 ms** |
| Yêu cầu bị từ chối nhanh (< 100 ms) | 0/20 | **18/20** |
| Mã trả về | 20 × 504 `error-ai-timeout` | 1 × 504, 19 × 503 `error-knowledge-unavailable` |
| Sau khi `docker unpause` | — | yêu cầu thăm dò đầu tiên 200, circuit về `closed` |

Yêu cầu 1 mất 24,7 s (3 lần thử × 8 s) và yêu cầu 2 mất 16,6 s. Sau 5 lỗi liên tiếp circuit mở,
các yêu cầu còn lại trả 503 ngay. Đánh đổi: thử lại làm yêu cầu đầu tiên chậm hơn, nên chỉ
thử lại lệnh idempotent (đọc); lệnh ghi (`ask`, `answer`) không thử lại khi đã gửi tới ai-service.

## B. integration-service dừng trong lúc duyệt công việc

| Chỉ số | Kết quả |
|---|---|
| Duyệt 2 đề xuất khi integration đang dừng | 2/2 trả **200** (49 ms, 39 ms): core không phụ thuộc integration |
| Tin chờ trong `integration.jobs.task-sync` khi dừng | 2 |
| Thời gian đồng bộ hết sau khi bật lại | **8,2 s** |
| Tin Telegram (máy giả) gửi thêm | đúng **2** (một tin / công việc) |
| Gửi lặp lại đúng tin đã xử lý (cùng `idempotencyKey`) | **0** tin gửi thêm (job `succeeded` được dùng lại) |

Luồng nhiều bước: core tạo công việc rồi ghi sự kiện vào bảng outbox (trạng thái PENDING) →
publisher đẩy lên RabbitMQ → integration tạo `sync_job` (QUEUED → RUNNING → SUCCEEDED/FAILED).
Trạng thái chờ được giữ ở outbox/hàng đợi, không mất khi integration dừng.
Hạn chế: ở luồng duyệt, lệnh tạo công việc và lệnh ghi outbox chưa nằm chung một giao dịch
(`OutboxService.emit` có hỗ trợ `transaction` nhưng chưa được truyền vào).

## C. Tin "độc" (luôn lỗi khi xử lý) trong hàng đợi, quan sát 60 s

Tin có `idempotencyKey` dài 300 ký tự, vượt cột `varchar(255)`: lần nào xử lý cũng lỗi ghi DB.
Ngay sau tin độc gửi một tin hợp lệ để xem có bị chặn không.

| Chỉ số | Trước (commit HEAD, requeue vô hạn) | Sau (thử lại có giới hạn + DLQ) |
|---|---|---|
| Số lần xử lý tin độc trong 60 s | **13** (cứ ~5 s, không dừng) | **3** rồi dừng |
| Tin độc vào hàng đợi lỗi | không có DLQ | `integration.jobs.task-sync.dlq` sau ≤ 9 s |
| Hàng đợi chính sau 60 s | 1 tin `unacked`, kẹt mãi | trống |
| Tin hợp lệ gửi ngay sau | giao sau 1,0 s | giao sau 1,0 s |

Khi bật lại bản mới, tin độc còn kẹt từ bản cũ cũng được thử 3 lần rồi chuyển vào DLQ.
Xem và phát lại DLQ: `GET /integration/dead-letters`, `POST /integration/dead-letters/replay?queue=task-sync`
(cần header `x-ops-key`).

Ghi chú: để chạy bản cũ trong môi trường thử, mã HEAD được vá 2 dòng không liên quan tới hàng
đợi: múi giờ Postgres (`process.env.TZ`) và `TELEGRAM_API_BASE` trỏ máy Telegram giả.
