namespace DroneOps.Application.DTOs.Request.Missions;

public sealed class MissionSimulationRequest
{
    public Guid? UpdateRequestId { get; set; }

    /// <summary>
    /// "dual" (Forecast + Counterfactual), "forecast", or "counterfactual".
    /// </summary>
    public string ScenarioMode { get; set; } = "dual";

    public SimulationWeatherOverrides? CustomWeather { get; set; }
}

public sealed class SimulationWeatherOverrides
{
    public double? WindSpeedMps { get; set; }
    public double? WindDirectionDeg { get; set; }
    public double? WindGustMps { get; set; }
    public string? BaroNoiseLevel { get; set; } // "none" | "light" | "heavy"
    public string? GpsNoiseLevel { get; set; }  // "none" | "light" | "heavy"
    public double? InitialBatteryPercent { get; set; }
    public int? Speedup { get; set; }
}
