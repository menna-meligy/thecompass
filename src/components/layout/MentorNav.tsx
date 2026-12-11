"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useLocale } from "next-intl";
import { createClient } from "@/lib/supabase/client";
import { cn } from "@/lib/utils";

export default function MentorNav() {
  const locale = useLocale();
  const isAr = locale === "ar";
  const path = usePathname();
  const router = useRouter();
  const items = [
    { href: `/${locale}/mentor/sessions`, label: isAr ? "الجلسات" : "Sessions" },
    { href: `/${locale}/mentor/availability`, label: isAr ? "المواعيد" : "Availability" },
    { href: `/${locale}/mentor/feedback`, label: isAr ? "الآراء" : "Feedback" },
  ];
  return (
    <header className="sticky top-0 z-40 flex items-center gap-4 border-b border-white/10 bg-[#0d1526] px-4 py-3">
      <span className="font-black text-[#F59E0B]">{isAr ? "المرشد" : "Mentor"}</span>
      <nav className="flex flex-1 gap-1 overflow-x-auto">
        {items.map((i) => (
          <Link key={i.href} href={i.href}
            className={cn("whitespace-nowrap rounded-lg px-3 py-1.5 text-sm", path.startsWith(i.href) ? "bg-[#F59E0B]/15 text-[#F59E0B]" : "text-white/50 hover:text-white")}>
            {i.label}
          </Link>
        ))}
      </nav>
      <button
        className="text-sm text-white/50 hover:text-white"
        onClick={async () => { await createClient().auth.signOut(); router.push(`/${locale}`); router.refresh(); }}
      >
        {isAr ? "خروج" : "Sign out"}
      </button>
    </header>
  );
}
