import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import MentorNav from "@/components/layout/MentorNav";

/** The mentor area: sessions, availability, feedback. No prices, no receipts. */
export default async function MentorLayout({ children, params }: { children: React.ReactNode; params: Promise<{ locale: string }> }) {
  const { locale } = await params;
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) redirect(`/${locale}/auth`);
  const { data: profile } = await supabase.from("profiles").select("role").eq("id", user.id).single();
  if (!profile || (profile.role !== "mentor" && profile.role !== "admin")) redirect(`/${locale}/dashboard`);

  return (
    <div className="min-h-screen bg-[#0a0f1a] text-white">
      <MentorNav />
      <main className="mx-auto max-w-5xl p-4 md:p-8">{children}</main>
    </div>
  );
}
