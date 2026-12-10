import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createD1Repository } from "@/db/adapters/d1";
import { notificationDeliveries, notificationEvents } from "@/db/schema";
import * as runtime from "@/lib/runtime/repository";
import * as senders from "@/lib/notifications/senders/factory";
import { createTestDb } from "./test/helpers";
import worker from "./custom-worker";

// The generated OpenNext fetch handler isn't needed by scheduled().
vi.mock("./.open-next/worker.js", () => ({ default: { fetch: vi.fn() } }));

const now = new Date("2026-08-14T12:00:00Z");
const hostname = "expiry.example.com";
const chatId = "123456789";
const token = "123456789:fake_token_for_scheduled_test";
const endpoint = "https://telegram.example.test";

// Exercise the real D1 repository and SQL, using the existing in-memory SQLite
// test database behind a stand-in for the D1 transport.
function sqliteD1(sqlite: ReturnType<typeof createTestDb>["$client"]) {
  function prepare(sql: string, params: unknown[] = []) {
    const statement = sqlite.prepare(sql);
    function execute<T>() {
      const results = statement.reader ? (statement.all(...params) as T[]) : [];
      const info = statement.reader ? undefined : statement.run(...params);
      return {
        success: true,
        results,
        meta: { changes: info?.changes ?? 0, last_row_id: Number(info?.lastInsertRowid ?? 0) },
      };
    }
    return {
      bind: (...values: unknown[]) => prepare(sql, values),
      first: async <T>() => (statement.get(...params) as T | undefined) ?? null,
      all: async <T>() => execute<T>(),
      run: async () => execute(),
      raw: async () => statement.raw().all(...params),
      execute,
    };
  }
  return {
    prepare,
    batch: async <T>(statements: ReturnType<typeof prepare>[]) =>
      sqlite.transaction(() => statements.map((statement) => statement.execute<T>()))(),
    exec: async (sql: string) => {
      sqlite.exec(sql);
      return { count: 0, duration: 0 };
    },
  };
}

async function setup() {
  const db = createTestDb();
  onTestFinished(() => {
    db.$client.close();
  });
  const binding = sqliteD1(db.$client);
  const env = {
    DB: binding as unknown as D1Database,
    CONFIG_TELEGRAM_ENDPOINT: endpoint,
    TEST_TELEGRAM_TOKEN: token,
  };
  const repo = createD1Repository(binding);
  // Vitest cannot load the Worker's Wrangler-resolved require() alias.
  vi.spyOn(runtime, "getRepository").mockImplementation(async ({ d1 } = {}) => {
    expect(d1).toBe(binding);
    return repo;
  });
  const factory = vi.spyOn(senders, "createSender");
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ ok: true }));
  vi.stubGlobal("fetch", fetch);
  const domain = await repo.createDomain(hostname, {
    expirationSource: "manual",
    expirationDate: "2026-08-20",
  });
  const channelId = await repo.createChannel(
    "telegram",
    "Test Telegram",
    JSON.stringify({ chatId, secretRef: "TEST_TELEGRAM_TOKEN" }),
  );
  if (!domain) throw new Error("Failed to seed expiration domain");
  await repo.setExpirationReminders(domain.id, [7]);
  await repo.createRule({
    name: "Expiration reminder",
    domainId: domain.id,
    source: "expiration",
    eventType: "expiration_reminder",
    channelId,
    enabled: true,
  });
  const tick = () => worker.scheduled({} as ScheduledController, env, {} as ExecutionContext);
  return { db, repo, fetch, factory, tick };
}

beforeEach(() => vi.useFakeTimers({ toFake: ["Date"] }).setSystemTime(now));
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Cloudflare scheduled notifications", () => {
  it("selects the Telegram sender, persists sent, and does not duplicate the reminder", async () => {
    const { db, repo, fetch, factory, tick } = await setup();
    await tick();

    expect(factory).toHaveBeenCalledExactlyOnceWith("telegram", repo, {
      CONFIG_TELEGRAM_ENDPOINT: endpoint,
      TEST_TELEGRAM_TOKEN: token,
    });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      `${endpoint}/bot${token}/sendMessage`,
      expect.objectContaining({ method: "POST", body: expect.stringContaining(hostname) }),
    );
    expect(db.select().from(notificationDeliveries).all()).toMatchObject([
      { status: "sent", attempts: 1, error: null, deliveredAt: now },
    ]);

    await tick();
    expect(db.select().from(notificationEvents).all()).toHaveLength(1);
    expect(db.select().from(notificationDeliveries).all()).toHaveLength(1);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("records a failed send and only retries after an explicit requeue", async () => {
    const { db, repo, fetch, tick } = await setup();
    fetch.mockResolvedValueOnce(Response.json({ ok: false }, { status: 403 }));
    await tick();

    const rows = () => db.select().from(notificationDeliveries).all();
    const failed = {
      status: "failed",
      attempts: 1,
      deliveredAt: null,
      error: "Telegram API returned HTTP 403.",
    };
    expect(rows()).toMatchObject([failed]);

    await tick();
    expect(rows()).toMatchObject([failed]);
    expect(fetch).toHaveBeenCalledTimes(1);

    const id = rows()[0].id;
    expect(await repo.retryDelivery(id)).toBe(true);
    await tick();
    expect(rows()).toMatchObject([{ id, status: "sent", attempts: 2, deliveredAt: now }]);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
