import { useCallback, useEffect, useRef, useState } from "react";
import { Badge, Banner, BlockStack, Button, ButtonGroup, Card, InlineStack, Modal, Select, Text, TextField } from "@shopify/polaris";
import { useFetcher } from "react-router";
import CustomerRequestsManager from "./CustomerRequestsManager.jsx";
import OrderInspectionSummary from "./common/OrderInspectionSummary.jsx";
import { optimizeShopifyImageUrl } from "../utils/shopifyImage.js";
import { prepareAdminSupportPhoto } from "../utils/supportImage.js";
import { DEFAULT_SUPPORT_TEMPLATES } from "../utils/supportTemplates.js";
import SupportTemplatesEditor from "./SupportTemplatesEditor.jsx";
import { supportMessageId, forgetSupportMessageId } from "../utils/supportMessageId.js";
import { customerOrderLink } from "../utils/customerOrderLink.js";

const labels = { SUPPORT: "1:1 문의", CLAIM: "배송 문제", RETURN: "반품 · 교환" };
const states = { REQUESTED: "답변 필요", REVIEWING: "확인 중", CLOSED: "처리 완료" };

const formatDate = value => value && !Number.isNaN(Date.parse(value)) ? new Date(value).toLocaleString("ko-KR") : "";
const messagesFor = record => {
  const p = record?.payload || {};
  const opening = p.message || p.reason || "";
  // Photos are sent with the inquiry itself, so they belong to its first message.
  const photos = Array.isArray(p.photos) ? p.photos.filter(src => typeof src === "string" && src) : [];
  const messages = Array.isArray(p.conversation) ? p.conversation : (p.reply || p.adminReply ? [{ id: "legacy", sender: "admin", text: p.reply || p.adminReply, createdAt: p.repliedAt }] : []);
  return [...(opening || photos.length ? [{ id: "opening", sender: "customer", text: opening, photos, createdAt: record.createdAt }] : []), ...messages];
};

function SupportInbox({ active = true, initialRequestId = null }) {
  const list = useFetcher();
  const detail = useFetcher();
  const update = useFetcher();
  const templateUpdate = useFetcher();
  const load = list.load;
  const loadDetail = detail.load;
  const listRef = useRef(list); listRef.current = list;
  const detailRef = useRef(detail); detailRef.current = detail;
  const [status, setStatus] = useState(initialRequestId ? "ALL" : "REQUESTED");
  const [type, setType] = useState("");
  const [search, setSearch] = useState(initialRequestId || "");
  const [query, setQuery] = useState(initialRequestId || "");
  const [cursor, setCursor] = useState(null);
  const [previousCursors, setPreviousCursors] = useState([]);
  const [selectedId, setSelectedId] = useState(initialRequestId);
  const [drafts, setDrafts] = useState({});
  const reply = drafts[selectedId] || "";
  const setReply = useCallback(value => setDrafts(current => ({ ...current, [selectedId]: typeof value === "function" ? value(current[selectedId] || "") : value })), [selectedId]);
  const [internalDrafts, setInternalDrafts] = useState({});
  const note = internalDrafts[selectedId]?.note || "";
  const assignee = internalDrafts[selectedId]?.assignee || "";
  const setNote = value => setInternalDrafts(current => ({ ...current, [selectedId]: { ...current[selectedId], note: value } }));
  const setAssignee = value => setInternalDrafts(current => ({ ...current, [selectedId]: { ...current[selectedId], assignee: value } }));
  const [notice, setNotice] = useState("");
  const [selectedPhoto, setSelectedPhoto] = useState(null);
  const [photoDrafts, setPhotoDrafts] = useState({});
  const [processingPhotos, setProcessingPhotos] = useState(false);
  const [templatesOpen, setTemplatesOpen] = useState(false);
  const photos = photoDrafts[selectedId] || [];
  const templates = list.data?.templates ?? DEFAULT_SUPPORT_TEMPLATES;
  const updateBefore = useRef(update.state);
  const replyFor = useRef(null);
  const pendingMessageIds = useRef({});
  const url = useCallback((page = cursor) => {
    const params = new URLSearchParams({ group: "support", status, summary: "1" });
    if (type) params.set("type", type);
    if (query.trim()) params.set("q", query.trim());
    if (page) params.set("cursor", page);
    return `/app/customer-requests?${params}`;
  }, [status, type, query, cursor]);
  const detailUrl = id => `/app/customer-requests?group=support&status=ALL&id=${encodeURIComponent(id)}`;
  useEffect(() => { const timer = setTimeout(() => { setCursor(null); setPreviousCursors([]); setQuery(search); }, 350); return () => clearTimeout(timer); }, [search]);
  useEffect(() => { if (active) load(url()); }, [active, load, url]);
  useEffect(() => { if (active && selectedId) loadDetail(detailUrl(selectedId)); }, [active, selectedId, loadDetail]);
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => { if (document.visibilityState === "visible") { if (listRef.current.state === "idle") load(url()); if (selectedId && detailRef.current.state === "idle") detailRef.current.load(detailUrl(selectedId)); } }, 30000);
    return () => clearInterval(timer);
  }, [active, load, url, selectedId]);
  useEffect(() => {
    if (updateBefore.current !== "idle" && update.state === "idle") {
      if (update.data?.success) {
        const retryNotification = update.data.notificationQueued === false && update.data.notificationReason !== 'CONSENT_DISABLED';
        if (replyFor.current) {
          const sent = replyFor.current;
          if (!retryNotification) {
            forgetSupportMessageId(pendingMessageIds.current, sent.id, sent.messageId);
            setDrafts(current => current[sent.id] === sent.text ? { ...current, [sent.id]: "" } : current);
            setPhotoDrafts(current => {
              const draft = current[sent.id] || [];
              return draft.length === sent.photos.length && draft.every((photo, index) => photo === sent.photos[index])
                ? { ...current, [sent.id]: [] } : current;
            });
          }
        }
        const sentRequestId = replyFor.current?.id;
        const retryLocation = sentRequestId && sentRequestId !== selectedId ? `문의 ${sentRequestId}로 돌아가 ` : "";
        setNotice(retryNotification ? `답변은 저장됐지만 알림 등록에 실패했습니다. ${retryLocation}같은 답변 보내기를 다시 누르면 중복 저장 없이 재시도합니다.` : update.data.notificationReason === 'CONSENT_DISABLED' ? "답변을 저장했습니다. 고객의 알림 수신 설정으로 푸시는 발송하지 않습니다." : "저장했습니다.");
        load(url());
        if (selectedId) loadDetail(detailUrl(selectedId));
      } else if (update.data?.error) setNotice(update.data.error);
      replyFor.current = null;
    }
    updateBefore.current = update.state;
  }, [update.state, update.data, load, loadDetail, url, reply, selectedId, setReply]);
  const rows = list.data?.requests || [];
  const selected = detail.data?.requests?.find(row => row.id === selectedId) || null;
  useEffect(() => {
    if (selected) setInternalDrafts(current => current[selected.id] ? current : ({ ...current, [selected.id]: { note: selected.payload?.supportInternal?.note || "", assignee: selected.payload?.supportInternal?.assignee || "" } }));
  }, [selected]);
  const choose = row => { setSelectedId(row.id); setNotice(""); };
  const busy = update.state !== "idle";
  const send = () => {
    if (!selected || !selected.customerId || (!reply.trim() && !photos.length) || busy || processingPhotos) return;
    const id = supportMessageId(pendingMessageIds.current, selected.id, reply, photos);
    if (!id) { setNotice("메시지 전송을 준비하지 못했습니다. 페이지를 새로고침해 주세요."); return; }
    replyFor.current = { id: selected.id, text: reply, photos: [...photos], messageId: id };
    update.submit({ intent: "conversation_message", id: selected.id, text: reply.trim(), photos: JSON.stringify(photos), messageId: id }, { method: "post", action: "/app/customer-requests" });
  };
  return <BlockStack gap="400">
    <Card><BlockStack gap="300"><Text as="h2" variant="headingLg">고객 상담함</Text><Text as="p" tone="subdued">문의와 반품을 한곳에서 확인하고 고객과 대화하세요.</Text>
      <InlineStack gap="200" align="start" blockAlign="center" wrap>
        <Text variant="bodyMd" fontWeight="semibold">상태 필터:</Text>
        <ButtonGroup variant="segmented">
          <Button
            pressed={status === "REQUESTED"}
            onClick={() => { setCursor(null); setPreviousCursors([]); setSelectedId(null); setStatus("REQUESTED"); }}
          >
            답변 필요
          </Button>
          <Button
            pressed={status === "REVIEWING"}
            onClick={() => { setCursor(null); setPreviousCursors([]); setSelectedId(null); setStatus("REVIEWING"); }}
          >
            확인 중
          </Button>
          <Button
            pressed={status === "CLOSED"}
            onClick={() => { setCursor(null); setPreviousCursors([]); setSelectedId(null); setStatus("CLOSED"); }}
          >
            처리 완료
          </Button>
          <Button
            pressed={status === "ALL"}
            onClick={() => { setCursor(null); setPreviousCursors([]); setSelectedId(null); setStatus("ALL"); }}
          >
            전체
          </Button>
        </ButtonGroup>
      </InlineStack>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 190px), 1fr))", gap: 12 }}>
        <Select label="처리 상태" value={status} onChange={v => { setCursor(null); setPreviousCursors([]); setSelectedId(null); setStatus(v); }} options={[{ label: "답변 필요", value: "REQUESTED" }, { label: "확인 중", value: "REVIEWING" }, { label: "처리 완료", value: "CLOSED" }, { label: "전체", value: "ALL" }]} />
        <Select label="문의 유형" value={type} onChange={v => { setCursor(null); setPreviousCursors([]); setSelectedId(null); setType(v); }} options={[{ label: "전체 유형", value: "" }, ...Object.entries(labels).map(([value, label]) => ({ value, label }))]} />
        <TextField label="전체 문의 검색" helpText="주문번호, 이메일, 최초 접수 내용을 검색합니다." value={search} onChange={setSearch} autoComplete="off" clearButton onClearButtonClick={() => setSearch("")} placeholder="주문번호, 이메일, 문의 내용" />
      </div>
    </BlockStack></Card>
    {list.data?.error && <Banner tone="critical">{list.data.error}</Banner>}
    {notice && <Banner tone={update.data?.error || update.data?.notificationQueued === false ? "warning" : "success"}>{notice}</Banner>}
    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 320px), 1fr))", gap: 16, alignItems: "start" }}>
      <Card><BlockStack gap="200"><InlineStack align="space-between"><Text as="h3" variant="headingMd">문의 목록</Text><Button onClick={() => load(url())} loading={list.state !== "idle"}>새로고침</Button></InlineStack>
        {list.state !== "idle" && rows.length === 0 && <Text as="p" tone="subdued">문의 내역을 불러오는 중입니다…</Text>}
        {list.state === "idle" && !rows.length && !list.data?.error && <Text as="p" tone="subdued">조건에 맞는 문의가 없습니다.</Text>}
        <Text as="p" tone="subdued">한 페이지에 최대 25건 · 최신 접수순</Text>
        <div style={{ display: "grid", gap: 8, maxHeight: "min(65vh, 680px)", overflowY: "auto" }} aria-label="문의 목록">
        {rows.map(row => <button key={row.id} type="button" onClick={() => choose(row)} aria-pressed={selectedId === row.id} style={{ width: "100%", textAlign: "left", border: selectedId === row.id ? "1.5px solid #303030" : "1px solid #e1e3e5", background: selectedId === row.id ? "#f6f6f7" : "#fff", borderRadius: 8, padding: 12, cursor: "pointer" }}>
          <strong>{labels[row.type] || row.type}</strong> · {states[row.status] || row.status}<br/><span style={{ color: "#616161", fontSize: 12 }}>{String(row.payload?.message || row.payload?.reason || "내용 없음").slice(0, 80)}</span><br/><span style={{ color: "#777", fontSize: 11 }}>{formatDate(row.updatedAt || row.createdAt)}</span>
        </button>)}
        </div>
        <InlineStack gap="200">{cursor && <Button onClick={() => { setSelectedId(null); setCursor(previousCursors.at(-1) ?? null); setPreviousCursors(current => current.slice(0, -1)); }}>이전 페이지</Button>}{list.data?.nextCursor && <Button onClick={() => { setSelectedId(null); setPreviousCursors(current => [...current, cursor]); setCursor(list.data.nextCursor); }}>다음 페이지</Button>}</InlineStack>
      </BlockStack></Card>
      <Card>{!selected ? (selectedId && detail.data?.error ? <Banner tone="critical">{detail.data.error}<Button onClick={() => detail.load(detailUrl(selectedId))}>다시 시도</Button></Banner> : <Text as="p" tone="subdued">{selectedId ? (detail.state !== "idle" ? "대화 내용을 불러오는 중입니다…" : "문의 내용을 찾을 수 없습니다.") : "왼쪽에서 문의를 선택하면 대화 내용을 볼 수 있습니다."}</Text>) : <BlockStack gap="300">
        <InlineStack align="space-between" blockAlign="center" wrap gap="200">
          <InlineStack gap="200" blockAlign="center">
            <Text as="h3" variant="headingMd">{labels[selected.type]} 대화</Text>
            <Badge tone={selected.status === "REQUESTED" ? "critical" : undefined}>
              {states[selected.status] || selected.status}
            </Badge>
          </InlineStack>
          {(() => {
            const orderLink = customerOrderLink(detail.data?.shop || list.data?.shop, selected);
            return orderLink ? (
              <Button url={orderLink.url} target="_blank" size="micro">
                {orderLink.label} &rarr;
              </Button>
            ) : null;
          })()}
        </InlineStack>
        <InlineStack gap="300" blockAlign="center" wrap>
          <Text as="span" variant="bodySm" tone="subdued">
            주문: {selected.payload?.orderName || selected.payload?.orderId || selected.orderId || "주문 정보 없음"}
          </Text>
          <Text as="span" variant="bodySm" tone="subdued">·</Text>
          <Text as="span" variant="bodySm" tone="subdued">
            고객: {selected.payload?.email ? (
              <a href={`mailto:${selected.payload.email}`} style={{ color: "#303030", textDecoration: "underline" }}>
                {selected.payload.email}
              </a>
            ) : (
              selected.customerId || "비로그인 접수"
            )}
          </Text>
        </InlineStack>
        <OrderInspectionSummary
          orderRef={selected.payload?.orderName || selected.payload?.orderId || selected.orderId}
          inspection={selected.inspection}
        />
        <div style={{ background: "#f6f7f8", borderRadius: 10, padding: 14, display: "grid", gap: 10, maxHeight: 420, overflowY: "auto", border: "1px solid #e1e3e5" }}>
          {messagesFor(selected).map(item => <div key={item.id} style={{ justifySelf: item.sender === "admin" ? "end" : "start", maxWidth: "88%" }}><div style={{ fontSize: 11, color: "#616161", marginBottom: 4 }}>{item.sender === "admin" ? "관리자" : "고객"} · {formatDate(item.createdAt)}</div><div style={{ background: item.sender === "admin" ? "#303030" : "#fff", color: item.sender === "admin" ? "#fff" : "#303030", border: item.sender === "admin" ? "none" : "1px solid #e1e3e5", padding: "10px 12px", borderRadius: 10, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{item.text}{item.photos?.length > 0 && <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: item.text ? 8 : 0 }}>{item.photos.map((src, index) => <button key={index} type="button" onClick={() => setSelectedPhoto(src)} aria-label={`첨부 사진 ${index + 1} 확대`} style={{ padding: 0, border: 0, background: "transparent", cursor: "pointer" }}><img src={optimizeShopifyImageUrl(src, 160)} alt="" width={72} height={72} loading="lazy" decoding="async" style={{ width: 72, height: 72, objectFit: "cover", borderRadius: 8 }} /></button>)}</div>}</div></div>)}
        </div>
        {!selected.customerId && <Banner tone="warning">로그인 계정이 연결되지 않은 문의입니다. 앱 대화와 푸시로 답변을 전달할 수 없으므로, 등록된 이메일 등으로 별도 안내해 주세요.</Banner>}
        <div><label style={{ cursor: "pointer", fontWeight: 600 }}>사진 첨부 (최대 3장)
          <input type="file" accept="image/jpeg,image/png,image/webp" multiple disabled={busy || processingPhotos || photos.length >= 3} style={{ display: "block", marginTop: 6 }} onChange={async event => {
            const files = Array.from(event.target.files || []); event.target.value = "";
            const owner = selectedId;
            if (files.length + photos.length > 3) { setNotice("사진은 최대 3장까지 첨부할 수 있습니다."); return; }
            setProcessingPhotos(true); setNotice("");
            try { const prepared = await Promise.all(files.map(file => prepareAdminSupportPhoto(file))); setPhotoDrafts(current => ({ ...current, [owner]: [...(current[owner] || []), ...prepared].slice(0, 3) })); }
            catch (error) { setNotice(error.message || "사진을 처리하지 못했습니다."); }
            finally { setProcessingPhotos(false); }
          }}/></label>
          {processingPhotos && <Text as="p">사진을 압축하고 있습니다…</Text>}
          <InlineStack gap="200">{photos.map((src, index) => <div key={index}><img src={src} alt={`첨부 예정 사진 ${index + 1}`} width={72} height={72} style={{objectFit:"cover",borderRadius:8}}/><Button disabled={busy || processingPhotos} onClick={() => setPhotoDrafts(current => ({...current, [selectedId]: (current[selectedId] || []).filter((_, i) => i !== index)}))}>삭제</Button></div>)}</InlineStack>
        </div>
        <TextField label="고객에게 답변" value={reply} onChange={setReply} multiline={3} maxLength={4000} autoComplete="off" placeholder="고객에게 안내할 내용을 입력하세요" />
        <Select
          label="자주 쓰는 답변 템플릿"
          value=""
          onChange={val => {
            if (val) setReply(prev => (prev ? `${prev}\n\n${val}` : val));
          }}
          options={[
            { label: "답변 템플릿을 선택하여 본문에 추가", value: "" },
            ...templates.map(t => ({ label: t.label, value: t.value }))
          ]}
        />
        <InlineStack align="end"><Button onClick={() => setTemplatesOpen(true)}>템플릿 편집</Button></InlineStack>
        <InlineStack gap="200" align="end"><Button variant="primary" onClick={send} loading={busy} disabled={!selected.customerId || (!reply.trim() && !photos.length) || busy || processingPhotos}>답변 보내기</Button><Button onClick={() => update.submit({ id: selected.id, status: "CLOSED" }, { method: "post", action: "/app/customer-requests" })} disabled={busy || selected.status === "CLOSED"}>처리 완료</Button></InlineStack>
        <details><summary>담당자와 내부 메모 (고객에게 보이지 않음)</summary><div style={{display:"grid",gap:10,marginTop:12}}><TextField label="담당자" value={assignee} onChange={setAssignee} maxLength={100} autoComplete="off"/><TextField label="내부 메모" value={note} onChange={setNote} multiline={3} maxLength={4000} autoComplete="off"/><Button onClick={() => update.submit({ intent: "conversation_internal", id: selected.id, note, assignee }, { method: "post", action: "/app/customer-requests" })} disabled={busy}>내부 메모 저장</Button></div></details>
      </BlockStack>}</Card>
    </div>
    <SupportTemplatesEditor open={templatesOpen} templates={templates} fetcher={templateUpdate} onClose={() => setTemplatesOpen(false)} onSaved={() => load(url())} />
    <Modal open={Boolean(selectedPhoto)} onClose={() => setSelectedPhoto(null)} title="첨부 사진" secondaryActions={[{ content: "닫기", onAction: () => setSelectedPhoto(null) }]}><Modal.Section>{selectedPhoto && <img src={selectedPhoto} alt="확대한 첨부 사진" style={{maxWidth:"100%",maxHeight:"70vh",objectFit:"contain"}} />}</Modal.Section></Modal>
  </BlockStack>;
}

export default function CustomerRequestsHub({ active = true }) {
  const [view, setView] = useState("inbox");
  const [requestId, setRequestId] = useState(null);
  const openConversation = id => { setRequestId(id); setView("inbox"); };
  return <BlockStack gap="400"><InlineStack gap="200"><Button pressed={view === "inbox"} onClick={() => { setRequestId(null); setView("inbox"); }}>상담함</Button><Button pressed={view === "other"} onClick={() => setView("other")}>전체 요청 관리</Button></InlineStack>{view === "inbox" ? <SupportInbox key={requestId || "inbox"} active={active} initialRequestId={requestId}/> : <CustomerRequestsManager readOnlyReplies onOpenConversation={openConversation}/>}</BlockStack>;
}
