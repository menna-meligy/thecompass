import { redirect, notFound } from "next/navigation";
import Link from "next/link";
import { createClient, createAdminClient } from "@/lib/supabase/server";
import { joinState } from "@/lib/meeting";
import { roomNameFor, JITSI_DOMAIN } from "@/lib/video-room";
import { normaliseDate, shortTime, slotStartsAtISO, formatCairoWhen } from "@/lib/schedule-dates";
import VideoRoom from "@/components/session/VideoRoom";
import TranscriptPanel from "@/components/session/TranscriptPanel";
import FeedbackPanel from "@/components/session/FeedbackPanel";

export const dynamic = "force-dynamic";

/**
 * The session room, shared by client and mentor. Only the booking's owner and
 * staff get in; the call opens when the session starts (staff: any time).
 * Never reads a price or a payment: this page is shown to mentors too.
 */
export default async function SessionRoomPage({ params }: { params: Promise<{ locale: string; bookingId: string }> }) {
  const { locale, bookingId } = await params;
  const isAr = locale === "ar";
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) redirect(`/${locale}/auth`);

  const admin: any = await createAdminClient();
  const [{ data: profile }, { data: b }] = await Promise.all([
    admin.from("profiles").select("role, full_name").eq("id", user.id).maybeSingle(),
    admin
      .from("bookings")
      .select("id, user_id, status, user:profiles(full_name), slot:availability_slots(date, start_time)")
      .eq("id", bookingId)
      .maybeSingle(),
  ]);
  if (!b) notFound();
  const staff = profile?.role === "admin" || profile?.role === "mentor";
  if (!staff && b.user_id !== user.id) notFound();
  if (!["confirmed", "completed"].includes(b.status)) notFound();

  const slot = Array.isArray(b.slot) ? b.slot[0] : b.slot;
  const startsAt = slot ? slotStartsAtISO(normaliseDate(slot.date), shortTime(slot.start_time)) : null;
  const state = startsAt ? joinState(startsAt) : "open";
  const started = state !== "too_early";
  const room = roomNameFor(bookingId);
  const canCall = room && (staff ? true : state === "open");
  const back = staff ? `/${locale}/mentor/sessions` : `/${locale}/dashboard/bookings`;
  const clientName = (Array.isArray(b.user) ? b.user[0] : b.user)?.full_name;

  return (
    <div dir={isAr ? "rtl" : "ltr"} className="mx-auto min-h-screen max-w-4xl space-y-5 bg-[#0f172a] p-4 md:p-8">
      <div className="flex items-center justify-between text-white">
        <div>
          <h1 className="text-xl font-black">{isAr ? "غرفة الجلسة" : "Session room"}</h1>
          <p className="text-sm text-white/50">
            {staff && clientName ? `${clientName} · ` : ""}
            {startsAt ? formatCairoWhen(startsAt, isAr) : ""}
          </p>
        </div>
        <Link href={back} className="rounded-lg bg-white/10 px-3 py-2 text-sm">{isAr ? "رجوع" : "Back"}</Link>
      </div>

      {canCall ? (
        <VideoRoom domain={JITSI_DOMAIN} room={room!} name={profile?.full_name || (isAr ? "ضيف" : "Guest")} />
      ) : (
        <div className="rounded-xl border border-white/10 bg-white/5 p-6 text-white/70">
          {!room
            ? isAr ? "الفيديو مش متفعل لسه (JITSI_ROOM_SECRET ناقص)." : "Video isn't configured yet (JITSI_ROOM_SECRET missing)."
            : state === "too_early"
              ? isAr ? "الغرفة هتفتح مع ميعاد الجلسة." : "The room opens when the session starts."
              : isAr ? "الجلسة خلصت." : "This session has ended."}
        </div>
      )}

      {started && <TranscriptPanel bookingId={bookingId} isAr={isAr} staff={staff} />}
      {started && <FeedbackPanel bookingId={bookingId} isAr={isAr} staff={staff} />}
    </div>
  );
}
