-- The pre-session reminder moved from "30 minutes before" to "1 hour before"
-- (to match the join link now opening at the session's exact start time
-- instead of 15 minutes early). Track it on its own column so in-flight
-- bookings aren't treated as already reminded.
ALTER TABLE public.bookings
  ADD COLUMN IF NOT EXISTS reminder_1h_sent_at timestamptz;
