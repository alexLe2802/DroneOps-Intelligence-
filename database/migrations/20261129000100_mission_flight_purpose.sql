ALTER TABLE public."Mission" ADD COLUMN IF NOT EXISTS "FlightPurpose" text
    CHECK ("FlightPurpose" IN ('Recreational', 'Other'));
