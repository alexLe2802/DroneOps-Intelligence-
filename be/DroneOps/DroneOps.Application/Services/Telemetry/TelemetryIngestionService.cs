using System.Text.Json;
using DroneOps.Application.DTOs.Request.Telemetry;
using DroneOps.Application.DTOs.Response.Geofences;
using DroneOps.Application.DTOs.Response.Telemetry;
using DroneOps.Application.Interfaces.Telemetry;
using DroneOps.Application.Interfaces.Incidents;
using DroneOps.Application.Interfaces.Notifications;
using DroneOps.Application.Settings;
using DroneOps.Application.Services.Missions;
using DroneOps.Application.Validators.Missions;
using DroneOps.Domain.Constants;
using DroneOps.Domain.Entities;
using DroneOps.Persistence.Data;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Caching.Memory;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace DroneOps.Application.Services.Telemetry;

public class TelemetryIngestionService : ITelemetryIngestionService
{
    private const int ClockSkewGraceSeconds = 2;

    private static readonly string[] ActiveMissionStatuses =
    {
        "Approved",
        "In Progress",
        "InProgress",
        "Active",
        "Flying",
        "Executing"
    };

    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        PropertyNameCaseInsensitive = true
    };

    private sealed record LiveHeight(decimal? Distance, DateTimeOffset? DistanceAt,
        decimal? Agl, DateTimeOffset? AglAt);

    private static readonly SemaphoreSlim GeofenceCacheLock = new(1, 1);

    private readonly AppDbContext _context;
    private readonly ILogger<TelemetryIngestionService> _logger;
    private TelemetryMonitoringOptions _monitoring;
    private readonly IIncidentLifecycleService _incidentLifecycle;
    private readonly INotificationService? _notificationService;
    private readonly IMemoryCache? _cache;

    public TelemetryIngestionService(
        AppDbContext context,
        ILogger<TelemetryIngestionService> logger,
        IOptions<TelemetryMonitoringOptions> monitoring,
        IIncidentLifecycleService incidentLifecycle,
        INotificationService? notificationService = null,
        IMemoryCache? cache = null)
    {
        _context = context;
        _logger = logger;
        _monitoring = System.Text.Json.JsonSerializer.Deserialize<TelemetryMonitoringOptions>(System.Text.Json.JsonSerializer.Serialize(monitoring.Value))!;
        _incidentLifecycle = incidentLifecycle;
        _notificationService = notificationService;
        _cache = cache;
    }

    public Task<TelemetryIngestResult> IngestSampleAsync(
        string idempotencyKey, IngestTelemetrySampleRequest request,
        CancellationToken cancellationToken = default) =>
        DroneOps.Persistence.RealtimeWrite.RunAsync(_context,
            () => IngestCoreAsync(idempotencyKey, request, cancellationToken), cancellationToken);

    private async Task<TelemetryIngestResult> IngestCoreAsync(
        string idempotencyKey, IngestTelemetrySampleRequest request, CancellationToken cancellationToken)
    {
        await LoadRuleSettingsAsync(cancellationToken);
        if (request.SourceBootId is { Length: > 100 } || request.SourceEventId is { Length: > 128 })
            throw new ArgumentException("Source identity is too long.");
        if (!string.IsNullOrWhiteSpace(request.SourceBootId) && !string.IsNullOrWhiteSpace(request.SourceEventId))
        {
            var replay = await _context.TelemetryRecords.AsNoTracking().FirstOrDefaultAsync(t =>
                t.SourceId == request.SourceId && t.SourceBootId == request.SourceBootId && t.SourceEventId == request.SourceEventId, cancellationToken);
            if (replay != null) return new TelemetryIngestResult { Accepted = true, IsDuplicate = true,
                RecordId = replay.Id, UsedForLatestProjection = false, Message = "Source event replay ignored." };
        }
        // 1. Idempotency: gói trùng trả thành công mà không ghi thêm (retry an toàn).
        if (!string.IsNullOrWhiteSpace(idempotencyKey))
        {
            var existing = await _context.TelemetryRecords
                .AsNoTracking()
                .FirstOrDefaultAsync(t => t.IdempotencyKey == idempotencyKey, cancellationToken);

            if (existing != null)
            {
                var hasNewerValidSample = existing.MissionId.HasValue && await _context.TelemetryRecords
                    .AsNoTracking()
                    .AnyAsync(t => t.MissionId == existing.MissionId &&
                                   t.IsValid &&
                                   t.SourceTimestamp > existing.SourceTimestamp,
                        cancellationToken);
                _logger.LogInformation("Duplicate telemetry packet ignored. Key hash length: {Length}", idempotencyKey.Length);
                return new TelemetryIngestResult
                {
                    Accepted = true,
                    IsDuplicate = true,
                    IsLateArrival = hasNewerValidSample,
                    RecordId = existing.Id,
                    UsedForLatestProjection = existing.IsValid && !hasNewerValidSample,
                    Message = "Duplicate telemetry sample ignored (idempotent replay)."
                };
            }
        }

        var uavExists = await _context.UAVs
            .AsNoTracking()
            .AnyAsync(u => u.Id == request.UavId, cancellationToken);

        if (!uavExists)
        {
            _logger.LogWarning("Telemetry rejected: unknown UAV {UavId}.", request.UavId);
            throw new KeyNotFoundException($"UAV with ID {request.UavId} not found.");
        }

        Guid? missionId = request.MissionId;
        if (missionId.HasValue)
        {
            var mission = await _context.Missions
                .AsNoTracking()
                .FirstOrDefaultAsync(m => m.Id == missionId.Value, cancellationToken);

            if (mission == null)
            {
                throw new KeyNotFoundException($"Mission with ID {missionId.Value} not found.");
            }

            // Reject unassigned as well as mismatched missions.
            if (mission.UAVId != request.UavId)
            {
                throw new ArgumentException("Telemetry source UAV does not match the assigned mission UAV.");
            }
        }

        if (missionId.HasValue && await _context.MissionFlightExecutions.AnyAsync(e => e.UavId == request.UavId
            && e.CompletedAt == null && e.MissionId != missionId, cancellationToken))
            throw new ArgumentException("UAV already belongs to another active flight.");
        var now = DateTimeOffset.UtcNow;

        // Npgsql chỉ ghi timestamp with time zone bằng UTC. Gateway/Swagger có thể gửi
        // múi giờ địa phương (+07:00), vì vậy luôn chuẩn hóa trước khi so sánh và lưu DB.
        var sourceTimestampUtc = request.SourceTimestamp.ToUniversalTime();
        var clockSkew = sourceTimestampUtc - now;
        var isFutureSkew = clockSkew > TimeSpan.FromSeconds(ClockSkewGraceSeconds);

        DateTimeOffset? currentLatestSource = null;
        if (missionId.HasValue)
        {
            currentLatestSource = await _context.TelemetryRecords
                .AsNoTracking()
                .Where(t => t.MissionId == missionId.Value && t.IsValid)
                .MaxAsync(t => (DateTimeOffset?)t.SourceTimestamp, cancellationToken);
        }

        // Gói đến muộn vẫn lưu lịch sử, nhưng không được ghi đè projection "latest".
        var isLateArrival = currentLatestSource.HasValue && sourceTimestampUtc < currentLatestSource.Value;
        var usedForLatest = !isFutureSkew && !isLateArrival;
        var freshForDetection = sourceTimestampUtc <= now && now - sourceTimestampUtc <= TimeSpan.FromSeconds(_monitoring.CommunicationLossSeconds);

        var record = new TelemetryRecord
        {
            Id = Guid.NewGuid(),
            SourceId = request.SourceId,
            SourceBootId = request.SourceBootId, SourceEventId = request.SourceEventId,
            BatteryObservedAt = request.BatteryObservedAt?.ToUniversalTime() ?? sourceTimestampUtc,
            AltitudeObservedAt = request.AltitudeObservedAt?.ToUniversalTime() ?? sourceTimestampUtc,
            SpeedObservedAt = request.SpeedObservedAt?.ToUniversalTime() ?? sourceTimestampUtc,
            UAVId = request.UavId,
            MissionId = missionId,
            SourceTimestamp = sourceTimestampUtc,
            ReceivedAt = now,
            RecordedAt = sourceTimestampUtc,
            Latitude = request.Latitude,
            Longitude = request.Longitude,
            Altitude = request.AltitudeMeters,
            AltitudeMslMeters = request.AltitudeMslMeters,
            AltitudeReference = string.IsNullOrWhiteSpace(request.AltitudeReference)
                ? "Relative"
                : request.AltitudeReference,
            Speed = request.GroundSpeedMetersPerSecond,
            HeadingDegrees = request.HeadingDegrees,
            BatteryLevel = request.BatteryPercent,
            BatteryVoltageVolts = request.BatteryVoltageVolts,
            BatteryCurrentAmps = request.BatteryCurrentAmps,
            BatteryTemperatureCelsius = request.BatteryTemperatureCelsius,
            BatteryConsumedMah = request.BatteryConsumedMah,
            BatteryCellVoltagesVolts = request.BatteryCellVoltagesVolts,
            BoardTemperatureCelsius = request.BoardTemperatureCelsius,
            FlightMode = string.IsNullOrWhiteSpace(request.FlightMode) ? null : request.FlightMode.Trim(),
            Armed = request.Armed,
            MissionSequence = request.MissionSequence,
            IdempotencyKey = idempotencyKey,
            IsValid = !isFutureSkew
        };

        await _context.TelemetryRecords.AddAsync(record, cancellationToken);

        var raisedIncidentIds = new List<Guid>();
        // Only recent samples for the current mission can trigger a new alert.
        if (usedForLatest && freshForDetection && record.IsValid && missionId.HasValue)
        {
            raisedIncidentIds = await TryRaiseOperationalIncidentsAsync(record, cancellationToken);
        }

        try
        {
            await _context.SaveChangesAsync(cancellationToken);
        }
        catch (DbUpdateException) when (!string.IsNullOrWhiteSpace(idempotencyKey))
        {
            // A parallel retry can pass the read check before the first request commits.
            // The database unique index is authoritative; report its winner as a replay.
            _context.Entry(record).State = EntityState.Detached;
            var winner = await _context.TelemetryRecords
                .AsNoTracking()
                .FirstOrDefaultAsync(t => t.IdempotencyKey == idempotencyKey, cancellationToken);
            if (winner == null)
            {
                throw;
            }

            return new TelemetryIngestResult
            {
                Accepted = true,
                IsDuplicate = true,
                RecordId = winner.Id,
                UsedForLatestProjection = winner.IsValid,
                Message = "Duplicate telemetry sample ignored (concurrent idempotent replay)."
            };
        }

        // Live display only. Bind readings to the committed record, never the last UAV seen.
        if (_cache != null && usedForLatest && (request.DownwardDistanceMeters != null || request.AltitudeAglMeters != null))
        {
            bool Current(DateTimeOffset? at) => at.HasValue && at.Value <= sourceTimestampUtc
                && sourceTimestampUtc - at.Value <= TimeSpan.FromSeconds(5);
            var distance = Current(request.DownwardDistanceObservedAt) && request.DownwardDistanceMeters is > 0 and < 655.35m
                ? request.DownwardDistanceMeters : null;
            var agl = Current(request.AltitudeAglObservedAt) ? request.AltitudeAglMeters : null;
            _cache.Set((typeof(LiveHeight), record.Id), new LiveHeight(distance, request.DownwardDistanceObservedAt,
                agl, request.AltitudeAglObservedAt), TimeSpan.FromSeconds(5));
        }

        await TryPublishIncidentNotificationsAsync(raisedIncidentIds, cancellationToken);

        return new TelemetryIngestResult
        {
            Accepted = true,
            IsDuplicate = false,
            IsLateArrival = isLateArrival,
            UsedForLatestProjection = usedForLatest && record.IsValid,
            RecordId = record.Id,
            RaisedIncidentId = raisedIncidentIds.Count == 0 ? null : raisedIncidentIds[0],
            Message = isLateArrival
                ? "Late telemetry sample stored for history and did not replace the latest projection."
                : "Telemetry sample ingested successfully."
        };
    }

    public async Task<MissionLatestTelemetryResponse?> GetLatestMissionTelemetryAsync(
        Guid missionId,
        Guid? currentUserId,
        bool isManager,
        CancellationToken cancellationToken = default)
    {
        var mission = await _context.Missions
            .AsNoTracking()
            .Where(m => m.Id == missionId)
            .Select(m => new
            {
                m.Id,
                m.Status,
                m.UAVId,
                m.CreatedBy,
                CanViewAssignedUav = (m.Status == "Approved" || m.Status == "InProgress" || m.Status == "In Progress")
                    && (m.EndTime == null || m.EndTime > DateTime.UtcNow)
                    && m.UAV != null && m.UAV.Status == "Active" && m.UAV.Pilot.UserId == m.CreatedBy,
                UavCode = m.UAV != null ? m.UAV.Code : null,
                UavName = m.UAV != null ? m.UAV.Name : null,
                WaypointTotal = m.Waypoints.Count
            })
            .FirstOrDefaultAsync(cancellationToken);

        if (mission == null)
        {
            return null;
        }

        if (!isManager && (!currentUserId.HasValue || mission.CreatedBy != currentUserId.Value))
        {
            throw new UnauthorizedAccessException("You do not have permission to view telemetry for this mission.");
        }

        var latestRecord = await _context.TelemetryRecords
            .AsNoTracking()
            .Where(t => t.MissionId == missionId && t.IsValid)
            .OrderByDescending(t => t.SourceTimestamp)
            .ThenByDescending(t => t.ReceivedAt)
            .FirstOrDefaultAsync(cancellationToken);

        await LoadRuleSettingsAsync(cancellationToken);
        var now = DateTimeOffset.UtcNow;
        var freshSince = now.AddSeconds(-StaleAfterSeconds);
        if (mission.CanViewAssignedUav && (latestRecord == null || latestRecord.SourceTimestamp < freshSince))
        {
            var connectionId = await _context.DroneConnections.AsNoTracking()
                .Where(c => c.UavId == mission.UAVId && c.OwnerId == mission.CreatedBy && c.MissionId == null
                    && c.PairedAt != null && c.RevokedAt == null && c.ExpiresAt > now)
                .OrderByDescending(c => c.CreatedAt)
                .Select(c => (Guid?)c.Id)
                .FirstOrDefaultAsync(cancellationToken);
            if (connectionId.HasValue)
            {
                var source = $"gateway-{connectionId.Value:N}";
                var oldest = now.AddSeconds(-OfflineAfterSeconds);
                var newerThan = latestRecord?.SourceTimestamp;
                var aircraftSample = await _context.TelemetryRecords.AsNoTracking()
                    .Where(t => t.UAVId == mission.UAVId && t.MissionId == null && t.SourceId == source && t.IsValid
                        && t.SourceTimestamp >= oldest && t.SourceTimestamp <= now && t.ReceivedAt >= oldest
                        && (newerThan == null || t.SourceTimestamp > newerThan))
                    .OrderByDescending(t => t.SourceTimestamp).ThenByDescending(t => t.ReceivedAt)
                    .FirstOrDefaultAsync(cancellationToken);
                latestRecord = aircraftSample ?? latestRecord;
            }
        }

        var response = new MissionLatestTelemetryResponse
        {
            MissionId = mission.Id, MissionStatus = mission.Status, StaleAfterSeconds = StaleAfterSeconds, OfflineAfterSeconds = OfflineAfterSeconds,
            UavId = mission.UAVId,
            UavCode = mission.UavCode,
            UavName = mission.UavName,
            WaypointTotal = mission.WaypointTotal
        };

        if (latestRecord == null)
        {
            response.ConnectivityStatus = "Offline";
            response.IsStale = true;
            response.IsValid = false;
            response.SnapshotKind = "Missing";
            return response;
        }

        ApplyFreshness(response, latestRecord);
        response.SourceId = latestRecord.SourceId;
        response.Latitude = latestRecord.Latitude;
        response.Longitude = latestRecord.Longitude;
        response.AltitudeObservedAt = latestRecord.AltitudeObservedAt;
        if (!response.IsStale && _cache?.Get<LiveHeight>((typeof(LiveHeight), latestRecord.Id)) is { } height)
        {
            response.DownwardDistanceMeters = height.Distance;
            response.DownwardDistanceObservedAt = height.DistanceAt;
            response.AltitudeAglMeters = height.Agl;
            response.AltitudeAglObservedAt = height.AglAt;
        }
        response.AltitudeMeters = latestRecord.Altitude;
        response.AltitudeMslMeters = latestRecord.AltitudeMslMeters;
        response.AltitudeReference = latestRecord.AltitudeReference;
        response.GroundSpeedMetersPerSecond = latestRecord.Speed;
        response.HeadingDegrees = latestRecord.HeadingDegrees;
        response.BatteryPercent = latestRecord.BatteryLevel;
        response.BatteryObservedAt = latestRecord.BatteryObservedAt;
        response.BatteryVoltageVolts = latestRecord.BatteryVoltageVolts;
        response.BatteryCurrentAmps = latestRecord.BatteryCurrentAmps;
        response.BatteryTemperatureCelsius = latestRecord.BatteryTemperatureCelsius;
        response.BatteryConsumedMah = latestRecord.BatteryConsumedMah;
        response.BatteryCellVoltagesVolts = latestRecord.BatteryCellVoltagesVolts;
        response.BoardTemperatureCelsius = latestRecord.BoardTemperatureCelsius;
        response.FlightMode = latestRecord.FlightMode;
        response.Armed = latestRecord.Armed;
        response.MissionSequence = latestRecord.MissionId.HasValue ? latestRecord.MissionSequence : null;
        response.SourceTimestamp = latestRecord.SourceTimestamp;
        response.ReceivedAt = latestRecord.ReceivedAt;
        response.IsValid = latestRecord.IsValid;
        if (latestRecord.MissionId == null)
        {
            response.SnapshotKind = response.IsStale ? "Assigned UAV (stale)" : "Assigned UAV";
            return response;
        }
        var execution = await _context.MissionFlightExecutions.AsNoTracking().SingleOrDefaultAsync(e => e.MissionId == missionId, cancellationToken);
        response.ProgressPercent = ExecutionProgress(execution);
        response.ExecutionStartedAt = execution?.StartedAt;
        if (execution != null)
        {
            var plannedCount = JsonSerializer.Deserialize<int[]>(execution.WaypointCommandsJson)?.Length ?? 0;
            if (plannedCount > 0) response.WaypointTotal = plannedCount;
        }
        var aircraft = await _context.UAVs.AsNoTracking().SingleOrDefaultAsync(u => u.Id == latestRecord.UAVId, cancellationToken);
        if (!AltitudeRuleAvailable() || MslAltitude(latestRecord) == null)
            response.DetectionDiagnostics.Add("Altitude detection unavailable: requires MSL telemetry and configured minimum/maximum MSL limits.");
        if (aircraft?.MaxSpeedKmh is not > 0 || latestRecord.Speed == null)
            response.DetectionDiagnostics.Add("Speed detection unavailable: requires measured speed and the UAV maximum speed.");
        if (latestRecord.BatteryLevel == null)
            response.DetectionDiagnostics.Add("Battery detection unavailable: battery percentage is missing.");
        return response;
    }

    public async Task<List<LiveMissionItemResponse>> GetLiveMissionsAsync(
        Guid? currentUserId,
        bool isManager,
        CancellationToken cancellationToken = default)
    {
        var recentCutoff = DateTimeOffset.UtcNow.AddMinutes(-30);

        // Nhiệm vụ đang bay HOẶC vừa có telemetry tươi — loại các trạng thái chưa sẵn sàng hoặc đã kết thúc.
        var query = _context.Missions
            .AsNoTracking()
            .Where(m =>
                m.Status != "Draft" &&
                m.Status != "Rejected" &&
                m.Status != "Completed" &&
                m.Status != "Cancelled" &&
                m.Status != "Aborted" &&
                m.Status != "Failed")
            .Where(m =>
                ActiveMissionStatuses.Contains(m.Status) ||
                _context.TelemetryRecords.Any(t =>
                    t.MissionId == m.Id &&
                    t.IsValid &&
                    t.ReceivedAt >= recentCutoff));

        if (!isManager && currentUserId.HasValue)
        {
            query = query.Where(m => m.CreatedBy == currentUserId.Value);
        }

        var missions = await query
            .OrderByDescending(m => m.CreatedAt)
            .Select(m => new
            {
                m.Id,
                m.Name,
                m.Status,
                m.StartTime,
                m.UAVId,
                m.CreatedBy,
                UavCode = m.UAV != null ? m.UAV.Code : null,
                UavName = m.UAV != null ? m.UAV.Name : null,
                PilotName = m.Creator != null ? m.Creator.FullName ?? m.Creator.Email : null,
                WaypointTotal = m.Waypoints.Count
            })
            .ToListAsync(cancellationToken);

        if (missions.Count == 0)
        {
            return new List<LiveMissionItemResponse>();
        }

        var missionIds = missions.Select(m => m.Id).ToList();

        // Một truy vấn lấy snapshot mới nhất cho cả danh sách — tránh N+1.
        var latestRecords = await _context.TelemetryRecords
            .AsNoTracking()
            .Where(t => t.MissionId != null && missionIds.Contains(t.MissionId.Value) && t.IsValid)
            .Where(t => t.SourceTimestamp == _context.TelemetryRecords
                .Where(inner => inner.MissionId == t.MissionId && inner.IsValid)
                .Max(inner => inner.SourceTimestamp))
            .ToListAsync(cancellationToken);

        var latestByMission = latestRecords
            .GroupBy(t => t.MissionId!.Value)
            .ToDictionary(g => g.Key, g => g.OrderByDescending(x => x.ReceivedAt).First());

        var result = new List<LiveMissionItemResponse>(missions.Count);
        foreach (var mission in missions)
        {
            var item = new LiveMissionItemResponse
            {
                MissionId = mission.Id,
                MissionName = mission.Name,
                MissionStatus = mission.Status,
                StartTime = mission.StartTime,
                UavId = mission.UAVId,
                UavCode = mission.UavCode,
                UavName = mission.UavName,
                PilotId = mission.CreatedBy,
                PilotName = mission.PilotName,
                WaypointTotal = mission.WaypointTotal
            };

            if (latestByMission.TryGetValue(mission.Id, out var latest))
            {
                var ageSeconds = Math.Max((DateTimeOffset.UtcNow - latest.ReceivedAt).TotalSeconds, (DateTimeOffset.UtcNow - latest.SourceTimestamp).TotalSeconds);
                item.DataAgeSeconds = Math.Round(ageSeconds, 1);
                item.LastSeen = latest.ReceivedAt;
                item.ConnectivityStatus = ClassifyConnectivity(ageSeconds);
                item.Latitude = latest.Latitude;
                item.Longitude = latest.Longitude;
                item.AltitudeMeters = latest.Altitude;
                item.GroundSpeedMetersPerSecond = latest.Speed;
                item.HeadingDegrees = latest.HeadingDegrees;
                item.BatteryPercent = latest.BatteryLevel;
                item.BatteryVoltageVolts = latest.BatteryVoltageVolts;
                item.BoardTemperatureCelsius = latest.BoardTemperatureCelsius;
                item.FlightMode = latest.FlightMode;
                item.Armed = latest.Armed;
                item.MissionSequence = latest.MissionSequence;
                var execution = await _context.MissionFlightExecutions.AsNoTracking().SingleOrDefaultAsync(e => e.MissionId == mission.Id, cancellationToken);
                item.ProgressPercent = ExecutionProgress(execution);
                if (execution != null)
                {
                    var plannedCount = JsonSerializer.Deserialize<int[]>(execution.WaypointCommandsJson)?.Length ?? 0;
                    if (plannedCount > 0) item.WaypointTotal = plannedCount;
                }
            }

            result.Add(item);
        }

        return result;
    }

    private async Task<List<Guid>> TryRaiseOperationalIncidentsAsync(
        TelemetryRecord record,
        CancellationToken cancellationToken)
    {
        if (!record.MissionId.HasValue)
        {
            return [];
        }

        var missionId = record.MissionId.Value;
        var raisedIncidentIds = new List<Guid>();

        // Compare the latest reading with the previous valid sample from the same UAV and source.
        var previous = await _context.TelemetryRecords
            .AsNoTracking()
            .Where(x => x.MissionId == missionId && x.UAVId == record.UAVId && x.SourceId == record.SourceId && x.IsValid && x.SourceTimestamp < record.SourceTimestamp)
            .OrderByDescending(x => x.SourceTimestamp)
            .FirstOrDefaultAsync(cancellationToken);

        if (previous != null && record.SourceTimestamp - previous.SourceTimestamp > TimeSpan.FromSeconds(_monitoring.CommunicationLossSeconds)) previous = null;

        // Battery recovery needs an extra margin above the alert threshold to avoid repeated alerts.
        var raised = await EvaluateNumericRuleAsync(
            record, previous, "LowBattery", "Low battery detected",
            _monitoring.LowBatteryCriticalPercent is { } critical && record.BatteryLevel <= critical && previous?.BatteryLevel <= critical ? "Critical" : "Warning",
            record.BatteryLevel, previous?.BatteryLevel,
            value => value < _monitoring.LowBatteryPercent,
            value => value >= _monitoring.LowBatteryPercent + _monitoring.LowBatteryRecoveryMarginPercent,
            $"Battery dropped to {record.BatteryLevel}%.", "LowBattery", _monitoring.LowBatteryPercent,
            cancellationToken);
        if (raised.HasValue) raisedIncidentIds.Add(raised.Value);

        var aircraft = await _context.UAVs.AsNoTracking().SingleAsync(u => u.Id == record.UAVId, cancellationToken);
        // Check altitude against the configured range using altitude measured above sea level.
        if (AltitudeRuleAvailable())
        {
            var minimum = _monitoring.MinimumAltitudeMslMeters!.Value;
            var maximum = _monitoring.MaximumAltitudeMslMeters!.Value;
            raised = await EvaluateNumericRuleAsync(
                record, previous, "AltitudeExceeded", "Altitude outside MSL limits", "Critical",
                MslAltitude(record), previous == null ? null : MslAltitude(previous),
                value => value < minimum || value > maximum,
                value => value >= minimum && value <= maximum,
                $"Altitude {MslAltitude(record)} m MSL is outside [{minimum}, {maximum}] m.",
                "ConfiguredMslRange", (double)maximum, cancellationToken);
            if (raised.HasValue) raisedIncidentIds.Add(raised.Value);
        }
        // Convert the limit stored for this UAV to the same units as the measured ground speed.
        if (aircraft.MaxSpeedKmh is > 0)
        {
            var maximumSpeed = aircraft.MaxSpeedKmh.Value / 3.6m;
            raised = await EvaluateNumericRuleAsync(
                record, previous, "SpeedExceeded", "UAV speed limit exceeded", "Critical",
                record.Speed, previous?.Speed,
                value => value > maximumSpeed, value => value <= maximumSpeed,
                $"Ground speed reached {record.Speed} m/s.", "UavMaximumGroundSpeed",
                (double)maximumSpeed, cancellationToken);
            if (raised.HasValue) raisedIncidentIds.Add(raised.Value);
        }

        if (record.Latitude.HasValue && record.Longitude.HasValue)
        {
            var mission = await _context.Missions.AsNoTracking().Include(m => m.Waypoints)
                .SingleAsync(m => m.Id == missionId, cancellationToken);
            var now = DateTimeOffset.UtcNow;
            var isFlying = mission.Status is "InProgress" or "In Progress" or "Active" or "Flying" or "Executing";
            var withinSchedule = (mission.StartTime == null || mission.StartTime <= now.UtcDateTime || isFlying)
                && (mission.EndTime == null || mission.EndTime > now.UtcDateTime);
            var freshnessWindow = TimeSpan.FromSeconds(Math.Max(15, _monitoring.CommunicationLossSeconds));
            var consecutiveArmed = ActiveMissionStatuses.Contains(mission.Status) && withinSchedule
                && record.Armed == true && previous != null && previous.Armed == true
                && previous.UAVId == record.UAVId && previous.SourceId == record.SourceId
                && previous.Latitude.HasValue && previous.Longitude.HasValue
                && record.SourceTimestamp <= now && now - record.SourceTimestamp <= freshnessWindow
                && record.SourceTimestamp - previous.SourceTimestamp <= freshnessWindow;

            // Use the mission's own fence when available. Otherwise check the operating areas.
            var missionFences = mission.Waypoints.OrderBy(w => w.SequenceOrder).FirstOrDefault()?.Navigation?.MissionFences;
            if (missionFences is { Count: > 0 })
            {
                var eligible = consecutiveArmed && missionFences.All(MissionFenceGeometry.Valid);
                if (eligible)
                {
                    var inside = MissionFenceGeometry.InsideAny(missionFences, record.Latitude.Value, record.Longitude.Value);
                    var previousInside = MissionFenceGeometry.InsideAny(missionFences, previous!.Latitude!.Value, previous.Longitude!.Value);
                    if (!inside && !previousInside)
                    {
                        raised = await RaiseIncidentAsync(record, "GeofenceBreach", "Mission geofence breached", "High",
                            "UAV is outside all permitted areas of this mission.", "MissionGeofenceKeepIn", null, cancellationToken,
                            new { missionFences, automaticFlightRequested = mission.AutomaticFlightRequested, planHash = MissionValidationService.Hash(mission) });
                        if (raised.HasValue) raisedIncidentIds.Add(raised.Value);
                    }
                    else if (inside && previousInside)
                        await _incidentLifecycle.ResolveOpenByRuleAsync(missionId, "GeofenceBreach",
                            "UAV returned inside its mission fence for two consecutive samples.", cancellationToken);
                }
            }
            else
            {
                var geofences = await GetGeofenceSnapshotAsync(cancellationToken);

                var validPolygons = new List<(string Name, List<GeofenceCoordinateResponse> Polygon)>();
                foreach (var geofence in geofences.Where(g => g.RestrictionType == "OperationalBoundary"))
                {
                    var polygon = JsonSerializer.Deserialize<List<GeofenceCoordinateResponse>>(
                        geofence.Coordinates,
                        JsonOptions);

                    if (polygon == null || polygon.Count < 3)
                    {
                        continue;
                    }

                    validPolygons.Add((geofence.Name, polygon));
                }

                // Geofence = vùng được phép bay: ra ngoài TẤT CẢ polygon thì mới coi là vi phạm.
                if (validPolygons.Count > 0)
                {
                    var insideAny = validPolygons.Exists(g =>
                        IsPointInPolygon(
                            (double)record.Latitude.Value,
                            (double)record.Longitude.Value,
                            g.Polygon));

                    var previousInside = previous?.Latitude.HasValue == true && previous.Longitude.HasValue &&
                        validPolygons.Exists(g => IsPointInPolygon(
                            (double)previous.Latitude.Value, (double)previous.Longitude.Value, g.Polygon));

                    if (!insideAny && previous != null && !previousInside)
                    {
                        raised = await RaiseIncidentAsync(
                            record, "GeofenceBreach", "Geofence breach detected", "High",
                            "UAV is outside every configured operating geofence.", "GeofenceKeepIn", null,
                            cancellationToken);
                        if (raised.HasValue) raisedIncidentIds.Add(raised.Value);
                    }
                    else if (insideAny && previousInside)
                        await _incidentLifecycle.ResolveOpenByRuleAsync(
                            missionId, "GeofenceBreach", "UAV returned inside an operating geofence for two consecutive samples.", cancellationToken);
                }
            }

            // Compare two recent GPS samples with the planned route while the flight controller is armed.
            if (consecutiveArmed && mission.Waypoints.Count >= 2)
            {
                var plannedRoute = MissionRouteGeometry.PlanningWaypoints(mission);
                var currentDeviation = MissionRouteGeometry.DistanceToRouteMeters(
                    record.Latitude.Value, record.Longitude.Value, plannedRoute);
                var previousDeviation = MissionRouteGeometry.DistanceToRouteMeters(
                    previous!.Latitude!.Value, previous.Longitude!.Value, plannedRoute);

                // Use the smaller distance so both samples must meet the alert level.
                var effectiveDeviation = Math.Min(currentDeviation.DistanceMeters, previousDeviation.DistanceMeters);
                var severity = MissionRouteGeometry.ClassifyRouteDeviationSeverity(effectiveDeviation);

                if (severity != null)
                {
                    var title = severity == "Critical"
                        ? "Urgent route deviation detected"
                        : "Route deviation detected";
                    var roundedMeters = Math.Round(currentDeviation.DistanceMeters, 1);
                    var description = $"UAV deviated {roundedMeters} m from the planned mission route ({severity} risk).";
                    raised = await RaiseIncidentAsync(
                        record, "RouteDeviation", title, severity, description,
                        "MissionRouteDeviation", 10.0, cancellationToken,
                        new
                        {
                            deviationMeters = Math.Round(currentDeviation.DistanceMeters, 2),
                            previousDeviationMeters = Math.Round(previousDeviation.DistanceMeters, 2),
                            nearestSegmentFrom = currentDeviation.SegmentFrom,
                            nearestSegmentTo = currentDeviation.SegmentTo,
                            severity,
                            automaticFlightRequested = mission.AutomaticFlightRequested
                        });
                    if (raised.HasValue) raisedIncidentIds.Add(raised.Value);
                }
                else if (currentDeviation.DistanceMeters < 10.0 && previousDeviation.DistanceMeters < 10.0)
                {
                    await _incidentLifecycle.ResolveOpenByRuleAsync(
                        missionId, "RouteDeviation",
                        "UAV returned within 10 m of the planned mission route for two consecutive samples.",
                        cancellationToken);
                }
            }
        }

        // Mark communication as recovered after two fresh samples are seen since the incident opened.
        var communicationIncident = await _context.Incidents
            .AsNoTracking()
            .Where(x => x.MissionId == missionId && x.Type == "CommunicationLoss" && x.RecoveredAt == null)
            .OrderByDescending(x => x.CreatedAt)
            .FirstOrDefaultAsync(cancellationToken);
        if (communicationIncident != null && previous != null && previous.ReceivedAt >= communicationIncident.CreatedAt)
            await _incidentLifecycle.ResolveOpenByRuleAsync(
                missionId, "CommunicationLoss", "Telemetry communication recovered with two consecutive samples.", cancellationToken);

        return raisedIncidentIds;
    }

    private async Task<IReadOnlyList<Geofence>> GetGeofenceSnapshotAsync(
        CancellationToken cancellationToken)
    {
        if (_cache is null)
        {
            return await LoadGeofenceSnapshotAsync(cancellationToken);
        }

        if (_cache.TryGetValue(
                GeofenceCacheKeys.Snapshot,
                out IReadOnlyList<Geofence>? cached) && cached is not null)
        {
            return cached;
        }

        await GeofenceCacheLock.WaitAsync(cancellationToken);
        try
        {
            if (_cache.TryGetValue(
                    GeofenceCacheKeys.Snapshot,
                    out cached) && cached is not null)
            {
                return cached;
            }

            var snapshot = await LoadGeofenceSnapshotAsync(cancellationToken);
            _cache.Set(
                GeofenceCacheKeys.Snapshot,
                snapshot,
                GeofenceCacheKeys.SnapshotLifetime);
            return snapshot;
        }
        finally
        {
            GeofenceCacheLock.Release();
        }
    }

    private async Task<IReadOnlyList<Geofence>> LoadGeofenceSnapshotAsync(
        CancellationToken cancellationToken) =>
        await _context.Geofences
            .AsNoTracking()
            .ToListAsync(cancellationToken);

    private async Task TryPublishIncidentNotificationsAsync(
        IReadOnlyCollection<Guid> incidentIds, CancellationToken cancellationToken)
    {
        if (_notificationService is null || incidentIds.Count == 0) return;
        var incidents = await _context.Incidents
            .AsNoTracking()
            .Where(x => incidentIds.Contains(x.Id))
            .Select(x => new { x.Id, x.Type, PilotUserId = x.Mission.CreatedBy })
            .ToListAsync(cancellationToken);
        foreach (var incident in incidents)
        {
            try
            {
                await _notificationService.PublishIncidentRaisedAsync(
                    incident.Id, incident.Type, incident.PilotUserId, cancellationToken);
            }
            catch (Exception exception) when (!cancellationToken.IsCancellationRequested)
            {
                _logger.LogWarning(exception,
                    "Could not publish incident notification for {IncidentId}.", incident.Id);
            }
        }
    }

    private async Task<Guid?> EvaluateNumericRuleAsync(
        TelemetryRecord record,
        TelemetryRecord? previous,
        string type,
        string title,
        string severity,
        decimal? currentValue,
        decimal? previousValue,
        Func<decimal, bool> isViolation,
        Func<decimal, bool> isRecovered,
        string description,
        string appliedRule,
        double? threshold,
        CancellationToken cancellationToken)
    {
        DateTimeOffset Observation(TelemetryRecord sample) => type switch
        {
            "LowBattery" => sample.BatteryObservedAt ?? sample.SourceTimestamp,
            "AltitudeExceeded" => sample.AltitudeObservedAt ?? sample.SourceTimestamp,
            "SpeedExceeded" => sample.SpeedObservedAt ?? sample.SourceTimestamp,
            _ => sample.SourceTimestamp
        };
        // The metric itself needs two fresh readings. A repeated reading can appear in a newer packet.
        if (previous == null || Observation(record) <= Observation(previous) || Observation(record) > DateTimeOffset.UtcNow
            || DateTimeOffset.UtcNow - Observation(previous) > TimeSpan.FromSeconds(_monitoring.CommunicationLossSeconds)) return null;
        if (currentValue.HasValue && previousValue.HasValue &&
            isViolation(currentValue.Value) && isViolation(previousValue.Value))
            return await RaiseIncidentAsync(
                record, type, title, severity, description, appliedRule, threshold, cancellationToken);

        if (currentValue.HasValue && previousValue.HasValue &&
            isRecovered(currentValue.Value) && isRecovered(previousValue.Value))
            await _incidentLifecycle.ResolveOpenByRuleAsync(
                record.MissionId!.Value, type,
                $"{type} condition recovered for two consecutive telemetry samples.", cancellationToken);

        return null;
    }

    private Task<Guid?> RaiseIncidentAsync(
        TelemetryRecord record, string type, string title, string severity, string description,
        string appliedRule, double? threshold, CancellationToken cancellationToken, object? ruleDetails = null)
    {

        // Save the readings, rule, and threshold used when this alert was raised.
        var evidence = JsonSerializer.Serialize(new
        {
            sourceId = record.SourceId,
            latitude = record.Latitude,
            longitude = record.Longitude,
            altitude = record.Altitude,
            altitudeReference = record.AltitudeReference,
            altitudeMslMeters = MslAltitude(record),
            speed = record.Speed,
            headingDegrees = record.HeadingDegrees,
            batteryPercent = record.BatteryLevel,
            batteryVoltageVolts = record.BatteryVoltageVolts,
            boardTemperatureCelsius = record.BoardTemperatureCelsius,
            flightMode = record.FlightMode,
            sourceTimestamp = record.SourceTimestamp,
            receivedAt = record.ReceivedAt,
            appliedRule,
            threshold,
            ruleDetails
        }, JsonOptions);

        return _incidentLifecycle.RaiseIfOpenMissingAsync(new Incident
        {
            Id = Guid.NewGuid(),
            MissionId = record.MissionId!.Value,
            Title = title,
            Description = description,
            Type = type,
            Severity = severity,
            Status = "Open",
            Latitude = record.Latitude,
            Longitude = record.Longitude,
            Evidence = evidence,
            CreatedAt = DateTimeOffset.UtcNow
        }, cancellationToken);
    }

    private void ApplyFreshness(MissionLatestTelemetryResponse response, TelemetryRecord record)
    {
        var ageSeconds = Math.Max((DateTimeOffset.UtcNow - record.ReceivedAt).TotalSeconds, (DateTimeOffset.UtcNow - record.SourceTimestamp).TotalSeconds);
        response.DataAgeSeconds = Math.Round(ageSeconds, 1);
        response.ConnectivityStatus = ClassifyConnectivity(ageSeconds);
        response.IsStale = ageSeconds > StaleAfterSeconds;
        response.SnapshotKind = response.ConnectivityStatus switch
        {
            "Online" => "Latest",
            "Stale" => "Stale",
            _ => "Offline"
        };
    }

    private string ClassifyConnectivity(double ageSeconds) => ageSeconds switch
    {
        <= 0 => "Online",
        _ when ageSeconds <= StaleAfterSeconds => "Online",
        _ when ageSeconds <= OfflineAfterSeconds => "Stale",
        _ => "Offline"
    };

    private int StaleAfterSeconds => Math.Max(1, _monitoring.StaleAfterSeconds);

    private int OfflineAfterSeconds => Math.Max(StaleAfterSeconds + 1, _monitoring.OfflineAfterSeconds);

    private static decimal? MslAltitude(TelemetryRecord record) => record.AltitudeMslMeters
        ?? (string.Equals(record.AltitudeReference, "MSL", StringComparison.OrdinalIgnoreCase) ? record.Altitude : null);

    private async Task LoadRuleSettingsAsync(CancellationToken ct)
    {
        var saved = await _context.MonitoringRuleRevisions.AsNoTracking().OrderByDescending(r => r.CreatedAt)
            .Select(r => r.SettingsJson).FirstOrDefaultAsync(ct);
        if (saved != null) _monitoring = JsonSerializer.Deserialize<TelemetryMonitoringOptions>(saved)!;
    }

    private bool AltitudeRuleAvailable() =>
        _monitoring.MinimumAltitudeMslMeters.HasValue && _monitoring.MaximumAltitudeMslMeters.HasValue
        && _monitoring.MinimumAltitudeMslMeters <= _monitoring.MaximumAltitudeMslMeters;

    private static double? ExecutionProgress(MissionFlightExecution? execution)
    {
        if (execution == null) return null;
        var planned = JsonSerializer.Deserialize<int[]>(execution.WaypointCommandsJson) ?? [];
        var reached = JsonSerializer.Deserialize<int[]>(execution.ReachedCommandsJson) ?? [];
        return planned.Length == 0 ? null : Math.Round(100d * planned.Count(reached.Contains) / planned.Length, 1);
    }

    private static bool IsPointInPolygon(double lat, double lng, List<GeofenceCoordinateResponse> polygon)
    {
        var inside = false;
        for (int i = 0, j = polygon.Count - 1; i < polygon.Count; j = i++)
        {
            var yi = (double)polygon[i].Latitude;
            var xi = (double)polygon[i].Longitude;
            var yj = (double)polygon[j].Latitude;
            var xj = (double)polygon[j].Longitude;

            var intersect = ((yi > lat) != (yj > lat)) &&
                            (lng < (xj - xi) * (lat - yi) / ((yj - yi) == 0 ? double.Epsilon : (yj - yi)) + xi);
            if (intersect)
            {
                inside = !inside;
            }
        }

        return inside;
    }
}
