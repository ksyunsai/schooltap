ALTER TABLE public.schooltap_ride_logs
  ADD COLUMN IF NOT EXISTS stamp_direction text CHECK (stamp_direction IN ('PICKUP', 'DROPOFF')),
  ADD COLUMN IF NOT EXISTS stamp_day date;
NOTIFY pgrst, 'reload schema';