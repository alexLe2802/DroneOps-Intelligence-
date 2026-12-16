namespace DroneOps.Application.DTOs.Options;

public sealed class MissionSimulationOptions
{
    public const string SectionName = "MissionSimulation";

    /// <summary>
    /// Execution engine mode: "Auto" (use SitlWorkerUrl if configured &amp; healthy, else Physics),
    /// "Sitl" (require external ArduPilot SITL worker), or "Physics" (built-in kinematic physics engine).
    /// </summary>
    public string Mode { get; set; } = "Auto";

    /// <summary>
    /// Optional HTTP URL to the ARM64 ArduPilot SITL Docker worker (e.g. http://127.0.0.1:8787/simulate).
    /// </summary>
    public string? SitlWorkerUrl { get; set; }

    /// <summary>
    /// Maximum concurrent simulation jobs (default 2 to match 2 dedicated OCPUs on A1.Flex).
    /// </summary>
    public int MaxConcurrency { get; set; } = 2;

    /// <summary>
    /// Timeout in seconds for each simulation run.
    /// </summary>
    public int TimeoutSeconds { get; set; } = 90;

    /// <summary>
    /// Default SITL simulation speedup factor (recommended 5 for A1.Flex stability).
    /// </summary>
    public int DefaultSpeedup { get; set; } = 5;
}
