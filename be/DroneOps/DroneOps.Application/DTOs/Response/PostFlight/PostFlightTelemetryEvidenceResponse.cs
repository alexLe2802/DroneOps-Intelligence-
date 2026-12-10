namespace DroneOps.Application.DTOs.Response.PostFlight;

public sealed record PostFlightTelemetryEvidenceResponse(
    Guid ReportId,
    int Revision,
    string GenerationStatus,
    DateTimeOffset? CoveredTelemetryFrom,
    DateTimeOffset? CoveredTelemetryThrough,
    int TotalTelemetryRecords)
{
    public string EvidenceStatus { get; init; } = "Unavailable";
    public string? UnavailableReason { get; init; }
    public int? TelemetryGapThresholdSeconds { get; init; }
    public IReadOnlyList<FlightTelemetryPointResponse> Samples { get; init; } = [];
}
