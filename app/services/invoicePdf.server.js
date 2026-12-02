import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { PDFDocument, rgb } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import subsetFont from "subset-font";
import { COMPANY, getCompanyBankAccount } from "../constants/company.js";
import { formatTaxPercent } from "../utils/taxDisplay.js";
import {
  buildPaymentReference,
  computeInvoiceTotals,
  formatInvoiceDate,
  getOutstandingAmount,
  invoiceDeliveryNote,
  translateFinancialStatus,
  translatePaymentGateway,
} from "../utils/invoice.js";

// Pure-Node A4 PDF renderer that mirrors RechnungSlip.jsx + CompanyFooter.jsx 1:1
// (DAWAYO logo, uppercase section/table headers, zebra rows, EUR symbol formatting,
// MHD dates, grey Gesamtsumme box, payment/bank grid, 5-column German legal footer)
// without launching 70 MB headless Chromium.
const FONT_DIR = path.join(process.cwd(), "app", "assets", "fonts");
const LOGO_PATH = path.join(process.cwd(), "public", "dawayo-logo-red-full.png");

let fontBytesPromise = null;
function loadFonts() {
  fontBytesPromise ||= Promise.all([
    readFile(path.join(FONT_DIR, "Pretendard-Regular.ttf")),
    readFile(path.join(FONT_DIR, "Pretendard-Bold.ttf")),
  ]);
  return fontBytesPromise;
}

let logoBytesPromise = null;
function loadLogo() {
  logoBytesPromise ||= readFile(LOGO_PATH).catch(() => null);
  return logoBytesPromise;
}

// Bounded in-memory LRU cache for immutable issued invoices (warm serverless hits < 1ms).
const PDF_CACHE_MAX = 20;
const pdfCache = new Map();

function cacheKeyForView(view) {
  const hash = createHash("sha256")
    .update(JSON.stringify(view))
    .digest("hex");
  return `v2:${hash}`;
}

function getCachedPdf(key) {
  const cached = pdfCache.get(key);
  if (!cached) return null;
  pdfCache.delete(key);
  pdfCache.set(key, cached);
  return cached;
}

function setCachedPdf(key, bytes) {
  if (pdfCache.has(key)) pdfCache.delete(key);
  pdfCache.set(key, bytes);
  if (pdfCache.size > PDF_CACHE_MAX) {
    const oldest = pdfCache.keys().next().value;
    if (oldest !== undefined) pdfCache.delete(oldest);
  }
}

// Matches app.lieferschein.css: @page { size: A4 portrait; margin: 12mm 15mm; }
const PAGE = { width: 595.28, height: 841.89, marginX: 42.5, marginY: 34 };
const INK = rgb(0.067, 0.067, 0.067); // #111
const BODY = rgb(0.133, 0.133, 0.133); // #222
const SUB = rgb(0.2, 0.2, 0.2); // #333
const MUTED = rgb(0.333, 0.333, 0.333); // #555
const LIGHT_MUTED = rgb(0.467, 0.467, 0.467); // #777
const FAINT = rgb(0.6, 0.6, 0.6); // #999
const LINE = rgb(0.91, 0.91, 0.91); // #e8e8e8
const SOFT_LINE = rgb(0.878, 0.878, 0.878); // #e0e0e0
const ZEBRA = rgb(0.98, 0.98, 0.98); // #fafafa
const TOTAL_BG = rgb(0.953, 0.957, 0.965); // #f3f4f6
const RED = rgb(0.725, 0.11, 0.11); // #b91c1c

const PRINTABLE =
  Array.from({ length: 95 }, (_, index) => String.fromCharCode(32 + index)).join("") +
  "äöüÄÖÜß€„“”·–—";

const germanOnly = (value) => String(value ?? "").replace(/\s*\([^)]*[가-힣][^)]*\)/g, "");

function formatEuro(value, currencyCode = "EUR") {
  const num = Number(value || 0);
  const abs = Math.abs(num);
  const [intPart, fracPart] = abs.toFixed(2).split(".");
  const grouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  const sign = num < 0 ? "-" : "";
  const symbol = currencyCode === "EUR" || !currencyCode ? "€" : currencyCode;
  return `${sign}${grouped},${fracPart} ${symbol}`;
}

function computeOrderWeightKg(order) {
  if (order.totalWeightKg && Number(order.totalWeightKg) > 0) {
    return String(order.totalWeightKg);
  }
  let grams = 0;
  for (const item of order.items || []) {
    const title = item.title || "";
    const qty = item.quantity || 1;
    const kgMatch = title.match(/(\d+(?:[.,]\d+)?)\s*kg\b/i);
    const gMatch = title.match(/(\d+(?:[.,]\d+)?)\s*(?:g|ml)\b/i);
    if (kgMatch) grams += parseFloat(kgMatch[1].replace(",", ".")) * 1000 * qty;
    else if (gMatch) grams += parseFloat(gMatch[1].replace(",", ".")) * qty;
  }
  return grams > 0 ? (grams / 1000).toFixed(3) : null;
}

export async function renderInvoicePdf(view, { fonts = loadFonts, logo = loadLogo, useCache = fonts === loadFonts && logo === loadLogo } = {}) {
  const cacheKey = useCache ? cacheKeyForView(view) : null;
  if (cacheKey) {
    const hit = getCachedPdf(cacheKey);
    if (hit) return hit;
  }

  const { order, invoice, taxDisplayMode, taxExemptionNote } = view;
  const totals = computeInvoiceTotals(order, taxDisplayMode);
  const isNet = taxDisplayMode === "NET";
  const currency = order.currencyCode || "EUR";
  const bank = getCompanyBankAccount(order.isB2B);
  const invoiceNumber =
    invoice?.invoiceNumber ||
    (order?.name
      ? String(order.name).startsWith("RE-")
        ? order.name
        : `RE-${String(order.name).replace(/^#/, "")}`
      : "-");
  const invoiceDate = formatInvoiceDate(invoice?.issuedAt || new Date());
  const computedWeightKg = computeOrderWeightKg(order);
  const deliveryNote = invoiceDeliveryNote(order);
  const reference = buildPaymentReference(order.name);
  const outstanding = getOutstandingAmount(order);

  const pdf = await PDFDocument.create();
  pdf.registerFontkit(fontkit);

  const [[regularBytes, boldBytes], logoBytes] = await Promise.all([fonts(), logo()]);

  // Deduplicate characters so HarfBuzz subsetting only processes unique glyphs.
  const rawChars =
    PRINTABLE +
    JSON.stringify(view) +
    JSON.stringify(COMPANY) +
    JSON.stringify(bank) +
    deliveryNote +
    reference +
    "RECHNUNGSLIEFERADRESSEPRODUKTMENGEEINZELPREISMWSTGESAMTPREISBRUTTONETTOZAHLUNGSINFORMATIONENBANKVERBINDUNGVIELENDANKFÜRIHRENEINKAUFHANDELSREGISTERKONTAKTSTEUER";
  const uniqueChars = [...new Set(rawChars)].join("");

  const [regularSubset, boldSubset, logoImage] = await Promise.all([
    subsetFont(regularBytes, uniqueChars, { targetFormat: "truetype", noLayoutClosure: true }),
    subsetFont(boldBytes, uniqueChars, { targetFormat: "truetype", noLayoutClosure: true }),
    logoBytes ? pdf.embedPng(logoBytes).catch(() => null) : Promise.resolve(null),
  ]);

  const regular = await pdf.embedFont(regularSubset, { subset: false });
  const bold = await pdf.embedFont(boldSubset, { subset: false });

  pdf.setTitle(`Rechnung ${invoiceNumber}`);
  pdf.setAuthor(COMPANY.legalName);
  pdf.setCreator("DAWAYO process-list");
  pdf.setCreationDate(invoice?.issuedAt ? new Date(invoice.issuedAt) : new Date());

  const left = PAGE.marginX;
  const right = PAGE.width - PAGE.marginX;
  const contentWidth = right - left;
  const bottomLimit = PAGE.marginY + 20;

  let page;
  let y;

  const newPage = () => {
    page = pdf.addPage([PAGE.width, PAGE.height]);
    y = PAGE.height - PAGE.marginY;
  };

  const text = (value, x, top, { size = 8.5, font = regular, color = SUB, align = "left", width = 0 } = {}) => {
    const content = String(value ?? "");
    if (!content) return 0;
    const w = font.widthOfTextAtSize(content, size);
    const drawX = align === "right" ? x - w : align === "center" ? x + (width - w) / 2 : x;
    page.drawText(content, { x: drawX, y: top - size, size, font, color });
    return w;
  };

  const wrap = (value, maxWidth, size, font = regular) => {
    const lines = [];
    for (const paragraph of String(value ?? "").split("\n")) {
      let line = "";
      for (const word of paragraph.split(/(\s+)/)) {
        const next = line + word;
        if (font.widthOfTextAtSize(next.trimEnd(), size) <= maxWidth || !line.trim()) {
          if (font.widthOfTextAtSize(next.trimEnd(), size) > maxWidth) {
            for (const ch of word) {
              if (font.widthOfTextAtSize(line + ch, size) > maxWidth && line) {
                lines.push(line.trimEnd());
                line = "";
              }
              line += ch;
            }
          } else {
            line = next;
          }
        } else {
          lines.push(line.trimEnd());
          line = word.trimStart();
        }
      }
      lines.push(line.trimEnd());
    }
    return lines;
  };

  const hline = (yPos, x1 = left, x2 = right, color = LINE, thickness = 0.75) => {
    page.drawLine({ start: { x: x1, y: yPos }, end: { x: x2, y: yPos }, thickness, color });
  };

  const ensureSpace = (needed, onNewPage) => {
    if (y - needed < bottomLimit) {
      newPage();
      onNewPage?.();
    }
  };

  newPage();

  // =========================================================================
  // 1. HEADER (.header: left RECHNUNG + info-grid, right DAWAYO logo + company)
  // =========================================================================
  const headerTop = y;
  let leftY = headerTop;

  const titleWidth = text("RECHNUNG", left, leftY, { size: 22, font: bold, color: INK });
  if (order.isB2B) {
    const stampLabel = "B2B / WHOLESALE";
    const stampW = bold.widthOfTextAtSize(stampLabel, 8) + 12;
    const stampX = left + titleWidth + 12;
    const stampY = leftY - 19;
    page.drawRectangle({ x: stampX, y: stampY, width: stampW, height: 15, borderColor: INK, borderWidth: 1.2 });
    text(stampLabel, stampX, stampY + 11.5, { size: 8, font: bold, color: INK, align: "center", width: stampW });
  }
  leftY -= 29;

  const infoRows = [
    ["Rechnungsnummer", invoiceNumber, true],
    ["Rechnungsdatum", invoiceDate, false],
    ["Bestellnummer", order.name, false],
    ["Bestelldatum", order.createdAt, false],
    ["Versandart", order.shippingMethod, false],
    ["E-Mail", order.email, false],
    ...(computedWeightKg ? [["Gesamtgewicht", `${computedWeightKg} kg`, true]] : []),
    ["Zahlungsstatus", germanOnly(translateFinancialStatus(order.financialStatus)), true],
    ["Zahlungsart", germanOnly(translatePaymentGateway(order.paymentGatewayNames)), false],
  ].filter(([, val]) => Boolean(val));

  for (const [label, value, isBoldVal] of infoRows) {
    text(label, left, leftY, { size: 8.4, font: bold, color: INK });
    text(value, left + 96, leftY, { size: 8.4, font: isBoldVal ? bold : regular, color: isBoldVal ? INK : SUB });
    leftY -= 11;
  }

  // Right column: DAWAYO logo + Popeye GmbH + address + USt-ID
  let rightY = headerTop;
  if (logoImage) {
    const maxW = 115;
    const maxH = 42;
    const scale = Math.min(maxW / logoImage.width, maxH / logoImage.height);
    const drawW = logoImage.width * scale;
    const drawH = logoImage.height * scale;
    page.drawImage(logoImage, {
      x: right - drawW,
      y: rightY - drawH,
      width: drawW,
      height: drawH,
    });
    rightY -= drawH + 8;
  }
  text(COMPANY.legalName, right, rightY, { size: 8.5, font: bold, color: SUB, align: "right" });
  rightY -= 11.5;
  text(`${COMPANY.street}, ${COMPANY.zip} ${COMPANY.city}`, right, rightY, { size: 8.2, color: MUTED, align: "right" });
  rightY -= 11.5;
  text(`USt-ID: ${COMPANY.vatId}`, right, rightY, { size: 8.2, color: MUTED, align: "right" });
  rightY -= 11.5;

  y = Math.min(leftY, rightY) - 4;
  hline(y, left, right, INK, 1.5);
  y -= 10;

  // =========================================================================
  // 2. ADDRESS ROW (RECHNUNGSADRESSE / LIEFERADRESSE with thick underlines)
  // =========================================================================
  const addressLines = (address) =>
    [
      address?.name || "-",
      address?.company,
      address?.address1,
      address?.address2,
      [address?.zip, address?.city].filter(Boolean).join(" "),
      address?.country,
      address?.phone && `Tel: ${address.phone}`,
    ].filter(Boolean);

  const addrGap = 22;
  const addrColW = (contentWidth - addrGap) / 2;
  const addressBlocks = [
    ["RECHNUNGSADRESSE", addressLines(order.customBillingAddress || order.billingAddress), order.customVat],
    ["LIEFERADRESSE", addressLines(order.customShippingAddress || order.shippingAddress), null],
  ];

  let addrLowest = y;
  addressBlocks.forEach(([title, lines, vatId], colIdx) => {
    const colX = left + colIdx * (addrColW + addrGap);
    let colY = y;
    text(title, colX, colY, { size: 7.5, font: bold, color: INK });
    colY -= 10.5;
    hline(colY, colX, colX + addrColW, INK, 1.4);
    colY -= 6;
    lines.forEach((rawLine, idx) => {
      const wrapped = wrap(rawLine, addrColW, 8.5, idx === 0 ? bold : regular);
      for (const l of wrapped) {
        text(l, colX, colY, { size: 8.5, font: idx === 0 ? bold : regular, color: BODY });
        colY -= 11;
      }
    });
    if (vatId) {
      colY -= 2;
      text(`USt-IdNr.: ${vatId}`, colX, colY, { size: 8.2, font: bold, color: INK });
      colY -= 10.5;
    }
    addrLowest = Math.min(addrLowest, colY);
  });
  y = addrLowest - 8;

  // =========================================================================
  // 3. ITEMS TABLE (.order-table with uppercase header, zebra rows, MHD, €)
  // =========================================================================
  const modeUpper = isNet ? "NETTO" : "BRUTTO";
  const colTotalX = right;
  const colTaxCenter = right - 76;
  const colUnitX = right - 104;
  const colQtyCenter = right - 188;
  const colProductW = colQtyCenter - left - 18;

  const drawTableHeader = () => {
    hline(y, left, right, INK, 1.5);
    y -= 6;
    const hTop = y;
    text("PRODUKT", left + 2, hTop - 3, { size: 7.2, font: bold, color: INK });
    text("MENGE", colQtyCenter - 20, hTop - 3, { size: 7.2, font: bold, color: INK, align: "center", width: 40 });
    text("EINZELPREIS", colUnitX, hTop, { size: 7, font: bold, color: INK, align: "right" });
    text(`(${modeUpper})`, colUnitX, hTop - 8.5, { size: 6.8, font: bold, color: INK, align: "right" });
    text("MWST.", colTaxCenter - 18, hTop - 3, { size: 7.2, font: bold, color: INK, align: "center", width: 36 });
    text("GESAMTPREIS", colTotalX - 2, hTop, { size: 7, font: bold, color: INK, align: "right" });
    text(`(${modeUpper})`, colTotalX - 2, hTop - 8.5, { size: 6.8, font: bold, color: INK, align: "right" });
    y -= 20;
    hline(y, left, right, INK, 1.5);
  };

  drawTableHeader();

  totals.processedItems.forEach((item, rowIdx) => {
    const entryLines = [
      ...wrap(item.title, colProductW, 8.6, bold).map((l) => [l, 8.6, bold, INK, 11]),
    ];
    if (item.germanTranslation) {
      entryLines.push(...wrap(item.germanTranslation, colProductW, 7.6, regular).map((l) => [l, 7.6, regular, LIGHT_MUTED, 10]));
    }
    if (item.sku) entryLines.push([`SKU: ${item.sku}`, 7.2, regular, MUTED, 9.8]);
    if (item.expiryDate) entryLines.push([`MHD: ${item.expiryDate}`, 7.2, regular, MUTED, 9.8]);
    if (item.variantTitle) {
      entryLines.push(...wrap(item.variantTitle, colProductW, 7.2, regular).map((l) => [l, 7.2, regular, MUTED, 9.8]));
    }

    const contentH = entryLines.reduce((sum, [, , , , lh]) => sum + lh, 0);
    const rowH = Math.max(22, contentH + 7);
    ensureSpace(rowH, drawTableHeader);

    const rowTop = y;
    const rowBottom = rowTop - rowH;
    if (rowIdx % 2 === 1) {
      page.drawRectangle({ x: left, y: rowBottom, width: contentWidth, height: rowH, color: ZEBRA });
    }

    let lineY = rowTop - 4;
    for (const [str, sz, fnt, clr, lh] of entryLines) {
      text(str, left + 2, lineY, { size: sz, font: fnt, color: clr });
      lineY -= lh;
    }

    const midY = rowTop - (rowH - 8.5) / 2;
    const unit = isNet ? item.unitNet : item.unitGross;
    const total = isNet ? item.totalNet : item.totalGross;
    const original = isNet ? item.originalUnitNet : item.originalUnitGross;
    const hasDiscount = original > unit + 0.001;

    text(String(item.quantity), colQtyCenter - 20, rowTop - (rowH - 10.5) / 2, {
      size: 10.5,
      font: bold,
      color: INK,
      align: "center",
      width: 40,
    });

    if (hasDiscount) {
      const origStr = formatEuro(original, currency);
      const origTop = midY + 5;
      const origW = text(origStr, colUnitX, origTop, { size: 7.4, color: FAINT, align: "right" });
      page.drawLine({
        start: { x: colUnitX - origW, y: origTop - 4.4 },
        end: { x: colUnitX, y: origTop - 4.4 },
        thickness: 0.6,
        color: FAINT,
      });
      text(formatEuro(unit, currency), colUnitX, midY - 5, { size: 8.4, font: bold, color: RED, align: "right" });
    } else {
      text(formatEuro(unit, currency), colUnitX, midY, { size: 8.4, color: SUB, align: "right" });
    }

    text(`${formatTaxPercent(item.currentRate)}%`, colTaxCenter - 18, midY, {
      size: 8.4,
      color: SUB,
      align: "center",
      width: 36,
    });
    text(formatEuro(total, currency), colTotalX - 2, midY, { size: 8.4, color: SUB, align: "right" });

    y = rowBottom;
    const isLast = rowIdx === totals.processedItems.length - 1;
    hline(y, left, right, isLast ? INK : LINE, isLast ? 1.5 : 0.6);
  });

  // =========================================================================
  // 4. INVOICE SUMMARY BLOCK (right-aligned 215pt + grey Gesamtsumme box)
  // =========================================================================
  const summaryRows = [
    [isNet ? "Zwischensumme (Netto):" : "Zwischensumme (Brutto):", formatEuro(totals.finalSubtotal, currency), MUTED, SUB],
  ];
  if (totals.discount > 0) {
    summaryRows.push(["Rabatt:", formatEuro(-totals.discount, currency), MUTED, RED]);
  }
  summaryRows.push([
    isNet ? "Versandkosten (Netto):" : "Versandkosten:",
    formatEuro(totals.finalShipping, currency),
    MUTED,
    SUB,
  ]);
  for (const [rate, amount] of Object.entries(totals.vatBreakdown)) {
    summaryRows.push([
      `${isNet ? "zzgl." : "inkl."} ${formatTaxPercent(rate)}% MwSt.:`,
      formatEuro(amount, currency),
      LIGHT_MUTED,
      LIGHT_MUTED,
    ]);
  }

  const summaryBlockH = summaryRows.length * 16 + 32 + (totals.refunded > 0 ? 44 : 0);
  ensureSpace(summaryBlockH);
  y -= 12;

  const sumW = 215;
  const sumLeft = right - sumW;
  for (const [label, val, lblColor, valColor] of summaryRows) {
    text(label, sumLeft + 4, y, { size: 8.4, color: lblColor });
    text(val, right - 4, y, { size: 8.4, color: valColor, align: "right" });
    y -= 13;
    hline(y, sumLeft, right, LINE, 0.6);
    y -= 4;
  }

  // Grey highlighted Gesamtsumme bar
  const totalBoxH = 22;
  const totalBoxBottom = y - totalBoxH + 2;
  page.drawRectangle({ x: sumLeft, y: totalBoxBottom, width: sumW, height: totalBoxH, color: TOTAL_BG });
  text(isNet ? "Gesamtsumme (Brutto):" : "Gesamtsumme:", sumLeft + 8, totalBoxBottom + 16, {
    size: 11,
    font: bold,
    color: INK,
  });
  text(formatEuro(totals.finalTotal, currency), right - 8, totalBoxBottom + 16, {
    size: 11,
    font: bold,
    color: INK,
    align: "right",
  });
  y = totalBoxBottom - 4;

  if (totals.refunded > 0) {
    y -= 4;
    text("Erstattet (Refunded):", sumLeft + 4, y, { size: 8.4, font: bold, color: RED });
    text(formatEuro(-totals.refunded, currency), right - 4, y, { size: 8.4, font: bold, color: RED, align: "right" });
    y -= 14;
    hline(y + 2, sumLeft, right, INK, 0.9);
    const netPaidBottom = y - 22;
    page.drawRectangle({ x: sumLeft, y: netPaidBottom, width: sumW, height: 22, color: TOTAL_BG });
    text("Gezahlter Betrag:", sumLeft + 8, netPaidBottom + 16, { size: 10.5, font: bold, color: INK });
    text(formatEuro(totals.finalTotal - totals.refunded, currency), right - 8, netPaidBottom + 16, {
      size: 10.5,
      font: bold,
      color: INK,
      align: "right",
    });
    hline(netPaidBottom, sumLeft, right, INK, 0.8);
    hline(netPaidBottom - 2, sumLeft, right, INK, 0.8);
    y = netPaidBottom - 6;
  }

  // =========================================================================
  // 5. TAX EXEMPTION & DELIVERY NOTE
  // =========================================================================
  if (taxExemptionNote) {
    const noteLines = wrap(`Hinweis: ${taxExemptionNote}`, contentWidth - 14, 7.8);
    const boxH = noteLines.length * 10.5 + 6;
    ensureSpace(boxH + 10);
    y -= 8;
    const noteTop = y;
    page.drawLine({ start: { x: left + 1, y: noteTop }, end: { x: left + 1, y: noteTop - boxH }, thickness: 1.8, color: INK });
    let ny = noteTop - 2;
    for (const l of noteLines) {
      text(l, left + 9, ny, { size: 7.8, color: BODY });
      ny -= 10.5;
    }
    y = noteTop - boxH - 4;
  }

  const deliveryLines = wrap(deliveryNote, contentWidth, 7.8);
  ensureSpace(deliveryLines.length * 10.5 + 12);
  y -= 8;
  for (const l of deliveryLines) {
    text(l, left, y, { size: 7.8, color: MUTED });
    y -= 10.5;
  }

  // =========================================================================
  // 6. PAYMENT INSTRUCTIONS BLOCK (.payment-instructions)
  // =========================================================================
  const payIntro =
    outstanding > 0
      ? `Bitte überweisen Sie den fälligen Betrag von ${formatEuro(outstanding, currency)} unter Angabe des Verwendungszwecks auf folgendes Bankkonto:`
      : "Der Rechnungsbetrag wurde bereits beglichen. Für eventuelle Rückfragen oder Überweisungen:";
  const payIntroLines = wrap(payIntro, contentWidth, 7.8);
  const payBlockH = 22 + payIntroLines.length * 10.5 + 42;
  ensureSpace(payBlockH + 16);

  y -= 10;
  hline(y, left, right, INK, 1.2);
  y -= 8;
  text(`ZAHLUNGSINFORMATIONEN & BANKVERBINDUNG (${bank.label.toUpperCase()})`, left, y, {
    size: 7.8,
    font: bold,
    color: INK,
  });
  y -= 12;
  for (const l of payIntroLines) {
    text(l, left, y, { size: 7.8, color: BODY });
    y -= 10.5;
  }
  y -= 4;

  const col2X = left + contentWidth * 0.52;
  text("Kontoinhaber:", left, y, { size: 7.8, font: bold, color: MUTED });
  text(bank.accountHolder, left + 82, y, { size: 7.8, color: BODY });
  text("IBAN:", col2X, y, { size: 7.8, font: bold, color: MUTED });
  text(bank.iban, col2X + 46, y, { size: 7.8, color: BODY });
  y -= 11.5;

  text("Bank:", left, y, { size: 7.8, font: bold, color: MUTED });
  text(bank.bankName, left + 82, y, { size: 7.8, color: BODY });
  text("BIC:", col2X, y, { size: 7.8, font: bold, color: MUTED });
  text(bank.bic, col2X + 46, y, { size: 7.8, color: BODY });
  y -= 11.5;

  text("Verwendungszweck:", left, y, { size: 7.8, font: bold, color: MUTED });
  text(reference, left + 82, y, { size: 7.8, font: bold, color: INK });
  y -= 15;
  hline(y, left, right, INK, 1.2);

  // =========================================================================
  // 7. FOOTER (.footer + 5-column CompanyFooter.jsx)
  // =========================================================================
  const footerColumns = [
    [COMPANY.legalName.toUpperCase(), [COMPANY.street, `${COMPANY.zip} ${COMPANY.city}`, `GF: ${COMPANY.managingDirectors.join(", ")}`]],
    ["KONTAKT", [COMPANY.email, `Tel. ${COMPANY.phone}`]],
    ["HANDELSREGISTER", [COMPANY.registerCourt, COMPANY.registerNumber]],
    ["STEUER", [`Steuer-ID: ${COMPANY.taxNumber}`, `USt-ID: ${COMPANY.vatId}`, `EORI: ${COMPANY.eori}`]],
    ["BANKVERBINDUNG", [bank.bankName, `IBAN: ${bank.iban}`, `BIC: ${bank.bic}`]],
  ];

  const colW = contentWidth / footerColumns.length;
  const wrappedFooterCols = footerColumns.map(([heading, lines]) => [
    heading,
    lines.flatMap((l) => wrap(l, colW - 8, 6.4)),
  ]);
  const maxFooterLines = Math.max(...wrappedFooterCols.map(([, lines]) => lines.length));
  const footerHeight = 28 + maxFooterLines * 8.2 + (order.isFirstPurchase ? 14 : 0) + 12;

  ensureSpace(footerHeight + 4);
  y -= 9;
  hline(y, left, right, INK, 1.5);
  y -= 9;

  text("VIELEN DANK FÜR IHREN EINKAUF!", left, y, {
    size: 9.2,
    font: bold,
    color: INK,
    align: "center",
    width: contentWidth,
  });
  y -= 14;

  if (order.isFirstPurchase) {
    hline(y + 4, left, right, SOFT_LINE, 0.6);
    text("Vielen Dank für Ihre erste Bestellung!", left, y, {
      size: 7.8,
      font: bold,
      color: SUB,
      align: "center",
      width: contentWidth,
    });
    y -= 11;
    hline(y + 2, left, right, SOFT_LINE, 0.6);
    y -= 6;
  }

  const gridTop = y;
  const gridBottom = gridTop - 10 - maxFooterLines * 8.5;
  wrappedFooterCols.forEach(([heading, lines], idx) => {
    const cx = left + idx * colW;
    text(heading, cx, gridTop, { size: 6.5, font: bold, color: INK, align: "center", width: colW });
    let ly = gridTop - 9.5;
    for (const l of lines) {
      text(l, cx, ly, { size: 6.5, color: MUTED, align: "center", width: colW });
      ly -= 8.5;
    }
    if (idx < wrappedFooterCols.length - 1) {
      page.drawLine({
        start: { x: cx + colW, y: gridTop },
        end: { x: cx + colW, y: gridBottom },
        thickness: 0.6,
        color: SOFT_LINE,
      });
    }
  });

  y = gridBottom - 8;
  text(COMPANY.website, left, y, { size: 7.5, font: bold, color: FAINT, align: "center", width: contentWidth });

  // Page numbering on every page
  const pages = pdf.getPages();
  pages.forEach((current, index) => {
    page = current;
    text(`Seite ${index + 1} / ${pages.length}`, right, PAGE.marginY - 6, {
      size: 7,
      color: FAINT,
      align: "right",
    });
  });

  const saved = await pdf.save();
  if (cacheKey) setCachedPdf(cacheKey, saved);
  return saved;
}
