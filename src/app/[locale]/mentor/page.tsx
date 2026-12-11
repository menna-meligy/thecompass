import { redirect } from "next/navigation";

export default async function MentorHome({ params }: { params: Promise<{ locale: string }> }) {
  const { locale } = await params;
  redirect(`/${locale}/mentor/sessions`);
}
