using DroneOps.Domain.Entities;

namespace DroneOps.Persistence.Interfaces;

public interface IPostFlightRepository
{
    Task<MissionFlightExecution?> GetExecutionAsync(Guid missionId, CancellationToken cancellationToken = default);
    Task<List<PostFlightReport>> GetCurrentReportsAsync(Guid[] missionIds, CancellationToken cancellationToken = default);
    Task<Dictionary<Guid, int>> GetIncidentCountsAsync(Guid[] missionIds, CancellationToken cancellationToken = default);
    Task<List<Incident>> GetIncidentsForMissionsAsync(Guid[] missionIds, CancellationToken cancellationToken = default);
    Task<List<TelemetryRecord>> GetAnalyticsTelemetryForMissionsAsync(Guid[] missionIds, CancellationToken cancellationToken = default);
    Task<OverdueMissionSyncResult> SynchronizeOverdueMissionsAsync(
        DateTimeOffset now,
        CancellationToken cancellationToken = default);

    // Nhận các kiểu dữ liệu nguyên thủy chuẩn kiến trúc Persistence
    Task<(List<FlightHistoryRecord> Items, int TotalCount)> GetFlightHistoryAsync(
        int pageNumber,
        int pageSize,
        string? search = null,
        string? status = null,
        Guid? uavId = null,
        DateTime? fromDate = null,
        DateTime? toDate = null,
        Guid? pilotUserId = null,
        CancellationToken cancellationToken = default, Guid? missionId = null);

    Task<Mission?> GetMissionWithDetailsAsync(Guid missionId, CancellationToken cancellationToken = default);

    Task<List<TelemetryRecord>> GetTelemetryByMissionIdAsync(
        Guid missionId, CancellationToken cancellationToken = default,
        DateTimeOffset? from = null, DateTimeOffset? through = null,
        Guid? uavId = null, DateTimeOffset? receivedThrough = null, Guid[]? sampleIds = null);

    Task<List<TelemetryRecord>> GetTelemetryForAnalyticsAsync(Guid missionId, CancellationToken cancellationToken = default);

    Task<FlightCompletionEvent?> GetCompletionEventByKeyAsync(string idempotencyKey, CancellationToken cancellationToken = default);

    Task<FlightCompletionEvent?> GetTrustedCompletionEventAsync(Guid missionId, CancellationToken cancellationToken = default);

    Task AddCompletionEventAsync(FlightCompletionEvent completionEvent, CancellationToken cancellationToken = default);

    Task<CompletionClaimResult> ClaimCompletionAsync(
        FlightCompletionEvent completionEvent,
        PostFlightReport report,
        IReadOnlyCollection<string> finalizableStatuses,
        CancellationToken cancellationToken = default);

    Task<List<Incident>> GetIncidentsByMissionIdAsync(Guid missionId, CancellationToken cancellationToken = default);

    Task<PostFlightReport?> GetReportByMissionIdAsync(Guid missionId, CancellationToken cancellationToken = default);

    Task<PostFlightReport?> GetReportRevisionAsync(Guid missionId, Guid reportId, CancellationToken cancellationToken = default);

    Task<List<PostFlightReport>> GetReportRevisionsAsync(Guid missionId, CancellationToken cancellationToken = default);

    Task<List<PostFlightReport>> GetReportsAwaitingGenerationAsync(int batchSize, CancellationToken cancellationToken = default);

    Task AddReportAsync(PostFlightReport report, CancellationToken cancellationToken = default);

    Task ReplaceCurrentReportAsync(
        PostFlightReport currentReport,
        PostFlightReport nextReport,
        CancellationToken cancellationToken = default);

    Task UpdateMissionAsync(Mission mission, CancellationToken cancellationToken = default);

    Task<List<FlightHistoryRecord>> GetOperationalMissionsAsync(
        DateTime? fromDate, DateTime? toDate, Guid? uavId, Guid? missionId,
        Guid? pilotUserId, CancellationToken cancellationToken = default);

    Task MarkReportsOutdatedForLateTelemetryAsync(CancellationToken cancellationToken = default);

    Task<bool> TrySaveReportGenerationAsync(PostFlightReport report, CancellationToken cancellationToken = default);

    Task SaveChangesAsync(CancellationToken cancellationToken = default);
}

public sealed class FlightHistoryRecord
{
    public required Mission Mission { get; init; }
    public DateTime? FlightStartedAt { get; init; }
    public bool IsStarted { get; init; }
}

public sealed record OverdueMissionSyncResult(int FinalizedMissions, int CancelledMissions);

public sealed record CompletionClaimResult(
    string Outcome,
    Guid MissionId,
    Guid? ExistingEventId = null,
    Guid? ReportId = null);
