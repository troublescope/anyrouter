# Anyrouter

Gateway AI OpenAI-compatible di Cloudflare Workers, dibangun dengan Hono dan TypeScript. MVP ini merutekan chat ke OpenAI Chat Completions atau Anthropic Messages. Alias model dapat menunjuk ke satu target atau combo dengan beberapa target berurutan.

## Struktur

```text
admin/                     Dashboard React; di-build sebelum Worker
src/
  index.ts                 Endpoint Hono, autentikasi, validasi
  admin/                   Validasi JWT Cloudflare Access dan API konfigurasi
  api/                     Skema HTTP, respons error, pembaca JSON terbatas
  router.ts                Prioritas combo, fallback, dan kebijakan cooldown
  storage.ts               Akses konfigurasi dan hash API key di D1
  account-cooldown.ts       Durable Object SQLite per akun provider
  providers/               Adapter OpenAI/Anthropic, eksekusi upstream, SSE
migrations/
  0001_gateway.sql         Akun provider, alias, urutan target, dan router keys
  0002_usage_schema.sql    Tabel usage (belum ditulis oleh MVP)
  0003_admin_credentials.sql Label akun dan penyimpanan kredensial terenkripsi
examples/seed.sql          Contoh provider dan combo; tidak otomatis diterapkan
scripts/generate-key.mjs   Generator router key dan SQL registrasi
test/                      Tes Workers untuk gateway dan dashboard
wrangler.toml              Binding D1, Durable Objects, dan KV (cadangan search)
```

## Jalankan lokal

Butuh Node.js ≥ 22.12 dan npm. Untuk development di platform yang didukung Wrangler (misalnya Linux/macOS), gunakan Wrangler/Workerd dari dependensi proyek. Android/Termux memerlukan binary Workerd yang kompatibel dengan platform tersebut.

```sh
npm ci
cp .dev.vars.example .dev.vars
chmod 600 .dev.vars
npx wrangler d1 migrations apply DB --local
npx wrangler d1 execute DB --local --file examples/seed.sql
npm run key:generate
```

Isi `PROVIDER_API_KEYS` di `.dev.vars`, lalu jalankan perintah `INSERT` yang dicetak oleh generator. Simpan nilai `ar_…` yang dihasilkan di tempat aman; D1 hanya menyimpan hash SHA-256 dari key 256-bit acak. Jangan commit `.dev.vars` atau menyimpan key di seed.

Contoh struktur secret (ganti dengan kredensial asli):

```dotenv
PROVIDER_API_KEYS='{"openai-primary":"<openai-key>","anthropic-primary":"<anthropic-key>"}'
# Optional, only for Antigravity accounts (no hardcoded fallback; login fails clearly without it):
# ANTIGRAVITY_CLIENT_SECRET='<antigravity-oauth-client-secret>'
# Optional var: per-router-key request limit per minute (default 300, wrangler.toml [vars]):
# RATE_LIMIT_RPM='300'
```

Nilai `secret_ref` di D1 merujuk ke nama properti di objek tersebut. Akun tanpa secret dilewati. Ubah `upstream_model` di [`examples/seed.sql`](examples/seed.sql) sebelum menjalankan seed jika model contoh tidak tersedia di akun Anda. Untuk konfigurasi yang sudah dimasukkan, gunakan `UPDATE` langsung di D1. Operator dapat menonaktifkan alias/akun dengan `enabled = 0`; revoke key dengan mengisi `revoked_at = unixepoch()` atau atur `expires_at` sebagai Unix timestamp detik.

```sh
npm run dev
```

Gunakan base URL `http://localhost:8787/v1` dan API key router di OpenAI SDK. Contoh dengan `curl` (isi variabel `ROUTER_KEY` dengan key yang didaftarkan):

```sh
curl http://localhost:8787/v1/models \
  -H "Authorization: Bearer $ROUTER_KEY"

curl -N http://localhost:8787/v1/chat/completions \
  -H "Authorization: Bearer $ROUTER_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"router-default","messages":[{"role":"user","content":"Jelaskan D1 dalam satu kalimat."}],"stream":true,"stream_options":{"include_usage":true}}'
```

## Perilaku MVP

- **`GET /v1/models`** menampilkan alias aktif dengan setidaknya satu akun aktif. Ini daftar konfigurasi, bukan cek kesehatan atau kredensial upstream.
- **`POST /v1/chat/completions`** mendukung JSON atau SSE (`stream: true`), satu choice, pesan teks (string atau array part `text`), dan function tool calls termasuk `tool_choice`, `parallel_tool_calls`, serta pesan `tool`. Nilai `model` adalah alias D1, juga pada respons. Tool non-search **dieksekusi oleh klien**, bukan gateway. Untuk Anthropic, letakkan pesan `system`/`developer` sebelum dialog; limit output default 1.024 token jika tidak diberikan. Parameter yang didukung ada di [`src/api/chat-schema.ts`](src/api/chat-schema.ts); belum ada multimodal, `response_format`, atau opsi reasoning khusus provider.
- **Combo** dicoba menurut `model_routes.priority` (angka terkecil dulu, maksimal 8 target). Kredensial hilang dan akun cooldown dilewati. Error upstream sebelum respons JSON lengkap atau sebelum frame SSE pertama memicu fallback. Respons upstream `429` mengikuti `Retry-After` (detik atau HTTP-date, 1 detik–24 jam; default 60 detik), masalah otorisasi akun default 60 detik, dan kegagalan sementara default 15 detik. Penolakan input atau model upstream yang tidak ditemukan tidak memblokir seluruh akun. Jika semua target yang dapat digunakan terkena rate limit, router mengembalikan `429` dan `Retry-After` jika diketahui.
- **Streaming** tidak berganti provider setelah frame pertama; jika gagal, router mengirim frame error tanpa `[DONE]`. Batas waktu 25 detik per target untuk memperoleh respons JSON lengkap atau frame SSE pertama; SSE maksimum 5 menit per target. Batas body request 1 MiB dan respons JSON upstream 8 MiB.
- **`search`** boleh dihilangkan atau diisi `off`. `auto` dan `native` mengembalikan `400` sampai fase web search.

Upstream ditetapkan di adapter dan tidak bisa dipilih sebagai URL oleh klien. Simpan hanya model yang boleh diakses oleh semua pemegang router key di database ini; MVP belum memiliki scope per-key, kuota, atau rate limit klien. Gunakan HTTPS dan pertimbangkan rate limit Cloudflare sebelum membuka endpoint untuk pihak lain. Saat memakai combo, prompt dapat dikirim ke lebih dari satu provider jika terjadi fallback.

## Deploy ke Workers

1. Login ke akun Cloudflare tujuan dan buat resource jika belum tersedia:
   ```sh
   npx wrangler login
   npx wrangler d1 create anyrouter
   npx wrangler kv namespace create search-cache
   ```
2. Isi `database_id` dan ID `SEARCH_CACHE` di [`wrangler.toml`](wrangler.toml) dengan nilai asli. Durable Object dibuat lewat migrasi `v1` ketika deploy. KV belum dipakai oleh MVP.
3. Terapkan skema ke D1 produksi. Jangan jalankan seed lokal jika akan menggunakan dashboard untuk konfigurasi:
   ```sh
   npx wrangler d1 migrations apply DB --remote
   ```
4. Untuk deployment pertama, buat file secret baru dengan izin `0600`, di luar repo. Simpan `ADMIN_CREDENTIALS_KEY` dengan aman; jangan membuat ulang nilainya saat redeploy. Mengganti secret ini tanpa mengenkripsi ulang data membuat kredensial provider lama tidak dapat dibaca.
   ```sh
   secrets="$HOME/.config/anyrouter/production.env"
   mkdir -p "$(dirname "$secrets")"
   (umask 077; set -C; printf 'PROVIDER_API_KEYS={}\nADMIN_CREDENTIALS_KEY=%s\n' "$(openssl rand -base64 32)" > "$secrets")
   npm run deploy -- --secrets-file "$secrets"
   ```
   `PROVIDER_API_KEYS={}` cukup jika semua akun akan dibuat dari dashboard. Jangan unggah `.dev.vars` ke produksi. Setelah deployment pertama, `npm run deploy` mempertahankan secret Worker yang ada.

### Aktifkan dashboard dengan Cloudflare Access

Dashboard dan semua endpoint `/admin` menolak akses sampai validasi JWT dikonfigurasi. Agar login Cloudflare Access tidak mengganggu klien `/v1`, tambahkan [Custom Domain Worker](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/), misalnya `router.example.com`, di zone Cloudflare Anda.

1. Di **Zero Trust → Access controls → Applications**, buat satu [aplikasi Self-hosted](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/) dengan dua public hostname/path: `router.example.com/admin` dan `router.example.com/admin/*`. Wildcard tidak mencakup path induk. Buat kebijakan **Allow** hanya untuk email atau grup operator. Jangan tambahkan `/v1/*` dan jangan pakai **Bypass**.
2. Isi `CF_ACCESS_TEAM_DOMAIN` (misalnya `nama-tim.cloudflareaccess.com`, tanpa `https://`) dan `CF_ACCESS_AUD` (Application Audience Tag dari aplikasi tersebut) di [`wrangler.toml`](wrangler.toml), lalu jalankan `npm run deploy`. Worker memverifikasi signature, issuer, audience, dan masa berlaku JWT. `/v1/*` tetap membutuhkan router key Bearer, bukan JWT Access.
3. Buka `https://router.example.com/admin` lalu login. Tambahkan akun OpenAI atau Anthropic, buat alias dan susun target berdasarkan prioritas, lalu buat Router Key. Gunakan `https://router.example.com/v1` sebagai base URL klien dan alias combo sebagai `model`.

Perubahan akun, urutan combo, dan router key langsung tersimpan di D1, tanpa SQL atau deployment ulang. Ganti key provider lewat **Edit**; nilai sebelumnya tidak pernah dikirim kembali ke browser. Jika sebelumnya memakai `PROVIDER_API_KEYS`, key baru dari dashboard akan menggantikan key legacy untuk akun itu. Router key hanya ditampilkan saat dibuat dan hanya hash-nya disimpan. **Revoke** membatalkan akses untuk request berikutnya.

Pemeriksaan lokal: `npm run typecheck`, `npm test`, dan `npm run build` (dry run, tidak mengunggah apa pun). Setelah mengubah binding Wrangler, jalankan `npm run types` untuk memperbarui `worker-configuration.d.ts`.

## Tahap berikutnya

1. **Web search:** `auto` memilih search native jika target mendukungnya; jika tidak, gateway menambahkan dan menjalankan hanya tool `web_search` lewat Brave/Tavily, maksimum tiga putaran. `native` hanya memakai target yang mendukung search native. KV menyimpan cache hasil dengan TTL.
2. **Usage log:** tulis satu baris final per `X-Request-Id` setelah JSON selesai, SSE selesai, atau stream berhenti. Catat token, latency, dan estimasi biaya tanpa menyimpan prompt; token/biaya yang tidak diketahui tetap `NULL`. Tabel sudah ada, tetapi penulisan dan perhitungan biaya belum dibuat.
3. **Provider tambahan dan tampilan usage:** tambah adapter Gemini/OpenRouter dan tampilkan metrik per request di dashboard.
