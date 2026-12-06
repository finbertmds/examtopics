# Deploy staging bằng GitHub Actions (access key)

Workflow [`.github/workflows/deploy-staging.yml`](../../.github/workflows/deploy-staging.yml) là đường deploy thật cho AWS staging (ap-southeast-2). [CodeBuild](codebuild-develop.md) chỉ còn giữ để tham khảo, không chạy. Render production (`deploy.yml`, `deploy-backend.yml`) không bị ảnh hưởng.

```mermaid
flowchart TD
  P[Push develop / Run workflow] --> S[changes: so với lần deploy thành công gần nhất]
  P --> C[ci.yml: mọi offline gate]
  S --> B[build: unittest, ZIP + frontend, artifact + SHA-256 — không có secret]
  B --> D[deploy: environment staging, không chạy npm/node]
  C --> D
  D --> V[Kiểm tra hash artifact, develop vẫn ở commit này]
  V --> I[Kiểm tra account + region, Free plan / credits / chi phí]
  I --> L[Lambda: publish → wait → alias live → /health/readiness, lỗi thì rollback alias]
  L --> F[S3 frontend: assets trước, index.html cuối]
```

## Khi nào chạy

- **Push lên `develop`** có đổi `examtopics-backend/**`, `examtopics-practice/**`, `deploy/**`, `.nvmrc` hoặc file workflow.
  - Chỉ deploy phần đã đổi **từ commit của lần chạy thành công gần nhất** của workflow trên `develop` (đọc qua GitHub API). Như vậy thay đổi của lần chạy lỗi, bị hủy hoặc bị bỏ qua vẫn được deploy ở lần sau.
  - Đổi `deploy/**`, `.nvmrc` hoặc file workflow thì deploy cả hai.
- **Run workflow** (`workflow_dispatch`) trên `develop`: deploy cả hai. Branch khác bị bỏ qua.
- Lần chạy đầu tiên (chưa có lần thành công nào) hoặc sau force push: deploy cả hai.
- `concurrency: deploy-staging` cho chạy từng lần một và không hủy lần đang chuyển alias. GitHub chỉ giữ một lần chạy đang chờ: lần chờ cũ bị hủy khi có lần mới, nhưng không mất thay đổi nào nhờ quy tắc so với lần thành công ở trên. Cơ chế này thay cho khóa S3 và `state.json` của CodeBuild.
- Job deploy dừng với lỗi nếu `develop` đã có commit mới hơn, nên *Re-run* một lần chạy cũ không đưa staging về code cũ. Lần chạy của commit mới sẽ deploy.
- Commit chỉ sửa docs hoặc infra không trigger deploy. Terraform không bao giờ được apply từ workflow.

## Thiết lập một lần (mỗi bước cần phê duyệt riêng theo [deployment policy](../policies/aws-deployment-approval.md))

### 1. IAM user và access key

1. Tạo IAM user riêng, ví dụ `examtopics-staging-github-deploy`. User này không có Console password và không gắn policy nào khác.
2. Gắn inline policy [`deploy/github/iam/deploy-user-policy.json`](../../deploy/github/iam/deploy-user-policy.json) sau khi thay `<ACCOUNT_ID>`, `<API_FUNCTION_NAME>`, `<WORKER_FUNCTION_NAME>` và `<FRONTEND_BUCKET>` bằng giá trị từ Terraform outputs.
   - Policy cho phép publish và đọc/cập nhật alias của hai function, ghi vào bucket frontend, và đọc Free plan / Cost Explorer. Script chỉ chuyển alias `live`; quyền IAM `GetAlias`/`UpdateAlias` áp dụng trên ARN function không có hậu tố `:live`, nên không giới hạn tên alias bằng ARN này. Xem [AWS Service Authorization Reference](https://docs.aws.amazon.com/service-authorization/latest/reference/list_lambda.html).
   - Nếu gặp `AccessDeniedException` ở `lambda get-alias`, kiểm tra policy của đúng IAM user chứa access key trong Environment `staging`: hai action `lambda:GetAlias` và `lambda:UpdateAlias` phải có resource `arn:aws:lambda:ap-southeast-2:<ACCOUNT_ID>:function:<API_FUNCTION_NAME>` và ARN worker tương ứng, không thêm `:live`. Sửa file trong repo không tự cập nhật policy đã gắn trên AWS; cập nhật IAM cần phê duyệt riêng. Nếu policy đã đúng, kiểm tra account/region/function name, permissions boundary và explicit Deny.
   - Không có quyền IAM, Terraform, secret, DNS hay xóa object.
   - Có thêm một `Deny` rõ ràng cho `iam:*`, `organizations:*`, `account:*`, `sts:AssumeRole` và nâng Free plan (`freetier:UpgradeAccountPlan`). Nếu sau này có policy khác vô tình gắn vào user, các quyền này vẫn bị chặn. Tên action nâng plan cần đối chiếu với Service Authorization Reference trước khi gắn.
3. Tạo một access key cho user. Không lưu key trong repo, file `.env` hay chat.

### 2. GitHub Environment `staging`

Vào **Settings → Environments → New environment** và đặt tên `staging`.

- **Deployment branches and tags:** chọn *Selected branches*, chỉ `develop`.
- Tùy chọn: bật *Required reviewers* nếu muốn duyệt tay từng lần deploy.

**Environment secrets:**

| Secret | Giá trị |
| --- | --- |
| `AWS_ACCESS_KEY_ID` | Access key của IAM user deploy |
| `AWS_SECRET_ACCESS_KEY` | Secret key tương ứng |
| `AWS_SESSION_TOKEN` | Chỉ thêm nếu dùng credentials tạm thời; khi hết hạn phải cập nhật cả ba secret cùng lúc |

Đặt các secret này ở **Environment**, không đặt ở *Repository secrets*. Như vậy chỉ job `deploy` chạy trên `develop` đọc được chúng.

**Repository variables** (*Settings → Secrets and variables → Actions → Variables*). Đây là giá trị công khai (được nhúng vào bundle frontend), dùng ở job build vốn không có environment. Dùng tiền tố `STAGING_` để tránh dùng nhầm cấu hình khi repository build cả staging và production:

| Variable | Giá trị |
| --- | --- |
| `STAGING_REACT_APP_BACKEND_URL` | `api_url`, ví dụ `https://staging.api.examtopics.finbert.ngo` |
| `STAGING_REACT_APP_FRONTEND_URL` | `frontend_url` |

Workflow ánh xạ hai biến này thành `REACT_APP_BACKEND_URL` và `REACT_APP_FRONTEND_URL` khi build; bước kiểm tra readiness backend cũng dùng cùng URL backend staging. Nếu đã tạo repository variables với tên cũ, cần tạo hai biến `STAGING_*` ở trên trước lần chạy workflow tiếp theo; workflow không dùng tên cũ làm giá trị dự phòng.

Không chuyển hai biến này vào Environment `staging`: job `build` không khai báo environment nên không đọc được chúng. Giữ AWS secrets trong Environment `staging`, chỉ job `deploy` sử dụng. Nếu sau này build production bằng GitHub Actions, dùng repository variables riêng với tiền tố `PRODUCTION_` và ánh xạ tương tự. Hiện frontend production được build trên Render, nên cấu hình build production vẫn đặt tại Render.

**Environment variables** của `staging` (lấy từ `terraform output`):

| Variable | Giá trị |
| --- | --- |
| `AWS_ACCOUNT_ID` | Account staging, 12 chữ số |
| `AWS_REGION` | `ap-southeast-2` (giá trị khác sẽ bị từ chối) |
| `API_FUNCTION_NAME` | `lambda_function_names.api` |
| `WORKER_FUNCTION_NAME` | `lambda_function_names.worker` |
| `API_READINESS_URL` | `<api_url>/health/readiness`, cùng host với repository variable `STAGING_REACT_APP_BACKEND_URL` và host phải bắt đầu bằng `staging.` |
| `FRONTEND_BUCKET` | `frontend_bucket` |
| `AWS_EXPECTED_MONTHLY_USD` | Dự toán tháng đã review (lớn hơn 0 và không quá 20), ví dụ `4.75` |

### 3. Bảo vệ branch

`develop` cần được bảo vệ: phải review trước khi merge, đặc biệt các thay đổi trong `deploy/**` và `.github/workflows/**`, và giới hạn người được push. Ai push được lên `develop` thì cũng deploy được lên staging.

### 4. Kiểm tra secret runtime của staging

Staging chỉ được dùng project Atlas, OAuth client Google và JWT/session secret **riêng**, không dùng chung với production. Key deploy có thể thay code Lambda staging, và code đó đọc được runtime secret. Nếu staging dùng chung secret với production, lộ key deploy thì production cũng bị ảnh hưởng.

## Workflow làm gì

1. **changes** (không có secret): `deploy/github/staging.py changes` chọn phần cần deploy.
2. **ci**: gọi lại [`ci.yml`](../../.github/workflows/ci.yml). Job này không nhận secret.
3. **build** (không có environment, không có secret):
   1. Chạy unittest offline của `deploy/github` và `deploy/codebuild`.
   2. Build ZIP backend bằng [`package_backend.py`](../../deploy/codebuild/package_backend.py) (allowlist, không bao giờ chứa file bị gitignore).
   3. Build frontend bằng `npm run build`, với `REACT_APP_*` đã được kiểm tra là origin HTTPS.
   4. Upload artifact `staging-release` (giữ 7 ngày) và ghi SHA-256 vào output của job.
   - Mọi code npm/node (install script của dependency, plugin build) chỉ chạy ở job này, nên không chạm được tới key.
4. **deploy** (environment `staging`):
   1. Checkout sạch, chỉ có Python. Không chạy npm hay node.
   2. Tải artifact, kiểm tra SHA-256 khớp với job build.
   3. Dừng nếu `develop` không còn ở commit này.
   4. Từ đây trở đi, chỉ các step dùng AWS mới nhận key:
      - `staging.py identity`: account của key phải khớp `AWS_ACCOUNT_ID`, region phải là `ap-southeast-2`.
      - `deploy_support.py guard`: Free plan ACTIVE, credits ≥ USD 20, chi phí gross của tháng ≤ USD 20. Không đạt thì dừng (bắt buộc theo `AGENTS.md`).
      - Backend: `deploy_support.py lambda`, chạy API rồi worker: `update-function-code --publish` → hai waiter → `update-alias live` → `GET /health/readiness`. Lỗi ở bất kỳ bước nào thì mọi alias đã chuyển được trả về version trước, và frontend không được publish.
      - Frontend: `staging.py frontend`. Kiểm tra bucket có versioning, sync assets (trừ `index.html`), rồi upload `index.html` cuối cùng với `Cache-Control: no-cache`.
      - CloudFront không cần invalidation: `index.html` dùng CachingDisabled, còn `/assets/*` là file có hash.
   5. **Job summary** ghi version Lambda mới và VersionId của `index.html` (cũ và mới). Đó là record dùng khi cần rollback. Ở lần deploy frontend đầu tiên, `previous_index_version=None` vì bucket chưa có `index.html` nào, nên không có bản cũ để rollback.

## Rollback (cần phê duyệt riêng)

- **Backend:** chuyển alias về version cũ, lấy số version từ summary của lần chạy trước:
  ```bash
  aws lambda update-alias --function-name examtopics-staging-api --name live --function-version <previous>
  aws lambda update-alias --function-name examtopics-staging-bulk-worker --name live --function-version <previous>
  ```
- **Frontend:** copy version `index.html` cũ lên làm bản hiện hành (`previous_index_version` trong summary):
  ```bash
  aws s3api copy-object --bucket <FRONTEND_BUCKET> --key index.html \
    --copy-source "<FRONTEND_BUCKET>/index.html?versionId=<previous_index_version>" \
    --cache-control no-cache --content-type 'text/html; charset=utf-8' --metadata-directive REPLACE
  ```
- Cách khác là revert commit trên `develop`. Push đó sẽ deploy lại, nên cũng cần phê duyệt.

## Xoay vòng và thu hồi key

- Tạo key mới, cập nhật secret trong Environment `staging`, chạy *Run workflow* một lần, rồi **deactivate** và xóa key cũ.
- Nếu nghi key bị lộ: deactivate key ngay trong IAM, kiểm tra CloudTrail của IAM user, rồi tạo key mới.
- Xoay key định kỳ (ví dụ 90 ngày). Dùng credentials tạm thời (`AWS_SESSION_TOKEN`) thì phải cập nhật cả ba secret mỗi lần hết hạn.

## Kiểm tra offline

```bash
python3 -m unittest discover -s deploy/github -p 'test_*.py'
```

```bash
python3 -m unittest discover -s deploy/codebuild -p 'test_*.py'
```

Thử chọn phần deploy cho một commit, không gọi AWS:

```bash
GITHUB_EVENT_NAME=push python3 deploy/github/staging.py changes "$(git rev-parse HEAD~1)" "$(git rev-parse HEAD)"
```
