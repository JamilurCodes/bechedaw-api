import PDFDocument from "pdfkit";
import { fromMinorUnits } from "../../lib/currency.js";

function money(minor, currency) {
  return `${currency} ${fromMinorUnits(minor, currency).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function fmtDate(value) {
  if (!value) return "—";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "—";
  return `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/**
 * Payment receipt PDF. Every value is derived from the verified order/payment
 * records — callers must authorize and check paid status before invoking this.
 */
export function buildReceiptPdf({ order, payment, buyer, seller }) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: "A4",
      margin: 50,
      info: {
        Title: `Bechedaw Receipt ${order.orderNumber}`,
        Author: "Bechedaw.com",
        Subject: "Payment receipt",
      },
    });
    const chunks = [];
    doc.on("data", (chunk) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    const teal = "#0f5f57";
    const ink = "#1c2321";
    const muted = "#6b746f";
    const line = "#e2dbd0";
    const pageWidth = doc.page.width - 100;

    // Header band
    doc.rect(0, 0, doc.page.width, 96).fill(teal);
    doc.fillColor("#ffffff").font("Helvetica-Bold").fontSize(24).text("Bechedaw.com", 50, 30);
    doc.font("Helvetica").fontSize(10).fillColor("#d7ece8").text("Community Buy & Sell Marketplace", 50, 60);
    doc.font("Helvetica-Bold").fontSize(16).fillColor("#ffffff").text("PAYMENT RECEIPT", 350, 38, {
      width: pageWidth - 300,
      align: "right",
    });

    let y = 124;
    doc.fillColor(ink).font("Helvetica-Bold").fontSize(11).text("Receipt details", 50, y);
    y += 18;
    const meta = [
      ["Receipt No.", `RCPT-${order.orderNumber}`],
      ["Order No.", order.orderNumber],
      ["Paid on", fmtDate(payment.paidAt || order.paidAt)],
      ["Issued on", fmtDate(new Date())],
    ];
    for (const [label, value] of meta) {
      doc.font("Helvetica").fontSize(9.5).fillColor(muted).text(label, 50, y, { width: 110 });
      doc.font("Helvetica").fontSize(9.5).fillColor(ink).text(value, 165, y, { width: pageWidth - 115 });
      y += 16;
    }

    // Buyer / Seller
    y += 12;
    doc.moveTo(50, y).lineTo(50 + pageWidth, y).strokeColor(line).lineWidth(1).stroke();
    y += 14;
    const colW = pageWidth / 2 - 12;
    doc.font("Helvetica-Bold").fontSize(9).fillColor(teal).text("BILLED TO (BUYER)", 50, y);
    doc.text("SOLD BY (SELLER)", 50 + colW + 24, y);
    y += 15;
    const buyerLines = [buyer?.name || "Bechedaw buyer", buyer?.email || "", order.shippingAddress?.address || "", [order.shippingAddress?.city, order.shippingAddress?.area, order.shippingAddress?.postalCode].filter(Boolean).join(", ")];
    const sellerLines = [seller?.businessName || seller?.name || "Bechedaw seller", seller?.name && seller?.businessName ? seller.name : "", seller?.email || ""];
    const maxLines = Math.max(buyerLines.length, sellerLines.length);
    for (let i = 0; i < maxLines; i += 1) {
      if (buyerLines[i]) doc.font("Helvetica").fontSize(9.5).fillColor(ink).text(String(buyerLines[i]), 50, y, { width: colW });
      if (sellerLines[i]) doc.font("Helvetica").fontSize(9.5).fillColor(ink).text(String(sellerLines[i]), 50 + colW + 24, y, { width: colW });
      y += 14;
    }

    // Item table
    y += 16;
    doc.rect(50, y, pageWidth, 24).fill("#f2ede4");
    doc.fillColor(ink).font("Helvetica-Bold").fontSize(9.5);
    doc.text("ITEM", 60, y + 7, { width: pageWidth - 190 });
    doc.text("AMOUNT", 50 + pageWidth - 120, y + 7, { width: 110, align: "right" });
    y += 32;
    const title = order.listingSnapshot?.title || "Marketplace item";
    const condition = order.listingSnapshot?.condition ? `Condition: ${order.listingSnapshot.condition}` : "";
    doc.font("Helvetica-Bold").fontSize(10.5).fillColor(ink).text(title, 60, y, { width: pageWidth - 190 });
    if (condition) {
      doc.font("Helvetica").fontSize(9).fillColor(muted).text(condition, 60, y + 15, { width: pageWidth - 190 });
    }
    doc.font("Helvetica").fontSize(10.5).fillColor(ink).text(money(order.amountMinor, order.currency), 50 + pageWidth - 120, y, {
      width: 110,
      align: "right",
    });
    y += 42;
    doc.moveTo(50, y).lineTo(50 + pageWidth, y).strokeColor(line).lineWidth(1).stroke();
    y += 12;
    doc.font("Helvetica-Bold").fontSize(11).fillColor(ink).text("Total paid", 50 + pageWidth - 230, y, {
      width: 110,
      align: "right",
    });
    doc.font("Helvetica-Bold").fontSize(11).fillColor(teal).text(money(order.amountMinor, order.currency), 50 + pageWidth - 110, y, {
      width: 100,
      align: "right",
    });

    // Payment details
    y += 40;
    doc.font("Helvetica-Bold").fontSize(11).fillColor(ink).text("Payment details", 50, y);
    y += 18;
    const payMeta = [
      ["Method", "Card — Stripe Checkout"],
      ["Status", "Paid"],
      ["Transaction reference", payment.transactionId || "—"],
      ["Stripe Checkout Session", payment.checkoutSessionId || "—"],
    ];
    for (const [label, value] of payMeta) {
      doc.font("Helvetica").fontSize(9.5).fillColor(muted).text(label, 50, y, { width: 150 });
      doc.font("Helvetica").fontSize(9.5).fillColor(ink).text(value, 205, y, { width: pageWidth - 155 });
      y += 16;
    }

    doc.font("Helvetica").fontSize(8.5).fillColor(muted).text(
      "This receipt confirms a payment processed by Stripe for a Bechedaw.com order. " +
        "It is issued electronically and is valid without a signature. For questions about this order, contact support@bechedaw.com.",
      50,
      Math.max(y + 24, doc.page.height - 110),
      { width: pageWidth, align: "center" },
    );
    doc.end();
  });
}
