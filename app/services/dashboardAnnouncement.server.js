import {
  DASHBOARD_ANNOUNCEMENT_LIMITS,
  DEFAULT_DASHBOARD_ANNOUNCEMENT,
} from "../constants/dashboardAnnouncement.js";

const fields = { title: true, date: true, message: true, revision: true };

export async function readDashboardAnnouncement(db, shop) {
  const saved = await db.dashboardAnnouncement.findUnique({ where: { shop }, select: fields });
  return saved ?? DEFAULT_DASHBOARD_ANNOUNCEMENT;
}

function readText(formData, name) {
  const raw = formData.get(name);
  return typeof raw === "string" ? raw.trim() : "";
}

export async function saveDashboardAnnouncement(db, shop, formData) {
  const title = readText(formData, "title");
  const date = readText(formData, "date");
  const message = readText(formData, "message");
  const expected = readText(formData, "revision");
  if (!title || title.length > DASHBOARD_ANNOUNCEMENT_LIMITS.title) {
    return { ok: false, error: "제목을 1~120자로 입력해 주세요." };
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date.startsWith("0000") ||
      new Date(date).toJSON()?.slice(0, 10) !== date) {
    return { ok: false, error: "올바른 업데이트 날짜를 입력해 주세요." };
  }
  if (!message || message.length > DASHBOARD_ANNOUNCEMENT_LIMITS.message) {
    return { ok: false, error: "안내 문구를 1~1,500자로 입력해 주세요." };
  }
  if (!/^\d{1,9}$/.test(expected)) {
    return { ok: false, error: "공지 상태를 확인할 수 없습니다. 화면을 새로고침해 주세요." };
  }

  const revision = Number(expected);
  const notice = { title, date, message, revision: revision + 1 };
  if (revision === 0) {
    try {
      await db.dashboardAnnouncement.create({ data: { shop, ...notice }, select: { shop: true } });
      return { ok: true, notice };
    } catch (error) {
      if (error?.code !== "P2002") throw error;
    }
  } else {
    const result = await db.dashboardAnnouncement.updateMany({ where: { shop, revision }, data: notice });
    if (result.count === 1) return { ok: true, notice };
  }
  return { ok: false, error: "다른 관리자가 공지를 먼저 수정했습니다. 편집을 닫고 최신 공지를 확인해 주세요." };
}
