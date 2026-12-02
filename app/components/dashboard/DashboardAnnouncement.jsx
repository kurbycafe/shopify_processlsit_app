import { useEffect, useRef, useState } from "react";
import { useFetcher } from "react-router";
import { Banner, BlockStack, Button, Card, InlineStack, Text, TextField } from "@shopify/polaris";
import {
  DASHBOARD_ANNOUNCEMENT_LIMITS,
  formatDashboardAnnouncement,
} from "../../constants/dashboardAnnouncement.js";

export function DashboardAnnouncement({ notice }) {
  const fetcher = useFetcher();
  const [draft, setDraft] = useState(null);
  const [feedback, setFeedback] = useState(null);
  const lastResult = useRef(null);
  const saving = fetcher.state !== "idle";

  useEffect(() => {
    if (fetcher.state !== "idle" || !fetcher.data || lastResult.current === fetcher.data) return;
    lastResult.current = fetcher.data;
    setFeedback(fetcher.data);
    if (fetcher.data.ok) setDraft(null);
  }, [fetcher.state, fetcher.data]);

  const edit = () => {
    setFeedback(null);
    setDraft({ ...notice });
  };

  const update = name => value => setDraft(current => ({ ...current, [name]: value }));
  const submit = event => {
    event.preventDefault();
    if (saving || !draft) return;
    setFeedback(null);
    fetcher.submit({ intent: "save_dashboard_announcement", ...draft }, { method: "POST" });
  };

  return (
    <BlockStack gap="300">
      <Banner
        tone="critical"
        title={`${notice.title} (최근 업데이트: ${notice.date})`}
        action={draft ? undefined : { content: "공지 수정", onAction: edit }}
      >
        <Text as="p" tone="critical" fontWeight="semibold" breakWord>
          <span style={{ whiteSpace: "pre-line" }}>{formatDashboardAnnouncement(notice.message, notice.date)}</span>
        </Text>
      </Banner>
      {feedback?.ok && <Banner tone="success" onDismiss={() => setFeedback(null)}>공지를 저장했습니다.</Banner>}
      {draft && (
        <Card>
          <form onSubmit={submit}>
            <BlockStack gap="300">
              <Text as="h2" variant="headingMd">앱 업데이트 공지 수정</Text>
              {feedback?.error && <Banner tone="critical">{feedback.error}</Banner>}
              <TextField label="제목" value={draft.title} onChange={update("title")} autoComplete="off"
                maxLength={DASHBOARD_ANNOUNCEMENT_LIMITS.title} disabled={saving} requiredIndicator />
              <TextField label="최근 업데이트 날짜" type="date" value={draft.date}
                onChange={update("date")} autoComplete="off" disabled={saving} requiredIndicator />
              <TextField label="안내 문구" value={draft.message} onChange={update("message")}
                autoComplete="off" multiline={4} maxLength={DASHBOARD_ANNOUNCEMENT_LIMITS.message}
                helpText="문구에 {date}를 입력하면 선택한 날짜로 표시됩니다."
                disabled={saving} requiredIndicator />
              <InlineStack gap="200">
                <Button variant="primary" submit loading={saving}
                  disabled={!draft.title.trim() || !draft.date || !draft.message.trim()}>공지 저장</Button>
                <Button disabled={saving} onClick={() => { setDraft(null); setFeedback(null); }}>취소</Button>
              </InlineStack>
            </BlockStack>
          </form>
        </Card>
      )}
    </BlockStack>
  );
}
