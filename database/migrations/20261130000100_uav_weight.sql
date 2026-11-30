-- Run together with the WeightKg API release after verifying target and backup.
BEGIN;
LOCK TABLE "UAV" IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
    IF EXISTS (SELECT FROM pg_attribute WHERE attrelid = '"UAV"'::regclass
               AND attname = 'EmptyWeightKg' AND NOT attisdropped) THEN
        ALTER TABLE "UAV" RENAME COLUMN "EmptyWeightKg" TO "WeightKg";
    END IF;
    IF NOT EXISTS (SELECT FROM pg_attribute WHERE attrelid = '"UAV"'::regclass
                   AND attname = 'WeightKg' AND NOT attisdropped) THEN
        RAISE EXCEPTION 'Expected UAV weight column is missing';
    END IF;
END $$;
-- Missing historical weights stay NULL. The limits are not aircraft weights.
ALTER TABLE "UAV" DROP COLUMN IF EXISTS "MaxTakeoffWeightKg",
                  DROP COLUMN IF EXISTS "MaxPayloadKg";
-- Review snapshots remain immutable. The application projects their legacy weight on read.
COMMIT;
