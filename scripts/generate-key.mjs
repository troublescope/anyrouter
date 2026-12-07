import { createHash, randomBytes, randomUUID } from "node:crypto";

const key = `ar_${randomBytes(32).toString("hex")}`;
const id = randomUUID();
const hash = createHash("sha256").update(key).digest("hex");

console.log(`Simpan API key ini; D1 hanya menyimpan hash: ${key}\n`);
console.log("Jalankan untuk mendaftarkan key di D1 lokal:");
console.log(`npx wrangler d1 execute DB --local --command "INSERT INTO router_keys (id, label, key_hash) VALUES ('${id}', 'cli', '${hash}')"`);
