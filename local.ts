/**
 * Local (no-wrangler) runtime for the Anyrouter Worker on Termux/Node.
 *
 * - D1  → node:sqlite in-memory DB with the real migrations/ applied
 * - KV  → Map with lazy TTL expiry
 * - DO  → plain instances of the real AccountCooldown class, one in-memory
 *         SQLite storage per name (via cloudflare-stub.ts base class)
 * - Assets / vars / secrets → plain objects
 *
 * Dispatch goes through the real Hono app: app.fetch(request, env, ctx).
 * Bundle with esbuild (alias cloudflare:workers → ./cloudflare-stub.ts) and
 * run with node. See docs/ARCHITECTURE.md.
 */
import { DatabaseSync } from "node:sqlite";
import { timingSafeEqual as nodeTimingSafeEqual } from "node:crypto";
// Node's webcrypto lacks subtle.timingSafeEqual (present in Workers, used by
// src/admin/access.ts). Polyfill it so local auth behaviour matches production.
if (typeof (crypto.subtle as unknown as { timingSafeEqual?: unknown }).timingSafeEqual !== "function") {
  (crypto.subtle as unknown as { timingSafeEqual: unknown }).timingSafeEqual = (a: ArrayBuffer, b: ArrayBuffer) =>
    nodeTimingSafeEqual(new Uint8Array(a), new Uint8Array(b));
}

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import app from "./src/index";
import { AccountCooldown } from "./src/account-cooldown";
import { hashRouterKey } from "./src/credentials";

// ---------------------------------------------------------------- D1 shim
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

class LocalPrepared {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  constructor(
    private db: DatabaseSync,
    private sql: string,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    private params: any[] = [],
  ) {}

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  bind(...params: any[]): LocalPrepared {
    return new LocalPrepared(this.db, this.sql, params);
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async first<T = any>(column?: string): Promise<T | null> {
    const rows = this.db.prepare(this.sql).all(...this.params) as Any[];
    if (!rows.length) return null;
    const row = rows[0];
    return (column ? (row[column] ?? null) : row) as T;
  }

  async all<T = unknown>(): Promise<{ results: T[]; success: boolean; meta: object }> {
    const rows = this.db.prepare(this.sql).all(...this.params) as T[];
    return { results: rows, success: true, meta: {} };
  }

  executeBatchStatement() {
    return /^\s*SELECT\b/i.test(this.sql) ? this.all() : this.run();
  }

  async run(): Promise<{ success: boolean; meta: { changes: number; last_row_id: number } }> {
    const info = this.db.prepare(this.sql).run(...this.params);
    return {
      success: true,
      meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid ?? 0) },
    };
  }
}

export class LocalD1 {
  constructor(readonly db: DatabaseSync) {}
  prepare(sql: string): LocalPrepared {
    return new LocalPrepared(this.db, sql);
  }
  async batch(statements: LocalPrepared[]): Promise<unknown[]> {
    this.db.exec("BEGIN");
    try {
      const out: unknown[] = [];
      for (const stmt of statements) out.push(await stmt.executeBatchStatement());
      this.db.exec("COMMIT");
      return out;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}

// ---------------------------------------------------------------- KV shim
export class LocalKV {
  private map = new Map<string, { value: string; expiresAt: number | null }>();

  async get(key: string | string[], type?: string): Promise<unknown> {
    if (Array.isArray(key)) return new Map(await Promise.all(key.map(async (id) => [id, await this.get(id, type)] as const)));
    const entry = this.map.get(key);
    if (!entry) return null;
    if (entry.expiresAt !== null && entry.expiresAt <= Date.now()) {
      this.map.delete(key);
      return null;
    }
    return type === "json" ? JSON.parse(entry.value) : entry.value;
  }

  async put(key: string, value: unknown, opts?: { expirationTtl?: number }): Promise<void> {
    this.map.set(key, {
      value: String(value),
      expiresAt: opts?.expirationTtl ? Date.now() + opts.expirationTtl * 1000 : null,
    });
  }

  async delete(key: string): Promise<void> {
    this.map.delete(key);
  }

  clear(): void {
    this.map.clear();
  }
  get size(): number {
    return this.map.size;
  }
}

// ------------------------------------------------------- Durable Object shim
class LocalSqlStorage {
  constructor(private db: DatabaseSync) {}
  exec(sql: string, ...params: Any[]): { toArray: () => Any[] } {
    const head = sql.trim().toUpperCase();
    if (head.startsWith("SELECT") || head.startsWith("WITH") || head.startsWith("PRAGMA") || /\bRETURNING\b/.test(head)) {
      const rows = this.db.prepare(sql).all(...params) as Any[];
      return { toArray: () => rows };
    }
    this.db.prepare(sql).run(...params);
    return { toArray: () => [] };
  }
}

export class LocalDONamespace {
  private byName = new Map<string, { db: DatabaseSync; instance: AccountCooldown }>();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  constructor(private env: any) {}
  getByName(name: string): AccountCooldown {
    let entry = this.byName.get(name);
    if (!entry) {
      const db = new DatabaseSync(":memory:");
      const ctx = { storage: { sql: new LocalSqlStorage(db) } };
      entry = { db, instance: new AccountCooldown(ctx as Any, this.env) };
      this.byName.set(name, entry);
    }
    return entry.instance;
  }
  clear(): void {
    for (const { db } of this.byName.values()) db.close();
    this.byName.clear();
  }
}

// ---------------------------------------------------------------- context
export interface LocalContext {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  env: any;
  sqlite: DatabaseSync;
  kv: LocalKV;
  cooldowns: LocalDONamespace;
  flush(): Promise<void>;
  seed(): Promise<void>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fetch(path: string, init?: any): Promise<Response>;
}

export const TEST_TOKEN = `ar_${"01".repeat(32)}`;
export const OPENAI_ACCOUNT = "local-openai-acct";
export const ANTHROPIC_ACCOUNT = "local-anthropic-acct";
export const TEST_ADMIN_USER = "admin";
export const TEST_ADMIN_PASSWORD = "local-admin-password";

export function createLocalContext(): LocalContext {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON");
  const migrationDir = join(process.cwd(), "migrations");
  for (const file of readdirSync(migrationDir).filter((f) => f.endsWith(".sql")).sort()) {
    sqlite.exec(readFileSync(join(migrationDir, file), "utf8"));
  }
  const db = new LocalD1(sqlite);
  const kv = new LocalKV();

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const env: any = {
    DB: db,
    SEARCH_CACHE: kv,
    // Serves the real built admin assets (admin/dist) when present, so
    // favicon/font/code routes can be exercised without wrangler.
    ADMIN_ASSETS: {
      fetch: async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const path = new URL(url).pathname.replace(/^\//, "");
        const file = join(process.cwd(), "admin", "dist", path);
        if (!existsSync(file)) return new Response("not found", { status: 404 });
        const ext = file.split(".").pop() ?? "";
        const types: Record<string, string> = {
          html: "text/html", css: "text/css", js: "text/javascript",
          svg: "image/svg+xml", woff2: "font/woff2",
        };
        return new Response(readFileSync(file), {
          headers: { "Content-Type": types[ext] ?? "application/octet-stream" },
        });
      },
    },
    ADMIN_USERNAME: TEST_ADMIN_USER,
    ADMIN_PASSWORD: TEST_ADMIN_PASSWORD,
    // 32 bytes base64 (same test value as vitest.config.ts) — never a real secret.
    ADMIN_CREDENTIALS_KEY: "FhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhY=",
    PROVIDER_API_KEYS: JSON.stringify({
      "test-openai": "fake-openai-secret",
      "test-anthropic": "fake-anthropic-secret",
    }),
  };
  const cooldowns = new LocalDONamespace(env);
  env.ACCOUNT_COOLDOWN = cooldowns;

  let pending: Promise<unknown>[] = [];
  const ctx: LocalContext = {
    env,
    sqlite,
    kv,
    cooldowns,
    async flush() {
      const batch = pending;
      pending = [];
      await Promise.allSettled(batch);
    },
    async seed() {
      const hash = await hashRouterKey(TEST_TOKEN);
      await db.batch([
        db.prepare("INSERT INTO router_keys (id, label, key_hash) VALUES ('client', 'local test', ?)").bind(hash),
        db.prepare(
          `INSERT INTO provider_accounts (id, label, provider, secret_ref) VALUES
             (?, 'OpenAI local', 'openai', 'test-openai'),
             (?, 'Anthropic local', 'anthropic', 'test-anthropic')`,
        ).bind(OPENAI_ACCOUNT, ANTHROPIC_ACCOUNT),
        db.prepare(
          `INSERT INTO models (id, enabled) VALUES
             ('combo', 1), ('openai-only', 1), ('claude-only', 1), ('disabled', 0), ('empty', 1)`,
        ),
        db.prepare(
          `INSERT INTO model_routes (model_id, priority, account_id, upstream_model) VALUES
             ('combo', 1, ?, 'upstream-openai'), ('combo', 2, ?, 'upstream-claude'),
             ('openai-only', 1, ?, 'upstream-openai'), ('claude-only', 1, ?, 'upstream-claude'),
             ('disabled', 1, ?, 'upstream-openai')`,
        ).bind(OPENAI_ACCOUNT, ANTHROPIC_ACCOUNT, OPENAI_ACCOUNT, ANTHROPIC_ACCOUNT, OPENAI_ACCOUNT),
      ]);
    },
    async fetch(path, init = {}) {
      const headers = new Headers(init?.headers ?? {});
      const body = init?.body;
      if (typeof body === "string" && !headers.has("content-length")) {
        headers.set("content-length", String(new TextEncoder().encode(body).byteLength));
      }
      const request = new Request(new URL(path, "https://local.test"), { ...init, headers });
      const execCtx = {
        waitUntil(p: Promise<unknown>) {
          pending.push(Promise.resolve(p).catch(() => undefined));
        },
        passThroughOnException() {},
      };
      return app.fetch(request as Any, env, execCtx as Any) as Promise<Response>;
    },
  };
  return ctx;
}
