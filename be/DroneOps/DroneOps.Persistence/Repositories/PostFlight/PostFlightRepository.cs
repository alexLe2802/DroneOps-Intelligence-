using DroneOps.Domain.Entities;
using DroneOps.Persistence.Data;
using DroneOps.Persistence.Interfaces;
using Microsoft.EntityFrameworkCore;
using System.Text.Json;

namespace DroneOps.Persistence.Repositories;

/// <summary>
/// Repository truy vấn dữ liệu phục vụ phân tích sau bay (SCR-13, SCR-14, UC-17, UC-18, UC-22)
/// </summary>
public class PostFlightRepository : IPostFlightRepository
{
    private static readonly string[] StartedStatuses =
        ["completed", "failed", "aborted", "in progress", "inprogress", "active", "flying", "executing"];

    public Task<MissionFlightExecution?> GetExecutionAsync(Guid missionId, CancellationToken cancellationToken = default) =>
        _context.MissionFlightExecutions.AsNoTracking().SingleOrDefaultAsync(x => x.MissionId == missionId, cancellationToken);
    public Task<List<Incident>> GetIncidentsForMissionsAsync(Guid[] missionIds, CancellationToken cancellationToken = default) =>
        _context.Incidents.AsNoTracking().Where(x => missionIds.Contains(x.MissionId)).ToListAsync(cancellationToken);

    public Task<List<TelemetryRecord>> GetAnalyticsTelemetryForMissionsAsync(Guid[] missionIds, CancellationToken cancellationToken = default) =>
        _context.TelemetryRecords.AsNoTracking()
            .Where(x => x.MissionId.HasValue && missionIds.Contains(x.MissionId.Value))
            .OrderBy(x => x.SourceTimestamp).ThenBy(x => x.ReceivedAt)
            .Select(x => new TelemetryRecord
            {
                MissionId = x.MissionId, SourceTimestamp = x.SourceTimestamp, ReceivedAt = x.ReceivedAt,
                Latitude = x.Latitude, Longitude = x.Longitude, IsValid = x.IsValid
            })
            .ToListAsync(cancellationToken);

    public Task<List<PostFlightReport>> GetCurrentReportsAsync(Guid[] missionIds, CancellationToken cancellationToken = default) =>
        _context.PostFlightReports.AsNoTracking()
            .Where(x => x.IsCurrent && missionIds.Contains(x.MissionId))
            .ToListAsync(cancellationToken);

    public Task<Dictionary<Guid, int>> GetIncidentCountsAsync(Guid[] missionIds, CancellationToken cancellationToken = default) =>
        _context.Incidents.AsNoTracking()
            .Where(x => missionIds.Contains(x.MissionId))
            .GroupBy(x => x.MissionId)
            .Select(group => new { MissionId = group.Key, Count = group.Count() })
            .ToDictionaryAsync(x => x.MissionId, x => x.Count, cancellationToken);

    private readonly AppDbContext _context;

    public PostFlightRepository(AppDbContext context)
    {
        _context = context;
    }

    public async Task<OverdueMissionSyncResult> SynchronizeOverdueMissionsAsync(
        DateTimeOffset now,
        CancellationToken cancellationToken = default)
    {
        async Task<OverdueMissionSyncResult> SynchronizeCoreAsync()
        {
            var utcNow = now.UtcDateTime;
            var flightStatuses = new[] { "active", "inprogress", "in progress" };
            var unstartedStatuses = new[]
            {
                "draft", "pending", "pending review", "pending confirm", "submitted", "rejected", "approved"
            };

            var overdueStartedFlights = await _context.Missions
                .Where(mission => mission.EndTime.HasValue && mission.EndTime <= utcNow &&
                                  flightStatuses.Contains(mission.Status.Trim().ToLower()))
                .ToListAsync(cancellationToken);
            // An overdue mission can be cancelled here only when it has no matching flight execution.
            var overdueUnstartedMissions = await _context.Missions
                .Where(mission => mission.EndTime.HasValue && mission.EndTime <= utcNow &&
                                  unstartedStatuses.Contains(mission.Status.Trim().ToLower()))
                .Where(mission => !_context.MissionFlightExecutions.Any(execution =>
                    execution.MissionId == mission.Id && execution.UavId == mission.UAVId))
                .ToListAsync(cancellationToken);

            var overdueStartedIds = overdueStartedFlights.Select(mission => mission.Id).ToArray();
            var trustedCompletions = overdueStartedIds.Length == 0
                ? new Dictionary<Guid, FlightCompletionEvent>()
                : (await _context.FlightCompletionEvents
                    .Where(completion => completion.IsTrusted && overdueStartedIds.Contains(completion.MissionId))
                    .OrderBy(completion => completion.CompletedAt)
                    .ToListAsync(cancellationToken))
                    .GroupBy(completion => completion.MissionId)
                    .ToDictionary(group => group.Key, group => group.First());
            var completableFlights = overdueStartedFlights
                .Where(mission => trustedCompletions.ContainsKey(mission.Id))
                .Select(mission => new
                {
                    Mission = mission,
                    Completion = trustedCompletions[mission.Id],
                    StartedAt = mission.StartTime.HasValue
                        ? new DateTimeOffset(DateTime.SpecifyKind(mission.StartTime.Value, DateTimeKind.Utc))
                        : (DateTimeOffset?)null
                })
                .ToList();
            // Correct a cancelled status only when the execution and trusted end event agree.
            var cancelledWithTerminalEvidence = await (
                from mission in _context.Missions
                where mission.Status.Trim().ToLower() == "cancelled"
                join execution in _context.MissionFlightExecutions on mission.Id equals execution.MissionId
                join completion in _context.FlightCompletionEvents on mission.Id equals completion.MissionId
                where execution.UavId == mission.UAVId && completion.UAVId == execution.UavId &&
                    completion.IsTrusted && completion.CompletedAt == execution.CompletedAt &&
                    completion.CompletedAt >= execution.StartedAt && completion.CompletedAt <= now &&
                    ((execution.Outcome == "Aborted" && completion.EventType == "MISSION_ABORTED") ||
                     (execution.Outcome == "Completed" && completion.EventType == "MISSION_COMPLETED"))
                select new { Mission = mission, Completion = completion, StartedAt = (DateTimeOffset?)execution.StartedAt }
            ).ToListAsync(cancellationToken);
            completableFlights.AddRange(cancelledWithTerminalEvidence);

            var completedMissionIds = completableFlights.Select(flight => flight.Mission.Id).ToArray();
            var existingReports = completedMissionIds.Length == 0
                ? new Dictionary<Guid, PostFlightReport>()
                : (await _context.PostFlightReports
                    .Where(report => report.IsCurrent && completedMissionIds.Contains(report.MissionId))
                    .ToListAsync(cancellationToken)).ToDictionary(report => report.MissionId);
            var incidentCounts = completedMissionIds.Length == 0
                ? new Dictionary<Guid, int>()
                : await _context.Incidents
                    .Where(incident => completedMissionIds.Contains(incident.MissionId))
                    .GroupBy(incident => incident.MissionId)
                    .Select(group => new { MissionId = group.Key, Count = group.Count() })
                    .ToDictionaryAsync(item => item.MissionId, item => item.Count, cancellationToken);
            foreach (var flight in completableFlights)
            {
                var mission = flight.Mission;
                var aborted = flight.Completion.EventType == "MISSION_ABORTED";
                mission.Status = aborted ? "Aborted" : "Completed";
                var completedAt = flight.Completion.CompletedAt;
                mission.EndTime = completedAt.UtcDateTime;

                var incidentCount = incidentCounts.GetValueOrDefault(mission.Id);
                if (!existingReports.TryGetValue(mission.Id, out var existingReport))
                {
                    _context.PostFlightReports.Add(new PostFlightReport
                    {
                        Id = Guid.NewGuid(),
                        MissionId = mission.Id,
                        Revision = 1,
                        IsCurrent = true,
                        GenerationStatus = "Queued",
                        Status = mission.Status,
                        CoveredTelemetryFrom = flight.StartedAt,
                        CoveredTelemetryThrough = completedAt,
                        CreatedAt = now,
                        GenerationReason = "Trusted completion reconciliation"
                    });
                }
                else
                {
                    existingReport.Status = mission.Status;
                    existingReport.TotalIncidents = incidentCount;
                    existingReport.SafetyEvaluation = aborted
                        ? "ABORTED: Review the execution evidence and linked incidents."
                        : incidentCount == 0
                        ? "LOW RISK: No incidents were recorded during flight."
                        : "COMPLETED WITH INCIDENTS: One or more incidents were recorded during flight.";
                    existingReport.Summary ??= aborted
                        ? $"Flight '{mission.Name}' was aborted with {incidentCount} recorded incident(s)."
                        : incidentCount == 0
                        ? $"Flight '{mission.Name}' completed safely; no incidents were recorded."
                        : $"Flight '{mission.Name}' completed with {incidentCount} recorded incident(s).";
                }
            }

            foreach (var mission in overdueUnstartedMissions)
                mission.Status = "Cancelled";

            if (completableFlights.Count > 0 || overdueUnstartedMissions.Count > 0)
                await _context.SaveChangesAsync(cancellationToken);

            return new OverdueMissionSyncResult(completableFlights.Count, overdueUnstartedMissions.Count);
        }

        if (!_context.Database.IsRelational())
            return await SynchronizeCoreAsync();

        var strategy = _context.Database.CreateExecutionStrategy();
        return await strategy.ExecuteAsync(async () =>
        {
            await using var transaction = await _context.Database.BeginTransactionAsync(
                System.Data.IsolationLevel.Serializable, cancellationToken);
            var result = await SynchronizeCoreAsync();
            await transaction.CommitAsync(cancellationToken);
            return result;
        });
    }

    /// <summary>
    /// Lấy danh sách lịch sử bay kèm bộ lọc đa tiêu chí và phân trang
    /// </summary>
    public async Task<(List<FlightHistoryRecord> Items, int TotalCount)> GetFlightHistoryAsync(
        int pageNumber,
        int pageSize,
        string? search = null,
        string? status = null,
        Guid? uavId = null,
        DateTime? fromDate = null,
        DateTime? toDate = null,
        Guid? pilotUserId = null,
        CancellationToken cancellationToken = default, Guid? missionId = null)
    {
        var query = _context.Missions
            .Include(m => m.UAV)
            .Include(m => m.Creator)
            .AsNoTracking()
            .AsQueryable();

        // Pilot chỉ xem các chuyến bay do chính mình tạo
        if (missionId.HasValue) query = query.Where(m => m.Id == missionId.Value);
        if (pilotUserId.HasValue)
        {
            query = query.Where(m => m.CreatedBy == pilotUserId.Value);
        }

        // Lọc theo từ khóa tìm kiếm tên nhiệm vụ
        if (!string.IsNullOrWhiteSpace(search))
        {
            var cleanSearch = search.Trim().ToLower();
            query = query.Where(m => m.Name.ToLower().Contains(cleanSearch));
        }

        // Lọc theo trạng thái
        if (!string.IsNullOrWhiteSpace(status))
        {
            var cleanStatus = status.Trim().ToLower();
            query = query.Where(m => m.Status.Trim().ToLower() == cleanStatus);
        }

        // Lọc theo UAV cụ thể
        if (uavId.HasValue)
        {
            query = query.Where(m => m.UAVId == uavId.Value);
        }

        var records = FilterStartWindow(WithFlightStarts(query), fromDate, toDate);
        var totalCount = await records.CountAsync(cancellationToken);

        var items = await records
            .OrderByDescending(row => row.FlightStartedAt ?? row.Mission.StartTime ?? row.Mission.CreatedAt)
            .ThenBy(row => row.Mission.Id)
            .Skip((pageNumber - 1) * pageSize)
            .Take(pageSize)
            .ToListAsync(cancellationToken);

        return (items, totalCount);
    }

    /// <summary>
    /// Lấy thông tin cơ bản của nhiệm vụ kèm thông tin UAV và người tạo (không nạp thừa Waypoints kế hoạch)
    /// </summary>
    public async Task<Mission?> GetMissionWithDetailsAsync(Guid missionId, CancellationToken cancellationToken = default)
    {
        return await _context.Missions
            .Include(m => m.UAV)
            .Include(m => m.Creator)
            .FirstOrDefaultAsync(m => m.Id == missionId, cancellationToken);
    }

    /// <summary>
    /// Lấy toàn bộ dữ liệu viễn trắc thực tế theo trình tự thời gian
    /// </summary>
    public Task<List<TelemetryRecord>> GetTelemetryByMissionIdAsync(
        Guid missionId, CancellationToken cancellationToken = default,
        DateTimeOffset? from = null, DateTimeOffset? through = null,
        Guid? uavId = null, DateTimeOffset? receivedThrough = null, Guid[]? sampleIds = null)
    {
        var query = _context.TelemetryRecords
            .AsNoTracking()
            .Where(t => t.MissionId == missionId && t.IsValid);
        if (from.HasValue)
            query = query.Where(t => t.SourceTimestamp >= from.Value);
        if (through.HasValue)
            query = query.Where(t => t.SourceTimestamp <= through.Value);
        if (uavId.HasValue)
            query = query.Where(t => t.UAVId == uavId.Value);
        if (receivedThrough.HasValue)
            query = query.Where(t => t.ReceivedAt <= receivedThrough.Value);
        if (sampleIds != null)
            query = query.Where(t => sampleIds.Contains(t.Id));

        return query.OrderBy(t => t.SourceTimestamp)
            .ThenBy(t => t.ReceivedAt)
            .ThenBy(t => t.Id)
            .ToListAsync(cancellationToken);
    }

    public Task<List<TelemetryRecord>> GetTelemetryForAnalyticsAsync(
        Guid missionId, CancellationToken cancellationToken = default) =>
        _context.TelemetryRecords.AsNoTracking()
            .Where(t => t.MissionId == missionId)
            .OrderBy(t => t.SourceTimestamp).ThenBy(t => t.ReceivedAt)
            .ToListAsync(cancellationToken);

    public Task<FlightCompletionEvent?> GetCompletionEventByKeyAsync(
        string idempotencyKey, CancellationToken cancellationToken = default) =>
        _context.FlightCompletionEvents.AsNoTracking()
            .FirstOrDefaultAsync(x => x.IdempotencyKey == idempotencyKey, cancellationToken);

    public Task<FlightCompletionEvent?> GetTrustedCompletionEventAsync(
        Guid missionId, CancellationToken cancellationToken = default) =>
        _context.FlightCompletionEvents.AsNoTracking()
            .Where(x => x.MissionId == missionId && x.IsTrusted)
            .OrderByDescending(x => x.CompletedAt)
            .FirstOrDefaultAsync(cancellationToken);

    public async Task AddCompletionEventAsync(
        FlightCompletionEvent completionEvent, CancellationToken cancellationToken = default) =>
        await _context.FlightCompletionEvents.AddAsync(completionEvent, cancellationToken);

    public Task<CompletionClaimResult> ClaimCompletionAsync(
        FlightCompletionEvent completionEvent,
        PostFlightReport report,
        IReadOnlyCollection<string> finalizableStatuses,
        CancellationToken cancellationToken = default)
    {
        async Task<CompletionClaimResult> ClaimCoreAsync()
        {
            // Find the event and report for a repeated completion key so the service can check the retry.
            var duplicate = await _context.FlightCompletionEvents.AsNoTracking()
                .FirstOrDefaultAsync(x => x.IdempotencyKey == completionEvent.IdempotencyKey, cancellationToken);
            if (duplicate != null)
            {
                var duplicateReport = await _context.PostFlightReports.AsNoTracking()
                    .Where(x => x.MissionId == duplicate.MissionId && x.IsCurrent)
                    .Select(x => (Guid?)x.Id).FirstOrDefaultAsync(cancellationToken);
                return new("Duplicate", duplicate.MissionId, duplicate.Id, duplicateReport);
            }

            Mission? mission;
            if (_context.Database.IsRelational())
                mission = await _context.Missions.FromSqlInterpolated(
                    $"SELECT * FROM \"Mission\" WHERE \"Id\"={completionEvent.MissionId} FOR UPDATE")
                    .SingleOrDefaultAsync(cancellationToken);
            else
                mission = await _context.Missions.SingleOrDefaultAsync(
                    x => x.Id == completionEvent.MissionId, cancellationToken);
            if (mission == null) return new("MissingMission", completionEvent.MissionId);
            if (mission.UAVId != completionEvent.UAVId) return new("WrongUav", mission.Id);
            if (mission.Status.Equals("Completed", StringComparison.OrdinalIgnoreCase))
            {
                var existingEvent = await _context.FlightCompletionEvents.AsNoTracking()
                    .Where(x => x.MissionId == mission.Id && x.IsTrusted)
                    .OrderBy(x => x.CompletedAt).FirstOrDefaultAsync(cancellationToken);
                var existingReport = await _context.PostFlightReports.AsNoTracking()
                    .Where(x => x.MissionId == mission.Id && x.IsCurrent)
                    .Select(x => (Guid?)x.Id).FirstOrDefaultAsync(cancellationToken);
                return new("AlreadyCompleted", mission.Id, existingEvent?.Id, existingReport);
            }
            if (!finalizableStatuses.Contains(mission.Status, StringComparer.OrdinalIgnoreCase))
                return new("InvalidStatus", mission.Id);
            if (!mission.StartTime.HasValue || completionEvent.CompletedAt.UtcDateTime < mission.StartTime.Value)
                return new("BeforeStart", mission.Id);

            completionEvent.Evidence = JsonSerializer.Serialize(new
            {
                execution = new
                {
                    missionId = mission.Id,
                    mission.UAVId,
                    mission.StartTime,
                    statusAtReceipt = mission.Status
                },
                completion = new
                {
                    completionEvent.SourceId,
                    completionEvent.EventType,
                    completionEvent.CompletedAt
                },
                suppliedEvidence = completionEvent.Evidence
            });
            report.CoveredTelemetryFrom = new DateTimeOffset(
                DateTime.SpecifyKind(mission.StartTime.Value, DateTimeKind.Utc));
            report.CoveredTelemetryThrough = completionEvent.CompletedAt;
            mission.Status = "Completed";
            mission.EndTime = completionEvent.CompletedAt.UtcDateTime;
            await _context.FlightCompletionEvents.AddAsync(completionEvent, cancellationToken);
            await _context.PostFlightReports.AddAsync(report, cancellationToken);
            await _context.SaveChangesAsync(cancellationToken);
            return new("Created", mission.Id, completionEvent.Id, report.Id);
        }

        if (!_context.Database.IsRelational()) return ClaimCoreAsync();
        return _context.Database.CreateExecutionStrategy().ExecuteAsync(async () =>
        {
            _context.ChangeTracker.Clear();
            await using var transaction = await _context.Database.BeginTransactionAsync(
                System.Data.IsolationLevel.Serializable, cancellationToken);
            // The key lock serializes the same replay key even if two requests name
            // different missions; the mission row lock serializes ambiguous keys for
            // one flight. Unique indexes remain the final invariant.
            await _context.Database.ExecuteSqlInterpolatedAsync(
                $"SELECT pg_advisory_xact_lock(hashtextextended({completionEvent.IdempotencyKey},0))", cancellationToken);
            var result = await ClaimCoreAsync();
            await transaction.CommitAsync(cancellationToken);
            return result;
        });
    }

    /// <summary>
    /// Lấy danh sách các sự cố ghi nhận trong chuyến bay
    /// </summary>
    public async Task<List<Incident>> GetIncidentsByMissionIdAsync(Guid missionId, CancellationToken cancellationToken = default)
    {
        return await _context.Incidents
            .AsNoTracking()
            .Where(i => i.MissionId == missionId)
            .OrderByDescending(i => i.CreatedAt)
            .ToListAsync(cancellationToken);
    }

    /// <summary>
    /// Đọc báo cáo phân tích sau bay đã tạo
    /// </summary>
    public async Task<PostFlightReport?> GetReportByMissionIdAsync(Guid missionId, CancellationToken cancellationToken = default)
    {
        return await _context.PostFlightReports
            .Include(r => r.Mission)
                .ThenInclude(m => m.UAV)
            .Include(r => r.Mission)
                .ThenInclude(m => m.Creator)
            .FirstOrDefaultAsync(r => r.MissionId == missionId && r.IsCurrent, cancellationToken);
    }

    public Task<List<PostFlightReport>> GetReportRevisionsAsync(
        Guid missionId, CancellationToken cancellationToken = default) =>
        _context.PostFlightReports.AsNoTracking()
            .Where(x => x.MissionId == missionId)
            .OrderByDescending(x => x.Revision)
            .ToListAsync(cancellationToken);

    public Task<PostFlightReport?> GetReportRevisionAsync(
        Guid missionId, Guid reportId, CancellationToken cancellationToken = default) =>
        _context.PostFlightReports.AsNoTracking()
            .SingleOrDefaultAsync(x => x.MissionId == missionId && x.Id == reportId, cancellationToken);

    public Task<List<PostFlightReport>> GetReportsAwaitingGenerationAsync(
        int batchSize, CancellationToken cancellationToken = default)
    {
        // Pick queued reports and retry work that has stayed in Generating for over five minutes.
        var abandonedBefore = DateTimeOffset.UtcNow.AddMinutes(-5);
        return _context.PostFlightReports
            .Include(x => x.Mission).ThenInclude(x => x.UAV)
            .Include(x => x.Mission).ThenInclude(x => x.Creator)
            .Where(x => x.IsCurrent &&
                (x.GenerationStatus == "Queued" ||
                 (x.GenerationStatus == "Generating" && x.GenerationStartedAt < abandonedBefore)))
            .OrderBy(x => x.CreatedAt)
            .Take(batchSize)
            .ToListAsync(cancellationToken);
    }

    public async Task AddReportAsync(PostFlightReport report, CancellationToken cancellationToken = default)
    {
        await _context.PostFlightReports.AddAsync(report, cancellationToken);
    }

    public async Task ReplaceCurrentReportAsync(
        PostFlightReport currentReport,
        PostFlightReport nextReport,
        CancellationToken cancellationToken = default)
    {
        if (!_context.Database.IsRelational())
        {
            currentReport.IsCurrent = false;
            await _context.PostFlightReports.AddAsync(nextReport, cancellationToken);
            await _context.SaveChangesAsync(cancellationToken);
            return;
        }

        var strategy = _context.Database.CreateExecutionStrategy();
        await strategy.ExecuteAsync(async () =>
        {
            // Update the current version and add the new report in a single transaction.
            await using var transaction = await _context.Database.BeginTransactionAsync(cancellationToken);
            currentReport.IsCurrent = false;
            await _context.SaveChangesAsync(cancellationToken);
            await _context.PostFlightReports.AddAsync(nextReport, cancellationToken);
            await _context.SaveChangesAsync(cancellationToken);
            await transaction.CommitAsync(cancellationToken);
        });
    }

    public Task UpdateMissionAsync(Mission mission, CancellationToken cancellationToken = default)
    {
        _context.Missions.Update(mission);
        return Task.CompletedTask;
    }

    public async Task<List<FlightHistoryRecord>> GetOperationalMissionsAsync(
        DateTime? fromDate, DateTime? toDate, Guid? uavId, Guid? missionId,
        Guid? pilotUserId, CancellationToken cancellationToken = default)
    {
        var query = _context.Missions.AsNoTracking();

        if (pilotUserId.HasValue)
            query = query.Where(x => x.CreatedBy == pilotUserId.Value);
        if (uavId.HasValue)
            query = query.Where(x => x.UAVId == uavId.Value);
        if (missionId.HasValue)
            query = query.Where(x => x.Id == missionId.Value);

        var records = WithFlightStarts(query)
            .Where(row => row.IsStarted || row.Mission.Status.Trim().ToLower() == "cancelled");
        return await FilterStartWindow(records, fromDate, toDate).ToListAsync(cancellationToken);
    }

    private IQueryable<FlightHistoryRecord> WithFlightStarts(IQueryable<Mission> missions) =>
        from mission in missions
        join execution in _context.MissionFlightExecutions
            on new { MissionId = mission.Id, UavId = mission.UAVId }
            equals new { execution.MissionId, UavId = (Guid?)execution.UavId } into executions
        from execution in executions.DefaultIfEmpty()
        let recordedStart = (DateTimeOffset?)execution.StartedAt
        let startedAt = recordedStart.HasValue ? (DateTime?)recordedStart.Value.UtcDateTime : null
        select new FlightHistoryRecord
        {
            Mission = mission,
            FlightStartedAt = startedAt,
            IsStarted = startedAt.HasValue ||
                (mission.StartTime.HasValue && StartedStatuses.Contains(mission.Status.Trim().ToLower()))
        };

    private static IQueryable<FlightHistoryRecord> FilterStartWindow(
        IQueryable<FlightHistoryRecord> records, DateTime? fromDate, DateTime? toDate)
    {
        if (fromDate.HasValue)
            records = records.Where(row => (row.FlightStartedAt ?? row.Mission.StartTime) >= fromDate.Value);
        if (toDate.HasValue)
            records = records.Where(row => (row.FlightStartedAt ?? row.Mission.StartTime) <= toDate.Value);
        return records;
    }

    public async Task MarkReportsOutdatedForLateTelemetryAsync(
        CancellationToken cancellationToken = default)
    {
        // An eligible sample outside the saved set makes the report Outdated. Older reports use receive time.
        var candidates = await _context.PostFlightReports
            .Where(report => report.IsCurrent && report.GenerationStatus == "Available" && report.GeneratedAt != null)
            .Where(report => _context.TelemetryRecords.Any(record =>
                record.MissionId == report.MissionId && record.IsValid &&
                (!report.CoveredTelemetryFrom.HasValue || record.SourceTimestamp >= report.CoveredTelemetryFrom) &&
                (!report.CoveredTelemetryThrough.HasValue || record.SourceTimestamp <= report.CoveredTelemetryThrough) &&
                (report.TelemetrySampleIds == null
                    ? record.ReceivedAt > report.GeneratedAt
                    : !report.TelemetrySampleIds.Contains(record.Id) &&
                      _context.FlightCompletionEvents.Any(completion => completion.MissionId == report.MissionId &&
                          completion.IsTrusted && completion.UAVId == record.UAVId))))
            .ToListAsync(cancellationToken);

        foreach (var report in candidates)
            report.GenerationStatus = "Outdated";

        if (candidates.Count > 0)
            await _context.SaveChangesAsync(cancellationToken);
    }

    public async Task<bool> TrySaveReportGenerationAsync(PostFlightReport report, CancellationToken cancellationToken = default)
    {
        try
        {
            await _context.SaveChangesAsync(cancellationToken);
            return true;
        }
        catch (DbUpdateConcurrencyException exception) when (exception.Entries.Count == 1 &&
            ReferenceEquals(exception.Entries[0].Entity, report))
        {
            // Another worker saved a newer report state. Drop this worker's stale changes.
            _context.Entry(report).State = EntityState.Detached;
            return false;
        }
    }

    public async Task SaveChangesAsync(CancellationToken cancellationToken = default)
    {
        await _context.SaveChangesAsync(cancellationToken);
    }
}
