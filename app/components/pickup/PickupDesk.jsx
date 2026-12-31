import { useEffect, useRef, useState } from "react";
import { useFetcher, useNavigate } from "react-router";
import { Badge, Banner, BlockStack, Box, Button, ButtonGroup, Card, Checkbox, IndexTable, InlineStack, Text, TextField } from "@shopify/polaris";
import { useAppFeedback } from "../common/AppFeedback.jsx";
import AppEmptyState from "../common/AppEmptyState.jsx";
import { playErrorBuzz, playSuccessBeep } from "../../utils/audioFeedback.js";
import { customerOrderLink } from "../../utils/customerOrderLink.js";
import CameraScanModal from "./CameraScanModal.jsx";

const dayLabel = (date) => new Date(`${date}T12:00:00Z`).toLocaleDateString("ko-KR", { month: "long", day: "numeric", weekday: "short", timeZone: "UTC" });
const collectedLabel = ({ collectedAt, collectedBy, idChecked }) => [
  collectedAt && new Date(collectedAt).toLocaleString("ko-KR", { dateStyle: "medium", timeStyle: "short", timeZone: "Europe/Berlin" }), collectedBy, idChecked && "신분증 확인함",
].filter(Boolean).join(" · ");

const focusField = (box) => box.current?.querySelector("input")?.focus();
// On a phone or tablet the focus would open the keyboard over the order.
const focusScan = (box) => { if (window.matchMedia("(pointer: fine)").matches) focusField(box); };

const NOTICE_RESULT = {
  sent: ["success", "고객 휴대폰으로 알림을 보냈습니다."],
  inbox: ["warning", "고객 앱의 알림함에는 남겼지만, 휴대폰 알림은 보내지 못했습니다."],
  off: ["warning", "고객이 앱 알림을 꺼 두어 알림은 가지 않았습니다. 앱 주문 내역에는 준비 완료로 보입니다."],
};

function PickupBadge({ pickup }) {
  if (pickup.collected) return <Badge tone="success">수령 완료</Badge>;
  if (pickup.awaitingPayment) return <Badge tone="warning">입금 대기</Badge>;
  if (pickup.blocked) return <Badge tone="critical">확인 필요</Badge>;
  return pickup.ready ? <Badge tone="info">준비 완료</Badge> : <Badge tone="attention">준비 전</Badge>;
}

function PickupResult({ pickup, shop, busy, onReady, onCollect, onUndo, onClose }) {
  const shopifyUrl = customerOrderLink(shop, pickup)?.url;
  const [idChecked, setIdChecked] = useState(false);
  return (
    <Card>
      <BlockStack gap="400">
        <InlineStack align="space-between" blockAlign="center" gap="200">
          <InlineStack gap="200" blockAlign="center">
            <Text as="h2" variant="headingLg">{pickup.orderName}</Text>
            <PickupBadge pickup={pickup} />
          </InlineStack>
          <Button variant="tertiary" onClick={onClose}>닫기</Button>
        </InlineStack>
        <Text as="p" variant="bodyLg">{[pickup.customer, dayLabel(pickup.date), `${pickup.time}–${pickup.endTime}`].filter(Boolean).join(" · ")}</Text>
        {pickup.blocked && !pickup.justCollected && <Banner tone="critical" title={pickup.blocked}>{pickup.collected && <p>{collectedLabel(pickup)}</p>}</Banner>}
        {pickup.justCollected && <Banner tone="success" title="수령 완료로 저장했습니다"><p>{pickup.shopifyFulfilled ? "Shopify 주문도 처리 완료로 바꿨습니다." : pickup.shopifyPending ? "Shopify가 응답하지 않아 주문의 처리 완료는 몇 분 안에 자동으로 다시 시도합니다." : "Shopify에서도 이 주문을 처리 완료로 바꿔 주세요. 고객에게 배송 메일을 보내는 체크는 끄세요."}</p></Banner>}
        {pickup.notified && <Banner tone={NOTICE_RESULT[pickup.notified][0]} title="준비 완료로 저장했습니다"><p>{NOTICE_RESULT[pickup.notified][1]}</p></Banner>}
        {pickup.hasAlcohol && !pickup.blocked && (
          <Banner tone="warning" title="주류가 들어 있습니다. 신분증으로 나이를 확인하세요">
            <p>맥주·와인은 만 16세, 소주 같은 증류주는 만 18세부터 받을 수 있습니다.</p>
            <Checkbox label="신분증 확인함 (수령 기록에 남습니다)" checked={idChecked} onChange={setIdChecked} />
          </Banner>
        )}
        <BlockStack gap="200">
          {pickup.items.map((item) => (
            <InlineStack key={item.id} align="space-between" gap="300" wrap={false}>
              <BlockStack>
                <Text as="span">{[item.title, item.variantTitle].filter(Boolean).join(" · ")}</Text>
                {item.sku && <Text as="span" variant="bodySm" tone="subdued">{item.sku}</Text>}
              </BlockStack>
              <Text as="span" fontWeight="bold">{item.quantity}개</Text>
            </InlineStack>
          ))}
        </BlockStack>
        <InlineStack gap="200">
          {!pickup.blocked && <Button variant="primary" size="large" loading={busy} disabled={pickup.hasAlcohol && !idChecked} onClick={() => onCollect(idChecked)}>수령 완료</Button>}
          {!pickup.blocked && !pickup.ready && <Button size="large" disabled={busy} onClick={onReady}>준비 완료 알리기</Button>}
          {shopifyUrl && <Button size="large" url={shopifyUrl} target="_blank">Shopify에서 주문 열기</Button>}
          {pickup.collected && <Button size="large" variant="tertiary" disabled={busy} onClick={onUndo}>수령 완료 되돌리기</Button>}
        </InlineStack>
      </BlockStack>
    </Card>
  );
}

const HEADINGS = [{ title: "픽업 시간" }, { title: "주문" }, { title: "고객" }, { title: "수량" }, { title: "상태" }, { title: "수령 기록" }, { title: "열기", hidden: true }];

/** Every pickup in one table. Packing lists and documents stay on the Lieferschein page, which has its own pickup filter. */
function PickupTable({ today, waiting, collected, onOpen }) {
  const [shown, setShown] = useState("waiting");
  const navigate = useNavigate();
  const lists = { waiting, collected, all: [...waiting, ...collected] };
  const tabs = [["waiting", "대기 중"], ["collected", "수령 완료 · 30일"], ["all", "전체"]];
  return (
    <Card padding="0">
      <Box padding="400">
        <InlineStack align="space-between" blockAlign="center" gap="300">
          <Text as="h2" variant="headingMd">픽업 내역</Text>
          <InlineStack gap="300" blockAlign="center">
            <ButtonGroup variant="segmented">
              {tabs.map(([key, label]) => <Button key={key} pressed={shown === key} onClick={() => setShown(key)}>{`${label} (${lists[key].length})`}</Button>)}
            </ButtonGroup>
            <Button variant="plain" onClick={() => navigate("/app/lieferschein?region=PICKUP")}>납품서에서 보기</Button>
          </InlineStack>
        </InlineStack>
      </Box>
      <IndexTable selectable={false} itemCount={lists[shown].length} resourceName={{ singular: "픽업", plural: "픽업" }} headings={HEADINGS}
        emptyState={<Box padding="400"><Text as="p" tone="subdued" alignment="center">여기에 해당하는 픽업 주문이 없습니다.</Text></Box>}>
        {lists[shown].map((pickup, index) => (
          <IndexTable.Row id={pickup.id} key={pickup.id} position={index} tone={!pickup.collected && pickup.date < today ? "critical" : undefined}>
            <IndexTable.Cell>
              <Text as="span" fontWeight="semibold">{pickup.date === today ? "오늘" : dayLabel(pickup.date)} {pickup.time}–{pickup.endTime}</Text>
              {!pickup.collected && pickup.date < today && <Text as="p" tone="critical" variant="bodySm">아직 안 찾아감</Text>}
            </IndexTable.Cell>
            <IndexTable.Cell>{pickup.orderName}</IndexTable.Cell>
            <IndexTable.Cell>{pickup.customer || "-"}</IndexTable.Cell>
            <IndexTable.Cell>{pickup.itemCount}개</IndexTable.Cell>
            <IndexTable.Cell><PickupBadge pickup={pickup} /></IndexTable.Cell>
            <IndexTable.Cell>{pickup.collected ? collectedLabel(pickup) : "-"}</IndexTable.Cell>
            <IndexTable.Cell><Button onClick={() => onOpen(pickup.id)} accessibilityLabel={`${pickup.orderName} 열기`}>열기</Button></IndexTable.Cell>
          </IndexTable.Row>
        ))}
      </IndexTable>
    </Card>
  );
}

/** The counter screen: scan the slip of the customer's app, check the order, hand it over. */
export default function PickupDesk({ today, waiting, collected, shop, error, onReload, reloading }) {
  const fetcher = useFetcher();
  const { confirm } = useAppFeedback();
  const [code, setCode] = useState("");
  const [camera, setCamera] = useState(false);
  const [dismissed, setDismissed] = useState(null);
  const [cameraError, setCameraError] = useState(false);
  const scanBox = useRef(null);
  const busy = fetcher.state !== "idle";
  const result = fetcher.data === dismissed ? null : fetcher.data;
  const pickup = result?.pickup;

  const send = (intent, fields) => {
    setCameraError(false);
    fetcher.submit({ intent, staff: localStorage.getItem("dawayo_inspector_name") || "", ...fields }, { method: "post" });
    // Otherwise the next scan would press the button that was used last.
    focusScan(scanBox);
  };
  const find = (text) => { setCode(""); if (text.trim()) send("find", { code: text }); };

  useEffect(() => {
    if (!fetcher.data) return;
    if (fetcher.data.error || (fetcher.data.pickup.blocked && !fetcher.data.pickup.justCollected)) playErrorBuzz();
    else playSuccessBeep();
  }, [fetcher.data]);

  // A hand scanner types into whatever has the focus, so typing anywhere on this screen goes to the code field.
  useEffect(() => {
    focusScan(scanBox);
    const redirect = (event) => {
      if (event.key.length !== 1 || event.key === " " || event.ctrlKey || event.metaKey || event.altKey) return;
      if (document.activeElement?.closest?.("input, textarea, [role=dialog]") || document.querySelector("[role=dialog]")) return;
      focusField(scanBox);
    };
    window.addEventListener("keydown", redirect, true);
    return () => window.removeEventListener("keydown", redirect, true);
  }, []);

  const undo = async () => {
    const yes = await confirm({ title: `${pickup.orderName} 수령 완료 되돌리기`, message: `이 주문을 다시 '수령 대기'로 돌립니다. 상품을 아직 내주지 않았을 때만 누르세요.${pickup.shopifyFulfilled ? " Shopify의 처리 완료도 취소합니다. 이미 발행된 송장 번호는 그대로 남습니다." : ""}`, confirmLabel: "대기로 돌리기", cancelLabel: "닫기", destructive: true });
    if (yes) send("undo", { id: pickup.id });
  };

  return (
    <BlockStack gap="400">
      <Card>
        <form onSubmit={(event) => { event.preventDefault(); find(code); }}>
          <div ref={scanBox}>
            <TextField label="픽업 확인증 QR 스캔 또는 12자리 코드 입력" value={code} onChange={setCode} autoComplete="off" inputMode="numeric" placeholder="예: 1234 5678 9012"
              connectedRight={<InlineStack gap="200" wrap={false}><Button submit variant="primary" loading={busy}>확인</Button><Button onClick={() => setCamera(true)}>카메라</Button></InlineStack>} />
          </div>
        </form>
      </Card>
      {cameraError && <Banner tone="warning" title="카메라를 켜지 못했습니다" onDismiss={() => setCameraError(false)}><p>브라우저의 카메라 권한을 확인하거나 확인증의 12자리 코드를 입력해 주세요.</p></Banner>}
      {result?.error && <Banner tone="critical" title={result.error} onDismiss={() => setDismissed(fetcher.data)} />}
      {pickup && <PickupResult pickup={pickup} shop={shop} busy={busy} onReady={() => send("ready", { id: pickup.id })} key={`${pickup.id}:${pickup.collected}`} onCollect={(idChecked) => send("collect", { id: pickup.id, ...(idChecked ? { idChecked: "1" } : {}) })} onUndo={undo} onClose={() => { setDismissed(fetcher.data); focusScan(scanBox); }} />}
      {error && <Banner tone="critical" title={error} action={{ content: "다시 시도", onAction: onReload, loading: reloading }} />}
      {!error && !waiting.length && !collected.length && <Card><AppEmptyState title="기다리는 픽업 주문이 없습니다" description="고객이 앱에서 매장 픽업으로 결제하면 여기에 나옵니다." /></Card>}
      {!error && (waiting.length > 0 || collected.length > 0) && <PickupTable today={today} waiting={waiting} collected={collected} onOpen={(id) => send("find", { id })} />}
      {camera && <CameraScanModal onClose={() => setCamera(false)} onScan={(text) => { setCamera(false); find(text); }} onError={() => { setCamera(false); setCameraError(true); }} />}
    </BlockStack>
  );
}
