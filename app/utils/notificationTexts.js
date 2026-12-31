// Texts of the automatic customer notifications in every language of the app.
// Korean is the stored default, the other languages go into `translations`.
export const NOTIFICATION_LANGUAGES = ["ko", "de", "en", "ja", "zh"];

const PRODUCT = { ko: "신청하신 상품", de: "Dein gewünschter Artikel", en: "Your requested product", ja: "ご希望の商品", zh: "您登记的商品" };
const orderText = (texts) => (name) => Object.fromEntries(NOTIFICATION_LANGUAGES.map((language) => {
  const [title, withName, withoutName] = texts[language];
  return [language, { title, body: name ? withName(name) : withoutName }];
}));

const TEXTS = {
  created: orderText({
    ko: ["주문 접수 안내", (n) => `${n} 주문이 접수되었습니다.`, "주문이 접수되었습니다."],
    de: ["Bestellung eingegangen", (n) => `Die Bestellung ${n} ist bei uns eingegangen.`, "Die Bestellung ist bei uns eingegangen."],
    en: ["Order received", (n) => `We have received your order ${n}.`, "We have received your order."],
    ja: ["ご注文受付のお知らせ", (n) => `ご注文${n}を受け付けました。`, "ご注文を受け付けました。"],
    zh: ["订单已收到", (n) => `我们已收到您的订单 ${n}。`, "我们已收到您的订单。"],
  }),
  paid: orderText({
    ko: ["주문 결제 확인", (n) => `${n} 주문의 결제가 확인되었습니다.`, "주문의 결제가 확인되었습니다."],
    de: ["Zahlung bestätigt", (n) => `Die Zahlung für die Bestellung ${n} ist bestätigt.`, "Die Zahlung für die Bestellung ist bestätigt."],
    en: ["Payment confirmed", (n) => `The payment for your order ${n} is confirmed.`, "The payment for your order is confirmed."],
    ja: ["お支払い確認のお知らせ", (n) => `ご注文${n}のお支払いを確認しました。`, "ご注文のお支払いを確認しました。"],
    zh: ["付款已确认", (n) => `您的订单 ${n} 付款已确认。`, "您的订单付款已确认。"],
  }),
  cancelled: orderText({
    ko: ["주문 취소 안내", (n) => `${n} 주문의 취소 상태가 변경되었습니다.`, "주문의 취소 상태가 변경되었습니다."],
    de: ["Stornierung der Bestellung", (n) => `Der Stornierungsstatus der Bestellung ${n} hat sich geändert.`, "Der Stornierungsstatus der Bestellung hat sich geändert."],
    en: ["Order cancellation", (n) => `The cancellation status of your order ${n} has changed.`, "The cancellation status of your order has changed."],
    ja: ["ご注文キャンセルのお知らせ", (n) => `ご注文${n}のキャンセル状況が変更されました。`, "ご注文のキャンセル状況が変更されました。"],
    zh: ["订单取消通知", (n) => `您的订单 ${n} 的取消状态已更新。`, "您的订单的取消状态已更新。"],
  }),
  shipped: orderText({
    ko: ["상품 출고 안내", (n) => `${n} 주문의 상품이 출고되었습니다.`, "주문의 상품이 출고되었습니다."],
    de: ["Bestellung versandt", (n) => `Die Artikel der Bestellung ${n} wurden versandt.`, "Die Artikel der Bestellung wurden versandt."],
    en: ["Order shipped", (n) => `The items in your order ${n} have been shipped.`, "The items in your order have been shipped."],
    ja: ["商品発送のお知らせ", (n) => `ご注文${n}の商品を発送しました。`, "ご注文の商品を発送しました。"],
    zh: ["商品已发货", (n) => `您的订单 ${n} 的商品已发货。`, "您的订单的商品已发货。"],
  }),
  delivered: orderText({
    ko: ["배송 완료 안내", (n) => `${n} 주문의 배송이 완료되었습니다.`, "주문의 배송이 완료되었습니다."],
    de: ["Bestellung zugestellt", (n) => `Die Bestellung ${n} wurde zugestellt.`, "Die Bestellung wurde zugestellt."],
    en: ["Order delivered", (n) => `Your order ${n} has been delivered.`, "Your order has been delivered."],
    ja: ["配送完了のお知らせ", (n) => `ご注文${n}の配送が完了しました。`, "ご注文の配送が完了しました。"],
    zh: ["订单已送达", (n) => `您的订单 ${n} 已送达。`, "您的订单已送达。"],
  }),
  restock: (product) => ({
    ko: { title: "신청 상품 재입고 안내", body: `${product || PRODUCT.ko}이 재입고되었습니다.` },
    de: { title: "Wieder auf Lager", body: `${product || PRODUCT.de} ist wieder auf Lager.` },
    en: { title: "Back in stock", body: `${product || PRODUCT.en} is back in stock.` },
    ja: { title: "再入荷のお知らせ", body: `${product || PRODUCT.ja}が再入荷しました。` },
    zh: { title: "商品到货通知", body: `${product || PRODUCT.zh} 已重新到货。` },
  }),
  priceDrop: (product) => ({
    ko: { title: "신청 상품 가격 인하", body: `${product || "신청 상품"}의 가격이 내려갔습니다.` },
    de: { title: "Preis gesenkt", body: `${product || PRODUCT.de} ist jetzt günstiger.` },
    en: { title: "Price drop", body: `${product || PRODUCT.en} is now cheaper.` },
    ja: { title: "値下げのお知らせ", body: `${product || PRODUCT.ja}の価格が下がりました。` },
    zh: { title: "商品降价通知", body: `${product || PRODUCT.zh} 已降价。` },
  }),
  cartReminder: () => ({
    ko: { title: "장바구니 상품 안내", body: "남겨둔 장바구니 상품을 확인해 보세요." },
    de: { title: "Artikel im Warenkorb", body: "Im Warenkorb warten noch Artikel." },
    en: { title: "Items in your cart", body: "There are still items waiting in your cart." },
    ja: { title: "カート内の商品のお知らせ", body: "カートに残っている商品をご確認ください。" },
    zh: { title: "购物车提醒", body: "您的购物车中还有商品，欢迎查看。" },
  }),
  // The reply itself is sent as it was written.
  supportReply: (reply) => ({
    ko: { title: "고객센터 답변", body: reply || "문의하신 내용에 답변이 등록되었습니다." },
    de: { title: "Antwort vom Kundenservice", body: reply || "Es gibt eine Antwort auf die Anfrage." },
    en: { title: "Reply from customer service", body: reply || "There is a reply to your request." },
    ja: { title: "カスタマーセンターからの回答", body: reply || "お問い合わせに回答しました。" },
    zh: { title: "客服回复", body: reply || "您的咨询已有回复。" },
  }),
  inspectionDone: (name) => ({
    ko: { title: "상품 검수 완료 안내", body: `${name ? `${name} ` : ""}주문 상품의 물류센터 1:1 바코드 검수가 완료되었습니다. 검수 리포트를 확인해 보세요.` },
    de: { title: "Qualitätsprüfung abgeschlossen", body: `Die Prüfung Ihrer Bestellung ${name || ""} ist abgeschlossen. Sehen Sie sich den Prüfbericht an.` },
    en: { title: "Quality inspection complete", body: `The inspection of your order ${name || ""} is complete. View the inspection report.` },
    ja: { title: "商品検品完了のお知らせ", body: `ご注文${name || ""}の検品が完了しました。検品レポートをご確認ください。` },
    zh: { title: "商品检验完成", body: `您的订单 ${name || ""} 的商品检验已完成。请查看检验报告。` },
  }),
  inspectionIssue: (name, count) => ({
    ko: { title: "주문 상품 확인 안내", body: `${name ? `${name} ` : ""}주문 중 ${count}개 상품에 확인 사항이 있습니다. 검수 리포트에서 확인해 주세요.` },
    de: { title: "Hinweis zur Warenprüfung", body: `Bei ${count} Artikeln Ihrer Bestellung ${name || ""} gibt es einen Hinweis. Bitte prüfen Sie den Prüfbericht.` },
    en: { title: "Order inspection update", body: `${count} item(s) in your order ${name || ""} need attention. Please check the inspection report.` },
    ja: { title: "ご注文商品の確認のお知らせ", body: `ご注文${name || ""}のうち${count}点の商品に確認事項があります。検品レポートをご確認ください。` },
    zh: { title: "订单商品检验提示", body: `您的订单 ${name || ""} 中有 ${count} 件商品需要确认。请查看检验报告。` },
  }),
};

/** { title, body, translations } for queueCustomerNotification. */
export function notificationText(kind, ...values) {
  const { ko, ...translations } = TEXTS[kind](...values);
  const tidy = ({ title, body }) => ({ title, body: body.replace(/ {2,}/g, " ") });
  return { ...ko, translations: Object.fromEntries(Object.entries(translations).map(([language, text]) => [language, kind === "supportReply" ? text : tidy(text)])) };
}

/** The text for one language: the exact one, else English, else the stored default. */
export function localizedNotification(payload, language) {
  const translations = payload.translations;
  if (!translations || !language || language === "ko") return payload;
  return translations[language] || (NOTIFICATION_LANGUAGES.includes(language) && translations.en) || payload;
}
