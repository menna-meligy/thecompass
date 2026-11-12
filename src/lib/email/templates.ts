/**
 * Arabic (RTL) email templates for pre-session reminders, styled to match the
 * البوصلة brand (dark + gold). Times are rendered in Africa/Cairo.
 */

export interface ReminderData {
  userName: string;
  workshopTitle: string;
  startsAt: string; // ISO
  locationOrLink?: string | null;
  appUrl?: string;
}

function formatCairo(iso: string): string {
  try {
    return new Intl.DateTimeFormat("ar-EG", {
      weekday: "long",
      day: "numeric",
      month: "long",
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
      timeZone: "Africa/Cairo",
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

/** Anything a person typed (a name, a note) must not be able to inject markup into a mail. */
export function esc(v: unknown): string {
  return String(v ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function isOnline(link?: string | null): link is string {
  return typeof link === "string" && link.startsWith("http");
}

function layout(inner: string): string {
  return `
  <div dir="rtl" style="font-family: Arial, 'Segoe UI', sans-serif; background:#0f172a; padding:28px 16px; margin:0;">
    <div style="max-width:560px; margin:0 auto; background:#0d1526; border:1px solid rgba(245,158,11,0.25); border-radius:16px; overflow:hidden;">
      <div style="background:linear-gradient(135deg, rgba(245,158,11,0.18), rgba(13,21,38,0.9)); padding:22px 28px;">
        <span style="color:#F59E0B; font-size:1.35rem; font-weight:900;">البوصلة</span>
      </div>
      <div style="padding:26px 28px; color:#e5e7eb;">
        ${inner}
      </div>
      <div style="padding:16px 28px; border-top:1px solid rgba(245,158,11,0.12);">
        <p style="color:rgba(255,255,255,0.4); font-size:12px; margin:0;">البوصلة، ليك طريق شبهك، طريق مخصوص ليك</p>
      </div>
    </div>
  </div>`;
}

function ctaButton(link: string, label: string): string {
  return `<a href="${link}" style="display:inline-block; background:#F59E0B; color:#0f172a; font-weight:bold; text-decoration:none; padding:12px 26px; border-radius:12px; margin-top:8px;">${label}</a>`;
}

function detailsBox(when: string, link?: string | null): string {
  const linkRow = isOnline(link)
    ? `<tr><td style="padding:6px 0; color:#9ca3af;">اللينك</td><td><a href="${link}" style="color:#F59E0B;">${link}</a></td></tr>`
    : link
    ? `<tr><td style="padding:6px 0; color:#9ca3af;">المكان</td><td style="color:#fff;">${link}</td></tr>`
    : "";
  return `
    <table style="border-collapse:collapse; width:100%; font-size:14px; margin:14px 0;">
      <tr><td style="padding:6px 0; color:#9ca3af; width:70px;">الميعاد</td><td style="color:#fff; font-weight:bold;">${when}</td></tr>
      ${linkRow}
    </table>`;
}

/** 24 hours before. */
export function reminder1DayEmail(d: ReminderData): { subject: string; html: string } {
  const when = formatCairo(d.startsAt);
  const cta = isOnline(d.locationOrLink)
    ? ctaButton(d.locationOrLink, "افتح لينك الجلسة")
    : d.appUrl
    ? ctaButton(`${d.appUrl}/ar/dashboard`, "افتح لوحة التحكم")
    : "";
  return {
    subject: `تذكير: عندك جلسة بكرة، ${d.workshopTitle}`,
    html: layout(`
      <h2 style="color:#fff; margin:0 0 10px;">جلستك بكرة ⏰</h2>
      <p style="line-height:1.7; margin:0 0 6px;">أهلاً ${esc(d.userName)}،</p>
      <p style="line-height:1.7; margin:0;">فاكرينك بجلستك في <strong style="color:#F59E0B;">${esc(d.workshopTitle)}</strong> بكرة. جهّز نفسك واكتب أي حاجة عايز تسأل عنها.</p>
      ${detailsBox(when, d.locationOrLink)}
      ${cta}
    `),
  };
}

/** 1 hour before. */
export function reminder1HourEmail(d: ReminderData): { subject: string; html: string } {
  const when = formatCairo(d.startsAt);
  const cta = isOnline(d.locationOrLink)
    ? ctaButton(d.locationOrLink, "هفتح اللينك مع الميعاد")
    : d.appUrl
    ? ctaButton(`${d.appUrl}/ar/dashboard`, "افتح لوحة التحكم")
    : "";
  return {
    subject: `جلستك بعد ساعة، ${d.workshopTitle}`,
    html: layout(`
      <h2 style="color:#fff; margin:0 0 10px;">الجلسة قرّبت</h2>
      <p style="line-height:1.7; margin:0 0 6px;">أهلاً ${esc(d.userName)}،</p>
      <p style="line-height:1.7; margin:0;">جلستك في <strong style="color:#F59E0B;">${esc(d.workshopTitle)}</strong> هتبدأ خلال حوالي ساعة. ${isOnline(d.locationOrLink) ? "اللينك هيبقى شغال مع ميعاد الجلسة بالظبط." : ""}</p>
      ${detailsBox(when, d.locationOrLink)}
      ${cta}
    `),
  };
}

export interface BookingApprovedData extends ReminderData {
  /** True when this is the client's first confirmed booking with us. */
  isFirst?: boolean;
  /** Full-workshop buyers: sessions still to book, free, and where to book them. */
  remainingSessions?: number;
  bookRemainingUrl?: string;
}

/**
 * Sent the moment the coach approves the receipt. It confirms the seat and
 * sets expectations about the join link — it deliberately does NOT carry the
 * link (see src/lib/meeting.ts), so it says exactly when the link arrives
 * instead of leaving the client hunting for it.
 */
export function bookingApprovedEmail(d: BookingApprovedData): { subject: string; html: string } {
  const when = formatCairo(d.startsAt);
  const cta = d.appUrl ? ctaButton(`${d.appUrl}/ar/dashboard/bookings`, "شوف حجزك") : "";
  const heading = d.isFirst ? "أهلاً بيك في البوصلة" : "حجزك اتأكد";
  const subject = d.isFirst
    ? `أهلاً بيك في البوصلة، جلستك الأولى اتأكدت (${d.workshopTitle})`
    : `حجزك اتأكد، ${d.workshopTitle}`;

  const remaining =
    d.remainingSessions && d.remainingSessions > 0 && d.bookRemainingUrl
      ? `<div style="background:rgba(34,197,94,0.10); border:1px solid rgba(34,197,94,0.30); border-radius:10px; padding:12px 14px; margin:14px 0;">
          <p style="margin:0 0 8px; line-height:1.7; font-size:14px; color:#bbf7d0;">
            <strong>فاضلك ${d.remainingSessions} جلسات في الورشة</strong>، ادفعتهم خلاص. اختار مواعيدهم دلوقتي من غير دفع تاني.
          </p>
          ${ctaButton(d.bookRemainingUrl, "احجز باقي جلساتك")}
        </div>`
      : "";
  const opening = d.isFirst
    ? `تحويلك وصل واتأكد، ومكانك في <strong style="color:#F59E0B;">${esc(d.workshopTitle)}</strong> بقى محجوز. دي أول خطوة في طريقك معانا، وإحنا مستنيينك.`
    : `تحويلك وصل واتأكد، ومكانك في <strong style="color:#F59E0B;">${esc(d.workshopTitle)}</strong> بقى محجوز.`;

  return {
    subject,
    html: layout(`
      <h2 style="color:#fff; margin:0 0 10px;">${heading}</h2>
      <p style="line-height:1.7; margin:0 0 6px;">أهلاً ${esc(d.userName)}،</p>
      <p style="line-height:1.7; margin:0;">${opening}</p>
      ${detailsBox(when, null)}
      <div style="background:rgba(59,130,246,0.10); border:1px solid rgba(59,130,246,0.30); border-radius:10px; padding:12px 14px; margin:14px 0;">
        <p style="margin:0; line-height:1.7; font-size:14px; color:#bfdbfe;">
          <strong>لينك الجلسة</strong> هيظهر لك في لوحة التحكم مع ميعادها بالظبط، وهنبعتهولك على الإيميل كمان قبلها بساعة، مش محتاج تدوّر عليه.
        </p>
      </div>
      <p style="line-height:1.7; margin:0 0 4px; font-size:14px; color:#9ca3af;">
        قبل الجلسة، اكتب أهم حاجة عايز تخرج بيها منها، ده بيخلي الجلسة أنفع ليك بكتير.
      </p>
      ${remaining}
      ${cta}
    `),
  };
}

export interface PasswordResetData {
  userName: string;
  code: string;
  appUrl?: string;
}

/** The six-digit recovery code, sent through Resend rather than Supabase's
 *  shared mailer (which is rate-limited to a handful of messages an hour). */
export function passwordResetEmail(d: PasswordResetData): { subject: string; html: string } {
  return {
    subject: "رمز إعادة تعيين كلمة المرور، البوصلة",
    html: layout(`
      <h2 style="color:#fff; margin:0 0 10px;">إعادة تعيين كلمة المرور 🔑</h2>
      <p style="line-height:1.7; margin:0 0 6px;">أهلاً ${esc(d.userName)}،</p>
      <p style="line-height:1.7; margin:0;">وصلنا طلب لإعادة تعيين كلمة المرور لحسابك. اكتب الرمز ده في الصفحة عشان تكمّل:</p>
      <div style="margin:18px 0; padding:18px; text-align:center; background:rgba(245,158,11,0.10); border:1px solid rgba(245,158,11,0.30); border-radius:12px;">
        <span style="font-size:32px; font-weight:900; letter-spacing:10px; color:#F59E0B; font-family:monospace;">${d.code}</span>
      </div>
      <p style="line-height:1.7; margin:0; font-size:14px; color:#9ca3af;">
        الرمز صالح لمدة ساعة واحدة. لو مش إنت اللي طلبت ده، تجاهل الرسالة وكلمة مرورك هتفضل زي ما هي.
      </p>
    `),
  };
}

export interface ActivationEmailData {
  userName: string;
  activationLink: string;
}

/** Account activation email. */
export function activationEmail(d: ActivationEmailData): { subject: string; html: string } {
  return {
    subject: `تفعيل حسابك في البوصلة`,
    html: layout(`
      <h2 style="color:#fff; margin:0 0 10px;">أهلاً بيك في البوصلة</h2>
      <p style="line-height:1.7; margin:0 0 12px;">أهلاً ${esc(d.userName)}،</p>
      <p style="line-height:1.7; margin:0 0 12px;">شكراً على التسجيل معنا! عشان نتأكد إن البريد الإلكتروني بتاعك صحيح، لازم تضغط على الزرار تحت وتفعّل حسابك.</p>
      <div style="text-align: center; margin: 20px 0;">
        ${ctaButton(d.activationLink, "فعّل الحساب دلوقتي")}
      </div>
      <p style="line-height:1.7; margin:0; font-size:13px; color:rgba(255,255,255,0.6);">اللينك صالح لمدة ٢٤ ساعة بس. لو ما سجلتش أنت بتاعك، متقلقش ولا حتحصل حاجة.</p>
    `),
  };
}

export interface PaymentReminderData {
  userName: string;
  workshopTitle: string;
  amount: string;
  hoursRemaining: number;
  appUrl?: string;
}

/** Payment reminder email - first reminder at 12 hours. */
export function paymentReminderEmail(d: PaymentReminderData): { subject: string; html: string } {
  return {
    subject: `⏰ تذكير: استكمل دفعتك لتأكيد جلستك، ${d.workshopTitle}`,
    html: layout(`
      <h2 style="color:#fff; margin:0 0 10px;">تذكير بالدفع ⏰</h2>
      <p style="line-height:1.7; margin:0 0 6px;">أهلاً ${esc(d.userName)}،</p>
      <p style="line-height:1.7; margin:0 0 12px;">اخترت جلسة في <strong style="color:#F59E0B;">${esc(d.workshopTitle)}</strong> بقيمة <strong style="color:#F59E0B;">${d.amount}</strong>، لكن لما تكملش الدفع فيها بعد!</p>
      <p style="line-height:1.7; margin:0 0 12px; color:#fca5a5;">⏳ عندك <strong style="color:#fca5a5;">${d.hoursRemaining} ساعات</strong> عشان تكمل الدفع وإلا هنلغي حجزك!</p>
      <div style="background:rgba(245,158,11,0.1); border-right:3px solid #F59E0B; padding:12px 16px; margin:14px 0; border-radius:4px;">
        <p style="color:#F59E0B; margin:0; font-weight:bold;">استكمل الدفع دلوقتي عشان ما تخسر مكانك</p>
      </div>
      ${d.appUrl ? ctaButton(`${d.appUrl}/ar/dashboard/bookings`, "استكمل الدفع") : ""}
    `),
  };
}

/** Payment cancellation email - booking has been cancelled due to non-payment. */
export function paymentCancelledEmail(d: Omit<PaymentReminderData, 'hoursRemaining'>): { subject: string; html: string } {
  return {
    subject: `تم إلغاء حجزك، لم تكمل الدفع في الوقت المحدد`,
    html: layout(`
      <h2 style="color:#fca5a5; margin:0 0 10px;">تم إلغاء الحجز</h2>
      <p style="line-height:1.7; margin:0 0 6px;">أهلاً ${esc(d.userName)}،</p>
      <p style="line-height:1.7; margin:0 0 12px;">نأسف، لكن حجزك في <strong>${esc(d.workshopTitle)}</strong> تم إلغاؤه لأنك ما أكملتش الدفع في الوقت المحدد.</p>
      <p style="line-height:1.7; margin:0 0 12px;">لو بتفكر تحجز مرة ثانية، اضغط الزرار تحت وختار جلسة جديدة.</p>
      ${d.appUrl ? ctaButton(`${d.appUrl}/ar/book/general`, "اختر جلسة جديدة") : ""}
    `),
  };
}

export interface BookingReceivedData extends ReminderData {}

/**
 * Sent as soon as the receipt is in. The seat is held and the coach is
 * reviewing, so the client hears something right away instead of waiting in
 * silence for the approval email.
 */
export function bookingReceivedEmail(d: BookingReceivedData): { subject: string; html: string } {
  const when = formatCairo(d.startsAt);
  const cta = d.appUrl ? ctaButton(`${d.appUrl}/ar/dashboard/bookings`, "شوف حجزك") : "";
  return {
    subject: `استلمنا حجزك، ${d.workshopTitle}`,
    html: layout(`
      <h2 style="color:#fff; margin:0 0 10px;">استلمنا حجزك</h2>
      <p style="line-height:1.7; margin:0 0 6px;">أهلاً ${esc(d.userName)}،</p>
      <p style="line-height:1.7; margin:0;">وصلنا إيصال الدفع لحجزك في <strong style="color:#F59E0B;">${esc(d.workshopTitle)}</strong>، والميعاد محجوز ليك لحد ما نراجعه. هنبعتلك تأكيد نهائي أول ما نخلص.</p>
      ${detailsBox(when, null)}
      ${cta}
    `),
  };
}

export interface ContinuationConfirmedData extends ReminderData {
  /** Which session of the workshop this is (2, 3, ...). */
  sessionNumber: number;
  sessionTotal: number;
}

/** Sent when a continuation session is booked: confirmed on the spot, nothing to pay. */
export function continuationConfirmedEmail(d: ContinuationConfirmedData): { subject: string; html: string } {
  const when = formatCairo(d.startsAt);
  const cta = d.appUrl ? ctaButton(`${d.appUrl}/ar/dashboard/bookings`, "شوف حجزك") : "";
  return {
    subject: `الجلسة ${d.sessionNumber} من ${d.sessionTotal} اتأكدت، ${d.workshopTitle}`,
    html: layout(`
      <h2 style="color:#fff; margin:0 0 10px;">جلستك اتأكدت</h2>
      <p style="line-height:1.7; margin:0 0 6px;">أهلاً ${esc(d.userName)}،</p>
      <p style="line-height:1.7; margin:0;">حجزنا ليك الجلسة <strong style="color:#F59E0B;">${d.sessionNumber} من ${d.sessionTotal}</strong> في ${esc(d.workshopTitle)}. دي كمّلة لورشتك، فمفيش دفع تاني.</p>
      ${detailsBox(when, null)}
      <p style="line-height:1.7; margin:0 0 4px; font-size:14px; color:#9ca3af;">
        هنفكرك قبل الجلسة بساعة، واللينك هيظهر في لوحة التحكم مع ميعادها.
      </p>
      ${cta}
    `),
  };
}

export interface BookingRescheduledData extends ReminderData {
  /** The time it used to be. */
  oldStartsAt: string;
  /** True when the coach moved it, false when the client did. */
  byMentor: boolean;
}

/** Sent to the client whenever an appointment's time changes, by either side. */
export function bookingRescheduledEmail(d: BookingRescheduledData): { subject: string; html: string } {
  const was = formatCairo(d.oldStartsAt);
  const now = formatCairo(d.startsAt);
  const cta = d.appUrl ? ctaButton(`${d.appUrl}/ar/dashboard/bookings`, "شوف حجزك") : "";
  const intro = d.byMentor
    ? `المرشد عدّل ميعاد جلستك في <strong style="color:#F59E0B;">${esc(d.workshopTitle)}</strong>.`
    : `ميعاد جلستك في <strong style="color:#F59E0B;">${esc(d.workshopTitle)}</strong> اتغيّر زي ما طلبت.`;
  return {
    subject: `ميعاد جلستك اتعدّل، ${d.workshopTitle}`,
    html: layout(`
      <h2 style="color:#fff; margin:0 0 10px;">ميعاد جديد لجلستك</h2>
      <p style="line-height:1.7; margin:0 0 6px;">أهلاً ${esc(d.userName)}،</p>
      <p style="line-height:1.7; margin:0;">${intro}</p>
      <table style="border-collapse:collapse; width:100%; font-size:14px; margin:14px 0;">
        <tr><td style="padding:6px 0; color:#9ca3af; width:90px;">كان</td><td style="color:#9ca3af; text-decoration:line-through;">${was}</td></tr>
        <tr><td style="padding:6px 0; color:#9ca3af;">بقى</td><td style="color:#fff; font-weight:bold;">${now}</td></tr>
      </table>
      <p style="line-height:1.7; margin:0 0 4px; font-size:14px; color:#9ca3af;">
        هنفكرك بالميعاد الجديد قبل الجلسة بساعة، واللينك هيظهر في لوحة التحكم مع ميعادها.
      </p>
      ${cta}
    `),
  };
}

export interface BookingCancelledByClientData {
  userName: string;
  workshopTitle: string;
  startsAt: string;
  /** Edits/cancellations the client still has. */
  remaining: number;
  appUrl?: string;
}

/** Confirms to a client that their own cancellation went through. */
export function bookingCancelledByClientEmail(d: BookingCancelledByClientData): { subject: string; html: string } {
  const when = formatCairo(d.startsAt);
  return {
    subject: `تم إلغاء جلستك، ${d.workshopTitle}`,
    html: layout(`
      <h2 style="color:#fff; margin:0 0 10px;">تم إلغاء الجلسة</h2>
      <p style="line-height:1.7; margin:0 0 6px;">أهلاً ${esc(d.userName)}،</p>
      <p style="line-height:1.7; margin:0;">ألغينا جلستك في <strong style="color:#F59E0B;">${esc(d.workshopTitle)}</strong> اللي كانت ${when}.</p>
      <p style="line-height:1.7; margin:12px 0 0; font-size:14px; color:#9ca3af;">
        فاضلك ${d.remaining} من 3 تعديلات أو إلغاءات.
      </p>
    `),
  };
}


export interface SessionActivityData {
  userName: string;
  workshopTitle: string;
  /** What the mentor posted. */
  kind: "summary" | "assignment" | "note" | "reply";
  excerpt: string;
  hasFiles: boolean;
  /** YYYY-MM-DD, assignments only. */
  dueDate?: string | null;
  link: string;
}

const ACTIVITY_COPY: Record<SessionActivityData["kind"], { subject: string; heading: string; line: string; cta: string }> = {
  summary: {
    subject: "ملخص جلستك جاهز",
    heading: "ملخص جلستك جاهز",
    line: "المرشد كتب ملخص الجلسة، وتقدر تشوفه وترد عليه.",
    cta: "شوف الملخص",
  },
  assignment: {
    subject: "واجب جديد من المرشد",
    heading: "عندك واجب جديد",
    line: "المرشد ضاف واجب بعد الجلسة.",
    cta: "شوف الواجب",
  },
  note: {
    subject: "ملاحظة جديدة من المرشد",
    heading: "ملاحظة جديدة",
    line: "المرشد سابلك ملاحظة على الجلسة.",
    cta: "شوف الملاحظة",
  },
  reply: {
    subject: "رد جديد من المرشد",
    heading: "المرشد رد عليك",
    line: "المرشد رد على رسالتك في ملف الجلسة.",
    cta: "شوف الرد",
  },
};

/** Tells a client that their mentor added something to a session record. */
export function sessionActivityEmail(d: SessionActivityData): { subject: string; html: string } {
  const c = ACTIVITY_COPY[d.kind];
  const excerpt = d.excerpt.length > 280 ? `${d.excerpt.slice(0, 280)}…` : d.excerpt;
  const due = d.dueDate
    ? `<p style="margin:10px 0 0; font-size:14px; color:#fbbf24;">آخر ميعاد للتسليم: <strong>${esc(d.dueDate)}</strong></p>`
    : "";
  const files = d.hasFiles
    ? `<p style="margin:10px 0 0; font-size:13px; color:#9ca3af;">مرفق معاها ملفات، هتلاقيها في ملف الجلسة.</p>`
    : "";
  return {
    subject: `${c.subject}، ${d.workshopTitle}`,
    html: layout(`
      <h2 style="color:#fff; margin:0 0 10px;">${c.heading}</h2>
      <p style="line-height:1.7; margin:0 0 6px;">أهلاً ${esc(d.userName)}،</p>
      <p style="line-height:1.7; margin:0;">${c.line} (<strong style="color:#F59E0B;">${esc(d.workshopTitle)}</strong>)</p>
      ${
        excerpt
          ? `<blockquote style="margin:14px 0; padding:10px 14px; border-inline-start:3px solid #F59E0B; background:rgba(255,255,255,0.04); color:#e5e7eb; line-height:1.7; white-space:pre-wrap;">${esc(excerpt)}</blockquote>`
          : ""
      }
      ${due}
      ${files}
      ${d.link ? ctaButton(d.link, c.cta) : ""}
    `),
  };
}

export interface MenteeActivityData {
  clientName: string;
  workshopTitle: string;
  kind: "note" | "reply";
  /** What it replies to, when it is a reply. */
  parentKind?: string | null;
  excerpt: string;
  fileCount: number;
  link: string;
}

const PARENT_LABEL: Record<string, string> = {
  summary: "ملخص الجلسة",
  assignment: "الواجب",
  note: "الملاحظة",
};

/** Tells the mentor a client replied or added a note/file to a session. */
export function menteeActivityEmail(d: MenteeActivityData): { subject: string; html: string } {
  const excerpt = d.excerpt.length > 400 ? `${d.excerpt.slice(0, 400)}…` : d.excerpt;
  const what =
    d.kind === "reply"
      ? `ردّ على ${PARENT_LABEL[d.parentKind ?? ""] ?? "رسالتك"}`
      : "ضاف ملاحظة جديدة";
  return {
    subject: `${d.clientName} ${what}، ${d.workshopTitle}`,
    html: layout(`
      <h2 style="color:#fff; margin:0 0 10px;">نشاط جديد من عميل</h2>
      <p style="line-height:1.7; margin:0;"><strong style="color:#F59E0B;">${esc(d.clientName)}</strong> ${what} في <strong>${esc(d.workshopTitle)}</strong>.</p>
      ${
        excerpt
          ? `<blockquote style="margin:14px 0; padding:10px 14px; border-inline-start:3px solid #F59E0B; background:rgba(255,255,255,0.04); color:#e5e7eb; line-height:1.7; white-space:pre-wrap;">${esc(excerpt)}</blockquote>`
          : ""
      }
      ${d.fileCount > 0 ? `<p style="margin:10px 0 0; font-size:13px; color:#9ca3af;">مرفق ${d.fileCount} ملف.</p>` : ""}
      ${d.link ? ctaButton(d.link, "افتح ملف الجلسة") : ""}
    `),
  };
}

export interface CancelledByMentorData {
  userName: string;
  workshopTitle: string;
  startsAt: string;
  appUrl?: string;
}

/** Sent when the mentor cancels a client's session. */
export function bookingCancelledByMentorEmail(d: CancelledByMentorData): { subject: string; html: string } {
  const when = formatCairo(d.startsAt);
  const cta = d.appUrl ? ctaButton(`${d.appUrl}/ar/workshops`, "اختار ميعاد جديد") : "";
  return {
    subject: `المرشد ألغى جلستك، ${d.workshopTitle}`,
    html: layout(`
      <h2 style="color:#fff; margin:0 0 10px;">جلستك اتلغت</h2>
      <p style="line-height:1.7; margin:0 0 6px;">أهلاً ${esc(d.userName)}،</p>
      <p style="line-height:1.7; margin:0;">اضطر المرشد يلغي جلستك في <strong style="color:#F59E0B;">${esc(d.workshopTitle)}</strong> اللي كانت ${when}. بنعتذر عن ده، وهنتواصل معاك لو فيه حاجة محتاجة ترتيب.</p>
      ${cta}
    `),
  };
}

export interface ReceiptRejectedData {
  userName: string;
  workshopTitle: string;
  /** The coach's reason, when they wrote one. */
  reason?: string | null;
  appUrl?: string;
}

/** Sent when the coach refuses a payment receipt: the booking is released. */
export function receiptRejectedEmail(d: ReceiptRejectedData): { subject: string; html: string } {
  const cta = d.appUrl ? ctaButton(`${d.appUrl}/ar/workshops`, "احجز تاني") : "";
  return {
    subject: `مقدرناش نأكد دفعتك، ${d.workshopTitle}`,
    html: layout(`
      <h2 style="color:#fff; margin:0 0 10px;">الإيصال محتاج مراجعة</h2>
      <p style="line-height:1.7; margin:0 0 6px;">أهلاً ${esc(d.userName)}،</p>
      <p style="line-height:1.7; margin:0;">مقدرناش نتأكد من إيصال الدفع لحجزك في <strong style="color:#F59E0B;">${esc(d.workshopTitle)}</strong>، فرجّعنا الميعاد للجدول.</p>
      ${
        d.reason
          ? `<blockquote style="margin:14px 0; padding:10px 14px; border-inline-start:3px solid #F59E0B; background:rgba(255,255,255,0.04); color:#e5e7eb; line-height:1.7;">${esc(d.reason)}</blockquote>`
          : ""
      }
      <p style="line-height:1.7; margin:12px 0 0; font-size:14px; color:#9ca3af;">لو حولت المبلغ فعلاً، ابعتلنا صورة التحويل وهنراجعها معاك.</p>
      ${cta}
    `),
  };
}
