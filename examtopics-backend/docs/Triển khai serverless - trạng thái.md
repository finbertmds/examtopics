Trạng thái triển khai kế hoạch [Chuyển ExamTopics backend sang AWS serverless](./Chuyển%20ExamTopics%20backend%20sang%20AWS%20serverless.md). Chỉ thay đổi mã nguồn local; chưa truy cập AWS/Atlas, chưa deploy, chưa commit.

# Đã làm (bước 1–4 của lộ trình, phần code)

| Hạng mục | File | Ghi chú |
| - | - | - |
| Tách app khỏi listen/DB | `app.js`, `index.js` | `createApp({ beforeRoutes })`; `index.js` giữ hành vi Render (exit khi không kết nối được DB lúc khởi động) |
| Kết nối DB dùng lại | `config/database.js` | Một promise/process, quên promise khi lỗi để request sau thử lại, không `process.exit`, không log URI/lỗi driver |
| Lambda API | `lambda.js`, `middleware/requireDatabase.js` | `serverless-http` 4.0.0 (HTTP API v2); pool 2, server selection 5 s; 503 có CORS/request ID khi DB lỗi; `/health` không chờ DB; chuẩn hóa Set-Cookie → `cookies` |
| No-store | `app.js` | Mọi response API gửi `Cache-Control: no-store` |
| Cache câu hỏi | `services/questionCache.js`, `services/examService.js` | Key `examObjectId:questionMutationVersion:page:limit`; mỗi request vẫn đọc exam với filter visibility; chỉ cache trang đã xác nhận version không đổi; LRU theo bytes. `GET /api/questions/:code/:questionNumber` bypass cache |
| Limiter report dùng chung | `models/RateLimitCounter.js`, `services/rateLimitService.js`, `routes/reportRoutes.js` | Fixed window 60 s theo key chứa window id (TTL chỉ dọn rác); 5/client, 30 tổng mọi instance; IP lưu dạng HMAC (khóa dẫn xuất từ SESSION_SECRET); fail closed 503 |
| Export theo phần | `POST /api/exams/:code/exports`, `GET /api/exams/:code/exports/:snapshot?start=N` | Snapshot = `ObjectId.version`; mỗi phần kiểm tra owner, ObjectId, version trước/sau khi đọc; ≤500 câu và ≤4 MB/phần; 409 khi đổi, 422 nếu một câu quá lớn. GET export cũ giữ nguyên |
| Import lớn | `models/ImportJob.js`, `services/importJobService.js`, `services/bulkStorage.js`, `routes/bulkRoutes.js`, `bulkWorker.js` | `POST /api/import-jobs` → presigned POST (độ dài đúng bằng `size`), `POST /api/import-jobs/:id/finalize` (pin VersionId, enqueue một lần), `GET /api/import-jobs/:id`. Worker: claim có lease, kiểm tra lại AuthSession, size + SHA-256, validation dùng chung (`utils/examPayload.js`), ghi `completed` **trong cùng transaction** với exam/questions; 3 lần thử rồi `failed`; tối đa 2 job chưa xong/user (429); finalize lại job `queued` quá 15 phút sẽ enqueue lại |
| Frontend | `examtopics-practice/src/services/examTransfer.ts`, `examApi.ts` | Body > 4 MB dùng import job; backend trả 503 (Render, chưa cấu hình bulk) thì gửi trực tiếp như cũ; export luôn theo phần, ghép bằng `JSON.stringify(arr, null, 2)` như route cũ, tạo snapshot mới nếu 409 |

# Thay đổi hành vi cần biết

- Render production cũng nhận `no-store`, limiter MongoDB (collection `ratelimitcounters`) và 5 route mới khi deploy. Import job trả 503 trên Render vì không có `BULK_*`.
- `POST/PUT /api/exams` với body không phải object JSON trả 400 thay vì 500.
- Retry-After của report nay tính tới hết cửa sổ phút cố định (≤60 s). `/report` trên Render nay cần MongoDB cho limiter; request bị từ chối theo client vẫn tăng counter client.
- Thứ tự deploy: backend trước frontend. Frontend mới gọi `/api/exams/:code/exports`; backend cũ trả 404.
- Collection mới `ratelimitcounters`, `importjobs` (TTL index do Mongoose tạo lúc khởi động). Không cần data migration.
- Cache câu hỏi không có TTL: sau khi chạy script ghi trực tiếp vào Question mà không đổi ObjectId/version (ví dụ `backfill-question-ownership`), khởi động lại API/Lambda (publish version mới) để xóa cache.

# Yêu cầu hạ tầng cho bước 5 (chưa tạo)

- Lambda API: handler `lambda.handler`, Node 26 managed runtime (xác minh có sẵn), 512 MB, timeout ≤ 29 s, reserved concurrency theo budget kết nối M0, không gắn VPC, `TRUST_PROXY` để trống.
- HTTP API payload 2.0, không cấu hình CORS ở gateway (backend giữ CORS và Origin gate).
- Worker: handler `bulkWorker.handler`, SQS event source với `ReportBatchItemFailures`, batch size 1, timeout ≤ 120 s, reserved concurrency 1–2; queue visibility timeout ≥ 6 phút (lớn hơn lease 5 phút), DLQ maxReceiveCount ≥ 4.
- S3 private, Block Public Access, versioning, SSE, lifecycle xóa `imports/` sau 1 ngày (kể cả noncurrent versions), CORS POST chỉ từ origin frontend.
- IAM: API `s3:PutObject` trên `imports/*` (presigned POST ký bằng quyền này), `s3:GetObject` (HeadObject), `s3:ListBucket` giới hạn prefix `imports/` để HeadObject trả 404 thay vì 403, `sqs:SendMessage`. Worker `s3:GetObject`, `s3:GetObjectVersion`, quyền SQS consume.
- Secrets: MONGO_URI, JWT_SECRET, SESSION_SECRET, Google OAuth/Sheets qua secret store; không đưa vào biến công khai.

# Kết quả review (2026-12-06)

- QA reviewer: APPROVE; gate backend/frontend pass. Đã thêm test 401/403 cho route mới.
- Security reviewer: không có Critical/High. Đã sửa S-01 (quota job), S-02 (frontend chỉ fallback khi tạo job trả 503), S-03 (HMAC cho key IP), S-05 (enqueue lại job `queued` cũ, rollback không ném lỗi phụ).
- Chấp nhận, chưa sửa: S-04 mỗi `/report` (kể cả bị từ chối) ghi một upsert vào MongoDB — dựa vào throttle của API Gateway; S-06 worker chỉ kiểm tra session đầu mỗi lần thử, session bị thu hồi trong lúc transaction đang chạy không dừng lần import đó.

# Còn mở / phải kiểm chứng

- Ngưỡng 4 MB cho request trực tiếp và 4 MB/phần export là ước tính; đo kích thước event serialized thật ở staging.
- Gate M0: transaction import 25 MB (giới hạn 60 s transaction lifetime) chưa chạy; cần replica set local (`docs/audit/sec-07-exam-mutations.md`) và staging có approval.
- Chưa chạy test chạy song song nhiều process thật cho cache/limiter; test hiện dùng DB giả.
- Script ghi questions phải đổi exam/ObjectId hoặc tăng `questionMutationVersion` (migrate-samples xóa và tạo lại exam nên an toàn); script mới phải tuân theo để cache không trả dữ liệu cũ.
- Sheets append chưa có idempotency; vẫn không retry (giữ hợp đồng cũ).
- Terraform Tokyo, đóng gói ZIP, đo chi phí Tokyo và xác minh Free plan/credits: chưa làm, cần approval theo chính sách.
- `npm audit`: mongoose 9.11.4 có advisory High (có trước thay đổi này), cần nâng ≥ 9.12.2 riêng.
