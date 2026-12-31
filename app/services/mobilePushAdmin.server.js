import { MobileApiError } from "./mobileApi.server.js";
import { queueGuestNotices } from "./mobileGuestPush.server.js";
import { pushKey, validCustomerId } from "./mobilePushPolicy.server.js";
import { notificationTarget, queueCampaignMessage } from "./mobileNotificationQueue.server.js";
import { broadcastCampaign, reachedByBroadcast, syncPushTopics } from "./mobilePushTopics.server.js";
import { firebasePushConfigured, firebaseTopicApi } from "./firebaseMessaging.server.js";
import { mapWithConcurrency } from "../utils/concurrency.js";

const CAMPAIGN_PAGE = 100;

export async function createPushCampaign({ db, shop, input, now = new Date() }) {
  const category = input.category;
  if (!["MARKETING", "EVENT", "NOTICE"].includes(category) || typeof input.title !== "string" || !input.title.trim() || input.title.length > 120 || typeof input.body !== "string" || input.body.length > 1000) throw new MobileApiError(400, "INVALID_INPUT", "발송 제목·내용·유형을 확인해주세요.");
  const recipients = input.customerIds || [];
  if (!Array.isArray(recipients) || recipients.length > 100 || recipients.some(id => !validCustomerId(id))) throw new MobileApiError(400, "INVALID_INPUT", "대상 고객 ID를 확인해주세요. 최대 100명입니다.");
  if (!/^[a-zA-Z0-9_-]{20,100}$/.test(input.requestId || "")) throw new MobileApiError(400, "INVALID_INPUT", "발송 요청 식별자가 필요합니다.");
  const scheduledAt = input.scheduledAt ? new Date(input.scheduledAt) : now;
  if (!Number.isFinite(scheduledAt.getTime()) || scheduledAt.getTime() > now.getTime() + 90 * 86400000) throw new MobileApiError(400, "INVALID_INPUT", "예약 시간을 확인해주세요.");
  const target = notificationTarget(input.target);
  if (category === "NOTICE" && target.type !== "home") throw new MobileApiError(400, "INVALID_TARGET", "비로그인 공개 공지는 홈으로만 연결할 수 있습니다.");
  if (!["home", "product", "link"].includes(target.type)) throw new MobileApiError(400, "INVALID_TARGET", "행사 알림은 홈, 상품 또는 쇼핑몰 페이지로 연결해주세요.");
  const requestKey = pushKey(shop, "PUSH_CAMPAIGN", input.requestId);
  const payload = { title: input.title.trim(), body: input.body, category, target, recipients: [...new Set(recipients)], scheduledAt: scheduledAt.toISOString(), cursor: null, expanded: false };
  const record = await db.customerRequest.upsert({ where: { requestKey }, create: { shop, type: "PUSH_CAMPAIGN", requestKey, status: "QUEUED", payload }, update: {} });
  return { accepted: true, campaignId: record.id };
}

/**
 * Prepares due campaigns. A campaign for everybody goes out once per topic; the customers
 * then get their inbox copy, and only devices the topic did not reach are sent to one by one.
 */
export async function expandPushCampaigns({ db, shop, now = new Date(), topicApi = firebasePushConfigured() ? firebaseTopicApi : null }) {
  const deadline = Date.now() + 25000;
  const result = { broadcasts: 0, waiting: 0 };
  let ready = false;
  if (topicApi) {
    try { ({ ready } = await syncPushTopics({ db, shop, topicApi })); } catch { console.warn("[Push topics] Synchronization failed; sending one by one"); }
  }
  const campaigns = await db.customerRequest.findMany({ where: { shop, type: "PUSH_CAMPAIGN", status: "QUEUED", payload: { path: ["scheduledAt"], lte: now.toISOString() } }, orderBy: { id: "asc" }, take: 20 });
  for (const queued of campaigns) {
    let campaign = queued;
    if (topicApi && !queued.payload.recipients.length && !queued.payload.cursor) {
      campaign = await broadcastCampaign({ db, shop, campaign: queued, topicApi, ready, now });
      if (!campaign) { result.waiting++; continue; }
      if (!queued.payload.broadcast && ["SENT", "UNKNOWN"].includes(campaign.payload.broadcast?.status)) result.broadcasts++;
    }
    while (campaign && Date.now() < deadline) campaign = await expandCampaignPage({ db, shop, campaign, now });
    if (Date.now() >= deadline) break;
  }
  return result;
}

async function expandCampaignPage({ db, shop, campaign, now }) {
  const p = campaign.payload;
  const customers = await db.customerNotificationPreference.findMany({ where: { shop, pushEnabled: true, ...(p.recipients.length ? { customerId: { in: p.recipients } } : {}), ...(p.cursor ? { id: { gt: p.cursor } } : {}) }, orderBy: { id: "asc" }, take: CAMPAIGN_PAGE + 1, select: { id: true, customerId: true } });
  const page = customers.slice(0, CAMPAIGN_PAGE);
  const devices = p.broadcast && page.length ? await db.customerRequest.findMany({ where: { shop, type: "PUSH_DEVICE", status: "ACTIVE", customerId: { in: page.map(customer => customer.customerId) } } }) : [];
  const missed = new Set(devices.filter(device => !reachedByBroadcast(device, p.broadcast)).map(device => device.customerId));
  await mapWithConcurrency(page, 5, ({ customerId }) => queueCampaignMessage({ db, shop, customerId, campaign, expanded: Boolean(p.broadcast) && !missed.has(customerId), now }));
  const guests = p.category === "NOTICE" && !p.recipients.length ? await db.customerRequest.findMany({ where: { shop, type: "PUSH_DEVICE", customerId: null, status: "ACTIVE", payload: { path: ["guest"], equals: true }, ...(p.guestCursor ? { id: { gt: p.guestCursor } } : {}) }, orderBy: { id: "asc" }, take: CAMPAIGN_PAGE + 1 }) : [];
  await queueGuestNotices({ db, shop, campaign, devices: guests.slice(0, CAMPAIGN_PAGE).filter(device => !reachedByBroadcast(device, p.broadcast)) });
  const more = customers.length > CAMPAIGN_PAGE || guests.length > CAMPAIGN_PAGE;
  const updated = await db.customerRequest.updateMany({ where: { id: campaign.id, shop, status: "QUEUED", updatedAt: campaign.updatedAt }, data: { status: more ? "QUEUED" : "EXPANDED", payload: { ...p, cursor: page.at(-1)?.id || p.cursor, guestCursor: guests.slice(0, CAMPAIGN_PAGE).at(-1)?.id || p.guestCursor || null, expanded: !more } } });
  return more && updated.count === 1 ? db.customerRequest.findFirst({ where: { id: campaign.id, shop } }) : null;
}

export async function retryPushDelivery({ db, shop, id, acknowledgeUnknown = false }) {
  const job = await db.customerRequest.findFirst({ where: { id, shop, type: { in: ["PUSH_DELIVERY", "PUSH_GUEST_DELIVERY"] }, status: { in: ["FAILED", "UNKNOWN"] } } });
  if (!job) throw new MobileApiError(404, "NOT_FOUND", "다시 시도할 발송 기록을 찾지 못했습니다.");
  if (job.status === "UNKNOWN" && !acknowledgeUnknown) throw new MobileApiError(409, "UNKNOWN_RESULT", "기존 발송이 도착했을 수 있습니다. 중복 수신 가능성을 확인해주세요.");
  await db.customerRequest.updateMany({ where: { id, shop, status: job.status, updatedAt: job.updatedAt }, data: { status: "RETRY", payload: { ...job.payload, attempts: 0, availableAt: new Date(0).toISOString() } } });
  return { accepted: true };
}

export async function batchRetryPushDelivery({ db, shop }) {
  const failedJobs = await db.customerRequest.findMany({
    where: { shop, type: { in: ["PUSH_DELIVERY", "PUSH_GUEST_DELIVERY"] }, status: { in: ["FAILED", "UNKNOWN"] } },
    take: 50,
  });
  let count = 0;
  for (const job of failedJobs) {
    const updated = await db.customerRequest.updateMany({
      where: { id: job.id, shop, status: job.status, updatedAt: job.updatedAt },
      data: { status: "RETRY", payload: { ...job.payload, attempts: 0, availableAt: new Date(0).toISOString() } },
    });
    if (updated.count === 1) count++;
  }
  return { accepted: true, count };
}

export async function listPushAdmin({ db, shop, shopAliases = null, cursor, status = "ALL" }) {
  if (cursor && !/^[a-zA-Z0-9_-]{1,100}$/.test(cursor)) throw new MobileApiError(400, "INVALID_INPUT", "Invalid cursor.");

  let statusFilter = {};
  if (status === "FAILED") {
    statusFilter = { status: { in: ["FAILED", "UNKNOWN"] } };
  } else if (status === "SENT") {
    statusFilter = { status: { in: ["SENT", "EXPANDED"] } };
  } else if (status === "QUEUED") {
    statusFilter = { status: { in: ["QUEUED", "RETRY", "SENDING"] } };
  } else if (status !== "ALL" && status) {
    statusFilter = { status };
  }

  const shopFilter = Array.isArray(shopAliases) && shopAliases.length > 1 ? { in: shopAliases } : shop;

  const [records, totalSent, totalFailed, totalQueued] = await Promise.all([
    db.customerRequest.findMany({
      where: {
        shop: shopFilter,
        type: { in: ["PUSH_CAMPAIGN", "PUSH_DELIVERY", "PUSH_GUEST_DELIVERY"] },
        ...statusFilter,
        ...(cursor ? { id: { lt: cursor } } : {}),
      },
      orderBy: { id: "desc" },
      take: 51,
    }),
    db.customerRequest.count({
      where: { shop: shopFilter, type: { in: ["PUSH_DELIVERY", "PUSH_GUEST_DELIVERY", "PUSH_CAMPAIGN"] }, status: { in: ["SENT", "EXPANDED"] } },
    }).catch(() => 0),
    db.customerRequest.count({
      where: { shop: shopFilter, type: { in: ["PUSH_DELIVERY", "PUSH_GUEST_DELIVERY"] }, status: { in: ["FAILED", "UNKNOWN"] } },
    }).catch(() => 0),
    db.customerRequest.count({
      where: { shop: shopFilter, type: { in: ["PUSH_DELIVERY", "PUSH_GUEST_DELIVERY", "PUSH_CAMPAIGN"] }, status: { in: ["QUEUED", "RETRY", "SENDING"] } },
    }).catch(() => 0),
  ]);

  return {
    records: records.slice(0, 50).map(row => ({
      id: row.id,
      type: row.type,
      status: row.status,
      createdAt: row.createdAt,
      title: row.payload.title || null,
      customerId: row.customerId,
      attempts: row.payload.attempts || 0,
      errorCode: row.payload.errorCode || null,
      scheduledAt: row.payload.scheduledAt || null,
      broadcast: row.payload.broadcast?.status || null,
    })),
    nextCursor: records.length > 50 ? records[49].id : null,
    stats: {
      totalSent,
      totalFailed,
      totalQueued,
      totalAttempts: totalSent + totalFailed + totalQueued,
    },
  };
}
