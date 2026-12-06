# Kiến trúc AWS staging và cách review trên Console

Sơ đồ mô tả **thiết kế serverless trong Terraform**, đối chiếu ngày 06/12/2026 với `infra/terraform/staging/` và `deploy/codebuild/`. Đây không phải bản kiểm kê tài nguyên đang chạy: thiết kế này **chưa được plan hay apply** trên AWS. Tài liệu không xác nhận Terraform đã apply thành công hay ứng dụng đã hoạt động. Account được ký hiệu `<ACCOUNT_ID>`; giá trị thật lấy từ môi trường đã duyệt, không ghi vào tài liệu.

Region chính: **Asia Pacific (Sydney), `ap-southeast-2`**. CloudFront và IAM là dịch vụ global; chứng chỉ frontend nằm ở **N. Virginia, `us-east-1`**, chứng chỉ API nằm ở **Sydney**. Database staging (Atlas M0) hiện vẫn ở **Tokyo** và có thể chuyển sang Sydney sau. Giữ Render production hoạt động riêng trong lúc nghiệm thu staging.

Staging **không còn** EC2, Elastic IP, EBS, VPC/subnet/route table/internet gateway/security group, ECR, Docker/Caddy, SSM Session Manager hay secret env-file `/examtopics/staging/api-environment`.

## 1. Luồng truy cập của người dùng

Mũi tên liền biểu diễn luồng truy cập/dữ liệu; mũi tên nét đứt biểu diễn DNS hoặc quan hệ cấu hình.

```mermaid
flowchart TB
    USER["Trình duyệt người dùng"]
    DNS["Cloudflare DNS only<br/>Zone finbert.ngo"]
    ATLAS["MongoDB Atlas M0 staging<br/>Tokyo, TLS qua internet<br/>Ngoài Terraform root này"]
    GOOGLE["Google OAuth staging<br/>Ngoài Terraform root này"]

    subgraph AWS["AWS account &lt;ACCOUNT_ID&gt;"]
        subgraph GLOBAL["Global"]
            CF["CloudFront distribution<br/>staging.examtopics.finbert.ngo"]
            FN["CloudFront Function<br/>Rewrite SPA routes"]
            HEADERS["Response headers policy<br/>CSP Report-Only, HSTS, DENY framing"]
        end
        subgraph VIRGINIA["us-east-1 - N. Virginia"]
            ACMFE["ACM certificate<br/>frontend"]
        end
        subgraph SYDNEY["ap-southeast-2 - Sydney"]
            S3WEB["S3 private bucket<br/>React build và dữ liệu public"]
            ACMAPI["ACM certificate<br/>staging.api.examtopics.finbert.ngo"]
            DOMAIN["API Gateway custom domain<br/>REGIONAL, TLS_1_2"]
            HTTPAPI["HTTP API, stage $default<br/>Throttle 2 rps, burst 5<br/>execute-api endpoint tắt"]
            APIFN["Lambda examtopics-staging-api<br/>alias live, arm64, 512 MB"]
            SECRET["Secrets Manager<br/>/examtopics/staging/runtime"]
            S3BULK["S3 private bucket bulk<br/>imports/, xóa sau 1 ngày"]
            SQS["SQS examtopics-staging-bulk"]
            DLQ["SQS DLQ<br/>examtopics-staging-bulk-dlq"]
            WORKER["Lambda examtopics-staging-bulk-worker<br/>alias live, arm64, 1024 MB"]
        end
    end

    USER -. "Tra cứu hostname" .-> DNS
    DNS -. "staging.examtopics: CNAME" .-> CF
    DNS -. "staging.api.examtopics: CNAME tới api_domain_target" .-> DOMAIN
    USER -->|"HTTPS frontend"| CF
    CF -->|"OAC ký SigV4 qua HTTPS"| S3WEB
    ACMFE -. "Chứng chỉ frontend" .-> CF
    FN -. "Viewer request ở default behavior" .-> CF
    HEADERS -. "Gắn vào cả hai cache behaviors" .-> CF
    USER -->|"HTTPS API"| DOMAIN
    ACMAPI -. "Chứng chỉ API" .-> DOMAIN
    DOMAIN -->|"API mapping"| HTTPAPI
    HTTPAPI -->|"Route $default, payload 2.0"| APIFN
    SECRET -. "Đọc JSON 5 key lúc cold start" .-> APIFN
    SECRET -. "Đọc lúc cold start" .-> WORKER
    APIFN -->|"TLS, cross-region"| ATLAS
    APIFN -->|"HTTPS"| GOOGLE
    APIFN -->|"Tạo presigned POST"| S3BULK
    USER -->|"Upload presigned POST"| S3BULK
    APIFN -->|"SendMessage job"| SQS
    SQS -->|"Event source mapping<br/>batch 1, tối đa 2"| WORKER
    WORKER -->|"Đọc file import"| S3BULK
    WORKER -->|"Transaction, TLS"| ATLAS
    SQS -->|"Sau 5 lần thất bại"| DLQ
```

Đọc luồng theo ba đường riêng:

1. **Mở frontend:** trình duyệt gọi CloudFront; CloudFront lấy file từ S3 private bằng OAC. JavaScript React chạy trong trình duyệt.
2. **Gọi API:** JavaScript gọi `https://staging.api.examtopics.finbert.ngo`; Cloudflare trả CNAME tới target regional của custom domain; API Gateway (stage `$default`, có throttle) gọi Lambda API qua alias `live`. API Gateway không có CORS hay authorizer; Express giữ CORS, Origin gate và xác thực. CloudFront không proxy API.
3. **Bulk import:** API cấp presigned POST; trình duyệt upload thẳng vào bucket bulk (CORS chỉ POST từ origin frontend; CSP `connect-src` cho phép origin S3 bulk); API đưa job vào SQS; worker xử lý từng message, ghi MongoDB trong transaction. Message lỗi 5 lần chuyển vào DLQ.

Cloudflare chỉ trả lời DNS (DNS only), không nằm trên đường HTTP. Hostname API, redirect URI Google và `REACT_APP_BACKEND_URL` giữ nguyên so với thiết kế EC2 trước đây, nên session cookie vẫn same-site. Lambda không chạy trong VPC và không có egress IP cố định, vì vậy allowlist của **project Atlas staging** là `0.0.0.0/0` (TLS + xác thực database). Lambda ở Sydney gọi Atlas ở Tokyo: mỗi round trip ước tính 100+ ms, cần đo thực tế.

## 2. Release, secrets và monitoring

Các kết nối dưới đây không phải đường đi của mỗi request người dùng.

```mermaid
flowchart LR
    GITHUB["GitHub develop<br/>Webhook hoặc Start build"]
    OPERATOR["Operator được cấp quyền<br/>Ghi secret value, rollback alias"]
    MONITOR["CLI profile staging-monitor<br/>Quyền đọc billing và credits"]

    subgraph AWS["AWS account &lt;ACCOUNT_ID&gt;"]
        BILLING["Free Tier và Cost Explorer<br/>Thông tin account, không phải runtime"]
        BUDGET["AWS Budget 20 USD mỗi tháng<br/>Chỉ tạo khi có budget_alert_email"]
        subgraph SYDNEY["ap-southeast-2"]
            CB["CodeBuild<br/>Không privileged, không Docker"]
            CTRL["S3 release-control<br/>Lock và state.json"]
            APIFN["Lambda API<br/>versions + alias live"]
            WORKER["Lambda worker<br/>versions + alias live"]
            WEB["Private S3 frontend bucket"]
            SECRET["Secrets Manager<br/>/examtopics/staging/runtime"]
            LOGS["CloudWatch Logs<br/>Lambda và access log API, 7 ngày"]
            ALARMS["CloudWatch alarms<br/>API Errors alias live, DLQ visible > 0"]
            DLQ["SQS DLQ"]
        end
    end
    EMAIL["Email cảnh báo ngân sách"]

    GITHUB -->|"Source"| CB
    CB -->|"1. package_backend.py tạo ZIP"| CB
    CB -->|"2. update-function-code --publish<br/>3. update-alias live"| APIFN
    CB -->|"Cùng ZIP, sau API"| WORKER
    CB -->|"4. GET /health/readiness"| APIFN
    CB -->|"5. Upload assets rồi index.html"| WEB
    CB -->|"Lock có điều kiện, release record"| CTRL
    OPERATOR -->|"put-secret-value từ file 0600"| SECRET
    OPERATOR -. "Rollback: update-alias về version trước<br/>cần phê duyệt" .-> APIFN
    APIFN --> LOGS
    WORKER --> LOGS
    APIFN -->|"Errors"| ALARMS
    DLQ -->|"ApproximateNumberOfMessagesVisible"| ALARMS
    MONITOR -->|"Đọc plan, credits và chi phí"| BILLING
    BILLING -. "Account cost trước credits" .-> BUDGET
    BUDGET -->|"Actual 25/50/75/100%; forecast 100%"| EMAIL
```

Terraform tạo hai function từ ZIP bootstrap (`lambda_package_path`, `lambda_package_sha256`) với `publish = true`, rồi bỏ qua code và version của alias. Sau đó CodeBuild sở hữu release: API trước, worker sau; nếu bất kỳ bước nào hoặc readiness (12 lần, cách 5 giây) thất bại, mọi alias đã chuyển quay về version trước, frontend không publish và lock được giữ để operator xử lý. Release record lưu `api_version`, `worker_version`, `package_sha256`.

Runtime secret là JSON với đúng 5 key (`MONGO_URI`, `JWT_SECRET`, `SESSION_SECRET`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`); Terraform chỉ tạo metadata, operator ghi value riêng. Environment của function chỉ chứa cấu hình không bí mật (`NODE_ENV`, `FRONTEND_URL`, `RUNTIME_SECRET_ID`, `BULK_BUCKET`, `BULK_QUEUE_URL`; API thêm `GOOGLE_CALLBACK_URL`, `MONGO_MAX_POOL_SIZE=2`); `TRUST_PROXY` không đặt.

Hai alarm **không gắn SNS/email action**, chỉ hiển thị trạng thái. Budget là cảnh báo, không phải hard spending cap; throttle của stage là giới hạn cứng duy nhất của chi phí theo request.

## 3. Bản đồ review trên AWS Console

Đăng nhập đúng staging account. Với dịch vụ regional chọn Sydney; riêng ACM frontend chọn N. Virginia. Tên và thiết lập dưới đây là **giá trị mong đợi sau apply**, không khẳng định tài nguyên đã tồn tại. Nếu cần ID được AWS sinh ra, đối chiếu Terraform outputs sau apply.

| Thành phần | Console / region | Tên hoặc output để tìm | Điểm cần đối chiếu |
| --- | --- | --- | --- |
| Custom domain API | API Gateway → Custom domain names / Sydney | `staging.api.examtopics.finbert.ngo`, output `api_domain_target` | REGIONAL, TLS 1.2, chứng chỉ ACM Sydney đúng ARN; API mapping tới API `examtopics-staging`, stage `$default` |
| HTTP API | API Gateway → APIs / Sydney | `examtopics-staging`, output `api_url` | Một route `$default` → integration Lambda alias `live`, payload 2.0, timeout 30 s; default execute-api endpoint **disabled**; không CORS/authorizer |
| Stage | API Gateway → Stages / Sydney | `$default` | Throttle rate 2, burst 5; access log tới `/aws/apigateway/examtopics-staging`, không có IP/user agent |
| Lambda API | Lambda → Functions / Sydney | `examtopics-staging-api`, output `lambda_function_names.api` | arm64, `nodejs26.x`, handler `lambda.handler`, 512 MB, 29 s, không VPC, concurrency unreserved theo default; alias `live` (output `lambda_release_alias`) trỏ version mong đợi |
| Lambda worker | Lambda → Functions / Sydney | `examtopics-staging-bulk-worker`, output `lambda_function_names.worker` | arm64, handler `bulkWorker.handler`, 1024 MB, 120 s; trigger SQS qua alias `live`, batch 1, ReportBatchItemFailures, max concurrency 2 |
| Lambda IAM | IAM → Roles / Global | `examtopics-staging-api`, `examtopics-staging-bulk-worker`, inline policy `runtime` | Trust chỉ Lambda trong account; quyền least privilege per function; statements S3 có điều kiện `s3:ResourceAccount`; chỉ đọc đúng runtime secret |
| Bucket bulk | S3 / Sydney | `examtopics-staging-bulk-<ACCOUNT_ID>`, output `bulk_bucket` | Block Public Access cả 4, owner-enforced, versioning, SSE-S3, chỉ TLS; lifecycle 1 ngày cho `imports/` kể cả noncurrent; CORS chỉ POST từ origin frontend; không `force_destroy` |
| SQS | SQS / Sydney | `examtopics-staging-bulk`, `examtopics-staging-bulk-dlq`; outputs `bulk_queue_url`, `bulk_dlq_url` | Visibility 360 s, retention 1 ngày, SSE, `maxReceiveCount` 5; DLQ giữ 14 ngày, redrive allow chỉ từ queue chính |
| Secrets Manager | Secrets Manager / Sydney | `/examtopics/staging/runtime`, output `runtime_secret_arn` | Terraform chỉ tạo metadata, recovery window 7 ngày; value do operator ghi. Review metadata, không chụp/copy giá trị bí mật |
| CloudWatch Logs | CloudWatch → Log groups / Sydney | `/aws/lambda/examtopics-staging-api`, `/aws/lambda/examtopics-staging-bulk-worker`, `/aws/apigateway/examtopics-staging` | Retention 7 ngày (input `log_retention_days`) |
| CloudWatch alarms | CloudWatch → Alarms / Sydney | `examtopics-staging-api-errors`, `examtopics-staging-bulk-dlq` | `AWS/Lambda Errors` của `examtopics-staging-api:live`; DLQ `ApproximateNumberOfMessagesVisible` > 0; không có notification action |
| ACM API | Certificate Manager / **Sydney** | Certificate cho `staging.api.examtopics.finbert.ngo` | Terraform tạo (`aws_acm_certificate.api`), DNS validation qua record Cloudflare do Terraform quản lý, `ISSUED`, In use bởi custom domain |
| S3 frontend | S3, bucket ở Sydney | `examtopics-staging-web-<ACCOUNT_ID>`, output `frontend_bucket` | Block Public Access bật cả 4; versioning; SSE-S3; chỉ CloudFront distribution đúng được GetObject; bắt buộc TLS |
| CloudFront | CloudFront → Distributions / Global | Alias `staging.examtopics.finbert.ngo`, output `frontend_distribution_id` | Origin là S3 REST regional endpoint, dùng OAC; redirect HTTP→HTTPS; chứng chỉ đúng ARN |
| Cache và route frontend | CloudFront → Distribution behaviors / Global | Default và `/assets/*`; function `examtopics-staging-frontend-route` | Default dùng CachingDisabled và viewer-request function; `/assets/*` dùng CachingOptimized và compression; cả hai dùng custom headers policy |
| Headers frontend | CloudFront → Policies / Global | `examtopics-staging-frontend-headers` | CSP Report-Only cho API staging và origin S3 bulk trong `connect-src`, HSTS, frame DENY, nosniff; không hiểu nhầm CSP đã được enforce |
| ACM frontend | Certificate Manager / **us-east-1** | Certificate cho `staging.examtopics.finbert.ngo` | Terraform tạo (`aws_acm_certificate.frontend`), DNS validation qua record Cloudflare do Terraform quản lý, `ISSUED`, In use bởi CloudFront |
| CodeBuild | CodeBuild → Build projects / Sydney | Project develop theo [codebuild-develop.md](codebuild-develop.md) | Privileged mode tắt; env `API_FUNCTION_NAME`, `WORKER_FUNCTION_NAME`, `API_READINESS_URL`; không còn `ECR_REPOSITORY_URL`, `API_INSTANCE_ID`; deploy role chỉ có quyền Lambda trên hai function/alias `live` và S3 |
| Budget | Billing and Cost Management → Budgets / Account | `examtopics-staging-monthly`, nếu bật | USD 20/month; exclude credits/refunds; 4 actual alerts + 1 forecast alert |
| Account plan và credits | Billing and Cost Management / Account | Free Tier và Cost Explorer | FREE, ACTIVE, ngày hết hạn, credits ≥USD 20; tổng chi phí trước credits và thời điểm báo cáo |

CloudFront giữ `PriceClass_100`; origin ở Sydney không có nghĩa frontend được phục vụ từ mọi edge location châu Á/Úc. Xem phạm vi tại [AWS PriceClass](https://docs.aws.amazon.com/cdk/api/v2/docs/aws-cdk-lib.aws_cloudfront.PriceClass.html?lang=python).

## 4. Thành phần nào Terraform quản lý?

| Nhóm | Terraform root này quản lý | Cần operator chuẩn bị/triển khai riêng |
| --- | --- | --- |
| API | HTTP API, integration, route `$default`, stage + throttle, access log group, custom domain + API mapping, Lambda permission | Không: ACM và các record Cloudflare (validation, `staging.api` → `api_domain_target`) đều do Terraform tạo; chỉ cần `CLOUDFLARE_API_TOKEN` và `cloudflare_zone_id` |
| Compute | Hai Lambda function từ ZIP bootstrap, alias `live`, log groups, IAM roles + inline policies, event source mapping SQS | Build ZIP bootstrap (`package_backend.py`) và SHA-256; các release sau qua CodeBuild hoặc thủ công |
| Bulk import | Bucket bulk (versioning, encryption, BPA, ownership, lifecycle, CORS, policy), SQS queue + DLQ + redrive allow policy | Theo dõi và xử lý DLQ (redrive/xóa cần phê duyệt) |
| Frontend | S3 và bucket policies, CloudFront distribution/OAC/function/headers | React build và upload assets/index.html |
| Secrets | Metadata `/examtopics/staging/runtime` | Secret value JSON 5 key và secret version |
| Database và Google | Không tạo Atlas hoặc Google resources | Atlas staging (Tokyo)/user/allowlist `0.0.0.0/0` cho project staging, OAuth callback |
| Monitoring | Alarm API Errors, alarm DLQ; Budget khi bật input | Đọc Free Tier/credits/spend; notification hoặc HTTP monitoring nếu sau này có đề xuất riêng |
| Release pipeline | Không quản lý | CodeBuild project, GitHub connection, service/monitor/deploy roles, release-control bucket, logs/KMS theo [codebuild-develop.md](codebuild-develop.md) |
| Quyền operator | Lambda runtime roles ở trên | Các CLI profiles `staging-plan`, `staging-monitor`, deployment và publisher |

Không có VPC, EC2, Elastic IP, NAT Gateway, ALB/NLB, ECR, Route 53 hosted zone, RDS, ECS/EKS hay remote Terraform backend trong root này. Không cần tạo thêm các dịch vụ đó để sơ đồ “đủ thành phần”. Terraform state đang local; giữ an toàn state và worktree, không commit state hoặc tự di chuyển backend.

## 5. Thứ tự review và điều kiện sẵn sàng

1. **Trước apply:** review plan, account/region, IAM, Free plan/credits, chi phí, hai chứng chỉ ACM và việc runtime `nodejs26.x` có sẵn ở Sydney. Với staging EC2 cũ, review rằng việc xóa EC2/EIP chỉ xảy ra sau khi DNS API đã đổi sang CNAME (xem [hướng dẫn](huong-dan-deploy-aws.md) mục 4.4). Đọc [cost estimate](aws-staging-costs.md) và [approval policy](../policies/aws-deployment-approval.md).
2. **Sau apply:** review custom domain → HTTP API/stage → Lambda/alias/IAM → secret metadata → bucket bulk/SQS/DLQ → S3/CloudFront → logs/alarms. Chưa có app chạy chỉ vì infrastructure đã được tạo: API trả 503 cho tới khi có secret value.
3. **Sau secret, Atlas, DNS và release:** review Cloudflare records, HTTPS ở cả hai hostname, `/health/readiness`, frontend routes, OAuth, MongoDB transactions và bulk import lớn hơn 4 MB theo [runbook](aws-staging-runbook.md).
4. **Sau nghiệm thu:** theo dõi Errors/throttle, DLQ, latency tới Atlas Tokyo, chi phí trước credits và credits còn lại.

Console review không yêu cầu sửa cấu hình. Với tài nguyên Terraform quản lý, thay đổi trong Console có thể tạo drift; đề xuất thay đổi qua code và saved plan được review. Ngoại lệ có chủ đích là code và version alias của Lambda, do CodeBuild quản lý. Mọi thao tác thay đổi AWS/Cloudflare/Atlas/Google, kể cả chuyển alias để rollback, cần phê duyệt riêng theo phạm vi; sơ đồ này không phải phê duyệt deployment.

Nguồn đối chiếu: [Terraform staging](../../infra/terraform/staging), [CodeBuild release](../../deploy/codebuild), [runbook](aws-staging-runbook.md), [cost guardrails](../policies/aws-cost-guardrails.md). Tài liệu không đọc state/tfvars và không thực hiện AWS calls để kiểm kê live.
