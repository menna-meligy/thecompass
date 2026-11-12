/**
 * Editing and cancelling appointments.
 *
 * The rules themselves live in Postgres (`reschedule_booking`,
 * `client_cancel_booking`, `mentor_cancel_booking`) so they are atomic. This
 * file names the limits, turns the database's answer into something a person
 * can read, and sends the confirmation mails.
 */
import { sendEmail } from "@/lib/email/resend";
import {
  bookingCancelledByClientEmail,
  bookingCancelledByMentorEmail,
  bookingRescheduledEmail,
  esc,
} from "@/lib/email/templates";
import { isOfferingType, offeringTitle } from "@/lib/offerings";
import { logError } from "@/lib/observability/logger";

export { CLIENT_CHANGE_LIMIT, CHANGE_NOTICE_HOURS, clientChangeWindow, type ChangeWindow } from "@/lib/change-rules";
import { CLIENT_CHANGE_LIMIT, CHANGE_NOTICE_HOURS } from "@/lib/change-rules";

/** Anything with an `rpc`, so routes and tests can pass a real or a fake client. */
export interface RpcClient {
  rpc: (fn: string, args?: Record<string, unknown>) => PromiseLike<{ data: any; error: any }>;
}

const MESSAGES: Record<string, { ar: string; en: string; status: number }> = {
  no_booking: { ar: "الحجز مش موجود.", en: "Booking not found.", status: 404 },
  forbidden: { ar: "الحجز ده مش بتاعك.", en: "This isn't your booking.", status: 403 },
  not_editable: {
    ar: "الحجز ده مينفعش يتعدّل دلوقتي.",
    en: "This booking can't be changed right now.",
    status: 409,
  },
  already_cancelled: { ar: "الحجز ده اتلغى قبل كده.", en: "This booking is already cancelled.", status: 409 },
  limit_reached: {
    ar: "وصلت للحد الأقصى: 3 تعديلات أو إلغاءات. كلّم المرشد لو محتاج تغيير تاني.",
    en: "You've used all 3 changes or cancellations. Please contact your mentor for another change.",
    status: 409,
  },
  too_late: {
    ar: `التعديل والإلغاء متاحين لحد ${CHANGE_NOTICE_HOURS} ساعة قبل الجلسة. كلّم المرشد لو محتاج تغيير دلوقتي.`,
    en: `Changes and cancellations are only possible more than ${CHANGE_NOTICE_HOURS} hours before the session. Please contact your mentor.`,
    status: 409,
  },
  session_started: {
    ar: "الجلسة بدأت أو عدّت، مينفعش تتغيّر.",
    en: "This session has already started, so it can't be changed.",
    status: 409,
  },
  same_slot: { ar: "ده نفس الميعاد الحالي.", en: "That's your current time.", status: 409 },
  unavailable: {
    ar: "الموعد ده مش متاح. اختار موعد تاني.",
    en: "That time isn't available. Please pick another.",
    status: 409,
  },
  not_offered: {
    ar: "الموعد ده مش متاح للجلسة دي. اختار من المواعيد المعروضة.",
    en: "That time isn't open for this session. Please pick one from the list.",
    status: 409,
  },
  slot_taken: {
    ar: "الموعد ده اتحجز للتو. اختار موعد تاني.",
    en: "That time was just taken. Please pick another.",
    status: 409,
  },
  bundle_parent: {
    ar: "جلستك الأولى جزء من الورشة اللي دفعت ثمنها، فمينفعش تتلغي من هنا. تقدر تغيّر ميعادها، أو كلّم المرشد لو محتاج تلغيها.",
    en: "Your first session is part of the workshop you paid for, so it can't be cancelled here. You can change its time, or contact your mentor to cancel it.",
    status: 409,
  },
  not_eligible: {
    ar: "مفيش جلسات متبقية في الورشة دي على حسابك.",
    en: "You have no sessions left in this workshop.",
    status: 409,
  },
};

export function changeFailure(code: string, isAr: boolean) {
  const m = MESSAGES[code] ?? {
    ar: "حصلت مشكلة. حاول تاني.",
    en: "Something went wrong. Please try again.",
    status: 500,
  };
  return { body: { error: code, message: isAr ? m.ar : m.en }, status: m.status };
}

export interface BookingContext {
  booking_id: string;
  user_id: string;
  status: string;
  slot_id: string | null;
  starts_at: string | null;
  offering_type: string | null;
  workshop_id: string | null;
  is_continuation: boolean;
  email: string | null;
  full_name: string | null;
  title_ar: string | null;
  title_en: string | null;
}

export async function getBookingContext(db: RpcClient, bookingId: string): Promise<BookingContext | null> {
  const { data } = await db.rpc("booking_change_context", { p_booking: bookingId });
  return (data as BookingContext | null) ?? null;
}

export async function slotStartsAt(db: RpcClient, slotId: string): Promise<string | null> {
  const { data } = await db.rpc("slot_starts_at", { p_slot: slotId });
  return (data as string | null) ?? null;
}

export async function changesUsed(db: RpcClient, userId: string): Promise<number> {
  const { data } = await db.rpc("client_changes_used", { p_user: userId });
  return Number(data ?? 0);
}

export const changesLeft = (used: number) => Math.max(0, CLIENT_CHANGE_LIMIT - used);

export function titleOf(c: Pick<BookingContext, "offering_type" | "title_ar" | "title_en">): string {
  const workshop = c.title_ar || c.title_en ? { title_ar: c.title_ar ?? "", title_en: c.title_en ?? "" } : null;
  return offeringTitle(isOfferingType(c.offering_type) ? c.offering_type : "career", workshop, true);
}

const appUrl = () => process.env.NEXT_PUBLIC_APP_URL || "";

async function tellCoach(subject: string, html: string) {
  if (process.env.ADMIN_EMAIL) await sendEmail({ to: process.env.ADMIN_EMAIL, subject, html });
}

/** Tell the client their time changed, and (if they did it) tell the coach. Never throws. */
export async function sendRescheduleMails(
  ctx: BookingContext,
  oldStartsAt: string,
  newStartsAt: string,
  byMentor: boolean,
): Promise<{ client: boolean }> {
  try {
    let client = false;
    if (ctx.email) {
      const { subject, html } = bookingRescheduledEmail({
        userName: ctx.full_name || "صديقنا",
        workshopTitle: titleOf(ctx),
        startsAt: newStartsAt,
        oldStartsAt,
        byMentor,
        appUrl: appUrl(),
      });
      client = (await sendEmail({ to: ctx.email, subject, html })).delivered;
    }
    if (!byMentor) {
      const who = esc(ctx.full_name ?? ctx.email ?? "عميل");
      await tellCoach(
        `عميل غيّر ميعاده: ${ctx.full_name ?? ctx.email ?? ""}`,
        `<div dir="rtl"><p>${who} غيّر ميعاد ${esc(titleOf(ctx))}.</p>
         <p>كان: ${esc(oldStartsAt)}<br/>بقى: ${esc(newStartsAt)}</p></div>`,
      );
    }
    return { client };
  } catch (e) {
    logError(e, { where: "lib/booking-changes", op: "sendRescheduleMails" });
    return { client: false };
  }
}

/** A client cancelled: confirm to them, tell the coach. Never throws. */
export async function sendClientCancelMails(
  ctx: BookingContext,
  remaining: number,
): Promise<{ client: boolean }> {
  try {
    let client = false;
    if (ctx.email && ctx.starts_at) {
      const { subject, html } = bookingCancelledByClientEmail({
        userName: ctx.full_name || "صديقنا",
        workshopTitle: titleOf(ctx),
        startsAt: ctx.starts_at,
        remaining,
      });
      client = (await sendEmail({ to: ctx.email, subject, html })).delivered;
    }
    await tellCoach(
      `عميل ألغى جلسته: ${ctx.full_name ?? ctx.email ?? ""}`,
      `<div dir="rtl"><p>${esc(ctx.full_name ?? ctx.email ?? "عميل")} ألغى ${esc(titleOf(ctx))} (${esc(ctx.starts_at ?? "")}).</p></div>`,
    );
    return { client };
  } catch (e) {
    logError(e, { where: "lib/booking-changes", op: "sendClientCancelMails" });
    return { client: false };
  }
}

/** The mentor cancelled: the client must hear it from us. Never throws. */
export async function sendMentorCancelMail(ctx: BookingContext): Promise<{ client: boolean }> {
  try {
    if (!ctx.email || !ctx.starts_at) return { client: false };
    const { subject, html } = bookingCancelledByMentorEmail({
      userName: ctx.full_name || "صديقنا",
      workshopTitle: titleOf(ctx),
      startsAt: ctx.starts_at,
      appUrl: appUrl(),
    });
    return { client: (await sendEmail({ to: ctx.email, subject, html })).delivered };
  } catch (e) {
    logError(e, { where: "lib/booking-changes", op: "sendMentorCancelMail" });
    return { client: false };
  }
}

/** The typed Supabase client rejects rpc names it has not generated types for. */
export const asRpc = (client: unknown) => client as RpcClient;
