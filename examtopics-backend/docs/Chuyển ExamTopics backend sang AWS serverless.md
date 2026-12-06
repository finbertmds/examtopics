> Cập nhật 2026-12-06: Google Sheets đã bị gỡ; report (`POST /report`, cần đăng nhập) lưu trong MongoDB nên không cần limiter dùng chung hay Sheets append. `/health/readiness` chỉ ping MongoDB.

Chuyển đầy đủ examtopics-backend từ Docker sang API Gateway và Lambda tại Sydney (ap-southeast-2, cùng stack staging hiện có; cập nhật 2026-12-06 — trước đó dự kiến Tokyo), giữ MongoDB Atlas M0 và các bảo đảm đăng nhập, phân quyền, transaction. Mục tiêu tải ban đầu dưới 100.000 request/tháng; nội dung phải mới ở request đọc sau khi ghi thành công.

# Phạm vi và quyết định

- Giữ Atlas M0 trên AWS Tokyo ap-northeast-1 trong giai đoạn đầu; Lambda ở Sydney gọi khác region (đo độ trễ). Database có thể chuyển sang Sydney sau để đồng bộ. Người dùng cung cấp tier/region; chưa kiểm tra live account.

- Giữ public access 0.0.0.0/0 hiện có theo xác nhận và ảnh của người dùng. Lambda kết nối trực tiếp, không gắn customer VPC; không thêm NAT Gateway, NAT instance, EC2 hay EIP cho backend mới.

- Sau khi API ghi trả thành công, request đọc mới phải thấy phiên bản đã commit hoặc mới hơn. Bulk job chỉ được coi là thành công khi completed, không phải lúc trả 202 Accepted.

- Migrate đủ 34 route đang mount; giữ contract nhỏ hiện hành. Import/export lớn cần API bổ sung và frontend phối hợp, chi tiết bên dưới đang chờ duyệt cùng toàn bộ kế hoạch.

- Render production tiếp tục chạy tới nghiệm thu. Staging dùng Atlas project/cluster, credentials và fixtures riêng; không thử nghiệm lên dữ liệu production.

- Ngân sách AWS toàn tài khoản là 20 USD/tháng. Chưa truy cập cloud, triển khai, chạy test, commit hoặc push trong giai đoạn lập kế hoạch.

# Kiến trúc đề xuất

```mermaid
flowchart LR
    F[Frontend] --> A[HTTP API Sydney]
    A --> L[Lambda API - Express adapter]
    L --> M[Atlas M0 Tokyo]
    L --> S[S3 private - bulk files]
    L --> Q[SQS bulk jobs]
    Q --> W[Lambda bulk worker]
    W --> S
    W --> M
    L --> G[Google OAuth và Sheets]
```

**Dùng HTTP API và Lambda on-demand.** HTTP API phù hợp vì authentication và validation đã ở backend; không cần REST API cache cluster theo giờ. HTTP API không có response cache tích hợp. [So sánh API Gateway](https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-vs-rest.html).

**Giữ Express bằng adapter, đóng gói ZIP trước.** Một Lambda phục vụ API và một worker riêng cho bulk; không tạo 34 Lambda cho 34 route. Tách app creation khỏi listen và DB initialization, giữ layering routes → controllers → services → models. Node 26 phù hợp engine hiện tại; xác minh managed runtime minor và adapter trước khi khóa dependency. [Lambda runtimes](https://docs.aws.amazon.com/lambda/latest/dg/lambda-runtimes.html).

**Kết nối Atlas public qua TLS và database authentication.** Tái sử dụng connection/promise ngoài handler, pool nhỏ, timeout có giới hạn và reconnect khi cần; không đóng connection sau mỗi request, không process.exit khi DB lỗi. Secrets nằm ở secret store với IAM tối thiểu, không đưa vào frontend hay logs. [Atlas với Lambda](https://www.mongodb.com/docs/atlas/manage-connections-aws-lambda/).

Giữ public access nghĩa là mọi IP Internet có thể tiếp cận cổng database; xác thực và quyền tối thiểu vẫn bắt buộc. Việc thu hẹp IP là một thay đổi kiến trúc riêng về sau, không phải điều kiện thêm NAT cho giai đoạn này.

# Bao phủ toàn bộ API

[Danh mục chi tiết 34 route và bằng chứng mã nguồn](./Kiểm%20kê%20API%20và%20rủi%20ro%20migration%20serverless.md).

| Nhóm | Route | Kế hoạch |
| - | -: | - |
| Auth | 7 | Giữ OAuth signed state, code/verifier dùng một lần, cookie/session và HS256 JWT; không cache |
| Exam/question | 12 | Giữ visibility, owner checks, ObjectId và transaction; cache questions sau khi kiểm tra phiên bản/quyền |
| Progress/history | 12 | Giữ isolation theo user; bổ sung kiểm chứng retry/concurrent writes; không shared-cache |
| Report | 1 | Giữ Sheets append và timeout; thay limiter RAM bằng shared atomic limiter |
| Health | 2 | Giữ phân biệt liveness/readiness, dependency timeout và semantics HTTP hiện tại |

Các GET dùng optional identity có thể trả private content theo owner. Không cache chung theo URL hoặc coi thiếu Authorization là đủ chứng minh toàn bộ endpoint an toàn cho public cache. Legacy visibility của isPublished thiếu field phải được giữ hoặc thay đổi qua migration được duyệt riêng.

Nghiệm thu cả OPTIONS/CORS, HEAD, 404, lỗi body, 413/415, duplicate query và gateway errors. Không tự thêm global express.json hoặc tăng parser limits.

# Cache có dữ liệu mới ngay

**Cache nội bộ Lambda theo phiên bản; tắt full-response cache cho API động.** Gửi no-store cho API, không thêm CloudFront cache cho response động. Mỗi request xác minh active session khi cần, visibility/owner và revision hiện hành từ MongoDB trước khi dùng cache.

Cache key cho questions gồm exam ObjectId, revision và các tham số ảnh hưởng kết quả như page/limit, topic/question. Cache có giới hạn bytes và eviction; cache miss/cold start/lỗi cache đọc DB bình thường. Không cache quyết định quyền, session, JWT response, progress, history, owner data hoặc report.

Mutation thay questions phải đổi revision nguyên tử cùng dữ liệu. Payload cache phải được đọc nhất quán với revision; kiểm chứng race đọc revision → đọc payload và mutation đồng thời. Không gắn payload mới vào revision cũ. Nếu không chứng minh được tính nhất quán, bypass cache cho đường đó; không trả stale khi DB không xác minh được quyền/phiên bản.

Catalog, metadata và exam detail đọc trực tiếp trong giai đoạn đầu để không phải thêm global invalidation. Cache giảm tải đọc nội dung câu hỏi lớn nhưng không loại bỏ lượt DB kiểm tra; hiệu quả tùy warm reuse và phải đo.

Sau mutation, frontend xóa/refetch dữ liệu đang giữ. Yêu cầu hiện tại được hiểu là request đọc mới sau commit; tự đẩy thay đổi lên màn hình người khác đang mở chưa thuộc thiết kế đề xuất. Request đang chạy trước commit và dữ liệu đã tải không thể bị thu hồi ngược.

# Import và export lớn

HTTP API giới hạn payload 10 MB/integration 30 giây; Lambda buffered synchronous request/response giới hạn 6 MB, còn overhead JSON/base64. Import hiện cho phép 25 MB, export chưa giới hạn bytes; không chuyển nguyên trạng qua buffered Lambda proxy. [HTTP API quotas](https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-quotas.html), [Lambda quotas](https://docs.aws.amazon.com/lambda/latest/dg/gettingstarted-limits.html).

**Giữ API nhỏ, thêm luồng bulk.** Giữ POST/PUT exam và GET export hiện hành cho payload/response nằm trong ngưỡng byte an toàn đã kiểm chứng. Frontend dùng luồng bulk khi vượt ngưỡng; không giảm khả năng import 25 MB một cách âm thầm. Chốt ngưỡng theo event serialized thực tế, không coi raw body 6 MB là an toàn.

| Luồng bổ sung đề xuất | Hành vi |
| - | - |
| Tạo import job | Auth và validation; cấp presigned upload vào key private riêng |
| Finalize import | Kiểm tra object size/checksum/version; pin input bất biến, enqueue job idempotent |
| Bulk worker | Revalidate quyền tại commit; dùng lại domain service, giữ transaction và đổi revision |
| Job status | Auth; trạng thái queued/running/completed/failed; không lộ lỗi/raw payload |
| Tạo export job | Auth + owner; tạo snapshot nhất quán theo ObjectId/revision |
| Tải export theo phần | Mỗi request kiểm tra session/owner/revision; payload dưới giới hạn buffer; frontend ghép đúng bytes/checksum |

Tên path và schema job là hợp đồng cần chốt khi thiết kế chi tiết trước implement. SQS có thể giao lại message; idempotency/job result phải gắn với domain commit để crash sau ghi DB không ghi lại lần hai. Dùng DLQ và giới hạn retry; timeout không được coi là rollback chắc chắn.

Import giữ byte cap 25 MB và validation hiện hành. Object key/version/checksum phải được pin để người upload không đổi input sau finalize. Worker không dùng quyền cũ từ lúc tạo job. Chỉ completed sau khi transaction commit và revision mới sẵn sàng. Object tạm có lifecycle cleanup.

Export giữ top-level JSON array, mapping fields và thứ tự topic/question, UTF-8, pretty JSON và filename \<code>.json hiện tại. Snapshot không được trộn nhiều revision. Nếu dữ liệu đổi giữa các phần, hủy tải cũ và tạo lại snapshot thay vì trộn dữ liệu. Không phát presigned GET cho export private trong phương án yêu cầu kiểm tra quyền từng request; mỗi phần và status kiểm tra owner hiện hành của đúng ObjectId, reject khi transfer/delete/recreate. Bytes đã tải không thể thu hồi.

**Gate sớm trên M0:** kiểm chứng transaction với fixture hợp lệ ở kích thước import tối đa và rollback khi lỗi. Không có căn cứ coi M0 cấm transaction toàn bộ, nhưng transaction lớn có giới hạn thời gian/tài nguyên. Nếu M0 không giữ được semantics hiện tại, dừng mở rộng migration để điều chỉnh thiết kế hoặc phạm vi được duyệt; không chia domain write thành nhiều commit để vượt gate.

# Auth, report và tính đúng khi scale

Auth giữ check active AuthSession trên mỗi protected request; không thay bằng JWT validation tại Gateway đơn thuần hoặc authorizer cache. Giữ 24h idle/30d absolute, access token 10 phút, single-use login code/verifier, signed state cookie và production secret validation.

Adapter contract tests bao phủ nhiều Set-Cookie, HttpOnly/Secure/SameSite/Partitioned và \_\_Host- prefix, Location redirect/fragment, Authorization, Origin/header gate, raw query, đường dẫn khi có custom domain và trusted source IP. Chọn một nơi cấu hình CORS; gateway không được làm mất validation Origin trong backend. OAuth callback/allowed origins riêng theo môi trường; external config cần phê duyệt.

Report giữ append Sheets đồng bộ với timeout hiện hành giai đoạn đầu. Limiter Map được thay bằng counter atomic có hạn sử dụng trong MongoDB; không dùng TTL cleanup làm đồng hồ quyết định rate limit. Giữ hạn mức theo client và thiết kế một trần tổng đã định nghĩa, kiểm chứng IP từ trusted gateway context. Gateway throttle chỉ là lớp giới hạn tổng bổ sung.

Thiết kế idempotency/concurrency cho progress submit và answer/score/marks, report retries và bulk jobs. Không hứa exactly-once cho Sheets append khi timeout làm kết quả không xác định; contract phải thể hiện trạng thái không xác định/reconciliation thay vì blind retry có thể tạo trùng. Không thay đổi response hiện hành trước khi cập nhật frontend/tests tương ứng.

# Scale và giới hạn

M0 giới hạn 500 connections, 100 read/write operations mỗi giây, 0.5 GB storage và 10 GB vào/10 GB ra trong cửa sổ 7 ngày. Đây không phải 100 HTTP requests/giây: một API request có thể gọi DB nhiều lần. [Atlas Free cluster limits](https://www.mongodb.com/docs/atlas/reference/free-shared-limitations/).

Chọn reserved concurrency và pool theo budget connections/ops thực đo, tính cả Render, workers, warm environments và deployment overlap. Worker có concurrency riêng nhỏ; API burst vượt năng lực phải throttle có kiểm soát, không để connection storm làm sập DB. Giới hạn queue age/retries và alarms để backlog không âm thầm tăng.

Mở rộng theo đo đạc: tối ưu query/index, pagination và response bytes trước; tăng concurrency chỉ khi Atlas chịu được. Khi M0 chạm giới hạn, trình phương án nâng tier/database riêng với chi phí mới; không tự upgrade. Không hứa scale vô hạn khi giữ M0.

# Dự toán và kiểm soát chi phí

**Bỏ chi phí NAT/EC2/EIP của thiết kế mới.** Chi phí còn lại chủ yếu là request, Lambda duration, dữ liệu trả về, logs/secrets, S3/SQS bulk và CI. Không dùng credits/Free Tier chưa xác minh để coi chi phí bằng không.

Ví dụ tính bằng Decimal: 100.000 request/tháng, Lambda 512 MB, thời gian billed trung bình 500 ms cho 25.000 GB-s. Dùng đơn giá tham chiếu trong ví dụ AWS: $0.0000166667/GB-s, $0.20/triệu Lambda requests và $1/triệu HTTP API requests:

| Thành phần tham chiếu | USD/tháng |
| - | -: |
| Lambda compute | 0.4167 |
| Lambda requests | 0.0200 |
| HTTP API requests | 0.1000 |
| Tổng ba thành phần | 0.5367 |

Đây là mô hình tham chiếu, chưa phải báo giá Sydney. Chưa xác minh được region-specific catalog qua công cụ hiện có; thay đơn giá Sydney và duration đo được trước approval. Không bao gồm bulk jobs, logs, secrets, S3/SQS, transfer, CI, thuế hoặc các tài nguyên đang chạy. [AWS Lambda pricing](https://aws.amazon.com/lambda/pricing/), [API Gateway pricing](https://aws.amazon.com/api-gateway/pricing/).

Response trung bình 50 KB ở 100.000 requests tạo 5 GB response/tháng; 50 KB là giả định cần đo, không phải hiện trạng. Bulk file và query history có thể làm lượng truyền lớn hơn nhiều. Mỗi chi phí bổ sung phải có usage assumption và đơn giá region; không lấy tổng $0.5367 làm tổng hóa đơn.

Mục tiêu thiết kế là dành allowance tối đa $5/tháng cho backend mới trong kịch bản tải cơ sở; đây là giới hạn lập kế hoạch, không phải chi phí đã xác nhận. Tổng tài khoản vẫn phải ≤$20. Tài liệu Sydney cũ ghi khoảng $15.46 base và $19.50 allowance có CI; đó là ước tính lịch sử, không chứng minh spending hay còn headroom. Tính riêng chạy song song và sau cutover; retire staging cũ cần operation riêng được duyệt.

Đề xuất logs retention ngắn, không ghi request/response bodies hoặc secrets; tránh provisioned concurrency, Redis, REST cache cluster, NAT và scheduled keep-warm ở giai đoạn đầu. Đề xuất alerts actual spend 25/50/75/100% và forecast 100%; budget alert không phải hard cap. Phải kiểm tra Free plan active, credits còn ít nhất $20, account/region và month-to-date spend qua authorized reads trước cloud changes.

# Lộ trình thực hiện đề xuất

| Bước | Kết quả cụ thể | Cách xác minh |
| - | - | - |
| 1. Chốt contracts và gate rủi ro | Manifest 34 route, fixture payload/bytes, freshness và retry semantics; xác định case import lớn trên M0 | Đối chiếu route/controller/frontend; local fixtures và replica-set transaction tests được phê duyệt đúng command |
| 2. Lambda API chạy local | Adapter ZIP, app/init DB tách biệt, secret/config và pool/concurrency thiết kế | Event fixtures HTTP v2; cookies/query/CORS/Origin/auth/404/parser tests |
| 3. Cache và state khi scale | Question cache theo revision; report shared limiter; kiểm soát duplicate/concurrent writes | Hai environments giả lập; mutation races, revoke/delete/recreate và retry tests |
| 4. Bulk import/export | S3/job/worker contracts và frontend phối hợp, giữ file schema | 25 MB, checksum/overwrite, duplicate delivery, crash-window, rollback và export round-trip |
| 5. Staging Sydney | Gộp vào stack staging, bỏ API EC2, immutable releases, Atlas staging riêng; Render không đổi | Offline fmt/validate/mock tests trước; sau approval mới test network/OAuth/Sheets, cold/warm latency, load và gate M0 thực tế |
| 6. Cutover có kiểm soát | Bằng chứng parity đủ API, kế hoạch session/cookie/origin, ngưỡng rollback và cost | Security/QA review, người dùng nghiệm thu; từng deploy/config/DNS/traffic change được phê duyệt riêng |
| 7. Theo dõi và thu hồi tài nguyên cũ | So sánh errors/latency/cost và cleanup staging thừa | Chỉ cleanup sau nghiệm thu, qua operation approval riêng; rollback cũng cần approval riêng |

Bước 1 có thể xác định cách thử và fixtures local; chạy transaction test thật trên Atlas M0 chỉ ở staging sau đúng approval. Nếu gate M0 hoặc adapter thất bại, xử lý nguyên nhân trước cutover. Terraform serverless đề xuất nằm trong stack/state Tokyo riêng, không đổi provider/state Sydney tại chỗ; IaC chỉ tạo sau khi bắt đầu implementation.

# Điều kiện nghiệm thu

- Mỗi route trong manifest có parity test hoặc thay đổi contract đã duyệt, gồm quyền owner/user/public, parser limits và error handling.

- Auth contract không yếu đi, logout/revoke có hiệu lực ở request mới; không log tokens/PII/raw exceptions.

- Sau mutation thành công, hai environments từng cache bản cũ đều trả phiên bản mới ở request mới; cache miss/cold start không đổi kết quả.

- Import 25 MB hoàn tất atomic hoặc thất bại không để dữ liệu dở; duplicate jobs không nhân đôi domain writes; export giữ schema/bytes hợp lệ.

- Report limiter dùng chung khi scale; timeout/retry semantics không tạo lời hứa exactly-once không thể bảo đảm.

- Response-byte/timeout budgets, peak-load target và ngưỡng rollback có số đo được duyệt trước cutover; không còn input sizing giả định chưa kiểm chứng.

- Security và QA reviewer phê duyệt implementation, không còn Critical/High chưa xử lý; human approval riêng cho mọi external change.

- Tổng cost projection đáp ứng $20 và Free plan/credits được xác minh. Render production được giữ tới migration acceptance.

# Việc còn phải xác minh trước triển khai

Không còn câu hỏi về DB tier/region, public network, mức request/tháng hay độ mới dữ liệu. Cần duyệt toàn bộ phương án đề xuất này, đặc biệt luồng bulk thay đổi frontend/API.

Các dữ liệu cần đo trong bước đầu: peak requests/concurrency, response bytes, cold/warm duration, connections/ops hiện có, transaction 25 MB trên M0 tương đương và headroom tổng tài khoản. Đây là gate triển khai; chưa có bằng chứng chúng đã đạt.

Các quyết định khi thiết kế chi tiết trước implement: tên path/schema bulk, adapter version và consistency mechanism cụ thể. Nếu kết quả nghiên cứu làm đổi bảo đảm atomicity/freshness hoặc chi phí vượt budget, quay lại duyệt phương án trước tiếp tục.

# Kiểm tra đã thực hiện

Đã rà soát tĩnh 34 route/controllers/services/models và đối chiếu tài liệu chính thức AWS/MongoDB; đã tính mô hình chi phí tham chiếu bằng script. Chỉ lưu brief và tài liệu kiểm kê, chưa sửa mã nguồn/IaC.

Backend/frontend tests, build, Terraform checks, cloud integration/load tests và account/credit/spend verification: NOT RUN vì đang lập kế hoạch, chưa có implementation hoặc ủy quyền cloud. Các script/test có tác động DB phải được đọc và phê duyệt theo repository policy trước chạy.
