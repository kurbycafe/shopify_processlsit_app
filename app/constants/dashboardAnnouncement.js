export const DASHBOARD_ANNOUNCEMENT_LIMITS = { title: 120, message: 1500 };

export const DEFAULT_DASHBOARD_ANNOUNCEMENT = {
  title: "다와요 모바일 앱 업데이트 안내",
  date: "2026-12-02",
  message: "{date} 기준으로 다와요 모바일 앱 최신 버전이 업데이트되었습니다. 다와요 모바일앱은 계속 업데이트되고 있으니, 제공 되었던 링크를 통해 들어가서 항상 체크하고 최신 버전으로 업데이트해 주세요.",
  revision: 0,
};

export function formatDashboardAnnouncement(message, date) {
  return message.replaceAll("{date}", date);
}
