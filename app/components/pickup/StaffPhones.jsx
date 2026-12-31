import { useState } from "react";
import { useFetcher } from "react-router";
import { BlockStack, Button, Card, InlineStack, Text, TextField } from "@shopify/polaris";
import { useAppFeedback } from "../common/AppFeedback.jsx";

const connectedOn = (date) => new Date(date).toLocaleDateString("ko-KR", { dateStyle: "medium", timeZone: "Europe/Berlin" });

/** Connects and removes the phones that may use the staff app (dawayo-staff-app) without a Shopify login. */
export default function StaffPhones({ phones }) {
  const fetcher = useFetcher();
  const { confirm } = useAppFeedback();
  const [name, setName] = useState("");
  const busy = fetcher.state !== "idle";
  const qr = fetcher.data?.qr;

  const remove = async (phone) => {
    const yes = await confirm({ title: `${phone.name} 연결 끊기`, message: "이 휴대폰에서는 직원 앱을 더 쓸 수 없습니다. 다시 쓰려면 새 QR로 연결해야 합니다.", confirmLabel: "연결 끊기", cancelLabel: "닫기", destructive: true });
    if (yes) fetcher.submit({ intent: "remove_phone", id: phone.id }, { method: "post" });
  };

  return (
    <Card>
      <BlockStack gap="400">
        <BlockStack gap="100">
          <Text as="h2" variant="headingMd">직원 앱 휴대폰 ({phones.length})</Text>
          <Text as="p" tone="subdued">연결한 휴대폰은 Shopify에 로그인하지 않고 픽업 확인증을 스캔할 수 있습니다. 잃어버린 휴대폰은 바로 연결을 끊으세요.</Text>
        </BlockStack>
        {phones.map((phone) => (
          <InlineStack key={phone.id} align="space-between" blockAlign="center" gap="300">
            <BlockStack>
              <Text as="span" fontWeight="semibold">{phone.name}</Text>
              <Text as="span" tone="subdued">{connectedOn(phone.connectedAt)} 연결</Text>
            </BlockStack>
            <Button tone="critical" disabled={busy} onClick={() => remove(phone)} accessibilityLabel={`${phone.name} 연결 끊기`}>연결 끊기</Button>
          </InlineStack>
        ))}
        <form onSubmit={(event) => { event.preventDefault(); fetcher.submit({ intent: "invite_phone", name }, { method: "post" }); }}>
          <TextField label="새 휴대폰 이름" value={name} onChange={setName} autoComplete="off" maxLength={40} placeholder="예: 매장 폰 1" helpText="수령 완료를 누른 휴대폰으로 기록됩니다."
            connectedRight={<Button submit loading={busy} disabled={!name.trim()}>연결 QR 만들기</Button>} />
        </form>
        {qr && (
          <InlineStack gap="400" blockAlign="center">
            <img src={qr} alt="직원 휴대폰 연결 QR" width={200} height={200} />
            <BlockStack gap="100">
              <Text as="p">1. 휴대폰에서 DAWAYO 직원 앱을 엽니다.</Text>
              <Text as="p">2. &lsquo;연결 QR 스캔&rsquo;을 누르고 이 QR을 비춥니다.</Text>
              <Text as="p" tone="subdued">QR은 15분 동안 휴대폰 한 대에만 쓸 수 있습니다. 연결한 뒤 새로고침하면 목록에 나옵니다.</Text>
            </BlockStack>
          </InlineStack>
        )}
      </BlockStack>
    </Card>
  );
}
