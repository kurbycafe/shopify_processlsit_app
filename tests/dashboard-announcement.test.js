import test from "node:test";
import assert from "node:assert/strict";
import { formatDashboardAnnouncement } from "../app/constants/dashboardAnnouncement.js";
import { readDashboardAnnouncement, saveDashboardAnnouncement } from "../app/services/dashboardAnnouncement.server.js";

function fixture() {
  const rows = new Map();
  return { dashboardAnnouncement: {
    findUnique: async ({ where }) => rows.get(where.shop) ?? null,
    create: async ({ data: { shop, ...notice } }) => {
      if (rows.has(shop)) throw Object.assign(new Error("duplicate"), { code: "P2002" });
      rows.set(shop, notice);
    },
    updateMany: async ({ where, data }) => {
      if (rows.get(where.shop)?.revision !== where.revision) return { count: 0 };
      rows.set(where.shop, data);
      return { count: 1 };
    },
  } };
}

function form(fields = {}) {
  const data = new FormData();
  for (const [key, value] of Object.entries({
    title: "새 공지", date: "2026-12-03", message: "{date}에 업데이트했습니다.", revision: "0", ...fields,
  })) data.set(key, value);
  return data;
}

test("dashboard notice defaults to December 2 and saves date and copy for only the current shop", async () => {
  const db = fixture();
  const fallback = await readDashboardAnnouncement(db, "shop-a");
  assert.equal(fallback.date, "2026-12-02");
  assert.match(formatDashboardAnnouncement(fallback.message, fallback.date), /^2026-12-02 기준/);
  const saved = await saveDashboardAnnouncement(db, "shop-a", form());
  assert.equal(saved.ok, true);
  assert.equal(formatDashboardAnnouncement(saved.notice.message, saved.notice.date), "2026-12-03에 업데이트했습니다.");
  assert.deepEqual(await readDashboardAnnouncement(db, "shop-a"), saved.notice);
  assert.equal((await readDashboardAnnouncement(db, "shop-b")).revision, 0);
});

test("dashboard notice rejects invalid calendar dates, empty text, and stale saves", async () => {
  const db = fixture();
  for (const date of ["2026-02-29", "2026-04-31", "2026-12-32", "0000-01-01"]) {
    assert.equal((await saveDashboardAnnouncement(db, "shop-a", form({ date }))).ok, false);
  }
  assert.equal((await saveDashboardAnnouncement(db, "shop-a", form({ message: " " }))).ok, false);
  const results = await Promise.all([
    saveDashboardAnnouncement(db, "shop-a", form({ title: "첫 저장" })),
    saveDashboardAnnouncement(db, "shop-a", form({ title: "중복 저장" })),
  ]);
  assert.equal(results.filter(result => result.ok).length, 1);
  assert.equal((await saveDashboardAnnouncement(db, "shop-a", form({ revision: "1", title: "수정" }))).ok, true);
  assert.equal((await saveDashboardAnnouncement(db, "shop-a", form({ revision: "1" }))).ok, false);
  assert.equal((await readDashboardAnnouncement(db, "shop-a")).title, "수정");
});
