Trạng thái triển khai kế hoạch [Chuyển ExamTopics backend sang AWS serverless](./Chuyển%20ExamTopics%20backend%20sang%20AWS%20serverless.md). Chỉ thay đổi mã nguồn local; chưa truy cập AWS/Atlas, chưa deploy, chưa commit.

# Đã làm (bước 1–4 của lộ trình, phần code)

| Hạng mục | File | Ghi chú |
| - | - | - |
| Tách app khỏi listen/DB | `app.js`, `index.js` | `createApp({ beforeRoutes })`; `index.js` giữ hành vi Render (exit khi không kết nối được DB lúc khởi động) |
| Kết nối DB dùng lại | `config/database.js` | Một promise/process, quên promise khi lỗi để request sau thử lại, không `process.exit`, không log URI/lỗi driver |
| Lambda API | `lambda.js`, `middleware/requireDatabase.js` | `serverless-http` 4.0.0 (HTTP API v2); pool 2, server selection 5 s; 503 có CORS/request ID khi DB lỗi; `/health` không chờ DB; chuẩn hóa Set-Cookie → `cookies` |
| No-store | `app.js` | Mọi response API gửi `Cache-Control: no-store` |
| Cache câu hỏi | `services/questionCache.js`, `services/examService.js` | Key `examObjectId:questionMutationVersion:page:limit`; mỗi request vẫn đọc exam với filter visibility; chỉ cache trang đã xác nhận version không đổi; LRU theo bytes. `GET /api/questions/:code/:questionNumber` bypass cache |
| Export theo phần | `POST /api/exams/:code/exports`, `GET /api/exams/:code/exports/:snapshot?start=N` | Snapshot = `ObjectId.version`; mỗi phần kiểm tra owner, ObjectId, version trước/sau khi đọc; ≤500 câu và ≤4 MB/phần; 409 khi đổi, 422 nếu một câu quá lớn. GET export cũ giữ nguyên |
| Import lớn | `models/ImportJob.js`, `services/importJobService.js`, `services/bulkStorage.js`, `routes/bulkRoutes.js`, `bulkWorker.js` | `POST /api/import-jobs` → presigned POST (độ dài đúng bằng `size`), `POST /api/import-jobs/:id/finalize` (pin VersionId, enqueue một lần), `GET /api/import-jobs/:id`. Worker: claim có lease, kiểm tra lại AuthSession, size + SHA-256, validation dùng chung (`utils/examPayload.js`), ghi `completed` **trong cùng transaction** với exam/questions; 3 lần thử rồi `failed`; tối đa 2 job chưa xong/user (429); finalize lại job `queued` quá 15 phút sẽ enqueue lại |
| Frontend | `examtopics-practice/src/services/examTransfer.ts`, `examApi.ts` | Body > 4 MB dùng import job; backend trả 503 (Render, chưa cấu hình bulk) thì gửi trực tiếp như cũ; export luôn theo phần, ghép bằng `JSON.stringify(arr, null, 2)` như route cũ, tạo snapshot mới nếu 409 |

# Thay đổi hành vi cần biết

- **Bỏ Google Sheets; report lưu trong MongoDB** (2026-12-06, theo yêu cầu):
  - Gỡ `sheetsService` và dependency `googleapis` (node_modules 289 MB → 39 MB). Limiter dùng chung trong MongoDB (`rateLimitService`, `RateLimitCounter`) giữ lại nhưng khóa theo userId đã xác thực thay vì IP: 5 lần/phút mỗi user, 30 lần/phút tổng, fail closed 503. `/health/readiness` chỉ ping MongoDB; `services` chỉ còn `mongodb`.
  - `POST /report` giữ đường dẫn và body cũ nhưng **cần đăng nhập** (401 nếu không), lưu vào collection `questionreports` (`models/QuestionReport.js`, `services/reportService.js`). Kiểm tra đề thi theo quyền xem và câu hỏi tồn tại (404). Một report đang mở mỗi user/câu (gửi lại sẽ cập nhật, unique index), tối đa 50 report đang mở mỗi user (429); report đang mở hết hạn sau 180 ngày.
  - Route mới cho chủ đề thi: `GET /api/exams/:code/reports?status=open|resolved&page&limit`, `PUT /api/exams/:code/reports/:reportId` body `{ "status": "resolved" }`. Người không phải chủ nhận 404 như mã không tồn tại; người báo cáo khác được ẩn danh (chỉ có cờ `reportedByOwner`). Report đã xử lý tự xóa sau 90 ngày (TTL); xóa đề thi xóa report trong cùng transaction.
  - Frontend: nút 🚨 chỉ hiện khi đăng nhập; trang quản lý đề có nút "Báo cáo" kèm số report chưa xử lý (`openReportCount` từ `GET /api/exams/me/created`, một aggregation), mở `ExamReportsModal` (`hooks/useExamReports.ts`); đóng modal thì tải lại số đếm. Menu người dùng hiển thị tổng số report chưa xử lý cạnh mục "Manage Exams" (`GET /api/exams/me/report-summary`, 2 truy vấn: `distinct` đề của mình + `countDocuments`).
  - Các biến `GOOGLE_SHEET_ID`, `GOOGLE_CLIENT_EMAIL`, `GOOGLE_PRIVATE_KEY` không còn dùng — có thể xóa khỏi Render sau khi deploy (thao tác production, cần approval riêng).

- Render production cũng nhận `no-store` và 5 route mới khi deploy. Import job trả 503 trên Render vì không có `BULK_*`.
- `POST/PUT /api/exams` với body không phải object JSON trả 400 thay vì 500.
- Thứ tự deploy: backend trước frontend. Frontend mới gọi `/api/exams/:code/exports`; backend cũ trả 404.
- Collection mới `importjobs` (TTL index do Mongoose tạo lúc khởi động). Không cần data migration.
- Cache câu hỏi không có TTL: sau khi chạy script ghi trực tiếp vào Question mà không đổi ObjectId/version (ví dụ `backfill-question-ownership`), khởi động lại API/Lambda (publish version mới) để xóa cache.

# Staging Sydney serverless (bước 5, chỉ local)

API serverless nằm luôn trong stack staging `infra/terraform/staging/` (ap-southeast-2). Stack Tokyo riêng đã bỏ (chưa từng apply). API cũ trên EC2 (EC2, EIP, EBS, VPC, ECR, SSM, Docker/Caddy, secret env-file) đã gỡ khỏi Terraform. Chưa plan/apply, chưa gọi AWS. Atlas M0 tạm vẫn ở Tokyo (Lambda gọi khác region, cần đo độ trễ), sau này có thể chuyển sang Sydney.

- HTTP API một route `$default` (payload 2.0, không CORS/authorizer ở gateway), throttle stage 2 rps / burst 5 (HTTP API không có WAF; đây là trần chi phí duy nhất). Tắt endpoint execute-api.
- Custom domain giữ host cũ `staging.api.<domain>` (REGIONAL, TLS 1.2). Terraform tạo cả hai ACM cert (us-east-1 cho CloudFront, ap-southeast-2 cho API) và các record Cloudflare DNS-only (validation, `staging.examtopics` → CloudFront, `staging.api.examtopics` → `api_domain_target`). Cookie vẫn cùng site, redirect URI Google và `REACT_APP_BACKEND_URL` không đổi.
- Lambda API `lambda.handler` (arm64, 512 MB, 29 s) và worker `bulkWorker.handler` (1024 MB, 120 s) từ cùng một ZIP; không VPC; runtime `nodejs26.x` (chưa xác minh có ở Sydney). Terraform tạo function từ ZIP bootstrap, sau đó bỏ qua code; alias `live` nhận traffic (API Gateway và SQS trỏ vào alias).
- SQS + DLQ (visibility 360 s, maxReceiveCount 5, SSE), trigger batch 1, `ReportBatchItemFailures`, tối đa 2 worker song song.
- S3 private: Block Public Access, BucketOwnerEnforced, versioning, SSE-S3, chặn non-TLS, lifecycle 1 ngày cho `imports/` (cả noncurrent), CORS chỉ POST từ origin staging. CSP frontend thêm origin bucket.
- IAM theo action/ARN cụ thể; mọi quyền S3 yêu cầu `s3:ResourceAccount` = tài khoản staging; trust chỉ Lambda của tài khoản đó.
- Secret `/examtopics/staging/runtime` (JSON, 5 tên: MONGO_URI, JWT_SECRET, SESSION_SECRET, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET) — giá trị đặt ngoài Terraform. Lambda nạp ở cold start qua `config/runtimeSecrets.js`; thiếu tên nào thì 503; lỗi thì chờ 30 s; trên Lambda không chạy dotenv.
- Alarm không action: DLQ có message, lỗi của API alias `live`.
- Release qua CodeBuild (`deploy/codebuild/`): `package_backend.py` đóng gói ZIP theo allowlist (`npm ci --omit=dev --ignore-scripts`, loại `.env*`/`*.pem`/`client_secret_*`, ZIP tái lập được; đo thật ~7,2 MB nén / 23 MB giải nén), rồi `update-function-code --publish` → chuyển alias `live` → kiểm tra `/health/readiness`; lỗi thì trả alias về version cũ và không publish frontend. Không còn Docker/ECR/SSM, CodeBuild không cần privileged.
- Kiểm tra offline: `terraform fmt -check`, `validate`, `terraform test` (mock provider) 12/12 pass; `python3 -m unittest discover -s deploy/codebuild -p 'test_*.py'` pass. Chi phí dự kiến trong `docs/migration/aws-staging-costs.md` (bỏ EC2/EIP/EBS/ECR khoảng $14.89).

Việc của người vận hành, mỗi bước cần approval riêng (staging EC2 đã bị destroy, làm lại từ state rỗng): xác minh Free plan/credits; kiểm tra zone Cloudflare không còn record trùng; build ZIP bootstrap; plan chỉ toàn tạo mới (gồm ACM và record Cloudflare) → `APPROVE AWS STAGING APPLY …` → apply; ghi secret; allowlist Atlas staging `0.0.0.0/0`; thiết lập IAM user và Environment `staging` cho GitHub Actions; chạy *Run workflow* và nghiệm thu (readiness, đăng nhập, import > 4 MB).

# Yêu cầu hạ tầng cho bước 5

- Lambda API: handler `lambda.handler`, Node 26 managed runtime (xác minh có sẵn), 512 MB, timeout ≤ 29 s, reserved concurrency theo budget kết nối M0, không gắn VPC, `TRUST_PROXY` để trống.
- HTTP API payload 2.0, không cấu hình CORS ở gateway (backend giữ CORS và Origin gate).
- Worker: handler `bulkWorker.handler`, SQS event source với `ReportBatchItemFailures`, batch size 1, timeout ≤ 120 s, reserved concurrency 1–2; queue visibility timeout ≥ 6 phút (lớn hơn lease 5 phút), DLQ maxReceiveCount ≥ 4.
- S3 private, Block Public Access, versioning, SSE, lifecycle xóa `imports/` sau 1 ngày (kể cả noncurrent versions), CORS POST chỉ từ origin frontend.
- IAM: API `s3:PutObject` trên `imports/*` (presigned POST ký bằng quyền này), `s3:GetObject` (HeadObject), `s3:ListBucket` trên bucket (bucket chỉ chứa `imports/`) để HeadObject trả 404 thay vì 403, `sqs:SendMessage`. Worker `s3:GetObject`, `s3:GetObjectVersion`, quyền SQS consume.
- Secrets: MONGO_URI, JWT_SECRET, SESSION_SECRET, Google OAuth client qua secret store; không đưa vào biến công khai.

# Kết quả review (2026-12-06)

- QA reviewer: APPROVE; gate backend/frontend pass. Đã thêm test 401/403 cho route mới.
- Security reviewer: không có Critical/High. Đã sửa S-01 (quota job), S-02 (frontend chỉ fallback khi tạo job trả 503), S-03 (HMAC cho key IP), S-05 (enqueue lại job `queued` cũ, rollback không ném lỗi phụ).
- S-04: mỗi `/report` vẫn ghi 2 upsert limiter, nhưng chỉ sau khi đã xác thực, nên người chưa đăng nhập không tạo được write. Chấp nhận, chưa sửa: S-06 worker chỉ kiểm tra session đầu mỗi lần thử, session bị thu hồi trong lúc transaction đang chạy không dừng lần import đó.

# Còn mở / phải kiểm chứng

- Ngưỡng 4 MB cho request trực tiếp và 4 MB/phần export là ước tính; đo kích thước event serialized thật ở staging.
- Gate M0: transaction import 25 MB (giới hạn 60 s transaction lifetime) chưa chạy; cần replica set local (`docs/audit/sec-07-exam-mutations.md`) và staging có approval.
- Chưa chạy test song song nhiều process thật cho cache; test hiện dùng DB giả.
- Script ghi questions phải đổi exam/ObjectId hoặc tăng `questionMutationVersion` (migrate-samples xóa và tạo lại exam nên an toàn); script mới phải tuân theo để cache không trả dữ liệu cũ.
- Đo chi phí và độ trễ thật (Lambda Sydney → Atlas Tokyo) và xác minh Free plan/credits: chưa làm; plan/apply Terraform staging cần approval theo chính sách.
- `npm audit`: mongoose 9.11.4 có advisory High (có trước thay đổi này), cần nâng ≥ 9.12.2 riêng.
