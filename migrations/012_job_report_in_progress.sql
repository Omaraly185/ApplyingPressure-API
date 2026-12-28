-- A job's report is now saved while the job is being done, not only at the
-- end, so nothing is lost if the phone reloads or closes the app mid-job.
--   status    'in_progress' while the detailer is working, 'completed' at the end
--   progress  where the detailer is in the workflow (the app reads this back to carry on)
-- completed_at is empty until the job is completed.
ALTER TABLE job_reports ALTER COLUMN completed_at DROP NOT NULL;
ALTER TABLE job_reports ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'completed';
ALTER TABLE job_reports ADD COLUMN IF NOT EXISTS progress JSONB NOT NULL DEFAULT '{}';
