BEGIN;

ALTER TABLE "PostFlightReport"
    ADD COLUMN IF NOT EXISTS "TelemetrySampleIds" uuid[] NULL,
    ADD COLUMN IF NOT EXISTS "TelemetryGapThresholdSeconds" integer NULL,
    ADD COLUMN IF NOT EXISTS "TelemetryCoverageComplete" boolean NULL,
    ADD COLUMN IF NOT EXISTS "TelemetrySampleSpanMinutes" double precision NULL,
    ADD COLUMN IF NOT EXISTS "FlightDurationSource" text NULL;

DO $$
BEGIN
    IF EXISTS (
        SELECT 1
        FROM (VALUES
            ('TelemetrySampleIds', '_uuid'),
            ('TelemetryGapThresholdSeconds', 'int4'),
            ('TelemetryCoverageComplete', 'bool'),
            ('TelemetrySampleSpanMinutes', 'float8'),
            ('FlightDurationSource', 'text')
        ) AS required(column_name, type_name)
        WHERE NOT EXISTS (
            SELECT 1 FROM information_schema.columns AS actual
            WHERE actual.table_schema = current_schema()
              AND actual.table_name = 'PostFlightReport'
              AND actual.column_name = required.column_name
              AND actual.udt_name = required.type_name
              AND actual.is_nullable = 'YES'
        )
    ) THEN
        RAISE EXCEPTION 'PostFlightReport telemetry evidence columns have incompatible types or nullability.';
    END IF;
END $$;

COMMIT;
