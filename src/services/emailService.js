import nodemailer from "nodemailer";
import { env } from "../config/env.js";

let transporter = null;

export function isEmailConfigured() {
  return Boolean(env.smtp.host && env.smtp.from);
}

function getTransporter() {
  if (!isEmailConfigured()) return null;
  if (!transporter) {
    transporter = nodemailer.createTransport({
      host: env.smtp.host,
      port: env.smtp.port,
      secure: env.smtp.secure,
      auth: env.smtp.user ? { user: env.smtp.user, pass: env.smtp.pass } : undefined,
    });
  }
  return transporter;
}

/**
 * Optional transactional email adapter.
 * In-app notifications are the reliable core; when SMTP is not configured this
 * safely skips delivery and returns false so workflows never fail because of email.
 */
export async function sendEmail({ to, subject, text, html, replyTo }) {
  const transport = getTransporter();
  if (!transport || !to) return false;
  try {
    await transport.sendMail({
      from: env.smtp.from,
      to,
      replyTo: replyTo || undefined,
      subject,
      text,
      html: html || undefined,
    });
    return true;
  } catch (error) {
    console.warn(`[email] skipped/failed delivery: ${error.message}`);
    return false;
  }
}

function wrap(title, lines) {
  const body = lines
    .map((line) => `<p style="margin:0 0 12px;line-height:1.6;color:#26302c">${line}</p>`)
    .join("");
  return `<div style="font-family:Arial,Helvetica,sans-serif;background:#faf7f2;padding:24px">
    <div style="max-width:560px;margin:0 auto;background:#ffffff;border:1px solid #e7e0d5;border-radius:12px;padding:28px">
      <p style="margin:0 0 4px;font-size:13px;letter-spacing:.08em;text-transform:uppercase;color:#0f5f57;font-weight:700">Bechedaw.com</p>
      <h1 style="margin:0 0 18px;font-size:22px;color:#1c2321">${escapeHtml(title)}</h1>
      ${body}
      <p style="margin:22px 0 0;font-size:12px;color:#77807b">You are receiving this because you have a Bechedaw.com account.</p>
    </div>
  </div>`;
}

export const escapeHtml = (value) =>
  String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

export async function sendSellerApplicationEmail({ to, name, status, businessName, note }) {
  const approved = status === "approved";
  const title = approved ? "Your seller application was approved" : "Update on your seller application";
  const lines = approved
    ? [
        `Hi ${escapeHtml(name)},`,
        `Congratulations! <strong>${escapeHtml(businessName)}</strong> is now an approved seller on Bechedaw.com. You can start creating listings from your seller dashboard.`,
      ]
    : [
        `Hi ${escapeHtml(name)},`,
        `Your application for <strong>${escapeHtml(businessName)}</strong> was not approved at this time.`,
        note ? `Reviewer note: ${escapeHtml(note)}` : "You can update your details and apply again.",
      ];
  return sendEmail({
    to,
    subject: `Bechedaw: ${title}`,
    text: lines.map((l) => l.replace(/<[^>]+>/g, "")).join("\n\n"),
    html: wrap(title, lines),
  });
}

export async function sendSellerAccountEmail({ to, name, status, note }) {
  const approved = status === "approved";
  const title = approved ? "Your seller account is approved" : "Your seller account was not approved";
  const lines = [
    `Hi ${escapeHtml(name)},`,
    approved
      ? "Your Bechedaw seller account has been approved. You now have access to listing and sales tools."
      : "Your Bechedaw seller account was reviewed and is not approved at this time.",
    !approved && note ? `Reviewer note: ${escapeHtml(note)}` : "",
  ].filter(Boolean);
  return sendEmail({
    to,
    subject: `Bechedaw: ${title}`,
    text: lines.map((l) => l.replace(/<[^>]+>/g, "")).join("\n\n"),
    html: wrap(title, lines),
  });
}

export async function sendListingStatusEmail({ to, name, listingTitle, status, note }) {
  const approved = status === "approved";
  const rejected = status === "rejected";
  const title = approved
    ? "Your listing is live"
    : rejected
      ? "Your listing needs changes"
      : "Your listing is under review";
  const lines = [
    `Hi ${escapeHtml(name)},`,
    approved
      ? `<strong>${escapeHtml(listingTitle)}</strong> has been approved and is now visible to buyers.`
      : rejected
        ? `<strong>${escapeHtml(listingTitle)}</strong> was not approved. You can edit it and resubmit for review.`
        : `<strong>${escapeHtml(listingTitle)}</strong> has been submitted for moderation.`,
    rejected && note ? `Reviewer note: ${escapeHtml(note)}` : "",
  ].filter(Boolean);
  return sendEmail({
    to,
    subject: `Bechedaw: ${title}`,
    text: lines.map((l) => l.replace(/<[^>]+>/g, "")).join("\n\n"),
    html: wrap(title, lines),
  });
}

export async function sendOrderEmail({ to, name, title, subject, lines }) {
  return sendEmail({
    to,
    subject: `Bechedaw: ${subject}`,
    text: [`Hi ${name},`, ...lines].join("\n\n"),
    html: wrap(title, [`Hi ${escapeHtml(name)},`, ...lines.map(escapeHtml)]),
  });
}

/**
 * Deliver a sanitized contact-form message to the configured support inbox.
 * Returns false (never throws) when SMTP is not configured or delivery fails.
 */
export async function sendContactEmail({ name, email, topic, message }) {
  const safeName = escapeHtml(name);
  const safeEmail = escapeHtml(email);
  const safeTopic = escapeHtml(topic);
  const safeMessage = escapeHtml(message).replace(/\r?\n/g, "<br>");
  const lines = [
    `<strong>From:</strong> ${safeName} &lt;${safeEmail}&gt;`,
    `<strong>Topic:</strong> ${safeTopic}`,
    safeMessage,
  ];
  return sendEmail({
    to: env.contactToEmail,
    replyTo: email,
    subject: `Bechedaw contact: ${topic}`,
    text: [`From: ${name} <${email}>`, `Topic: ${topic}`, "", message].join("\n"),
    html: wrap(`Contact message: ${topic}`, lines),
  });
}
