"use client";

import { useLocale } from "next-intl";
import CentralizedAvailabilityManager from "@/components/admin/CentralizedAvailabilityManager";

export default function MentorAvailabilityPage() {
  const isAr = useLocale() === "ar";
  return (
    <div className="space-y-4">
      <h1 className="text-2xl font-black">{isAr ? "مواعيدك المتاحة" : "Your availability"}</h1>
      <CentralizedAvailabilityManager isAr={isAr} />
    </div>
  );
}
