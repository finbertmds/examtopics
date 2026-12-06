# Hướng dẫn triển khai ExamTopics lên AWS

Tài liệu tiếng Việt để triển khai staging lần đầu, cập nhật phiên bản, kiểm tra lỗi, rollback và chuẩn bị production. Mô hình là frontend React trên S3 private + CloudFront, API Express chạy **serverless** trên API Gateway HTTP API + Lambda (alias `live`), bulk import qua S3 + SQS + Lambda worker, MongoDB Atlas và Google ở bên ngoài AWS. Tất cả ở **Sydney (`ap-southeast-2`)**, trừ CloudFront/IAM (global) và chứng chỉ frontend (`us-east-1`).

Trạng thái ngày 06/12/2026: thiết kế serverless mới chỉ có trong code local (`infra/terraform/staging/`, `deploy/codebuild/`). **Chưa plan hay apply trên AWS.** Staging EC2/Docker/Caddy trước đây sẽ bị plan mới thay thế. Mỗi lần triển khai vẫn phải kiểm tra lại target, quyền, credits và phiên bản release.

Tài liệu chỉ dùng tên biến và domain minh họa `example.com`. Không lưu account ID, địa chỉ IP, resource ID, ARN, version ID, secret value, credential hoặc đường dẫn máy cá nhân thật. Các giá trị vận hành được lấy từ môi trường đã duyệt và lưu riêng. Không copy thông tin production vào tài liệu chia sẻ.

Mỗi release backend là **một ZIP** (`deploy/codebuild/package_backend.py`) dùng cho cả hai function:

| Function | Handler | Vai trò |
| --- | --- | --- |
| `examtopics-staging-api` | `lambda.handler` | Express API sau HTTP API, 512 MB, timeout 29 s |
| `examtopics-staging-bulk-worker` | `bulkWorker.handler` | Xử lý bulk import từ SQS, 1024 MB, timeout 120 s |

Mỗi lần publish tạo một **Lambda version bất biến** cho mỗi function; alias `live` trỏ tới version đang phục vụ. Rollback là chuyển alias về version trước, không build lại. Terraform chỉ tạo function từ ZIP bootstrap và sau đó bỏ qua code/alias version; CodeBuild (hoặc operator thủ công ở mục 8) sở hữu các release sau.

## 1. Chọn đúng quy trình

| Nhu cầu | Thực hiện |
| --- | --- |
| Dựng staging mới hoàn toàn | Mục 2–12 theo thứ tự |
| Chuyển staging EC2 cũ sang serverless | Mục 2–12, nhưng apply **hai giai đoạn** theo mục 4.4: tạo serverless và đổi DNS API sang CNAME trước, rồi mới apply plan xóa EC2/EIP/VPC/ECR |
| Chỉ cập nhật source trên staging đang chạy | Ưu tiên CodeBuild (mục 13.1). Nếu thủ công: nạp biến local ở mục 2, kiểm tra mục 3, lấy outputs mục 5, build mục 7, publish Lambda mục 8, kiểm tra mục 9, publish frontend mục 12 |
| Chỉ đổi secret backend | Ghi version secret mới theo mục 6, rồi xem mục 10 về việc Lambda nạp lại secret. Không build/publish frontend |
| Chỉ đổi Terraform | Plan → review → phê duyệt → apply đúng saved plan; không tự publish app |
| Rollback ứng dụng | Mục 16: chuyển alias `live` về version trước, cần phê duyệt riêng |
| Xóa toàn bộ staging | Mục 17: chọn Terraform nếu còn state đúng; Console khi tháo dỡ thủ công. Cả hai cần cleanup tài nguyên ngoài Terraform |
| Chuyển production sang AWS | Đọc mục 15 trước; đây là dự án riêng, chưa có production Terraform root sẵn |

Không paste toàn bộ tài liệu vào terminal. Chạy từng khối, đọc kết quả rồi mới tiếp tục. Các khối tạo/sửa tài nguyên, publish, chuyển alias, ghi secret, DNS, Atlas và rollback là thao tác thay đổi môi trường, **mỗi thao tác cần phê duyệt riêng, rõ ràng của người vận hành** theo [deployment policy](../policies/aws-deployment-approval.md). Tài liệu này không phải sự phê duyệt hay một script tự động chạy.

## 2. Hiểu nơi chạy và quyền truy cập

| Nơi chạy | Công việc |
| --- | --- |
| Máy local, ví dụ Mac | Terraform, build/test source, đóng gói ZIP Lambda, publish Lambda version và S3 khi chạy thủ công |
| Cloudflare Console | Tạo/thu hồi API token có hạn dùng (Zone → DNS, chỉ zone `finbert.ngo`) và kiểm tra record; bốn record staging do Terraform tạo |
| Atlas và Google Cloud Console | Database/user/allowlist staging; OAuth client |
| AWS Console | Review tài nguyên, ghi secret value (hoặc CLI ở mục 6), xem Lambda versions/alias, logs, alarms |
| CodeBuild | Release tự động từ `develop` (mục 13.1) |

Không còn host EC2, Docker, Caddy hay Session Manager trong staging. Không có thao tác nào cần SSH hoặc shell trên máy chủ.

Tách các profile monitoring, planning, provisioning và publication. Monitoring có `freetier:GetAccountPlanState`, `ce:GetCostAndUsage`; planning không có quyền deployment. Publisher thủ công chỉ được dùng các quyền giống deploy role của CodeBuild (`deploy/codebuild/iam/deploy-permissions.json`): `lambda:UpdateFunctionCode/PublishVersion/GetFunction/GetFunctionConfiguration` trên hai function và versions, `lambda:GetAlias/UpdateAlias` trên `<function>:live`, và ghi vào S3 frontend của môi trường được duyệt. Quyền ghi secret value thuộc operator được cấp quyền cho đúng secret đó.

Các khối local dùng **Bash**. Mở một terminal dành cho deployment:

```bash
bash
umask 077
set +x
set -o pipefail
unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN AWS_SECURITY_TOKEN
unset AWS_PROFILE AWS_DEFAULT_PROFILE AWS_ROLE_ARN AWS_WEB_IDENTITY_TOKEN_FILE
```

Lần đầu nhập các giá trị thật bằng prompt; các lần sau source file ở mục 2.2 trước rồi bỏ qua những prompt đã có giá trị. Không gõ dấu `<...>` hay dấu `\<...>`:

```bash
[[ -n ${PROJECT_ROOT:-} ]] || read -r -p 'Đường dẫn checkout chứa Terraform đã review: ' PROJECT_ROOT
[[ -n ${TF_ROOT:-} ]] || read -r -p 'Đường dẫn Terraform root staging: ' TF_ROOT
[[ -n ${TFVARS_FILE:-} ]] || read -r -p 'Đường dẫn file input riêng của operator: ' TFVARS_FILE
[[ -n ${ACCOUNT_ID:-} ]] || read -r -p 'AWS account ID được duyệt: ' ACCOUNT_ID
[[ -n ${MONITOR_PROFILE:-} ]] || read -r -p 'Profile monitoring: ' MONITOR_PROFILE
[[ -n ${PLAN_PROFILE:-} ]] || read -r -p 'Profile read-only planning: ' PLAN_PROFILE
[[ -n ${DEPLOY_PROFILE:-} ]] || read -r -p 'Profile provisioning được cấp quyền riêng: ' DEPLOY_PROFILE
[[ -n ${PUBLISH_PROFILE:-} ]] || read -r -p 'Profile publication Lambda/S3: ' PUBLISH_PROFILE
REGION='ap-southeast-2'
ACM_REGION='us-east-1'
cd "${PROJECT_ROOT}"
```

`TF_ROOT` phải chứa code đã review, không phải checkout cũ còn region khác. Có thể dùng input riêng từ checkout khác bằng `-var-file`, nhưng sau apply phải tiếp tục dùng **cùng Terraform root và state**. Biến chỉ tồn tại trong shell hiện tại; đóng terminal sẽ mất biến chưa lưu. Dùng mục 2.1–2.3 để lưu/nạp metadata.

Theo `AGENTS.md`, agent không được mở/print `.env`, `*.tfvars`, `*.tfstate`, private key hoặc credential files. Những lệnh Terraform trong tài liệu là thao tác operator tự thực hiện sau phê duyệt; không yêu cầu gửi các file đó cho agent.

### 2.1. Lưu biến thao tác vào file env riêng

Chỉ lưu metadata cần tái sử dụng: đường dẫn, tên profile, account/region, outputs, Lambda version, SHA-256 của ZIP và secret **ARN/Version ID**. Không lưu AWS access keys/session tokens, passwords, JWT/session secrets, Google client secret hoặc secret payload vào file này; không dump `env`, `printenv`, `export -p` hay toàn bộ shell. Tên profile được giữ lại nhưng phiên đăng nhập AWS hết hạn vẫn phải đăng nhập lại.

| Nơi chạy | File do operator quản lý | Nội dung |
| --- | --- | --- |
| Local, Bash | `$HOME/.config/examtopics/staging.local.env` | Đường dẫn Terraform/input/artifacts, profile names, outputs và metadata release |

File context là **Bash-sourceable env**, không phải Terraform `*.tfvars`. Dùng `printf %q` để bảo toàn khoảng trắng, dấu nháy, `$` và ký tự đặc biệt khi source. Không dùng context staging cho production. File nằm ngoài repo, thư mục quyền 700/file 600; agent không đọc các file env thật này.

Trong **mỗi Bash session cần lưu biến**, định nghĩa hàm dưới một lần. Hàm chỉ ghi allowlist; không gọi AWS.

```bash
save_deploy_context() (
  set -e
  set +u
  set +x
  umask 077

  local context_file context_dir context_tmp context_key
  local -a context_keys
  case "${1:-}" in
    local)
      context_dir="${HOME}/.config/examtopics"
      context_file="${context_dir}/staging.local.env"
      context_keys=(PROJECT_ROOT TF_ROOT TFVARS_FILE ACCOUNT_ID REGION ACM_REGION
        MONITOR_PROFILE PLAN_PROFILE DEPLOY_PROFILE PUBLISH_PROFILE
        FRONTEND_BUCKET FRONTEND_URL API_URL API_DOMAIN_TARGET CF_DOMAIN CF_ID
        SECRET_ARN SECRET_VERSION_ID API_FUNCTION_NAME WORKER_FUNCTION_NAME
        RELEASE_ALIAS BULK_BUCKET BULK_QUEUE_URL BULK_DLQ_URL
        REVIEWED_COMMIT RELEASE_STORE RELEASE RELEASE_DIR LAMBDA_ZIP PACKAGE_SHA256
        API_VERSION WORKER_VERSION PREVIOUS_API_VERSION PREVIOUS_WORKER_VERSION
        DESTROY_DIR)
      ;;
    *) echo 'Dùng: save_deploy_context local' >&2; return 1 ;;
  esac

  mkdir -p "${context_dir}"
  chmod 700 "${context_dir}"
  context_tmp="$(mktemp "${context_file}.tmp.XXXXXX")"
  trap 'rm -f "${context_tmp}"' EXIT
  for context_key in "${context_keys[@]}"; do
    if [[ -n ${!context_key} ]]; then
      printf '%s=%q\n' "${context_key}" "${!context_key}" >> "${context_tmp}"
    fi
  done
  chmod 600 "${context_tmp}"
  mv -f "${context_tmp}" "${context_file}"
)
```

Sau khi nhập biến local ở mục 2, lưu ngay:

```bash
save_deploy_context local
```

Hàm chụp các biến hiện có, không tự merge file cũ. Khi quay lại từ session mới, **source file trước khi sửa/lưu** để không làm mất các biến chưa nạp. Không chạy hàm trong shell trống để ghi đè context đã có. Chạy lại hàm sau mỗi lần thay đổi giá trị muốn giữ; không chỉ lưu lần đầu.

### 2.2. Lần sau trên local: source thay cho nhập lại

Mở Bash dành cho deploy, chạy phần `umask`, tắt tracing và unset ambient AWS credentials ở đầu mục 2, rồi nạp **file do chính operator tạo và kiểm soát**:

```bash
source "${HOME}/.config/examtopics/staging.local.env"
: "${PROJECT_ROOT:?Thiếu PROJECT_ROOT}" "${TF_ROOT:?Thiếu TF_ROOT}"
: "${TFVARS_FILE:?Thiếu TFVARS_FILE}" "${ACCOUNT_ID:?Thiếu ACCOUNT_ID}"
cd "${PROJECT_ROOT}"
```

Nếu file chưa có, dùng prompt lần đầu. `source` chạy shell code nên không source file từ nguồn không tin cậy hoặc file người khác có thể sửa. Không tự source qua `.bashrc`/`.zshrc` để tránh vô tình dùng staging ở terminal khác. Metadata không cần `export` hàng loạt: các lệnh AWS trong tài liệu truyền profile/region rõ ràng, frontend build truyền URLs ở đúng command.

Sau source, kiểm tra lại target và quyền ở mục 3; refresh outputs mục 5 khi hạ tầng/domain đổi rồi lưu lại. Release ID, reviewed commit, Lambda versions, SHA-256 và secret version là **ảnh chụp lần trước**, không tự đại diện release mới. Source file không phải deployment approval và không chứng minh target còn đúng. Hàm lưu không được giữ qua session; chạy lại khối định nghĩa ở mục 2.1 trước khi cần lưu tiếp.

### 2.3. Khi nào cần lưu lại

| Sau bước | Lệnh / việc cần làm |
| --- | --- |
| Mục 2: nhập đường dẫn và profiles local | `save_deploy_context local` |
| Mục 4: build ZIP bootstrap | Lưu `LAMBDA_ZIP`, `PACKAGE_SHA256`; ghi SHA vào tfvars riêng (không commit) |
| Mục 5: lấy/refresh Terraform outputs | `save_deploy_context local` |
| Mục 6: ghi secret version | Gán `SECRET_VERSION_ID` từ metadata của version được duyệt rồi lưu |
| Mục 7–8: tạo release, publish Lambda versions | `save_deploy_context local`; giữ `PREVIOUS_*_VERSION` để rollback, không ghi đè record của release trước |
| Mục 17: chọn thư mục lưu destroy plan | `save_deploy_context local`; không lưu approval, hash đã duyệt hoặc coi saved path là quyền destroy |

File context phục vụ nhập lại nhanh; release record ở mục 16 vẫn phải giữ lịch sử release/rollback. Không lưu `COST_START`/`COST_END`, kết quả credits/spend, AWS credentials hay approval vào context; tính/kiểm tra mới mỗi lần. Không lưu `DESTROY_PLAN`: suy ra lại từ metadata đã kiểm tra.

## 3. Kiểm tra account Free plan và chi phí

Với mỗi profile, xác minh `sts get-caller-identity` trả đúng account. Ví dụ với monitoring:

```bash
aws sts get-caller-identity \
  --profile "${MONITOR_PROFILE}" --region "${REGION}" --no-cli-pager

aws freetier get-account-plan-state \
  --profile "${MONITOR_PROFILE}" --region us-east-1 --no-cli-pager
```

Chỉ tiếp tục khi đúng account, `FREE`, `ACTIVE`, chưa hết hạn, credits còn ít nhất USD 20. Không nâng Paid, không bật tính năng gây tự động nâng plan. Quyền bị từ chối phải được review; không fallback sang profile full access.

Lấy khoảng thời gian hiện tại theo UTC cho billing, rồi đọc chi phí trước credits/refunds:

```bash
COST_START="$(date -u +%Y-%m-01)"
COST_END="$(python3 -c 'from datetime import datetime,timedelta,timezone; print((datetime.now(timezone.utc)+timedelta(days=1)).date().isoformat())')"
date -u '+Checked at: %Y-%m-%d %H:%M:%S UTC'
aws ce get-cost-and-usage \
  --profile "${MONITOR_PROFILE}" --region us-east-1 \
  --time-period "Start=${COST_START},End=${COST_END}" \
  --granularity MONTHLY --metrics UnblendedCost \
  --filter '{"Not":{"Dimensions":{"Key":"RECORD_TYPE","Values":["Credit","Refund"]}}}' \
  --no-cli-pager
```

Xem `ResultsByTime[].Total.UnblendedCost.Amount`, currency và cờ `Estimated`. `End` là ngày không bao gồm; dữ liệu có thể trễ hơn 24 giờ. Ghi lại thời điểm đọc, gross spend, credits và ngày hết hạn. Cost Explorer primary billing view có phí USD 0.01/request; không gọi lặp để polling. Nếu service không khả dụng, dùng Billing Console thay vì nâng plan chỉ để mở tính năng.

Đối chiếu [dự toán staging](aws-staging-costs.md) và [cost guardrails](../policies/aws-cost-guardrails.md). Dự toán không phải chi phí thực tế hay đảm bảo zero cost. Monthly budget USD 20 áp dụng cả chi phí đã có và phần sắp thêm. Budget email không phải hard cap; throttle HTTP API (2 rps, burst 5) là giới hạn cứng duy nhất của chi phí theo request. Nếu đồng thời giữ staging và thêm production, phải tính tổng trước khi duyệt.

## 4. Input, ACM, ZIP bootstrap và Terraform cho staging

Operator chuẩn bị các input theo schema trong `infra/terraform/staging/variables.tf`:

| Biến | Ý nghĩa |
| --- | --- |
| `staging_account_id` | Account staging 12 chữ số đã xác minh |
| `staging_domain` | Hostname frontend, ví dụ `staging.example.com`; API tương ứng là `staging.api.example.com` |
| `cloudflare_zone_id` | Zone ID (32 ký tự hex) của zone `finbert.ngo` trên Cloudflare (*finbert.ngo → Overview → API → Zone ID*) |
| `lambda_package_path` | Đường dẫn local tới ZIP bootstrap (`.zip`) |
| `lambda_package_sha256` | SHA-256 base64 (44 ký tự) của ZIP đó |
| `budget_alert_email` | Tùy chọn; chỉ đặt khi đã duyệt tạo Budget |
| `api_reserved_concurrency`, `api_throttle_*`, `worker_max_concurrency`, `log_retention_days`, `lambda_runtime` | Có default an toàn; chỉ đổi khi có dự toán và review |

Các biến `api_ami_id`, `frontend_certificate_arn` và `api_certificate_arn` **đã bị bỏ**: Terraform tự tạo chứng chỉ. Xóa chúng khỏi tfvars riêng nếu còn, nếu không plan sẽ báo biến không được khai báo.

Ví dụ `staging.tfvars` (staging dùng `staging.examtopics.finbert.ngo`; production sau này là `examtopics.finbert.ngo` và stack staging không bao giờ đụng tới):

```hcl
staging_account_id    = "<12 số account staging>"
staging_domain        = "staging.examtopics.finbert.ngo"
cloudflare_zone_id    = "<Zone ID của finbert.ngo>"
lambda_package_path   = "../../../build/examtopics-backend-lambda.zip"
lambda_package_sha256 = "<44 ký tự từ package_backend.py>"
```

### 4.1. Chứng chỉ ACM và DNS Cloudflare do Terraform tạo

Terraform (`infra/terraform/staging/dns.tf`) tự làm toàn bộ phần này trong cùng một lần apply:

- ACM **us-east-1** cho `staging.examtopics.finbert.ngo` (CloudFront) và ACM **ap-southeast-2** cho `staging.api.examtopics.finbert.ngo` (API Gateway), xác thực bằng DNS.
- Hai CNAME xác thực ACM trong zone `finbert.ngo`. Giữ nguyên để chứng chỉ tự gia hạn.
- CNAME `staging.examtopics` trỏ tới CloudFront và CNAME `staging.api.examtopics` trỏ tới `api_domain_target`.
- Tất cả để **DNS only** (proxy Cloudflare tắt), TTL Auto. Apply sẽ chờ tới khi hai chứng chỉ ở trạng thái `ISSUED`.

Chuẩn bị:

1. Tạo Cloudflare API token, quyền **Zone → DNS → Edit**, chỉ cho zone `finbert.ngo`. Token sửa được mọi record trong zone, nên chỉ giữ ở máy operator.
2. Mỗi lần plan/apply, nhập token vào shell, không ghi vào file:
   ```bash
   [[ -n ${CLOUDFLARE_API_TOKEN:-} ]] || read -r -p 'Cloudflare API token: ' CLOUDFLARE_API_TOKEN
   ```
3. Kiểm tra zone trước plan lần đầu:
   - Còn record cũ của `staging.examtopics` hoặc `staging.api.examtopics` (CNAME, A, AAAA) thì xóa (thay đổi DNS cần duyệt riêng) hoặc import vào Terraform. Cloudflare không cho tạo trùng.
   - CNAME xác thực ACM cũ (`_<token>.staging…`): ACM thường cấp lại **đúng tên và giá trị cũ** cho cùng host trong cùng account. Nếu còn, import vào khóa tương ứng thay vì để Terraform tạo trùng:
     ```bash
     terraform -chdir="${TF_ROOT}" import -var-file="${TFVARS_FILE}" \
       'cloudflare_dns_record.certificate_validation["api"]' '<zone_id>/<record_id>'
     ```
   - Có CAA thì kiểm tra cho phép Amazon cấp chứng chỉ.

Record production (`examtopics.finbert.ngo`, `api.examtopics.finbert.ngo`), apex, `www` và email không nằm trong stack này. ACM public và Cloudflare DNS không tính phí.

### 4.2. Build ZIP bootstrap local

Terraform tạo hai function từ một ZIP bootstrap đã review. Chạy từ root repo, chỉ offline (script chạy `npm ci --omit=dev --ignore-scripts` trong thư mục tạm, cần npm registry hoặc cache local):

```bash
cd "${PROJECT_ROOT}"
python3 -m unittest discover -s deploy/codebuild -p 'test_*.py'
mkdir -p build
python3 deploy/codebuild/package_backend.py build/examtopics-backend-lambda.zip
LAMBDA_ZIP="${PROJECT_ROOT}/build/examtopics-backend-lambda.zip"
```

Script chỉ copy allowlist (`package.json`, `package-lock.json`, `app.js`, `lambda.js`, `bulkWorker.js`, `config/ controllers/ middleware/ models/ routes/ services/ utils/`), từ chối `.env*`, `*.pem`, `client_secret_*` trong code app, bỏ các file đó khỏi `node_modules`, bỏ `node_modules/.bin`, và ghi ZIP tái lập được (timestamp cố định). Giới hạn 50 MB nén / 250 MB giải nén; đo gần nhất khoảng 7.2 MB / 23 MB.

Dòng cuối in `lambda_package_sha256 = "<base64>"`. Gán `PACKAGE_SHA256` bằng giá trị đó, ghi `lambda_package_path` và `lambda_package_sha256` vào **file tfvars riêng** (không commit, agent không đọc), rồi `save_deploy_context local`. Có thể kiểm tra lại bằng `openssl dgst -sha256 -binary "${LAMBDA_ZIP}" | base64`. Không sửa ZIP sau khi đã ghi SHA.

### 4.3. Kiểm tra offline và saved plan

Khởi tạo và kiểm tra local, không dùng deployment credentials:

```bash
terraform version
terraform -chdir="${TF_ROOT}" init -backend=false -input=false -lockfile=readonly
terraform -chdir="${TF_ROOT}" fmt -check -recursive
terraform -chdir="${TF_ROOT}" validate
terraform -chdir="${TF_ROOT}" test
```

Xem version constraints/CI hiện tại, không dựa vào thông tin toolchain cũ. Mock tests không tạo AWS resources. Lỗi provider handshake kèm `listen unix ... bind: operation not permitted` là giới hạn local sandbox; kiểm tra diagnostic rồi chạy offline trong môi trường cho phép local socket, không đổi provider version để đoán lỗi.

Runtime `nodejs26.x` **chưa được xác minh có sẵn ở ap-southeast-2**. Xác nhận bằng tài liệu AWS hoặc read-only call được cấp quyền trước khi lập plan; nếu chưa có, dừng, không tự đổi runtime.

Sau khi quyền planning và target/state được duyệt, operator tạo saved plan:

```bash
aws sts get-caller-identity \
  --profile "${PLAN_PROFILE}" --region "${REGION}" --no-cli-pager

AWS_PROFILE="${PLAN_PROFILE}" terraform -chdir="${TF_ROOT}" plan \
  -input=false -var-file="${TFVARS_FILE}" -out=release.tfplan

terraform -chdir="${TF_ROOT}" show -no-color release.tfplan
shasum -a 256 "${TF_ROOT}/release.tfplan"
```

`staging.tfvars` không tự nạp như `terraform.tfvars`/`*.auto.tfvars`; dùng `-var-file` rõ ràng. Review `+` tạo, `~` sửa, `-` xóa, `-/+` thay thế. Đối chiếu HTTP API/stage throttle/custom domain, hai Lambda + alias `live`, IAM per function, bucket bulk private, SQS + DLQ, secret metadata, log groups, alarms, S3/CloudFront frontend (CSP thêm origin S3 bulk), hai `aws_acm_certificate` + validation, đúng bốn `cloudflare_dns_record` (hai host staging; tên record xác thực hiện `(known after apply)` và được precondition kiểm tra trước khi ghi) và dịch vụ tính phí. Dừng nếu plan có `~`/`-` trên bất kỳ record Cloudflare nào khác. Không suy ra chi phí từ số resources. Không xóa state để khắc phục lỗi tên trùng.

### 4.4. Khi chuyển từ staging EC2 cũ: hai giai đoạn

> **Không áp dụng nữa (2026-12-06):** staging EC2 đã bị destroy và state rỗng, nên chỉ cần một saved plan ở mục 4.3. Phần dưới giữ lại để tham khảo. Ngoài ra, record DNS giờ do Terraform quản lý, nên các bước đổi A → CNAME bằng tay bên dưới không còn đúng.

Với state đang chứa staging EC2, một plan đầy đủ sẽ **xóa** EC2 t3.micro, EBS, Elastic IP, VPC/internet gateway/subnet/route table/security group, instance role/profile, ECR repository + lifecycle, secret `/examtopics/staging/api-environment`, alarm `StatusCheckFailed`; và **tạo** các tài nguyên serverless. **Không apply plan đầy đủ đó khi A record `staging.api` còn trỏ tới EIP**: sau khi EIP bị release, hostname API sẽ trỏ tới một IPv4 công cộng mà AWS có thể cấp cho người khác (rủi ro chiếm subdomain, lộ cookie/OAuth callback). Vì `api_domain_target` chỉ có sau khi custom domain được tạo, chia làm hai giai đoạn, mỗi giai đoạn có saved plan, digest, approval report và phê duyệt riêng:

| Giai đoạn | Nội dung | Điều kiện kết thúc |
| --- | --- | --- |
| **1. Tạo serverless, giữ EC2** | Saved plan có `-target` chỉ tới tài nguyên serverless (khối dưới). Plan phải **không có destroy/replace** nào; EC2/EIP vẫn phục vụ API | Apply xong; làm mục 5 (lấy outputs), mục 6 (secret), Atlas thêm `0.0.0.0/0` cho project staging (giữ `/32` cũ tới giai đoạn 2), kiểm tra readiness qua `api_domain_target` bằng `curl --connect-to` (mục 9), rồi **đổi Cloudflare A → CNAME tới `api_domain_target`** (DNS only) và kiểm tra lại qua hostname thật |
| **2. Gỡ EC2** | Saved plan đầy đủ (không `-target`) sau khi DNS đã đổi. Plan chỉ còn destroy tài nguyên EC2/VPC/ECR/secret cũ cùng các thay đổi còn lại (ví dụ CSP frontend) | Apply xong; gỡ entry Atlas `/32` của EIP cũ (phê duyệt Atlas riêng); xác nhận không còn A/AAAA nào trỏ tới IP cũ |

Khối plan giai đoạn 1 (chỉ sau khi quyền planning được duyệt). `-target` là ngoại lệ có chủ đích cho migration này, không dùng để né lỗi:

```bash
AWS_PROFILE="${PLAN_PROFILE}" terraform -chdir="${TF_ROOT}" plan \
  -input=false -var-file="${TFVARS_FILE}" -out=phase1.tfplan \
  -target=aws_apigatewayv2_api_mapping.api \
  -target=aws_apigatewayv2_route.default \
  -target=aws_lambda_permission.api_gateway \
  -target=aws_lambda_alias.api \
  -target=aws_lambda_event_source_mapping.worker \
  -target=aws_sqs_queue_redrive_allow_policy.bulk_dlq \
  -target=aws_s3_bucket_policy.bulk \
  -target=aws_s3_bucket_public_access_block.bulk \
  -target=aws_s3_bucket_ownership_controls.bulk \
  -target=aws_s3_bucket_versioning.bulk \
  -target=aws_s3_bucket_server_side_encryption_configuration.bulk \
  -target=aws_s3_bucket_lifecycle_configuration.bulk \
  -target=aws_s3_bucket_cors_configuration.bulk \
  -target=aws_cloudwatch_metric_alarm.api_errors \
  -target=aws_cloudwatch_metric_alarm.bulk_dlq
terraform -chdir="${TF_ROOT}" show -no-color phase1.tfplan
shasum -a 256 "${TF_ROOT}/phase1.tfplan"
```

Terraform tự kéo theo dependencies (HTTP API, stage, log groups, custom domain, functions, IAM, secret metadata, queue/DLQ, bucket). Đối chiếu danh sách target với `infra/terraform/staging/*.tf` hiện tại trước khi chạy; nếu `show` có bất kỳ `-`/`-/+` nào thì dừng. Apply giai đoạn 1 bằng khối apply bên dưới với `phase1.tfplan`. Giai đoạn 2 dùng khối plan ở mục 4.3 (`release.tfplan`) sau khi DNS đã đổi.

Với staging mới hoàn toàn (không có EC2 trong state) không cần hai giai đoạn: một saved plan ở mục 4.3, rồi DNS ở mục 5.

Trước khi xin phê duyệt giai đoạn 2:

- ECR không có `force_delete`: nếu repository còn images, destroy sẽ lỗi. Quyết định giữ/xóa images và dọn chúng bằng thao tác được duyệt riêng trước apply, hoặc chấp nhận apply dừng ở bước đó rồi lập plan mới. Không đổi HCL sang force-delete để né review dữ liệu.
- Secret cũ bị schedule deletion với recovery window 7 ngày; không dùng lại tên đó.
- `dig +short` hostname API phải trả về tên miền API Gateway, không còn IP của EIP; chờ hết TTL cũ.
- Xác nhận plan không chạm frontend S3/CloudFront ngoài cập nhật CSP dự kiến.

Điền báo cáo theo deployment policy: target/account/region/environment, plan digest, add/change/delete và addresses, plan/credits/spend timestamps, dự toán, security/production impact, rollback. Xin xác nhận đúng dạng `APPROVE AWS STAGING APPLY <PLAN_ID> <ACCOUNT_ID>`. Chỉ sau phê duyệt exact saved plan, kiểm tra lại identity, Free plan/credits và digest rồi apply. `PLAN_FILE` là `phase1.tfplan` hoặc `release.tfplan`, đúng file đã duyệt:

```bash
PLAN_FILE='release.tfplan'
aws sts get-caller-identity \
  --profile "${DEPLOY_PROFILE}" --region "${REGION}" --no-cli-pager
shasum -a 256 "${TF_ROOT}/${PLAN_FILE}"
AWS_PROFILE="${DEPLOY_PROFILE}" terraform -chdir="${TF_ROOT}" apply "${PLAN_FILE}"
```

**Apply saved plan không hỏi lại `yes`.** Không thêm `-auto-approve`; không chạy khối này trước khi duyệt. Apply lỗi giữa chừng có thể đã tạo/xóa một phần resources: giữ state, dừng, review lỗi và plan tiếp theo; không tự động retry/apply/destroy. State/plan có thể chứa thông tin nhạy cảm: giữ trên storage hạn chế quyền, mã hóa và backup riêng trước/sau apply. Không commit, không gửi vào chat và không xóa worktree còn giữ state.

Sau apply (giai đoạn 1 khi migration), hai function đã có version 1 từ ZIP bootstrap và alias `live`, nhưng **chưa có secret value**: API trả 503 cho tới khi làm mục 6.

## 5. Lấy outputs và cấu hình DNS cùng dịch vụ ngoài AWS

Sau apply thành công, trong **terminal local**:

```bash
FRONTEND_BUCKET="$(terraform -chdir="${TF_ROOT}" output -raw frontend_bucket)"
FRONTEND_URL="$(terraform -chdir="${TF_ROOT}" output -raw frontend_url)"
CF_DOMAIN="$(terraform -chdir="${TF_ROOT}" output -raw frontend_distribution_domain)"
CF_ID="$(terraform -chdir="${TF_ROOT}" output -raw frontend_distribution_id)"
API_URL="$(terraform -chdir="${TF_ROOT}" output -raw api_url)"
API_DOMAIN_TARGET="$(terraform -chdir="${TF_ROOT}" output -raw api_domain_target)"
SECRET_ARN="$(terraform -chdir="${TF_ROOT}" output -raw runtime_secret_arn)"
API_FUNCTION_NAME="$(terraform -chdir="${TF_ROOT}" output -json lambda_function_names | python3 -c 'import json,sys; print(json.load(sys.stdin)["api"])')"
WORKER_FUNCTION_NAME="$(terraform -chdir="${TF_ROOT}" output -json lambda_function_names | python3 -c 'import json,sys; print(json.load(sys.stdin)["worker"])')"
RELEASE_ALIAS="$(terraform -chdir="${TF_ROOT}" output -raw lambda_release_alias)"
BULK_BUCKET="$(terraform -chdir="${TF_ROOT}" output -raw bulk_bucket)"
BULK_QUEUE_URL="$(terraform -chdir="${TF_ROOT}" output -raw bulk_queue_url)"
BULK_DLQ_URL="$(terraform -chdir="${TF_ROOT}" output -raw bulk_dlq_url)"
printf '%s\n' "${API_URL}" "${API_DOMAIN_TARGET}" "${RELEASE_ALIAS}"
```

`RELEASE_ALIAS` phải là `live`. `google_callback_url` cũng có trong outputs để đối chiếu với Google. Sau khi đã kiểm tra outputs đúng target, chạy `save_deploy_context local`. Đây là metadata; không lưu outputs thật vào tài liệu chia sẻ. Ghi chúng vào release record riêng. Outputs không chứng minh app đã chạy.

Mỗi dòng dưới là thao tác ngoài AWS có **phạm vi phê duyệt riêng**:

| Nơi cấu hình | Thiết lập |
| --- | --- |
| Cloudflare | Không cần làm tay: Terraform đã tạo CNAME frontend tới `CF_DOMAIN`, CNAME API tới `API_DOMAIN_TARGET` và hai record xác thực ACM (DNS only). Chỉ kiểm tra bằng `dig +short` |
| Atlas staging | Project/cluster và database riêng hỗ trợ transactions; user giới hạn database staging; TLS SRV connection string, URL-encode password nếu cần. Lambda không có egress IP cố định nên allowlist của **project staging** phải là `0.0.0.0/0` (bảo vệ bằng TLS + xác thực database); **gỡ entry `/32` của EIP cũ** sau khi EC2 đã bị gỡ (giai đoạn 2). Không đụng project/allowlist production |
| Google OAuth | Web application client staging, redirect URI chính xác `API_URL/auth/google/callback` (không đổi so với trước); frontend origin `FRONTEND_URL`; test users nếu consent đang Testing |

Hostname API, redirect URI Google và `REACT_APP_BACKEND_URL` giữ nguyên so với staging EC2, nên session cookie vẫn same-site và không cần sửa Google client nếu đã đúng. Giữ CNAME xác thực của cả hai ACM để gia hạn. Kiểm tra DNS bằng `dig +short` cho hostname thật; TLS API do custom domain + ACM Sydney phục vụ, không còn Caddy/ACME.

**Database ở Tokyo:** Atlas M0 staging hiện vẫn ở Tokyo. Lambda ở Sydney gọi chéo region (ước tính 100+ ms mỗi round trip; đo thực tế và ghi lại). Có thể chuyển cluster sang Sydney sau; đó là thay đổi Atlas riêng cần kế hoạch dữ liệu và phê duyệt riêng.

## 6. Ghi runtime secret vào Secrets Manager

Terraform chỉ tạo metadata của secret `/examtopics/staging/runtime` (output `runtime_secret_arn`), **chưa có nội dung**. Lambda đọc secret lúc cold start; thiếu hoặc rỗng bất kỳ key nào thì API trả 503 và chờ 30 giây trước lần thử lại. Trên Lambda, dotenv không bao giờ được đọc.

SecretString là **JSON object với đúng 5 key bắt buộc**, mọi giá trị là chuỗi không rỗng:

```json
{
  "MONGO_URI": "{URI_DATABASE_STAGING}",
  "JWT_SECRET": "{SECRET_NGAU_NHIEN_THU_NHAT}",
  "SESSION_SECRET": "{SECRET_NGAU_NHIEN_THU_HAI}",
  "GOOGLE_CLIENT_ID": "{OAUTH_CLIENT_ID_STAGING}",
  "GOOGLE_CLIENT_SECRET": "{OAUTH_CLIENT_SECRET_STAGING}"
}
```

Ví dụ trên chỉ minh họa định dạng, không paste nguyên các giá trị trong ngoặc nhọn. Code chỉ copy 5 key này; key khác bị bỏ qua. Không có `PORT`, `TRUST_PROXY`, `GOOGLE_SHEET_*` hay service-account key: Google Sheets đã bị gỡ khỏi app. `NODE_ENV=production`, `FRONTEND_URL`, `GOOGLE_CALLBACK_URL`, `RUNTIME_SECRET_ID`, `BULK_BUCKET`, `BULK_QUEUE_URL`, `MONGO_MAX_POOL_SIZE=2` đã nằm trong environment của function do Terraform quản lý; `TRUST_PROXY` không đặt vì IP client lấy từ context API Gateway. Không dùng secret/DB/client production trên staging. MONGO_URI phải trỏ tới **project Atlas staging**.

Sinh hai secret ngẫu nhiên **trên máy của operator**, mỗi lệnh một giá trị khác nhau (`openssl rand -base64 32` hoặc `-hex 32`).

Ghi secret value là thao tác cloud-changing, **cần phê duyệt riêng**. Cách an toàn: ghi JSON vào file tạm quyền 0600, truyền bằng `file://`, không bao giờ để giá trị trên command line hay trong shell history, không in ra:

```bash
(
  set -euo pipefail
  umask 077
  : "${SECRET_ARN:?}" "${DEPLOY_PROFILE:?}"
  SECRET_TMP="$(mktemp "${TMPDIR:-/tmp}/examtopics-runtime.XXXXXX")"
  trap 'rm -f "${SECRET_TMP}"' EXIT
  chmod 600 "${SECRET_TMP}"
  # Mở SECRET_TMP bằng editor local, dán JSON 5 key, lưu và đóng editor.
  "${EDITOR:-vi}" "${SECRET_TMP}"
  python3 - "${SECRET_TMP}" <<'PY'
import json, sys
names = ['MONGO_URI', 'JWT_SECRET', 'SESSION_SECRET', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET']
data = json.load(open(sys.argv[1]))
assert isinstance(data, dict), 'Secret phải là JSON object'
missing = [n for n in names if not (isinstance(data.get(n), str) and data[n].strip())]
assert not missing, f'Thiếu hoặc rỗng: {missing}'
print('JSON hợp lệ, đủ 5 key (không in giá trị).')
PY
  aws sts get-caller-identity --profile "${DEPLOY_PROFILE}" --region "${REGION}" --no-cli-pager
  aws secretsmanager put-secret-value --profile "${DEPLOY_PROFILE}" --region "${REGION}" \
    --secret-id "${SECRET_ARN}" --secret-string "file://${SECRET_TMP}" \
    --query VersionId --output text --no-cli-pager
)
```

Lệnh chỉ in `VersionId`, không in secret. Gán `SECRET_VERSION_ID` bằng giá trị đó, ghi vào release record và `save_deploy_context local`. Có thể dùng Console (Secrets Manager → secret → Retrieve/Edit → Plaintext) thay CLI; không chụp màn hình giá trị. Không dùng `get-secret-value` để "kiểm tra", không `cat` file tạm, không `set -x`. Không gửi secrets vào chat/log/Git; secret từng lộ phải được thay, và đổi JWT/session secret có thể làm phiên đăng nhập mất hiệu lực. Production từ chối auth secret thiếu hoặc placeholder.

## 7. Build một release sạch trên máy local

Dùng mục này khi release thủ công; GitHub Actions (mục 13.1) làm các bước tương đương. Cần Node đúng manifest, source commit đã review và các offline gates phù hợp đã đạt. Kiểm tra script/test trước khi chạy; không chạy migrations hoặc `test:oauth` vào DB thật. Không cần Docker.

Trong **cùng terminal local** đang có outputs:

```bash
cd "${PROJECT_ROOT}"
read -r -p 'SHA commit ứng dụng đã review: ' REVIEWED_COMMIT
REVIEWED_COMMIT="$(git rev-parse --verify "${REVIEWED_COMMIT}^{commit}")"
read -r -p 'Thư mục riêng để lưu artifacts và release record: ' RELEASE_STORE
mkdir -p "${RELEASE_STORE}"
RELEASE="${REVIEWED_COMMIT}-$(date -u +%Y%m%dT%H%M%SZ)"
RELEASE_DIR="$(mktemp -d "${RELEASE_STORE}/release.XXXXXX")"
git archive "${REVIEWED_COMMIT}" examtopics-backend examtopics-practice deploy/codebuild |
  tar -x -C "${RELEASE_DIR}"
# package_backend.py lấy danh sách file bằng git ls-files; archive không có .git,
# nên đánh index đúng nội dung commit vừa giải nén (không commit, không remote).
git -C "${RELEASE_DIR}" init -q
git -C "${RELEASE_DIR}" add -A
echo "RELEASE_DIR=${RELEASE_DIR}"
save_deploy_context local   # lưu RELEASE_DIR để terminal mới dùng lại (mục 2.2)
```

Archive chỉ lấy source tracked của commit, không lấy các thay đổi chưa commit. **Các khối sau phải chạy trong cùng terminal** (hoặc `source` lại context ở mục 2.2). Nếu `RELEASE_DIR` rỗng, các lệnh sẽ ghi nhầm vào `/` và lỗi `Read-only file system`; tìm lại thư mục đã tạo bằng `ls -d "${RELEASE_STORE}"/release.*` rồi gán `RELEASE_DIR` bằng đường dẫn đó. Review để không có secrets trong commit; source frontend chỉ được chứa dữ liệu public phù hợp. Nhớ giữ release artifacts/record bên ngoài vùng bị dọn tự động, theo chính sách storage riêng.

```bash
(
  set -euo pipefail
  : "${RELEASE_DIR:?RELEASE_DIR rỗng: chạy lại khối tạo release ở trên}" "${API_URL:?}" "${FRONTEND_URL:?}"
  cd "${RELEASE_DIR}/examtopics-backend"
  npm ci
  npm test
  cd "${RELEASE_DIR}/examtopics-practice"
  npm ci
  npm test
  REACT_APP_BACKEND_URL="${API_URL}" \
  REACT_APP_FRONTEND_URL="${FRONTEND_URL}" npm run build
  grep -rqF "${API_URL}" build/assets
  cd "${RELEASE_DIR}"
  python3 deploy/codebuild/package_backend.py "${RELEASE_DIR}/examtopics-backend-lambda.zip"
)
LAMBDA_ZIP="${RELEASE_DIR}/examtopics-backend-lambda.zip"
```

Gán `PACKAGE_SHA256` từ dòng `lambda_package_sha256` mà script in ra và lưu vào release record. Release không cần cập nhật tfvars: Terraform bỏ qua code sau lần tạo function.

Tạo manifest hashes cho frontend artifact, lưu cùng release directory riêng:

```bash
: "${RELEASE_DIR:?RELEASE_DIR rỗng: chạy lại khối tạo release ở đầu mục 7}"
python3 - "${RELEASE_DIR}/examtopics-practice/build" "${RELEASE_DIR}/frontend-manifest.json" <<'PY'
from pathlib import Path
import hashlib
import json
import sys
build = Path(sys.argv[1])
manifest = {
    str(path.relative_to(build)): hashlib.sha256(path.read_bytes()).hexdigest()
    for path in sorted(build.rglob('*')) if path.is_file()
}
Path(sys.argv[2]).write_text(json.dumps(manifest, indent=2) + '\n')
print('Đã lưu frontend manifest, không publish file này vào bucket.')
PY
```

Đặt **cả hai** frontend URLs lúc build để tránh fallback tới backend/frontend production cũ. `REACT_APP_*` là public, tuyệt đối không có secrets. Output frontend là `build/`, không phải `dist/`. ZIP chạy trên Lambda arm64; dependencies hiện tại là JavaScript thuần, nhưng nếu sau này thêm native module phải build cho `linux/arm64`. Review dependency audit và xử lý findings blocking trước deploy.

## 8. Publish Lambda version và chuyển alias `live` (thủ công)

Mục này mô phỏng đúng `deploy_support.deploy_lambda` của CodeBuild: API trước, worker sau; mỗi function `get-alias live` → `update-function-code --publish` → `wait function-updated-v2` → `update-alias live`. Đây là thao tác cloud-changing, **chỉ chạy sau phê duyệt publication riêng** và khi không có build CodeBuild nào đang giữ release lock.

Ghi lại version hiện tại để rollback trước:

```bash
PREVIOUS_API_VERSION="$(aws lambda get-alias --profile "${PUBLISH_PROFILE}" --region "${REGION}" \
  --function-name "${API_FUNCTION_NAME}" --name live --query FunctionVersion --output text --no-cli-pager)"
PREVIOUS_WORKER_VERSION="$(aws lambda get-alias --profile "${PUBLISH_PROFILE}" --region "${REGION}" \
  --function-name "${WORKER_FUNCTION_NAME}" --name live --query FunctionVersion --output text --no-cli-pager)"
printf 'previous api=%s worker=%s\n' "${PREVIOUS_API_VERSION}" "${PREVIOUS_WORKER_VERSION}"
```

Lưu hai giá trị vào release record, rồi publish:

```bash
(
  set -euo pipefail
  : "${LAMBDA_ZIP:?}" "${API_FUNCTION_NAME:?}" "${WORKER_FUNCTION_NAME:?}"
  aws sts get-caller-identity --profile "${PUBLISH_PROFILE}" --region "${REGION}" --no-cli-pager
  for FN in "${API_FUNCTION_NAME}" "${WORKER_FUNCTION_NAME}"; do
    VERSION="$(aws lambda update-function-code --profile "${PUBLISH_PROFILE}" --region "${REGION}" \
      --function-name "${FN}" --zip-file "fileb://${LAMBDA_ZIP}" --publish \
      --query Version --output text --no-cli-pager)"
    [[ ${VERSION} =~ ^[1-9][0-9]*$ ]] || { echo "Version không hợp lệ cho ${FN}"; exit 1; }
    aws lambda wait function-updated-v2 --profile "${PUBLISH_PROFILE}" --region "${REGION}" \
      --function-name "${FN}" --qualifier "${VERSION}" --no-cli-pager
    aws lambda update-alias --profile "${PUBLISH_PROFILE}" --region "${REGION}" \
      --function-name "${FN}" --name live --function-version "${VERSION}" \
      --query FunctionVersion --output text --no-cli-pager
    printf '%s:live -> %s\n' "${FN}" "${VERSION}"
  done
)
```

Ghi `API_VERSION`/`WORKER_VERSION` từ output vào release record rồi `save_deploy_context local`. Kiểm tra ngay theo mục 9. Nếu bất kỳ bước nào lỗi hoặc readiness không đạt, **dừng**; alias nào đã chuyển phải được trả về `PREVIOUS_*_VERSION` theo mục 16, đó là thao tác rollback cần phê duyệt riêng. Không publish frontend khi backend chưa sẵn sàng.

Mỗi version Lambda là bất biến và được giữ lại; chúng là bản backup để rollback. Không tự xóa versions cũ.

## 9. Kiểm tra API qua custom domain

Không còn health check nội bộ trên host. `/health` và `/health/readiness` trả lời công khai qua custom domain (đây là URL CodeBuild dùng cho `API_READINESS_URL`):

```bash
curl -fsS "${API_URL}/health/readiness"
```

Khi migration từ EC2 (giai đoạn 1 của mục 4.4), DNS vẫn trỏ EIP; kiểm tra custom domain mới trước khi đổi DNS bằng cách nối thẳng tới `API_DOMAIN_TARGET` mà vẫn giữ SNI/hostname thật:

```bash
API_HOST="${API_URL#https://}"
curl -fsS --connect-to "${API_HOST}:443:${API_DOMAIN_TARGET}:443" "${API_URL}/health/readiness"
```

Kết quả mong đợi HTTP 200 với `services.mongodb` là `connected`. Diễn giải lỗi:

| Kết quả | Ý nghĩa thường gặp |
| --- | --- |
| DNS/TLS lỗi | CNAME API chưa trỏ `API_DOMAIN_TARGET`, Cloudflare đang proxy, ACM Sydney chưa `ISSUED` hoặc chưa đúng hostname |
| 404 `Not Found` từ API Gateway | Domain chưa có API mapping hoặc request tới sai hostname |
| 429 | Throttle stage (2 rps, burst 5) |
| 503 từ app | Secret thiếu key/không đọc được, hoặc MongoDB không kết nối (allowlist, URI, user) |
| 500/502 từ API Gateway | Lambda lỗi khởi tạo, timeout hoặc bị throttle concurrency; xem CloudWatch Logs `/aws/lambda/examtopics-staging-api` |

Không in toàn bộ log có dữ liệu người dùng vào chat. Access log của HTTP API chỉ có metadata request (không IP, không user agent), giữ 7 ngày.

## 10. Thay đổi secret và cấu hình runtime

Function environment do Terraform quản lý; đổi các biến đó phải đi qua plan/apply đã duyệt, không sửa trực tiếp trên Console (gây drift).

Đổi secret: ghi version mới theo mục 6 (phê duyệt riêng) và ghi version cũ vào release record để rollback. Lambda đọc secret **một lần mỗi execution environment, lúc cold start**, và lấy version `AWSCURRENT`; environment đang ấm có thể còn giữ giá trị cũ cho tới khi bị Lambda thu hồi. Repo hiện chưa có quy trình đã kiểm chứng để buộc mọi environment nạp lại ngay. Nếu cần hiệu lực tức thì (ví dụ secret bị lộ), lập đề xuất riêng (ví dụ release version mới qua CodeBuild/mục 8) và xin phê duyệt; xác nhận lại bằng mục 9 và login.

Không rollback secret bằng cách đổi `AWSCURRENT` mù; xác định Version ID cần quay về trong release record và xin phê duyệt thao tác cụ thể.

## 11. Bulk import (S3 + SQS + worker)

Luồng: frontend xin presigned POST từ API → trình duyệt upload trực tiếp vào bucket `examtopics-staging-bulk-<account>` (prefix `imports/`) → API đưa job vào SQS `examtopics-staging-bulk` → worker qua alias `live` xử lý từng message (batch 1, ReportBatchItemFailures, tối đa 2 concurrency) và ghi MongoDB trong transaction.

Điểm cần biết khi vận hành:

- Bucket private, versioning, SSE-S3, Block Public Access, owner-enforced, chỉ TLS; CORS chỉ cho phép POST từ origin frontend. Lifecycle xóa `imports/` (kể cả noncurrent versions) sau 1 ngày.
- CSP Report-Only của frontend đã thêm `https://examtopics-staging-bulk-<account>.s3.ap-southeast-2.amazonaws.com` vào `connect-src`.
- Queue: visibility 360 s, retention 1 ngày, SSE; sau 5 lần nhận thất bại message chuyển sang DLQ `examtopics-staging-bulk-dlq` (giữ 14 ngày). Alarm DLQ báo khi có message, **không có action** gửi email.
- Không tự redrive DLQ hay xóa message: đó là thao tác cloud-changing cần phê duyệt riêng sau khi tìm nguyên nhân.

## 12. Publish frontend và nghiệm thu

Quay lại **terminal local** đã build source. Trước khi ghi S3: ghi lại release cũ, file manifest/build artifact và Version ID của `index.html` cũ trong S3 Versioning, trừ lần đầu bucket trống. Giữ index cũ tương ứng assets cũ; không upload đè assets không có hash nếu vẫn đang cache. Chỉ publish sau khi backend đạt mục 9 và **sau khi publication được duyệt**:

```bash
(
  set -euo pipefail
  : "${PUBLISH_PROFILE:?}" "${FRONTEND_BUCKET:?}" "${RELEASE_DIR:?}"
  BUILD_DIR="${RELEASE_DIR}/examtopics-practice/build"
  test -s "${BUILD_DIR}/index.html"
  aws s3 sync "${BUILD_DIR}/" "s3://${FRONTEND_BUCKET}/" --exclude index.html \
    --profile "${PUBLISH_PROFILE}" --region "${REGION}"
  aws s3 cp "${BUILD_DIR}/index.html" "s3://${FRONTEND_BUCKET}/index.html" \
    --content-type 'text/html; charset=utf-8' --cache-control no-cache \
    --profile "${PUBLISH_PROFILE}" --region "${REGION}"
)
```

Không thêm `--delete`. Default behavior không cache, `/assets/*` cache optimized; assets trong nhánh cache phải content-hashed. Không cần bật S3 public hay S3 website endpoint. Chỉ invalidation nếu thật sự cần cho key đã cache bị tái sử dụng, và phải có phê duyệt riêng.

Checklist nghiệm thu trước khi đánh dấu release thành công:

- [ ] `GET ${API_URL}/health/readiness` trả 200, MongoDB connected; alias `live` của cả hai function trỏ đúng version vừa publish.
- [ ] Frontend HTTPS hợp lệ, JS/CSS/JSON/images đúng MIME, refresh deep link được, missing asset không bị biến thành HTML giả.
- [ ] Browser Network chỉ gọi API đúng môi trường; không còn fallback tới backend production cũ.
- [ ] Google login, callback, reload, session, logout; tài khoản thường bị từ chối ở admin routes.
- [ ] Exam reads, progress writes và user isolation được kiểm tra bằng dữ liệu staging; MongoDB transactions hoạt động.
- [ ] **Bulk import file lớn hơn 4 MB** thành công qua UI: upload presigned vào S3 không bị CSP/CORS chặn, job hoàn tất, DLQ rỗng.
- [ ] Đo và ghi độ trễ API (Sydney → Atlas Tokyo).
- [ ] S3 frontend và bulk không truy cập anonymous; endpoint `execute-api` mặc định bị tắt; không có secrets trong frontend bundle.
- [ ] Lưu release record: commit, thời điểm, target, `api_version`, `worker_version`, `package_sha256`, version trước đó, secret Version ID, frontend build manifest và index Version ID, kiểm tra đã chạy, phê duyệt.

## 13. Cập nhật release trên môi trường đang chạy

Không chạy Terraform lại nếu chỉ đổi source và hạ tầng không đổi. Không dựng lại Atlas/OAuth/DNS cho mỗi release. Khi bắt đầu từ terminal mới: làm mục 2, mục 3 và phần lấy outputs mục 5 trước.

1. Xác minh target, Free plan/credits, chi phí; chạy quality gates và build từ commit đã review như mục 7. Tạo release ID mới và giữ artifact frontend + ZIP.
2. Ghi version alias `live` hiện tại của cả hai function làm điểm rollback; xác nhận chúng tương thích dữ liệu.
3. Sau phê duyệt publication, publish Lambda và chuyển alias theo mục 8. Lambda không có downtime khi chuyển alias, nhưng request mới có thể gặp cold start.
4. Kiểm tra mục 9. Nếu thất bại, dừng và chuyển sang rollback đã được duyệt riêng (mục 16); không publish frontend.
5. Với source release, sau backend sẵn sàng và tương thích cả frontend cũ/mới, publish frontend theo mục 12; index cuối cùng. Khi chỉ đổi backend, giữ nguyên frontend đã chạy. Chạy checklist rồi lưu record release mới và theo dõi sau deploy.

Nếu thay schema hoặc ownership data, cần kế hoạch migration, fixture/backup và tương thích riêng. Không chạy `npm run migrate:*`, backend scripts hoặc OAuth test live chỉ vì đang deploy. Không gộp data migration vào một lần publish Lambda.

### 13.1. Tự động deploy `develop` bằng GitHub Actions

Đường deploy thật: push `develop` (hoặc *Run workflow*) → [`deploy-staging.yml`](../../.github/workflows/deploy-staging.yml) → CI → build ZIP + frontend → kiểm tra account/Free plan/chi phí → Lambda versions + alias `live` → readiness → S3 frontend. Workflow dùng access key của một IAM user hẹp quyền, lưu trong GitHub Environment `staging` (chỉ cho `develop`). Thiết lập IAM user, secrets, variables, rollback và xoay vòng key: [GitHub Actions staging](github-actions-staging.md). Tạo user/key, cấu hình Environment và push đầu tiên đều cần phê duyệt riêng.

### 13.2. (Tham khảo, không chạy) Tự động deploy `develop` bằng CodeBuild webhook

Luồng là **GitHub push develop → CodeBuild → package ZIP → Lambda versions + alias `live` → readiness → S3 frontend**. Không cần IAM OIDC provider, AWS access keys trong GitHub hoặc self-hosted runner. Xem [hướng dẫn cấu hình CodeBuild, GitHub App, IAM và recovery](codebuild-develop.md) trước khi bật webhook.

Buildspec ở [`deploy/codebuild/buildspec.yml`](../../deploy/codebuild/buildspec.yml), không đổi: chạy unittest offline rồi `release.py`. Controller chọn frontend/backend theo toàn bộ path từng đổi từ release thành công gần nhất, kể cả path đã revert. `.nvmrc` và `deploy/codebuild/**` build cả hai; `infra/**` không tự apply, batch/downloader chỉ kích hoạt khi output trong frontend/backend đổi. Cả hai đổi thì backend phải readiness thành công trước khi publish frontend.

Backend release trong CodeBuild: `package_backend.py` tạo ZIP; `deploy_lambda` làm API rồi worker (`get-alias live` → `update-function-code --publish` → `wait function-updated-v2` → `update-alias live`), sau đó `GET ${API_URL}/health/readiness` tối đa 12 lần, cách nhau 5 giây. Nếu lỗi ở bất kỳ bước nào, mọi alias đã chuyển được trả về version trước, frontend không publish và **release lock được giữ** để operator kiểm tra. Release record (`state.json`) lưu `api_version`, `worker_version`, `package_sha256` thay cho `api_image` cũ.

Cấu hình project CodeBuild cần cập nhật khi chuyển sang serverless (mỗi thay đổi **cần phê duyệt riêng**):

| Thay đổi | Chi tiết |
| --- | --- |
| Privileged mode | **Tắt**; không còn Docker |
| Biến môi trường bỏ | `ECR_REPOSITORY_URL`, `API_INSTANCE_ID` |
| Biến môi trường thêm | `API_FUNCTION_NAME` = `lambda_function_names.api`; `WORKER_FUNCTION_NAME` = `lambda_function_names.worker`; `API_READINESS_URL` = `<api_url>/health/readiness` |
| Biến giữ nguyên | `REACT_APP_BACKEND_URL` = `api_url`, `FRONTEND_BUCKET`, `RELEASE_BUCKET`, `AWS_REGION` = `ap-southeast-2`, role ARNs, `AWS_EXPECTED_MONTHLY_USD`, … |
| Deploy role policy | Theo [`iam/deploy-permissions.json`](../../deploy/codebuild/iam/deploy-permissions.json): bỏ statements ECR và SSM; thêm `lambda:UpdateFunctionCode/PublishVersion/GetFunction/GetFunctionConfiguration` trên hai function và versions, `lambda:GetAlias/UpdateAlias` trên `<function>:live`. Statements S3 frontend và release-control giữ nguyên |

Project dùng GitHub App qua CodeConnections và IAM service role; monitoring và publication dùng hai assumed roles riêng. Build/test chạy trước publication; webhook chỉ nhận PUSH cho `refs/heads/develop`. Người vận hành cũng có thể tạo **Start build mới** với Source version `develop` để lấy latest commit và project config hiện tại; manual mode build/deploy lại cả hai app dù SHA không đổi. Khóa conditional S3 giữ publication tuần tự. Không đặt project concurrency limit bằng 1 vì có thể làm mất webhook khi build đang chạy.

Test controller offline: `python3 -m unittest discover -s deploy/codebuild -p 'test_*.py'`. Đây là cấu hình local cho automation owner yêu cầu. Tạo/sửa CodeBuild, connection, roles, bucket, log group/KMS, bật webhook và push source cần phê duyệt thao tác riêng. Giữ Free plan; nếu account chặn service/role/connection cần thiết thì dừng, không nâng Paid hoặc bật advanced features để vượt lỗi. Render/master, Atlas và DNS production giữ nguyên.

## 14. Lỗi thường gặp và cách xử lý

| Triệu chứng | Nguyên nhân thường gặp | Cách kiểm tra và xử lý |
| --- | --- | --- |
| Plan báo `api_ami_id` không được khai báo | tfvars cũ của staging EC2 | Xóa biến đó khỏi tfvars riêng; thêm `cloudflare_zone_id`, `lambda_package_path`, `lambda_package_sha256` |
| Plan báo `frontend_certificate_arn`/`api_certificate_arn` không được khai báo | tfvars cũ từ khi ACM còn tạo tay | Xóa hai biến đó, thêm `cloudflare_zone_id`; Terraform tự tạo chứng chỉ |
| Cloudflare báo record đã tồn tại (`An A, AAAA, or CNAME record with that host already exists`) | Record cũ của `staging.examtopics`/`staging.api.examtopics` hoặc CNAME xác thực ACM cũ còn trong zone | Xóa record cũ (duyệt DNS riêng) hoặc `terraform import` vào đúng resource (mục 4.1), rồi plan lại |
| Apply treo ở `aws_acm_certificate_validation` | Record xác thực sai, bị proxy (đám mây cam) hoặc CAA chặn Amazon | Kiểm tra record DNS only và đúng giá trị ACM, kiểm tra CAA |
| Validation `lambda_package_sha256` lỗi | Dùng hex thay vì base64, hoặc thiếu `=` | Lấy đúng dòng script in ra hoặc `openssl dgst -sha256 -binary … \| base64` |
| `package_backend.py` từ chối build | Có `.env*`, `*.pem`, `client_secret_*` trong code app, hoặc vượt 50/250 MB | Gỡ file nhạy cảm khỏi source; không nới allowlist để né kiểm tra |
| Biến rỗng khi mở terminal mới | Biến shell chỉ tồn tại trong session đã đặt | Source context theo mục 2.2 |
| DNS/TLS lỗi tới API | CNAME chưa đổi, Cloudflare đang proxy, còn A/AAAA cũ, ACM Sydney chưa `ISSUED` | DNS only; CNAME tới `api_domain_target`; xóa A/AAAA cũ; kiểm tra chứng chỉ đúng hostname |
| API trả 503 | Secret chưa có/thiếu key/không phải JSON, hoặc MongoDB không kết nối | Review định dạng 5 key (không in giá trị); allowlist project staging `0.0.0.0/0`; URI đúng project. Sau lỗi secret, Lambda chờ 30 s mới đọc lại |
| API trả 429 | Throttle stage 2 rps / burst 5 | Đúng thiết kế giới hạn chi phí; không tăng throttle nếu chưa cập nhật dự toán và phê duyệt |
| API Gateway 500/502 | Lambda lỗi khởi tạo, timeout 29 s, runtime chưa khả dụng hoặc hết concurrency | Xem CloudWatch Logs đã lọc; kiểm tra account concurrency (account mới thường 10) |
| Latency cao | Cold start + MongoDB ở Tokyo | Đo và ghi lại; chuyển Atlas sang Sydney là đề xuất riêng |
| Bulk upload bị chặn trong browser | CSP/CORS sai origin, presigned POST hết hạn | Đối chiếu origin bucket trong CSP và CORS bucket với `FRONTEND_URL` |
| Message vào DLQ | Worker lỗi 5 lần (dữ liệu, transaction, timeout) | Xem log worker; không redrive/xóa khi chưa có phê duyệt |
| CodeBuild lỗi và lock còn giữ | Publish/readiness thất bại; alias đã tự quay về version trước | Kiểm tra alias hiện tại và release record; xử lý lock theo `codebuild-develop.md` với phê duyệt |
| Login chạy về domain cũ hoặc lỗi redirect/CORS | Frontend build hoặc backend URLs/OAuth callback sai môi trường | Build lại frontend với cả hai URLs; đúng `FRONTEND_URL` và exact callback URI, giữ auth/CORS protections |
| Terraform provider không khởi động trong sandbox | Unix socket local bị chặn | Xem diagnostic; chạy offline ở môi trường cho phép socket, không AWS credentials và không đổi version tùy tiện |

Khi gửi lỗi để hỗ trợ, chỉ gửi metadata/status/thông báo đã loại bí mật. Không gửi secret value, state, tfvars, token, raw OAuth URLs hoặc log chứa dữ liệu người dùng.

## 15. Chuẩn bị production sau khi staging đã nghiệm thu

**Production chưa được cấu hình sẵn trong Terraform hiện tại.** Root staging cố định tên resources, tag `Environment=staging`, secret path, function names và validation suffix bắt đầu bằng `staging`. Không đổi vài input hoặc dùng Terraform workspace khác để coi đó là production; có nguy cơ target sai, tên global trùng và thay resources đang chạy.

### 15.1 Hoàn tất trước khi lập production plan

- Chốt kiến trúc và yêu cầu availability, gồm vị trí database (cùng region với Lambda hay không), throttle và concurrency phù hợp tải production, cùng dự toán.
- Thiết kế Terraform root production riêng hoặc refactor được review để environment hóa đầy đủ: account, region, state, domain validation, resource names, IAM, S3/SQS/secret paths, tags, outputs và tests. State/account/resource namespaces tách khỏi staging; không tự tạo Organizations/Control Tower vì có thể nâng Free plan.
- Dự toán tổng chi phí staging và production trong giai đoạn chạy song song, cả request/transfer/logs/backups. Nếu vượt budget hoặc không đáp ứng Free plan/credits, dừng; thay đổi policy/plan account cần phê duyệt riêng, không tự nâng Paid.
- Tách production DB/user/network allowlist/secrets/OAuth. Khi chuyển dữ liệu thật, có backup được kiểm thử phục hồi, data/schema compatibility và ownership cutover runbook. Mọi thay đổi production Atlas cần phê duyệt riêng.
- Review production IAM, short-lived provisioning/publisher permissions, secret handling và vận hành. Không lấy profile planning để apply hoặc gắn full access để sửa lỗi.
- Chốt release và rollback artifacts, thời gian bảo trì, người quyết định, ngưỡng lỗi/latency/OAuth/data integrity và thời gian quan sát. Giữ Render hoạt động tới khi migration được nghiệm thu.
- Trước PR/merge master, dùng release-readiness và review độc lập QA/security. Matching master pushes/merges có thể deploy Render production; không push/merge/dispatch chỉ để “chuẩn bị AWS” nếu chưa được duyệt.

### 15.2 Trình tự triển khai production đã được phê duyệt

1. Chạy offline gates của code/IaC production. Xác minh account/region/state, Free plan/credits/spend qua các quyền được duyệt. Cấp/validate production ACM (frontend us-east-1, API ở region của API) theo phê duyệt riêng và chờ ISSUED **trước khi lập plan**, vì kiến trúc dùng certificate ARN có sẵn làm input. DNS validation này không phải DNS cutover traffic. Build ZIP bootstrap, sau đó lập saved plan mới và approval report production.
2. Apply **production saved plan** sau phê duyệt exact operation. Đây chưa phải thao tác chuyển traffic. Không dùng lệnh ở mục 4 để apply root staging cho production.
3. Chuẩn bị DB/secrets/OAuth theo các thao tác được duyệt. Có thể promote đúng ZIP đã qua staging (cùng `package_sha256`) sang function production; không rebuild tùy tiện. Ghi Lambda version thực tế ở môi trường đích.
4. **Build frontend lại cho production**, vì API/frontend URLs nằm trong bundle. Không upload nguyên staging build sang production. Kiểm thử bằng hostname kiểm chứng đã được duyệt trước cutover, hoặc phương án routing thử được chốt riêng.
5. Review HTTPS, readiness, Google login, sessions, dữ liệu, writes, bulk import, permissions và load/latency theo tiêu chí đã chốt. Không để hai đường ghi dữ liệu thật hoạt động thiếu kiểm soát trong thời gian chuyển đổi.
6. Phê duyệt riêng DNS cutover: ghi giá trị/TTL cũ, hạ TTL trước theo kế hoạch, chuyển đúng records, theo dõi traffic và kiểm tra từ browser thực. Giữ Render, cấu hình cũ và khả năng rollback còn dùng được; không thay toàn bộ nameservers nếu chỉ cần đổi records.
7. Nếu tiêu chí fail, dừng writes khi cần và dùng rollback được phê duyệt; kiểm tra/reconcile writes trước khi quay lại hệ thống cũ. Chỉ sau nghiệm thu mới đề xuất riêng việc retire Render/tài nguyên cũ và dọn DNS/allowlist/credentials.

Không có lệnh production apply sẵn trong tài liệu vì production root và saved plan phải được thiết kế/review trước. Các thao tác source deployment có thể dùng lại mô hình build/package/publish version/alias/frontend ở trên sau khi thay toàn bộ target bằng production metadata đã duyệt.

## 16. Rollback và record cho lần sau

**Rollback ứng dụng:** xác định previous `api_version`/`worker_version` (từ release record hoặc `state.json`/`releases/*/release.json` trong release bucket), secret Version ID, frontend artifact/manifest và index S3 Version ID. Kiểm tra chúng còn tồn tại và tương thích schema/data hiện tại. Chuyển alias là **cloud mutation, cần phê duyệt riêng** với đúng function, alias và version:

```bash
# Chỉ sau phê duyệt rollback cụ thể; giá trị lấy từ release record.
aws lambda update-alias --profile "${PUBLISH_PROFILE}" --region "${REGION}" \
  --function-name "${API_FUNCTION_NAME}" --name live \
  --function-version "${PREVIOUS_API_VERSION}" --no-cli-pager
aws lambda update-alias --profile "${PUBLISH_PROFILE}" --region "${REGION}" \
  --function-name "${WORKER_FUNCTION_NAME}" --name live \
  --function-version "${PREVIOUS_WORKER_VERSION}" --no-cli-pager
```

Sau đó kiểm tra mục 9, bảo đảm old assets còn có rồi khôi phục index frontend cũ **cuối cùng** nếu cần. Không rollback secret bằng cách đổi AWSCURRENT mù; pin Version ID theo release. Xác minh OAuth, writes, bulk import và user isolation sau rollback. Lần build CodeBuild tiếp theo sẽ publish version mới và chuyển alias lại; tạm dừng webhook (có phê duyệt) nếu cần giữ rollback.

**Rollback hạ tầng:** dùng prior reviewed code + current state để tạo plan mới, review/hash và phê duyệt mới. Không dùng saved plan đã apply hay `terraform destroy` làm rollback mặc định. Quay lại staging EC2 cũ là một deployment mới (cần AMI, ECR, secret env-file, Atlas `/32`, A record), không phải undo. Xóa bucket versions, Lambda versions, secret hay DNS records là các thao tác có scope/phê duyệt riêng.

**Rollback production traffic:** dùng DNS target/TTL cũ và Render còn chạy theo kế hoạch cutover. Kiểm tra dữ liệu ghi trong thời gian chạy AWS; không chỉ đổi DNS rồi coi dữ liệu tự đồng bộ.

Release record riêng tối thiểu cần có:

| Nội dung | Giá trị phải lưu ngoài tài liệu public |
| --- | --- |
| Target | Environment, account, region, hostname, Terraform root/state location, function names và outputs |
| Bản phát hành | Reviewed commit, release ID, `package_sha256`, `api_version`, `worker_version` |
| Cấu hình | Secret ARN và Version ID; không có secret value |
| Frontend | Build artifacts, file hashes/manifest, API/frontend origins đã compile và index S3 Version ID |
| Phê duyệt | Exact scope, saved-plan digest nếu có, người duyệt và timestamps |
| Kiểm tra | Gates đã chạy, browser/API/bulk/dependency checks, latency đo được, gaps còn lại và thời gian quan sát |
| Rollback | Previous Lambda versions, secret version, frontend index; tương thích dữ liệu, DNS cũ nếu cutover |

Theo dõi sau deploy: alarm `examtopics-staging-api-errors` (Errors của alias `live`) và `examtopics-staging-bulk-dlq` (DLQ có message), CloudWatch Logs của hai function và access log API (giữ 7 ngày), số request/throttle, Free plan expiration/credits và chi phí gross. Hai alarm **không có action** gửi thông báo; Budget chỉ tạo nếu có email input và không chặn chi tiêu. Trước cleanup local, bảo toàn Terraform state và release artifacts trên nơi lưu trữ riêng được quản lý; không xóa worktree đang giữ state duy nhất.

## 17. Xóa toàn bộ tài nguyên staging

Đây là hướng dẫn **tháo dỡ staging vĩnh viễn**, không phải bước đổi domain, cập nhật release hay rollback. “Tất cả” chỉ gồm tài nguyên staging đã kiểm kê và được duyệt; không xóa mọi tài nguyên trong account theo tên/prefix. Render production, Atlas production, DNS production, zone DNS, domain đăng ký, email và tài nguyên dùng chung phải giữ nguyên. Các ví dụ tiếp tục dùng domain minh họa; lấy hostname thật từ inventory đã duyệt.

Tài liệu không cho phép agent thực hiện xóa. Mỗi thao tác cloud-changing, kể cả disable webhook, empty bucket, xóa Lambda versions, purge queue và schedule deletion, cần phê duyệt exact operation riêng theo [deployment policy](../policies/aws-deployment-approval.md). Read-only inventory/live plan cũng cần cấp quyền trước. Không dùng `-auto-approve`, không mở rộng quyền khi AccessDenied. Xác minh account/region, Free plan, credits và chi phí theo policy trước thao tác; nếu không đáp ứng guardrails thì dừng để chủ tài khoản xử lý/phê duyệt chính sách, không nâng Paid hoặc tự bỏ qua điều kiện.

### 17.1. Chuẩn bị chung cho cả hai cách

1. Chốt dừng staging, khoảng gián đoạn và retention; bảo toàn release record, frontend artifacts, ZIP đã release, dữ liệu staging cần giữ và backup state trên nơi lưu trữ hạn chế quyền **ngoài bucket sắp xóa**. State, saved plan và secret payload không đưa vào Git/chat/log. Không đọc/in `.env`, `*.tfvars`, `*.tfstate` để làm inventory; người vận hành quản lý chúng riêng. Không tạo snapshot/backup cloud mới nếu chưa có phê duyệt và dự toán riêng.
2. Với authorized reads, lập bảng từng resource ID/ARN, account, region, chủ sở hữu, có trong Terraform state hay không, có dùng chung không, retention và thao tác xóa. Account dùng cho staging không chứng minh mọi resource trong đó đều dành riêng cho ứng dụng. Kiểm tra cả regional resources (Sydney), CloudFront/IAM global, ACM frontend ở `us-east-1` và ACM API ở `ap-southeast-2`. Nếu staging EC2 cũ chưa từng được thay, inventory cũng gồm EC2/EIP/VPC/ECR.
3. Ngừng nguồn ghi trước khi xóa storage: tắt webhook CodeBuild staging và các trigger khác đã kiểm kê, ngừng khởi chạy build thủ công; chờ tất cả CodeBuild builds kết thúc. Đợi SQS rỗng hoặc chốt bỏ các job còn lại. Không xóa release lock để “mở đường”.
4. Ghi lại DNS targets/TTL. Với cách A, **không** gỡ tay bốn record Terraform quản lý (hai CNAME host, hai CNAME xác thực ACM): destroy plan gỡ chúng trước CloudFront và custom domain. Chỉ gỡ tay record ngoài state (ví dụ hostname cũ thời EC2) theo phê duyệt riêng.
5. Chọn **một** cách dưới. Nếu state chính xác còn tồn tại, ưu tiên Terraform để giữ quan hệ phụ thuộc. Không trộn manual delete và destroy đồng thời; không tạo state mới hoặc import hàng loạt để thay thế state bị mất.

### 17.2. Cách A — Terraform với saved destroy plan

Terraform root hiện quản lý HTTP API/stage/route/integration/custom domain/API mapping, access log group, hai Lambda function + alias `live` + log groups + IAM roles, event source mapping SQS, bucket bulk và các cấu hình của nó, SQS queue + DLQ, runtime secret metadata, frontend S3/CloudFront/OAC/function/headers policy, hai CloudWatch alarm và Budget tùy input. Destroy plan cũng xóa hai chứng chỉ ACM và bốn record Cloudflare staging (kiểm tra plan chỉ chứa đúng các tên staging). Terraform **không tự xóa** CodeBuild và các tài nguyên tạo riêng cho pipeline, Atlas hoặc Google; làm tiếp mục 17.4.

**Trước destroy plan:**

- Dùng đúng checkout, Terraform/provider versions và **state staging hiện có**, đúng backend/workspace. Người vận hành sao lưu state an toàn; agent không mở/in state. Nếu thiếu state, thấy empty state bất ngờ hoặc target không chắc chắn: dừng, tìm bản backup; không suy ra “không có gì cần xóa”.
- `lambda_package_path`/`lambda_package_sha256` vẫn là input bắt buộc khi lập destroy plan; giữ ZIP bootstrap hoặc trỏ tới ZIP đã release có SHA tương ứng.
- Frontend bucket và **bucket bulk** đều có versioning và **không bật `force_destroy`**. Bucket bulk tự làm rỗng `imports/` (kể cả noncurrent versions) sau khoảng 1 ngày nhờ lifecycle; có thể chờ lifecycle hoặc, sau khi chốt retention, S3 Console → đúng bucket → **Empty** (xóa mọi current/noncurrent version, delete marker, incomplete multipart uploads) như một thao tác được duyệt riêng. Nếu có Object Lock/legal hold/MFA Delete, dừng để review; không bypass. `aws s3 rm --recursive` không làm rỗng lịch sử version. **Giữ bucket** cho Terraform xóa.
- Mỗi cleanup ở trên là destructive operation riêng. Chuẩn bị plan sau cleanup để không thay đổi đối tượng đã review giữa plan và apply.

Các lệnh dưới dành cho **người vận hành đã được cấp quyền**, chạy từng bước trên máy local. Chọn thư mục artifacts private ngoài repo; không dùng deployment profile rộng làm fallback. Planning identity cần quyền đọc và quyền backend lock đã duyệt nếu backend yêu cầu.

```bash
# Source context local theo mục 2.2 trước; chỉ hỏi biến còn thiếu.
[[ -n ${TF_ROOT:-} ]] || read -r -p 'Terraform root staging đã xác minh: ' TF_ROOT
[[ -n ${TFVARS_FILE:-} ]] || read -r -p 'Đường dẫn input staging riêng: ' TFVARS_FILE
[[ -n ${DESTROY_DIR:-} ]] || read -r -p 'Thư mục private lưu destroy plan, đã tồn tại: ' DESTROY_DIR
[[ -n ${PLAN_PROFILE:-} ]] || read -r -p 'AWS profile planning đã duyệt: ' PLAN_PROFILE
[[ -n ${DEPLOY_PROFILE:-} ]] || read -r -p 'AWS profile deployment đã duyệt: ' DEPLOY_PROFILE
# Nếu đã định nghĩa hàm mục 2.1 trong Bash hiện tại:
save_deploy_context local
DESTROY_PLAN="${DESTROY_DIR}/staging-destroy.tfplan"
```

Sau authorization cho identity check/planning, xác minh account và workspace; không tự đổi backend/workspace để làm plan chạy được:

```bash
AWS_PROFILE="${PLAN_PROFILE}" aws sts get-caller-identity   --region ap-southeast-2 --no-cli-pager
AWS_PROFILE="${PLAN_PROFILE}" terraform -chdir="${TF_ROOT}" workspace show
```

Lập saved destroy plan, bảo vệ file bằng umask. Operator review đầy đủ các địa chỉ/resource IDs và số lượng add/change/destroy trong môi trường private; saved plan có thể chứa dữ liệu nhạy cảm, không copy raw output vào chat/CI log.

```bash
(
  set -euo pipefail
  umask 077
  AWS_PROFILE="${PLAN_PROFILE}" terraform -chdir="${TF_ROOT}" plan     -destroy -input=false -var-file="${TFVARS_FILE}" -out="${DESTROY_PLAN}"
)
shasum -a 256 "${DESTROY_PLAN}"
```

Nếu provider/permissions/state refresh lỗi, không dùng `-refresh=false` hoặc `-target` để bỏ qua. Plan phải chỉ chứa tài nguyên staging định tháo dỡ, không có create/update bất ngờ, không chứa tài nguyên dùng chung/production. Trình approval report với digest, account, region, environment, chi phí còn lại, dữ liệu mất vĩnh viễn và phương án khôi phục từ backup (không phải undo). Xin xác nhận riêng `APPROVE AWS STAGING DESTROY <PLAN_ID> <ACCOUNT_ID>`.

Chỉ sau approval, recheck identity của deployment profile, guardrails và SHA-256 khớp report. **Saved-plan apply thực thi ngay, không hỏi lại tương tác**; không coi việc chạy được command là human approval. Chạy chính plan đã duyệt:

```bash
AWS_PROFILE="${DEPLOY_PROFILE}" terraform -chdir="${TF_ROOT}" apply   -input=false "${DESTROY_PLAN}"
```

Không chạy `terraform destroy` thay cho saved plan: lệnh đó lập một plan mới. Nếu partial failure (ví dụ bucket còn versions), giữ state và logs đã lọc, kiểm kê phần còn lại rồi tạo/review/phê duyệt plan mới; không retry apply hoặc rollback cloud tự động. CloudFront có thể mất thời gian disable/delete; không cắt ngang vì chờ lâu rồi xóa state. Runtime secret có recovery window **7 ngày**, nên destroy thành công chỉ mới schedule deletion và tên secret bị giữ trong 7 ngày. Log groups do Terraform quản lý nên bị xóa cùng destroy; export trước nếu cần giữ. Xác nhận cả mục 17.4–17.5 trước khi kết luận staging đã được dọn hết.

### 17.3. Cách B — Xóa thủ công bằng Console

Chỉ chọn cách này sau inventory/phê duyệt ở mục 17.1. Nếu có Terraform state, bảo toàn nó và ghi nhận từng manual deletion; ngừng mọi pipeline/apply có thể tạo lại tài nguyên. Không xóa state hoặc dùng `state rm` để che tài nguyên còn sống. Sau cùng người vận hành reconcile bằng quy trình refresh-only được review/phê duyệt riêng nếu cần; không chạy apply cấu hình thông thường để “đồng bộ”.

| Thứ tự | Console / thao tác cho đúng staging resource | Điểm kiểm tra |
| --- | --- | --- |
| 1 | CodeBuild: disable/delete webhook, dừng/wait builds như mục 17.1; xóa project sau khi không còn hoạt động | Xóa project không thay cho kiểm tra builds; logs/S3/IAM có thể còn |
| 2 | API Gateway: xóa API mapping và custom domain `staging.api.<domain>`, rồi xóa HTTP API `examtopics-staging` (stage `$default`, route, integration) | Sau khi DNS API đã gỡ; xóa domain không xóa chứng chỉ ACM |
| 3 | Lambda: xóa event source mapping SQS của worker, rồi xóa hai function `examtopics-staging-api` và `examtopics-staging-bulk-worker` (xóa cả versions và alias) | Lưu ZIP/version cần giữ trước; không thể undo |
| 4 | SQS: xóa queue `examtopics-staging-bulk` và DLQ `examtopics-staging-bulk-dlq` | Xem DLQ trước khi xóa nếu cần điều tra |
| 5 | CloudFront: disable distribution → chờ triển khai xong → delete → chờ hoàn tất | Giữ S3 origin tồn tại đến khi distribution xóa xong; với OAC không xóa bucket trước distribution |
| 6 | CloudFront: xóa OAC, function (các stage nếu còn), custom response headers policy sau khi mọi distribution đã bỏ liên kết | Không xóa managed policies hoặc tài nguyên đang được distribution khác dùng |
| 7 | S3: Empty frontend bucket và bucket bulk gồm mọi versions/delete markers và incomplete uploads → Delete bucket | Chốt backup trước; không chỉ xóa các objects đang thấy ở chế độ mặc định |
| 8 | Secrets Manager: schedule deletion `/examtopics/staging/runtime` sau khi mọi consumer đã dừng, recovery window 7 ngày hoặc retention đã duyệt | Không force-delete-without-recovery; secret không còn truy cập được khi scheduled |
| 9 | CloudWatch: xóa hai alarm `examtopics-staging-api-errors`, `examtopics-staging-bulk-dlq`; export rồi xóa log groups `/aws/lambda/examtopics-staging-*` và `/aws/apigateway/examtopics-staging` | Giữ log cần retention trước khi xóa |
| 10 | IAM: xóa inline policies và hai role `examtopics-staging-api`, `examtopics-staging-bulk-worker` | Không đụng execution identity đang dùng teardown; shared policies giữ nguyên |
| 11 | AWS Budgets: xóa budget riêng chỉ sau khi xác nhận không còn nhu cầu giám sát phần tài nguyên đang cleanup | Giữ budget dùng chung và billing access; không thay account plan |

Nếu phát hiện thêm EC2/EIP/VPC/ECR của staging cũ, NAT Gateway, load balancer, endpoints hoặc service ngoài thiết kế, ghi vào inventory và xin scope riêng; không suy ra chúng an toàn để xóa. Làm tiếp mục 17.4 cho các thành phần ngoài root Terraform.

### 17.4. Tài nguyên ngoài Terraform — phải kiểm tra ở cả hai cách

| Thành phần | Cách dọn sau phê duyệt riêng |
| --- | --- |
| CodeBuild | Xóa project/webhook nếu chưa làm; xác nhận không còn build chạy |
| Release/control S3 bucket | Archive artifacts/state/release records cần giữ ra nơi khác; sau khi mọi writer đã dừng, Empty **mọi version/delete marker**, incomplete uploads rồi Delete. Đây là retire toàn bộ pipeline, không phải lock recovery trong hệ thống còn hoạt động |
| CodeConnections / GitHub App | Xóa connection dedicated khi không còn project dùng; chỉ revoke quyền repo/uninstall GitHub App nếu installation không phục vụ repo/service khác; giữ GitHub CI và Render integration production |
| Pipeline IAM | Sau khi mọi operation kết thúc: xóa service/monitor/deploy roles và customer-managed policies chỉ dùng staging, inline policies và attachments tương ứng. Giữ planning/deployment/billing identity cần cho cleanup đến cuối, không xóa role đang dùng hoặc role dùng chung |
| CloudWatch Logs / KMS của pipeline | Export/archive logs cần giữ theo retention được duyệt trước; xóa log group riêng. Chỉ schedule deletion customer-managed KMS key sau khi không còn logs/artifacts/backups cần decrypt và không còn consumer; waiting period **7–30 ngày**. Không xóa key dùng chung; PendingDeletion làm key không dùng được ngay |
| ACM `us-east-1` (frontend) | Chỉ khi không có trong state (cách B hoặc còn sót từ lần trước): Sau khi CloudFront đã xóa và certificate không còn In use, xóa certificate staging đã kiểm kê. Gỡ đúng validation CNAME chỉ khi không được certificate khác dùng; không xóa certificate production hoặc wildcard dùng chung |
| ACM `ap-southeast-2` (API) | Chỉ khi không có trong state (cách B hoặc còn sót từ lần trước): Sau khi custom domain API đã xóa và certificate không còn In use, xóa certificate `staging.api.<domain>`; gỡ validation CNAME tương ứng nếu không dùng chung |
| DNS | Chỉ khi không có trong state (cách B hoặc còn sót từ lần trước): Gỡ đúng frontend CNAME và API CNAME staging cũ và mới đã kiểm kê; kiểm tra cả A/AAAA/CNAME còn sót từ thời EC2. Không xóa zone, nameservers, apex, production hay email records |
| Atlas | Gỡ allowlist `0.0.0.0/0` của **project staging** (và `/32` cũ nếu còn) khi không còn consumer. Xóa database user/database/cluster/project **chỉ khi dành riêng staging**, đã backup và có phê duyệt riêng; nếu cluster shared thì chỉ dọn phần staging, giữ production |
| Google OAuth | Xóa staging redirect URIs/origins; chỉ xóa client/keys khi dành riêng staging và không còn consumer. Giữ dữ liệu cần retention; không disable API hoặc xóa Google Cloud project dùng chung |
| Các tài nguyên từng tạo thêm | Kiểm kê tài nguyên EC2 staging cũ (instance, EIP, EBS/snapshots, AMIs, VPC, ECR, SSM documents), log exports, S3 replication/log buckets, extra regions hoặc tài nguyên của các lần thử trước; xử lý retention và phê duyệt từng target, không chạy script xóa toàn account |

### 17.5. Xác nhận hoàn tất và kiểm tra chi phí

- Ghi từng resource: đã xóa / pending deletion kèm ngày dự kiến / cố ý giữ và lý do. Đối chiếu inventory với authorized Console/CLI reads, các region đã dùng và global services; Terraform thành công hoặc state rỗng không chứng minh account đã sạch.
- Xác nhận không còn HTTP API/custom domain, Lambda functions, SQS queues, S3 versions/multipart uploads, CodeBuild builds/project, log groups hoặc KMS key active ngoài retention đã duyệt; nếu từng có staging EC2, xác nhận không còn EC2/EIP/EBS/ECR. Đừng tạo build mới để “test đã xóa”.
- Secret/KMS còn trong recovery/waiting window phải được theo dõi đến kết quả cuối; không báo là đã xóa vĩnh viễn khi mới schedule. Giữ state/plan/approval records an toàn theo retention, không xóa bản state duy nhất để dọn workspace.
- Kiểm tra billing/spend sau khi dữ liệu usage được cập nhật; phí đã phát sinh vẫn có thể xuất hiện sau teardown. Cost Explorer/API đọc có thể tính phí, chỉ dùng khi có authorization tương ứng. Không cam kết bill bằng 0 ngay sau khi xóa.
- Chỉ kết thúc khi từng resource đã có kết quả hoặc retention owner rõ ràng, production vẫn hoạt động và không còn nguồn ghi/tự deploy lại staging. Khôi phục sau teardown là một deployment mới từ backups với phê duyệt mới.

Nguồn chính thức: [saved destroy plan](https://developer.hashicorp.com/terraform/cli/commands/plan), [apply saved plan](https://developer.hashicorp.com/terraform/cli/commands/apply), [delete CloudFront](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/HowToDeleteDistribution.html), [empty versioned S3 bucket](https://docs.aws.amazon.com/AmazonS3/latest/userguide/empty-bucket.html), [Secrets Manager deletion](https://docs.aws.amazon.com/secretsmanager/latest/userguide/manage_delete-secret.html), [KMS deletion](https://docs.aws.amazon.com/kms/latest/developerguide/deleting-keys.html).

## Tham chiếu

- [Kiến trúc và Console review](aws-staging-architecture.md), [runbook kỹ thuật hiện có](aws-staging-runbook.md), [cost estimate](aws-staging-costs.md), [CodeBuild develop](codebuild-develop.md).
- [AWS deployment approval](../policies/aws-deployment-approval.md), [cost guardrails](../policies/aws-cost-guardrails.md), [SEC-04 ownership cutover](../audit/sec-04-question-ownership.md), [SEC-07 transactions](../audit/sec-07-exam-mutations.md).
- [Terraform plan](https://developer.hashicorp.com/terraform/cli/commands/plan), [Terraform apply và saved-plan approval](https://developer.hashicorp.com/terraform/cli/commands/apply).
- [Lambda versions](https://docs.aws.amazon.com/lambda/latest/dg/configuration-versions.html), [Lambda aliases](https://docs.aws.amazon.com/lambda/latest/dg/configuration-aliases.html), [API Gateway HTTP API custom domain](https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-custom-domain-names.html), [Secrets Manager put-secret-value](https://docs.aws.amazon.com/cli/latest/reference/secretsmanager/put-secret-value.html).
- [Google OAuth web server](https://developers.google.com/identity/protocols/oauth2/web-server), [Cost Explorer API pricing](https://aws.amazon.com/aws-cost-management/aws-cost-explorer/pricing/).
