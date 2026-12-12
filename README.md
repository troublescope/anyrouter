# Anyrouter

Gateway AI OpenAI-compatible di Cloudflare Workers, dibangun dengan Hono dan TypeScript. MVP ini merutekan chat ke OpenAI Chat Completions atau Anthropic Messages. Alias model dapat menunjuk ke satu target atau combo dengan beberapa target berurutan.

## Struktur

```text
admin/                     Dashboard React; di-build sebelum Worker
src/
  index.ts                 Endpoint Hono, autentikasi, validasi
  admin/                   Validasi JWT Cloudflare Access dan API konfigurasi
  api/                     Skema HTTP, respons error, pembaca JSON terbatas
  router.ts                Strategi combo, filter kemampuan, dan fallback
  storage.ts               Akses konfigurasi dan hash API key di D1
  account-cooldown.ts       Koordinator SQLite untuk circuit breaker, latensi, dan round robin
  providers/               Adapter OpenAI/Anthropic, eksekusi upstream, SSE
  net/                     Egress via proxy: TLS userspace, dialer HTTP CONNECT/SOCKS5/trojan, socket dial
  passthrough.ts           Relay embeddings/images ke base OpenAI-compatible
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

## Hubungkan Claude Code dan Codex

Buat alias dengan target aktif dan gunakan **router key** (`ar_…`), bukan key provider. Contoh di bawah memakai alias `router-default` dari seed.

**Claude Code** memakai base URL tanpa `/v1`:

```sh
ANTHROPIC_BASE_URL=http://localhost:8787 ANTHROPIC_API_KEY="$ROUTER_KEY" claude --model router-default
```

Gunakan satu kredensial router. Jika `ANTHROPIC_AUTH_TOKEN` juga disetel, hapus atau samakan nilainya dengan `ANTHROPIC_API_KEY`.

**Codex CLI** memakai `/v1/responses`. Tambahkan ke `~/.codex/config.toml`:

```toml
model_provider = "anyrouter"
model = "router-default"

[model_providers.anyrouter]
name = "Anyrouter"
base_url = "http://localhost:8787/v1"
env_key = "ROUTER_KEY"
wire_api = "responses"
```

Ekspor `ROUTER_KEY` sebelum menjalankan `codex`. Responses bersifat stateless di router: `store` diabaikan dan riwayat dikirim via `input`, bukan `previous_response_id`.

## Perilaku MVP

- **`GET /v1/models`** menampilkan alias aktif dengan setidaknya satu akun aktif. Jika katalog menyediakan metadata, alias combo menyertakan `context_length` minimum yang diketahui dan `capabilities` (`tools`, `vision`, `reasoning`); nilai yang tidak diketahui tidak ditampilkan. Ini bukan cek kesehatan atau kredensial upstream.
- **`POST /v1/chat/completions`** mendukung JSON/SSE, satu choice, dan function tool calls. Parameter yang didukung ada di [`src/api/chat-schema.ts`](src/api/chat-schema.ts). Tool non-search **dieksekusi oleh klien**, bukan gateway.
- **`POST /v1/messages`** menerima format Anthropic (teks, gambar, tool, dan thinking untuk target native yang mendukungnya). Stream native diteruskan tanpa mengubah payload event. **`POST /v1/messages/count_tokens`** memberi estimasi lokal `chars/4` tanpa memanggil provider.
- **`POST /v1/responses`** menerima input teks atau riwayat message/function dan mengembalikan Responses JSON/SSE dengan usage jika tersedia.
- **Gemini** — `POST /v1/models/{model}:generateContent`, `:streamGenerateContent?alt=sse` (wajib `alt=sse`), dan `:countTokens` (estimasi lokal `chars/4`), plus `GET /v1beta/models`. Diterjemahkan ke router internal yang sama (teks, gambar inline, function calls/responses, `generationConfig`).
- **Embeddings & images** — `POST /v1/embeddings` dan `POST /v1/images/generations` diteruskan ke base OpenAI-compatible (built-in atau custom `openai-compatible`) dengan model upstream disubstitusikan; status/body upstream dipertahankan apa adanya, fallback hanya pada 429/5xx.
- **Scope per-key** — saat membuat router key, isi **Allowed models** (alias pisah koma) atau kolom `allowed_models` di D1 (migrasi `0017`): key terbatas hanya dapat memakai alias tersebut dan daftar `/v1/models` ikut terfilter; di luar scope balasannya `404 model_not_found` seperti model yang tidak dikenal.
- **Proxy egress** — field **Proxy URL** per akun di dashboard (tersimpan terenkripsi, didahulukan), atau secret opsional `PROVIDER_PROXIES='{"<secret_ref>":"socks5://user:pass@host:port"}'` / var `DEFAULT_PROXY_URL` untuk semua akun. Skema: `http(s)://` (CONNECT), `socks5://`, `trojan://password@host:port?sni=…&allowInsecure=1`. Handshake proxy berjalan plaintext, lalu koneksi di-upgrade ke TLS userspace di dalam tunnel (native `startTls` workerd tidak bisa membungkus socket yang sudah bertukar byte). Dial yang gagal sebelum byte request terkirim jatuh kembali ke `fetch` langsung; tombol Test akun melewati proxy yang sama.
- **Token Saver** aktif secara default pada Chat Completions, Messages, dan Responses. Hanya hasil tool teks yang diproses: mulai dari 2.048 karakter, maksimum 16.384 karakter untuk dua putaran tool terbaru dan 2.048 untuk yang lebih lama. Hasil error mendapat batas 32.768 karakter tanpa pemotongan per baris; diff hanya dibersihkan dan dideduplikasi. Gambar dan data yang tampak biner tidak diubah. Penanda `[anyrouter: … omitted]` menunjukkan keluaran yang dipotong; jalankan ulang tool dengan rentang lebih kecil untuk mendapatkan bagian tersebut. Atur lewat **Dashboard → Endpoint settings** atau `GET`/`PUT /admin/api/settings/token-saver` (`enabled`, `minSize`, `recentCap`, `oldCap`). Perubahan pengaturan dapat membutuhkan hingga 30 detik untuk berlaku di isolate lain. Kirim `x-anyrouter-no-compress: 1` untuk satu request tanpa kompresi; header `x-anyrouter-saved-tokens` melaporkan estimasi karakter yang dihemat dibagi empat (dibulatkan ke bawah). Statistik harian memakai UTC. Terapkan migrasi `0015_usage_saved_tokens.sql` sebelum menjalankan versi ini.
- **Combo** menyaring target berdasarkan dukungan tool dan batas konteks yang diketahui. Strategi `priority` (default) mengikuti `model_routes.priority` dan memakai rendezvous hashing hanya saat prioritas sama. Pilihan lain: `round_robin`, `weighted`, `fastest` (TTFB EWMA), dan `cheapest` (model gratis dulu). Atur strategi dan bobot lewat dashboard.
- **Fallback** melewati target dalam cooldown. Dua kegagalan sementara atau satu `429` membuka circuit breaker per akun dan model; backoff mulai dari 10 detik dan menghormati `Retry-After` yang lebih panjang. `401`/`403` menandai akun perlu autentikasi ulang selama 30 menit; `content-blocked` dan `model_not_found` menahan target masing-masing 12 detik dan 10 menit. Kesalahan input `400`/`413`/`422` langsung dikembalikan tanpa fallback.
- **Streaming** tidak berganti provider setelah frame pertama; jika gagal, router mengirim frame error tanpa `[DONE]`. Batas waktu 25 detik per target untuk memperoleh respons JSON lengkap atau frame SSE pertama; SSE maksimum 5 menit per target. Batas body request 1 MiB dan respons JSON upstream 8 MiB.
- **`search`** boleh dihilangkan atau diisi `off`. `auto` dan `native` mengembalikan `400` sampai fase web search.

Upstream ditetapkan di adapter dan tidak bisa dipilih sebagai URL oleh klien. Router key tanpa scope dapat memakai semua model di database ini; batasi dengan **Allowed models** bila satu key hanya boleh mengakses subset model. Rate limit klien memakai `RATE_LIMIT_RPM` per router key (default 300/menit). Gunakan HTTPS dan pertimbangkan rate limit Cloudflare sebelum membuka endpoint untuk pihak lain. Saat memakai combo, prompt dapat dikirim ke lebih dari satu provider jika terjadi fallback.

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

Pemeriksaan lokal: `npm run typecheck`, `npm test`, dan `npm run build` (dry run, tidak mengunggah apa pun). Di Termux, gunakan [harness mock tanpa Wrangler](docs/ARCHITECTURE.md#local-harness-stage-3-no-wrangler). Setelah mengubah binding Wrangler, jalankan `npm run types` untuk memperbarui `worker-configuration.d.ts`.

## Tahap berikutnya

1. **Web search:** `auto` memilih search native jika target mendukungnya; jika tidak, gateway menambahkan dan menjalankan hanya tool `web_search` lewat Brave/Tavily, maksimum tiga putaran. `native` hanya memakai target yang mendukung search native. KV menyimpan cache hasil dengan TTL.
2. **Usage log:** tulis satu baris final per `X-Request-Id` setelah JSON selesai, SSE selesai, atau stream berhenti. Catat token, latency, dan estimasi biaya tanpa menyimpan prompt; token/biaya yang tidak diketahui tetap `NULL`. Tabel sudah ada, tetapi penulisan dan perhitungan biaya belum dibuat.
3. **Provider tambahan dan tampilan usage:** tambah adapter Gemini/OpenRouter dan tampilkan metrik per request di dashboard.
