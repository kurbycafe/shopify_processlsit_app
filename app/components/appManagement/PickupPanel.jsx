import { useState } from "react";
import { BlockStack, Button, Card, Checkbox, Text, TextField } from "@shopify/polaris";

// Store pickup settings on the "shipping" tab of the app management screen.
export function PickupPanel({ fetcher, isSubmitting, pickup }) {
  const [enabled, setEnabled] = useState(Boolean(pickup?.enabled));
  const [capacity, setCapacity] = useState(String(pickup?.capacity ?? 5));
  const [closedDates, setClosedDates] = useState((pickup?.closedDates || []).join("\n"));
  const [salePeriods, setSalePeriods] = useState((pickup?.salePeriods || []).map(({ from, to }) => `${from} ~ ${to}`).join("\n"));
  return (
    <Card>
      <BlockStack gap="400">
        <Text variant="headingMd" as="h2">매장 픽업 예약 (모바일 앱 전용)</Text>
        <Text variant="bodySm" tone="subdued" as="p">
          월–토 10:00–19:00, 1시간 단위로 최대 7일 뒤까지 예약을 받습니다. 일요일과 NRW 공휴일은 자동으로 제외됩니다. 준비 시간은 영업시간 기준 3시간입니다. 월요일과 세일 기간에는 다음 영업일부터 예약할 수 있습니다.
        </Text>
        <Checkbox label="앱에서 매장 픽업 예약 받기" helpText="끄면 앱 장바구니에서 매장 픽업이 보이지 않습니다. 이미 결제된 예약은 그대로 유지됩니다." checked={enabled} onChange={setEnabled} />
        <TextField label="시간대별 최대 주문 수" type="number" min={1} max={100} value={capacity} onChange={setCapacity} helpText="예: 5이면 14:00–15:00에 5건이 예약된 뒤 그 시간은 마감됩니다." autoComplete="off" />
        <TextField label="추가로 쉬는 날 (한 줄에 하루)" multiline={3} value={closedDates} onChange={setClosedDates} placeholder="2026-12-31" autoComplete="off" />
        <TextField label="세일 기간 (한 줄에 한 기간)" multiline={3} value={salePeriods} onChange={setSalePeriods} placeholder="2027-01-10 ~ 2027-01-20" autoComplete="off" />
        <Button variant="primary" loading={isSubmitting}
          onClick={() => fetcher.submit({ intent: "save_pickup_settings", enabled: String(enabled), capacity, closedDates, salePeriods }, { method: "post" })}>
          매장 픽업 설정 저장
        </Button>
      </BlockStack>
    </Card>
  );
}
