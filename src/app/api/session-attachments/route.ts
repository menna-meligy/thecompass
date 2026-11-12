import { NextRequest, NextResponse } from "next/server";
import { createClient, createAdminClient } from "@/lib/supabase/server";
import { logError } from "@/lib/observability/logger";

/**
 * Documents a mentee or mentor attaches to a specific session, with a short
 * note. Both sides see the full timeline for their shared booking — sharing
 * only works if the other person can actually find what you sent.
 *
 * Auth follows the same shape as /api/admin/mentor-notes: the user-scoped
 * client identifies who's asking and whether they're the booking's client or
 * an admin (the mentor side), then the service-role client does the actual
 * read/write so a non-RLS-friendly admin role never silently fails to save.
 */
export const runtime = "nodejs";

const MAX_FILE_BYTES = 4 * 1024 * 1024; // keep headroom under Vercel's 4.5MB request body limit
const ALLOWED_TYPES = new Set([
  "application/pdf",
  "image/png",
  "image/jpeg",
  "image/webp",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.ms-powerpoint",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
]);

interface Viewer {
  userId: string;
  role: "mentee" | "mentor";
}

/** Who's asking, and which side of this booking they're on. 403 if neither. */
async function resolveViewer(
  bookingId: string,
): Promise<{ viewer: Viewer } | { error: NextResponse }> {
  const supabase = await createClient();
  const { data: { user }, error: authError } = await supabase.auth.getUser();
  if (authError || !user) {
    return { error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) };
  }

  const admin = await createAdminClient();
  const [{ data: booking }, { data: profile }] = await Promise.all([
    admin.from("bookings").select("id, user_id").eq("id", bookingId).maybeSingle(),
    admin.from("profiles").select("role").eq("id", user.id).maybeSingle(),
  ]);

  if (!booking) {
    return { error: NextResponse.json({ error: "Booking not found" }, { status: 404 }) };
  }

  if ((booking as { user_id: string }).user_id === user.id) {
    return { viewer: { userId: user.id, role: "mentee" } };
  }
  if ((profile as { role?: string } | null)?.role === "admin") {
    return { viewer: { userId: user.id, role: "mentor" } };
  }
  return { error: NextResponse.json({ error: "Forbidden" }, { status: 403 }) };
}

export async function GET(req: NextRequest) {
  const bookingId = req.nextUrl.searchParams.get("booking_id");
  if (!bookingId) {
    return NextResponse.json({ error: "booking_id required" }, { status: 400 });
  }

  const resolved = await resolveViewer(bookingId);
  if ("error" in resolved) return resolved.error;

  const admin = await createAdminClient();
  const { data, error } = await admin
    .from("session_attachments")
    .select("id, booking_id, uploaded_by, role, file_url, file_name, file_type, file_size, note, created_at, uploader:profiles(full_name, email)")
    .eq("booking_id", bookingId)
    .order("created_at", { ascending: true });

  if (error) {
    logError(error, { where: "api/session-attachments", op: "list" });
    return NextResponse.json({ error: "Failed to load attachments" }, { status: 500 });
  }

  return NextResponse.json({ attachments: data ?? [], viewerRole: resolved.viewer.role });
}

export async function POST(req: NextRequest) {
  const form = await req.formData();
  const bookingId = (form.get("booking_id") as string) || "";
  const note = ((form.get("note") as string) || "").trim();
  const file = form.get("file") as File | null;

  if (!bookingId) {
    return NextResponse.json({ error: "booking_id required" }, { status: 400 });
  }
  if (!file) {
    return NextResponse.json({ error: "no_file" }, { status: 400 });
  }
  if (file.size > MAX_FILE_BYTES) {
    return NextResponse.json({ error: "file_too_large" }, { status: 413 });
  }
  if (file.type && !ALLOWED_TYPES.has(file.type)) {
    return NextResponse.json({ error: "unsupported_type" }, { status: 415 });
  }

  const resolved = await resolveViewer(bookingId);
  if ("error" in resolved) return resolved.error;
  const { viewer } = resolved;

  const admin = await createAdminClient();
  const safeName = (file.name || "document").replace(/[^a-zA-Z0-9._-]/g, "_");
  const path = `sessions/${bookingId}/${viewer.role}-${Date.now()}-${safeName}`;
  const buf = Buffer.from(await file.arrayBuffer());

  const { error: uploadError } = await admin.storage
    .from("session-attachments")
    .upload(path, buf, { contentType: file.type || "application/octet-stream", upsert: false });

  if (uploadError) {
    logError(uploadError, { where: "api/session-attachments", op: "upload" });
    return NextResponse.json({ error: "upload_failed" }, { status: 500 });
  }

  const fileUrl = admin.storage.from("session-attachments").getPublicUrl(path).data.publicUrl;

  const { data: created, error: insertError } = await admin
    .from("session_attachments")
    .insert({
      booking_id: bookingId,
      uploaded_by: viewer.userId,
      role: viewer.role,
      file_url: fileUrl,
      file_name: file.name || safeName,
      file_type: file.type || null,
      file_size: file.size,
      note: note || null,
    })
    .select("id, booking_id, uploaded_by, role, file_url, file_name, file_type, file_size, note, created_at, uploader:profiles(full_name, email)")
    .single();

  if (insertError) {
    logError(insertError, { where: "api/session-attachments", op: "insert" });
    return NextResponse.json({ error: "Failed to save attachment" }, { status: 500 });
  }

  return NextResponse.json(created);
}

export async function DELETE(req: NextRequest) {
  const id = req.nextUrl.searchParams.get("id");
  if (!id) return NextResponse.json({ error: "id required" }, { status: 400 });

  const supabase = await createClient();
  const { data: { user }, error: authError } = await supabase.auth.getUser();
  if (authError || !user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const admin = await createAdminClient();
  const { data: row } = await admin
    .from("session_attachments")
    .select("id, uploaded_by, file_url")
    .eq("id", id)
    .maybeSingle();

  if (!row) return NextResponse.json({ error: "Not found" }, { status: 404 });

  const { data: profile } = await admin.from("profiles").select("role").eq("id", user.id).maybeSingle();
  const isOwner = (row as { uploaded_by: string }).uploaded_by === user.id;
  const isAdmin = (profile as { role?: string } | null)?.role === "admin";
  if (!isOwner && !isAdmin) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const fileUrl = (row as { file_url: string }).file_url;
  const marker = "/session-attachments/";
  const idx = fileUrl.indexOf(marker);
  if (idx !== -1) {
    const path = fileUrl.slice(idx + marker.length);
    await admin.storage.from("session-attachments").remove([path]);
  }

  const { error: deleteError } = await admin.from("session_attachments").delete().eq("id", id);
  if (deleteError) {
    logError(deleteError, { where: "api/session-attachments", op: "delete" });
    return NextResponse.json({ error: "Failed to delete" }, { status: 500 });
  }

  return NextResponse.json({ ok: true });
}
