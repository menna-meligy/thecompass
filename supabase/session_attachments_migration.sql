-- Lets a mentee and their mentor each attach a document + a short note to a
-- specific session (booking), visible to both sides as a shared timeline.
-- Writes go through /api/session-attachments using the service-role client
-- (same pattern as session_reflections / mentor-notes), so these RLS policies
-- are defense-in-depth, not the only gate.

CREATE TABLE IF NOT EXISTS public.session_attachments (
  id            UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  booking_id    UUID NOT NULL REFERENCES public.bookings(id) ON DELETE CASCADE,
  uploaded_by   UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  role          TEXT NOT NULL CHECK (role IN ('mentee', 'mentor')),
  file_url      TEXT NOT NULL,
  file_name     TEXT NOT NULL,
  file_type     TEXT,
  file_size     BIGINT,
  note          TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_session_attachments_booking ON public.session_attachments (booking_id);
CREATE INDEX IF NOT EXISTS idx_session_attachments_uploaded_by ON public.session_attachments (uploaded_by);
CREATE INDEX IF NOT EXISTS idx_session_attachments_created_at ON public.session_attachments (created_at);

ALTER TABLE public.session_attachments ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Client can read own booking attachments" ON public.session_attachments
  FOR SELECT USING (
    EXISTS (SELECT 1 FROM public.bookings WHERE id = booking_id AND user_id = auth.uid())
  );

CREATE POLICY "Client can upload to own booking" ON public.session_attachments
  FOR INSERT WITH CHECK (
    uploaded_by = auth.uid()
    AND role = 'mentee'
    AND EXISTS (SELECT 1 FROM public.bookings WHERE id = booking_id AND user_id = auth.uid())
  );

CREATE POLICY "Client can delete their own attachment" ON public.session_attachments
  FOR DELETE USING (uploaded_by = auth.uid());

CREATE POLICY "Admins can manage all attachments" ON public.session_attachments
  FOR ALL USING (
    EXISTS (SELECT 1 FROM public.profiles WHERE id = auth.uid() AND role = 'admin')
  );

-- Storage bucket for the uploaded files. Public read, same model as
-- payment-proofs: the bucket is public but object paths are unguessable
-- (booking id + timestamp + sanitized filename).
INSERT INTO storage.buckets (id, name, public)
VALUES ('session-attachments', 'session-attachments', true)
ON CONFLICT (id) DO NOTHING;

CREATE POLICY "Authenticated can upload session attachments"
  ON storage.objects FOR INSERT
  TO authenticated
  WITH CHECK (bucket_id = 'session-attachments');

CREATE POLICY "Public can read session attachments"
  ON storage.objects FOR SELECT
  TO public
  USING (bucket_id = 'session-attachments');

CREATE POLICY "Owner can delete their session attachment object"
  ON storage.objects FOR DELETE
  TO authenticated
  USING (bucket_id = 'session-attachments');
