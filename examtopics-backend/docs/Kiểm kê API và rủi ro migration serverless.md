> Cập nhật 2026-12-06: Google Sheets đã bị gỡ; `POST /report` cần đăng nhập và lưu vào MongoDB (thêm 2 route chủ đề thi xem/đánh dấu report). `/health/readiness` chỉ ping MongoDB. Phần dưới giữ nguyên kiểm kê ban đầu.

Rà soát tĩnh 34 route đang mount trong examtopics-backend. Chưa chạy test hoặc truy cập AWS/Atlas. Đường dẫn bên dưới đã cộng prefix mount; OPTIONS, HEAD, 404 và lỗi gateway cũng phải nằm trong nghiệm thu.

# Auth — 7 route

Nguồn: examtopics-backend/routes/authRoutes.js:8–38; services/authService.js; services/authSessionService.js; services/loginCodeService.js; utils/oauthStateStore.js.

| API | Contract cần giữ |
| - | - |
| GET /auth/google | Public, challenge; signed state cookie và redirect Google |
| GET /auth/google/callback | Google exchange; ghi User/login code; redirect với code trong fragment |
| POST /auth/exchange | Origin/header gate; 4 KB; single-use code/verifier; session cookie và access token |
| POST /auth/session | Origin/header + cookie; cấp token, không gia hạn idle |
| POST /auth/activity | Origin/header + cookie/bearer; gia hạn idle có giới hạn absolute |
| POST /auth/logout | Revoke session, clear cookie |
| GET /auth/me | JWT HS256 và active session |

Toàn bộ auth no-store. Không thay session check bằng cache authorizer; bảo toàn nhiều Set-Cookie, cookie attributes, CORS, redirect và fragment.

# Exam và question — 12 route

Nguồn: examtopics-backend/routes/examRoutes.js:5–26; services/examService.js:21–31,126–392; controllers/examController.js:58–342.

| API | Quyền, giới hạn và cache |
| - | - |
| GET /api/exams | Optional identity; public + owner private; chưa phân trang; không cache chung theo URL |
| GET /api/exams/metadata/info | Optional identity; distinct theo visibility; không cache chung |
| GET /api/exams/me/created | Auth; owner data; bypass cache |
| GET /api/exams/\:code/export | Auth + owner; toàn bộ questions; output chưa giới hạn; bypass |
| GET /api/exams/\:code | Optional identity; visibility; không cache chung |
| GET /api/questions/\:code/\:questionNumber | Optional identity; topicNumber bắt buộc; không cache chung |
| GET /api/questions/\:code | Optional identity; page 1–1000, limit 1–100; revision; không cache chung |
| POST /api/exams | Auth; 25 MB; transaction khi có questions |
| PUT /api/exams/\:code | Auth + owner; 25 MB; thay questions có transaction; cần invalidate |
| PUT /api/exams/\:code/owner | Auth + owner; 4 KB; chuyển owner; invalidate quyền/view |
| PUT /api/exams/\:code/questions/\:questionNumber | Auth + owner; 256 KB; topic_number; transaction; invalidate |
| DELETE /api/exams/\:code | Auth + owner; transaction xóa parent/children; invalidate |

Questions liên kết exam ObjectId. Legacy missing isPublished hiện được coi là public. Cache key phải phản ánh identity/revision, query và visibility; revision questions chưa đủ cho metadata/catalog/publication.

# Progress — 12 route

Nguồn: examtopics-backend/routes/progressRoutes.js:9–20; controllers/progressController.js:47–296; services/progressService.js; models/Progress.js và History.js. Tất cả yêu cầu authenticateToken; đề xuất private, no-store và bypass shared cache.

| API | Dữ liệu và side effect |
| - | - |
| POST /progress/save | 2 MB; upsert progress/score; chờ DB hoàn tất |
| GET /progress/load/\:examId | Progress và history marks của user |
| GET /progress/all | Toàn bộ progress; thêm history queries theo exam |
| POST /progress/answer | 32 KB; atomic answer rồi tính/ghi score riêng |
| POST /progress/training-mark | 4 KB; sửa progress và history marks |
| POST /progress/submit | 2 MB; tạo History rồi reset Progress, chưa transaction chung |
| POST /progress/reset | 4 KB; reset progress |
| GET /progress/history/\:examId | limit mặc định 10, max 100; toàn bộ answers |
| GET /progress/history | limit mặc định 50, max 100; toàn bộ answers |
| GET /progress/stats/\:examId | Aggregate theo user/exam |
| GET /progress/completed-exam-ids | Distinct history và metadata theo visibility |
| GET /progress/daily-tracking | Đọc matching history/progress rồi group ngày trong JS |

Cần kiểm chứng retry/idempotency của submit, concurrent answer/score và marks; giới hạn response bytes ngoài số records. Debounced save tồn tại nhưng không được route hiện hành gọi.

# Report và health — 3 route

| API | Contract cần giữ |
| - | - |
| POST /report | Optional identity; 4 KB; append Google Sheets đồng bộ, timeout 5 s, không retry; limiter Map từng process |
| GET /health | Liveness không dependency; no-store |
| GET /health/readiness | Mongo ping/Sheets probe song song; cache RAM 30 s; probe timeout 2 s; chỉ Mongo quyết định HTTP 503 |

Nguồn: routes/reportRoutes.js:11–35; controllers/reportController.js:6–43; services/sheetsService.js:44–62; routes/healthRoutes.js. Limiter RAM cần thiết kế shared atomic counter khi scale; throttle tổng API Gateway không thay thế hạn mức từng client. Report retry cần tránh append trùng.

# Điều kiện để migrate đủ chức năng

- DB: Lambda import app hiện không gọi connectDB vì index.js:60–66 chỉ connect khi chạy trực tiếp. Thiết kế cached connection promise, pool nhỏ, timeout và concurrency theo Atlas; không process.exit khi connect fail.

- Import/export: giữ khả năng import 25 MB bằng S3 private/job/worker và transaction; export lớn dùng snapshot nhất quán và authenticated chunk requests, frontend ghép giữ schema/filename. Đây là đề xuất trong brief chờ duyệt cùng kế hoạch; gate M0 tối đa và adapter bytes bắt buộc trước cutover.

- Network: đã chốt Atlas M0 AWS Tokyo (giai đoạn đầu; Lambda ở Sydney, có thể chuyển database sang Sydney sau) và giữ public access 0.0.0.0/0 hiện có; Lambda không gắn customer VPC, kết nối trực tiếp qua TLS/database authentication. Không thêm NAT/EC2/EIP. Chưa kiểm tra account/allowlist live; staging/production giữ credentials và dữ liệu tách biệt.

- Cache: đã chốt nội dung mới ngay ở request sau commit. Đề xuất cache questions nội bộ theo ObjectId/revision/query, mỗi request kiểm tra quyền và revision hiện hành; API dynamic no-store, không shared CDN response cache. Kiểm chứng race và delete/recreate; cache không thay kiểm tra session/owner.

- Auth: giữ active-session check trên mọi protected route, signed state, one-time code/verifier và production secret validation; callback staging riêng cần phê duyệt cấu hình bên ngoài.

- Scale: kiểm chứng response bytes, cold/warm latency, connection budget, concurrent mutations và retries. Không tìm thấy runtime route WebSocket/SSE/cron hoặc local file persistence.

- Package/secrets: kiểm chứng Node engine/runtime thực tế, kích thước googleapis và giới hạn env; không đọc/đưa secret values vào brief.

# Tài liệu AWS để đối chiếu

- [HTTP API quotas](https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-quotas.html): payload 10 MB, integration 30 s.

- [Lambda quotas](https://docs.aws.amazon.com/lambda/latest/dg/gettingstarted-limits.html): request/response đồng bộ buffered 6 MB; tính cả envelope khi thiết kế giới hạn.

- [HTTP API và REST API](https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-vs-rest.html): HTTP API không có response cache tích hợp.

- [REST API cache](https://docs.aws.amazon.com/apigateway/latest/developerguide/api-gateway-caching.html): cache cluster tính tiền theo giờ.

- [CloudFront cache policies](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/cache-key-understand-cache-policy.html): minimum TTL > 0 có thể ghi đè no-store/private; private paths cần caching disabled.
