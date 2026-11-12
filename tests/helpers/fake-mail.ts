/** Stands in for src/lib/email/resend.ts: records every mail instead of sending it. */
export interface SentMail {
  to: string;
  subject: string;
  html: string;
}

export const outbox: SentMail[] = [];
export const mailState = { failing: false };

export function resetOutbox() {
  outbox.length = 0;
  mailState.failing = false;
}

export async function sendEmail(opts: { to: string; subject: string; html: string; from?: string }) {
  if (mailState.failing) return { ok: false, delivered: false, error: "mail down" };
  outbox.push({ to: opts.to, subject: opts.subject, html: opts.html });
  return { ok: true, delivered: true, id: `mail-${outbox.length}` };
}

export const mailTo = (to: string) => outbox.filter((m) => m.to === to);
