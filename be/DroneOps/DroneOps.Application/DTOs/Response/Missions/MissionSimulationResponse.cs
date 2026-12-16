namespace DroneOps.Application.DTOs.Response.Missions;

public sealed class MissionSimulationResponse
{
    public Guid MissionId { get; set; }
    public Guid? UpdateRequestId { get; set; }
    public string MissionName { get; set; } = "";
    public string MissionStatus { get; set; } = "";
    public string PlanHash { get; set; } = "";
    public string Engine { get; set; } = "Kinematic Physics Model";
    public string EngineNote { get; set; } = "";
    public DateTimeOffset SimulatedAt { get; set; } = DateTimeOffset.UtcNow;

    /// <summary>
    /// "Go", "ConditionalGo", "NoGo", or "Pending" (for presets-only response).
    /// </summary>
    public string Recommendation { get; set; } = "Pending";
    public string RecommendationSummary { get; set; } = "";

    public SimulationUavSnapshot Uav { get; set; } = new();
    public SimulationWeatherPreset ForecastPreset { get; set; } = new();
    public SimulationWeatherPreset CounterfactualPreset { get; set; } = new();
    public List<SimulationScenarioResult> Scenarios { get; set; } = [];
    public List<SimulationPlannedWaypoint> PlannedWaypoints { get; set; } = [];
}

public sealed class SimulationPlannedWaypoint
{
    public int SequenceOrder { get; set; }
    public double Latitude { get; set; }
    public double Longitude { get; set; }
    public double AltitudeMeters { get; set; }
    public string ActionType { get; set; } = "FlyThrough";
}

public sealed class SimulationUavSnapshot
{
    public Guid? UavId { get; set; }
    public string Code { get; set; } = "UNASSIGNED";
    public string Name { get; set; } = "Default Quadcopter";
    public double WeightKg { get; set; } = 1.5;
    public double MaxWindSpeedMps { get; set; } = 8.5;
    public int BatteryCapacityMah { get; set; } = 5000;
    public int MaxFlightTimeMinutes { get; set; } = 25;
    public double CruiseSpeedMps { get; set; } = 8.0;
    public double MaxSpeedMps { get; set; } = 15.0;
}

public sealed class SimulationWeatherPreset
{
    public string ScenarioKey { get; set; } = "forecast";
    public string Label { get; set; } = "";
    public string ConditionSummary { get; set; } = "Favorable"; // "Favorable" | "Adverse"
    public string WeatherProvider { get; set; } = "Open-Meteo";
    public DateTimeOffset? ForecastFetchedAt { get; set; }
    public bool ForecastAvailable { get; set; }

    public double WindSpeedMps { get; set; }
    public double WindDirectionDeg { get; set; }
    public double WindGustMps { get; set; }
    public double TurbulenceIndex { get; set; }
    public double? RainMmPerHour { get; set; }
    public bool ThunderstormForecast { get; set; }

    public string BaroNoiseLevel { get; set; } = "none";
    public string GpsNoiseLevel { get; set; } = "none";
    public double InitialBatteryPercent { get; set; } = 100.0;
    public int Speedup { get; set; } = 5;

    public Dictionary<string, double> SitlParameters { get; set; } = [];
    public string SitlParamText { get; set; } = "";
}

public sealed class SimulationScenarioResult
{
    public string ScenarioKey { get; set; } = "forecast";
    public string Label { get; set; } = "";
    public string Outcome { get; set; } = "Completed";
    public SimulationWeatherPreset AppliedWeather { get; set; } = new();

    public double RemainingBatteryPercent { get; set; }
    public double MinBatteryPercent { get; set; }
    public double SimulatedDurationSeconds { get; set; }
    public double? PlannedWindowSeconds { get; set; }
    public bool ScheduleOverrun { get; set; }

    public double PlannedDistanceMeters { get; set; }
    public double SimulatedDistanceMeters { get; set; }
    public double MaxPathDeviationMeters { get; set; }
    public double? MinGeofenceClearanceMeters { get; set; }

    public double PeakWindMps { get; set; }
    public double MaxTiltDegrees { get; set; }
    public double MinGroundSpeedMps { get; set; }

    public int CriticalIncidentCount { get; set; }
    public int WarningIncidentCount { get; set; }
    public List<SimulationIncident> Incidents { get; set; } = [];
    public List<SimulationTrackPoint> Track { get; set; } = [];
}

public sealed class SimulationIncident
{
    public double TimeSeconds { get; set; }
    public string SegmentLabel { get; set; } = "";
    public string Type { get; set; } = "";
    public string Severity { get; set; } = "Warning"; // "Critical" | "Warning"
    public string Message { get; set; } = "";
    public double? MeasuredValue { get; set; }
    public double? ThresholdValue { get; set; }
    public string? Unit { get; set; }
    public double Latitude { get; set; }
    public double Longitude { get; set; }
    public double AltitudeMeters { get; set; }
}

public sealed class SimulationTrackPoint
{
    public double TimeSeconds { get; set; }
    public double Latitude { get; set; }
    public double Longitude { get; set; }
    public double AltitudeMeters { get; set; }
    public double BatteryPercent { get; set; }
    public double GroundSpeedMps { get; set; }
    public double TiltDegrees { get; set; }
    public double DeviationMeters { get; set; }
    public string Mode { get; set; } = "AUTO";
}
