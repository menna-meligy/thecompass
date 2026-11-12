import { redirect } from "next/navigation";
import { getLocale } from "next-intl/server";
import { createClient } from "@/lib/supabase/server";
import RoadmapClient from "@/components/roadmap/RoadmapClient";

export default async function RoadmapPage({
  searchParams,
}: {
  searchParams: Promise<{ tab?: string; session?: string }>;
}) {
  const locale = await getLocale();
  const supabase = await createClient();

  const { data: { user } } = await supabase.auth.getUser();
  if (!user) redirect(`/${locale}/auth`);

  // The dashboard's mentor-notes card links in with ?tab=mentor, and the emails
  // about a session's summary or assignment with ?tab=sessions&session=<id>, so
  // the client lands on the thing they were told about.
  const { tab, session } = await searchParams;

  return (
    <RoadmapClient
      userId={user.id}
      locale={locale}
      initialTab={tab === "mentor" ? "mentor" : tab === "sessions" ? "sessions" : "mentee"}
      focusBookingId={tab === "sessions" ? session ?? null : null}
    />
  );
}
