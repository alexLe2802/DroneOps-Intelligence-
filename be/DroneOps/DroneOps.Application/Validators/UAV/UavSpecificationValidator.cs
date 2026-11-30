namespace DroneOps.Application.Validators;

public static class UavSpecificationValidator
{
    public static void Validate(
        decimal? weightKg,
        int? batteryCapacityMah,
        decimal? batteryVoltage,
        int? batteryCellCount,
        int? maxFlightTimeMinutes,
        decimal? maxRangeKm,
        decimal? maxSpeedKmh,
        decimal? maxWindSpeedMps,
        decimal? maxOperatingAltitudeMeters)
    {
        if (weightKg is null or < 0.001m)
            throw new ArgumentException("Weight must be at least 0.001 kg.");

        if (batteryCapacityMah is <= 0)
            throw new ArgumentException("Battery capacity must be greater than 0.");

        if (batteryVoltage is <= 0)
            throw new ArgumentException("Battery voltage must be greater than 0.");

        if (batteryCellCount is <= 0)
            throw new ArgumentException("Battery cell count must be greater than 0.");

        if (maxFlightTimeMinutes is <= 0)
            throw new ArgumentException("Maximum flight time must be greater than 0.");

        if (maxRangeKm is <= 0)
            throw new ArgumentException("Maximum range must be greater than 0.");

        if (maxSpeedKmh is <= 0)
            throw new ArgumentException("Maximum speed must be greater than 0.");

        if (maxWindSpeedMps is <= 0)
            throw new ArgumentException("Maximum wind speed must be greater than 0.");

        if (maxOperatingAltitudeMeters is <= 0)
            throw new ArgumentException(
                "Maximum operating altitude must be greater than 0.");
    }
}