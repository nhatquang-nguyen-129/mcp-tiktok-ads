# 03 — Triển khai

Làm sau [tài liệu 01](01-cai-dat.md). Mỗi tài khoản là một bộ `COMPANY` / `PROJECT` / `DEPARTMENT` / `ACCOUNT` và một service Cloud Run riêng, deploy từ cùng một image.

Tài liệu dùng chung project `mcp-ads-external-agent-prod` với bản Facebook, service account và secret tách riêng. Người dùng chốt 2026-12-28.

## Tên tài nguyên của KidsPlaza

| Tài nguyên | Tên | Code kiểm tra? |
|---|---|---|
| Cloud Run service | `kids-service-mcp-tiktok-ads-mkt-general` | ✅ khác thì từ chối khởi động |
| Firestore database | `kids-firestore-mcp-tiktok-ads-mkt-general` | ✅ |
| Secret | `kids_secret_mkt_{trường}_general` | ✅ |
| Service account | `sa-runtime-mcp-tiktok-ads` | Không |
| Google OAuth client | `kids-oauth2-mcp-tiktok-ads-mkt-general` | Không |
| Cloud Build trigger | `kids-trigger-mcp-tiktok-ads-mkt-general` (nhánh `main`), chạy bằng `sa-deploy-build-artifact-reg` dùng chung với bản Facebook | Không |
| Connector trên claude.ai | `kids-connector-mcp-tiktok-ads-mkt-general` (mỗi tài khoản một connector) | Không |

`DEPARTMENT` viết tắt, `ACCOUNT` đặt theo mục đích của tài khoản; code từ chối `main`, `default`, `prod`, `production`, `primary`. Trước 1.1.0 là `marketing` · `main`: bản 1.1.0 trở đi không khởi động trên service tên cũ.

### Cấu hình gcloud riêng, không ảnh hưởng project khác trên máy

Máy đang đăng nhập gcloud cho project khác (ví dụ pipeline data ads) thì **không** chạy `gcloud config set project` trên cấu hình
mặc định: lệnh đó đổi project mặc định của cả máy, pipeline dựa vào project mặc định sẽ chạy nhầm sang project này.
Cũng **không** chạy `gcloud auth application-default login`: lệnh đó ghi đè đăng nhập mà code pipeline đang dùng, và deploy không cần nó.

Tạo một cấu hình gcloud riêng (làm 1 lần):

```bash
gcloud config configurations list                  # ghi nhớ cấu hình đang active (thường là "default")
gcloud config configurations create mcp-ads        # lệnh này tự chuyển sang cấu hình mới
gcloud auth login                                  # chỉ thêm tài khoản, không xoá đăng nhập cũ (bỏ qua nếu dùng chung tài khoản)
gcloud config set account <email-dung-cho-mcp>
gcloud config set project mcp-ads-external-agent-prod
gcloud config configurations activate default      # trả máy về cấu hình cũ cho pipeline
```

Mỗi lần làm việc với project này, mở terminal mới và chỉ bật cấu hình riêng **trong terminal đó** (đóng terminal là hết):

```bash
export CLOUDSDK_ACTIVE_CONFIG_NAME=mcp-ads
gcloud config list                                 # kiểm tra: project = mcp-ads-external-agent-prod
PROJECT=mcp-ads-external-agent-prod
REGION=asia-southeast1
COMPANY=kids
DEPARTMENT=mkt
ACCOUNT=general
SERVICE=$COMPANY-service-mcp-tiktok-ads-$DEPARTMENT-$ACCOUNT
DB=$COMPANY-firestore-mcp-tiktok-ads-$DEPARTMENT-$ACCOUNT
SA_NAME=sa-runtime-mcp-tiktok-ads
SA=$SA_NAME@$PROJECT.iam.gserviceaccount.com
S=${COMPANY}_secret_${DEPARTMENT}                  # tiền tố secret
IMAGE=$REGION-docker.pkg.dev/$PROJECT/mcp-tiktok-ads/v1.1.0   # đúng version trong package.json
```

## 1. API và Artifact Registry (một lần cho cả project)

```bash
gcloud services enable run.googleapis.com secretmanager.googleapis.com firestore.googleapis.com \
  cloudbuild.googleapis.com artifactregistry.googleapis.com sheets.googleapis.com
gcloud artifacts repositories create mcp-tiktok-ads --repository-format=docker --location=$REGION
```

`sheets.googleapis.com` (Google Sheets API) để đọc sheet ngân sách.

## 2. Firestore và service account (mỗi tài khoản)

```bash
gcloud firestore databases create --database=$DB --location=$REGION --type=firestore-native
gcloud iam service-accounts create $SA_NAME --display-name="$SA_NAME" --description="Runtime identity for TikTok Ads MCP service"
# Chỉ được vào đúng database của tài khoản mình (IAM condition theo tên database):
gcloud projects add-iam-policy-binding $PROJECT --member=serviceAccount:$SA --role=roles/datastore.user \
  --condition="expression=resource.name == \"projects/$PROJECT/databases/$DB\",title=only-$ACCOUNT-db"
```

Không cấp quyền nào khác ở mức project. Quyền đọc secret cấp **từng secret** ở bước 4.

Chặn mọi truy cập Firestore từ client: Console → Firestore → chọn database → **Rules** → dán nội dung [deploy/firestore.rules](../deploy/firestore.rules) → Publish.

Tuỳ chọn, để Firestore tự dọn dữ liệu OAuth hết hạn: Firestore → **TTL** → thêm policy cho các collection group
`kv_pending`, `kv_code`, `kv_refresh`, trường `expires_at`.

## 3. Google OAuth client (đăng nhập bằng Google)

Console → **APIs & Services**:

1. **OAuth consent screen**: User type *External*, trạng thái *Testing*, thêm email của bạn vào *Test users*.
   Scope chỉ cần `openid`, `email`.
2. **Credentials → Create credentials → OAuth client ID** → *Web application*, tên `$COMPANY-oauth2-mcp-tiktok-ads-$DEPARTMENT-$ACCOUNT`.
   *Authorized JavaScript origins*: để trống (đăng nhập chạy phía server).
   *Authorized redirect URIs*: `https://<URL service>/oauth/google/callback`, chỉ một URI này cho cả trang duyệt lẫn connector của Claude.
   URL service có dạng cố định `https://$SERVICE-<số project>.$REGION.run.app` nên điền được trước khi deploy; deploy xong so lại với URL thật ở bước 5.
3. Ghi lại **Client ID** (không bí mật, đặt vào biến `GOOGLE_OAUTH_CLIENT_ID` ở bước 5). **Client secret** dán vào Secret Manager ở bước 4;
   Google chỉ hiện client secret lúc tạo, nên chép ngay (hoặc tải file JSON) rồi xoá file sau khi đã dán vào Secret Manager.

## 4. Secret

| Secret (`$S` = `kids_secret_mkt`) | Giá trị | Bắt buộc |
|---|---|---|
| `${S}_tiktok_token_access_${ACCOUNT}` | Token của app MCP riêng, không dùng token ETL | ✓ |
| `${S}_tiktok_account_id_${ACCOUNT}` | Advertiser ID, chỉ chữ số | ✓ |
| `${S}_tiktok_oauth_client_${ACCOUNT}` | Client secret ở bước 3 | ✓ |
| `${S}_tiktok_key_signing_${ACCOUNT}` | Khoá ký ngẫu nhiên ≥ 32 ký tự | ✓ |
| `${S}_budget_account_id_${ACCOUNT}` | ID sheet ngân sách, dùng chung với bản Facebook | Không: thiếu thì các tool ngân sách và `read_taxonomy` tắt |

Giá trị nhập qua Console → Secret Manager. Khoá ký sinh và chuyển thẳng, không hiện ra màn hình:

```bash
openssl rand -base64 48 | gcloud secrets create ${S}_tiktok_key_signing_${ACCOUNT} --data-file=-
for f in tiktok_token_access tiktok_account_id tiktok_oauth_client tiktok_key_signing budget_account_id; do
  gcloud secrets add-iam-policy-binding ${S}_${f}_${ACCOUNT} --member=serviceAccount:$SA --role=roles/secretmanager.secretAccessor
done
```

Share sheet ngân sách cho `$SA` với quyền **Viewer**. Khi mở ghi (`allow_write: true`) mà muốn dùng `plan_budget_*` thì đổi thành **Editor**; lúc chỉ đọc server không xin quyền ghi sheet.

## 5. Build và deploy

Trigger chạy khi `main` nhận code qua PR từ `branch_1x`: test → build → push image, không deploy. Lệnh `gcloud builds submit` dưới đây chỉ cần khi build tay.

```bash
gcloud builds submit --config=cloudbuild.yaml      # test → build → push image, không deploy
gcloud run deploy $SERVICE --image=$IMAGE --region=$REGION --service-account=$SA \
  --min-instances=0 --max-instances=1 --concurrency=20 --allow-unauthenticated \
  --set-env-vars=COMPANY=$COMPANY,PROJECT=$PROJECT,DEPARTMENT=$DEPARTMENT,ACCOUNT=$ACCOUNT,ALLOWED_EMAILS=<email>,GOOGLE_OAUTH_CLIENT_ID=<client-id>,PUBLIC_URL=https://$SERVICE-<số project>.$REGION.run.app
```

`--allow-unauthenticated` vì server tự xác thực bằng Google và `ALLOWED_EMAILS`. Kiểm tra `$URL/health` trả `ok`.

| Biến | Bắt buộc | Mặc định |
|---|---|---|
| `COMPANY`, `PROJECT`, `DEPARTMENT`, `ACCOUNT` | ✓ | |
| `PUBLIC_URL`, `ALLOWED_EMAILS`, `GOOGLE_OAUTH_CLIENT_ID` | ✓ | |
| `TIKTOK_API_VERSION` | | `v1.3` |
| `PLAN_TTL_MINUTES` | | `5` |
| `MAX_APPLIES_PER_DAY` | | `20` |
| `SESSION_TTL_DAYS` | | `30` (tối đa 90) |

## 6. Nối với Claude

claude.ai → **Settings → Connectors → Add custom connector**, tên `kids-connector-mcp-tiktok-ads-mkt-general`, URL `$URL/mcp`, đăng nhập bằng email trong `ALLOWED_EMAILS`. Gọi `check` trước tiên.

Không bật quyền ghi của connector TikTok chính thức trên cùng tài khoản: đường đó bỏ qua guard và bước duyệt.
