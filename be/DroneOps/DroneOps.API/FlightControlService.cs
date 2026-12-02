using System.Collections.Concurrent;
using System.Data;
using System.Text.Json;
using DroneOps.Application.Services.Missions;
using DroneOps.Application.Validators.Missions;
using DroneOps.Domain.Entities;
using DroneOps.Persistence.Data;
using Microsoft.EntityFrameworkCore;

namespace DroneOps.API;

public sealed class FlightControlService(AppDbContext db, MissionAutomationService preparation, IConfiguration configuration, TimeProvider? time = null)
{
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);
    private static readonly ConcurrentDictionary<Guid, (string Signature, DateTimeOffset WrittenAt)> FirmwareDefaultsCache = new();
    private bool Enabled => configuration.GetValue<bool>("FlightExecution:Enabled");
    private DateTimeOffset Now => (time ?? TimeProvider.System).GetUtcNow();

    public Task<object> ReadAsync(Guid id, Guid actor, bool presence, CancellationToken ct) => Locked(id, actor, async (mission, row, state) =>
    {
        var now = Now;
        if (presence)
        {
            row.LastPresenceAt = now;
            state.PilotAt = now;
        }
        if (!mission.AutomaticFlightRequested)
        {
            var execution = await db.MissionFlightExecutions.AsNoTracking().SingleOrDefaultAsync(e => e.MissionId == id, ct);
            var conn = await db.DroneConnections.AsNoTracking()
                .Where(c => c.MissionId == id && c.UavId == mission.UAVId && c.OwnerId == actor
                    && c.PairedAt != null && c.RevokedAt == null && c.ExpiresAt > now)
                .OrderByDescending(c => c.CreatedAt).FirstOrDefaultAsync(ct);
            var droneBoundOnline = conn != null && (conn.LastGatewayAt >= now.AddSeconds(-30) || conn.LastSampleAt >= now.AddSeconds(-30));
            var latestSample = await db.TelemetryRecords.AsNoTracking()
                .Where(t => t.MissionId == id && t.UAVId == mission.UAVId && t.IsValid
                    && t.SourceTimestamp >= now.AddSeconds(-15) && t.SourceTimestamp <= now.AddSeconds(5)
                    && t.ReceivedAt >= now.AddSeconds(-15) && t.ReceivedAt <= now.AddSeconds(5))
                .OrderByDescending(t => t.SourceTimestamp).FirstOrDefaultAsync(ct);
            var armed = state.Fresh(now) ? state.Evidence?.Armed : latestSample?.Armed;
            var landedState = state.Fresh(now) ? state.Evidence?.LandedState : null;
            return new
            {
                automatic = false,
                enabled = Enabled,
                serverNow = now,
                missionStatus = mission.Status,
                scheduledAt = mission.StartTime.HasValue ? new DateTimeOffset(DateTime.SpecifyKind(mission.StartTime.Value, DateTimeKind.Utc)) : (DateTimeOffset?)null,
                endsAt = mission.EndTime.HasValue ? new DateTimeOffset(DateTime.SpecifyKind(mission.EndTime.Value, DateTimeKind.Utc)) : (DateTimeOffset?)null,
                actualStartedAt = execution?.StartedAt ?? state.ManualStartedAt,
                actualEndedAt = execution?.CompletedAt,
                droneConnected = droneBoundOnline,
                manualStarted = state.ManualStarted || execution != null,
                sawArmedAfterStart = state.SawArmedAfterStart,
                stage = state.Stage,
                message = state.Message,
                armed,
                onGround = state.OnGround(now),
                landedState,
                navigationReady = state.Fresh(now) ? state.Evidence?.NavigationReady : null,
                preArmReady = state.Fresh(now) ? state.Evidence?.PreArmReady : null,
                homeLatitudeDegrees = state.Fresh(now) ? state.Evidence?.HomeLatitudeDegrees : null,
                homeLongitudeDegrees = state.Fresh(now) ? state.Evidence?.HomeLongitudeDegrees : null,
                homeAltitudeMslMeters = state.Fresh(now) ? state.Evidence?.HomeAltitudeMslMeters : null,
                canManualStart = mission.Status == "Approved" && droneBoundOnline && (mission.EndTime is null || now.UtcDateTime < mission.EndTime.Value),
                canEndMission = mission.Status is "InProgress" or "In Progress"
            };
        }
        var ready = await preparation.ReadAsync(mission, row, ct);
        state.Tick(now, Authorized(ready, now) && Enabled && EnvelopeVerified(state));
        var sample = ready.DroneConnected && state.Fresh(now)
            ? await db.TelemetryRecords.AsNoTracking().Where(t => t.MissionId == id && t.UAVId == mission.UAVId && t.IsValid
                && t.SourceTimestamp >= now.AddSeconds(-15) && t.SourceTimestamp <= now && t.ReceivedAt >= now.AddSeconds(-15) && t.ReceivedAt <= now)
                .OrderByDescending(t => t.SourceTimestamp).FirstOrDefaultAsync(ct) : null;
        var autoExecution = await db.MissionFlightExecutions.AsNoTracking().SingleOrDefaultAsync(e => e.MissionId == id, ct);
        return View(mission, state, ready, now, sample, autoExecution);
    }, ct, allowObservedOnly: true, lockAircraft: false);

    public Task<object> ConfigureAsync(Guid id, Guid actor, string hash, MissionCompileOptions options, CancellationToken ct) => Locked(id, actor, async (mission, row, state) =>
    {
        if (mission.Status != "Approved" || state.DispatchAttemptedAt != null)
            throw new InvalidOperationException("Execution settings are frozen once dispatch has been attempted.");
        if (state.Stage is "Arming" or "Countdown" or "Starting" or "AwaitingFlight" or "Running" or "Disarming" || state.Evidence?.Armed == true)
            throw new InvalidOperationException("Mission settings cannot change while an aircraft command or armed flight is active.");
        var compiled = MissionCommandCompiler.Compile(mission, options, state.Evidence?.FirmwareParameters);
        if (mission.EndTime is not { } end || end <= Now.UtcDateTime) throw new InvalidOperationException("The mission has ended.");
        if (hash != compiled.SourcePlanHash) throw new InvalidOperationException("The mission changed. Refresh and review it again.");
        if (!compiled.CanEncode) throw new InvalidOperationException(string.Join(" ", compiled.Errors));
        if (compiled.Items.Count > 500) throw new InvalidOperationException("The experimental FC uploader supports at most 500 compiled mission items.");
        state.Cancel("Mission settings changed.");
        state.WaypointCommands = compiled.WaypointCommands?.ToList() ?? [];
        state.Options = options; state.PlanHash = compiled.SourcePlanHash; state.CompiledHash = compiled.CompiledMissionHash;
        state.UploadVerified = false; state.Stage = "AwaitingGateway"; state.Message = "Waiting for the bound FC to connect, disarmed and on the ground, for upload.";
        row.ConfirmedAt = null; row.ConfirmedPlanHash = null; row.ConnectionId = null;
        return View(mission, state, await preparation.ReadAsync(id, actor, ct), Now);
    }, ct);

    public Task<object> ActAsync(Guid id, Guid actor, string action, Guid operationId, string hash, CancellationToken ct) => Locked(id, actor, async (mission, row, state) =>
    {
        var now = Now;
        var ready = await preparation.ReadAsync(id, actor, ct);
        if (operationId == Guid.Empty) throw new InvalidOperationException("An operation ID is required.");
        if (state.Commands.Any(c => c.Id == operationId)) return View(mission, state, ready, now);
        state.Tick(now, Authorized(ready, now) && Enabled && EnvelopeVerified(state));
        if (!Enabled) throw new InvalidOperationException("Aircraft commands are disabled. Enable FlightExecution:Enabled on the backend and --enable-flight-control on the gateway.");
        if (action == "Upload" && hash != state.CompiledHash) throw new InvalidOperationException("The FC plan changed. Refresh and review again.");
        if (!state.OnGround(now))
            throw new InvalidOperationException(action == "Disarm"
                ? "Drone is not on the ground. In-air DISARM is blocked — land the drone before disarming."
                : "Fresh FC ON_GROUND state is required.");
        if (action == "Upload")
        {
            if (!CanUpload(mission, state, ready, now))
                throw new InvalidOperationException("Upload requires an approved mission, fresh disarmed FC on the ground, verified FC limits, and no pending command.");
            state.Queue("Upload", now, operationId);
            return View(mission, state, ready, now);
        }
        if (action == "Arm")
        {
            if (!CanArmTest(mission, state, ready, now))
                throw new InvalidOperationException("ARM on ground requires a connected disarmed FC on the ground with passing FC pre-arm checks.");
            row.LastPresenceAt = now;
            state.PilotAt = now;
            state.Queue("ArmTest", now, operationId);
            return View(mission, state, ready, now);
        }
        else if (action == "Disarm")
        {
            if (state.Stage is "Starting" or "Running" or "Landing" || state.Evidence?.Armed != true)
                throw new InvalidOperationException("DISARM is available only while FC reports armed on the ground, before mission start.");
            if (state.Stage is "Arming" or "Countdown")
                state.Cancel("Pilot requested DISARM.");
            row.LastPresenceAt = now;
            state.PilotAt = now;
        }
        else throw new InvalidOperationException("Unsupported aircraft action.");
        state.Queue(action, now, operationId);
        return View(mission, state, ready, now);
    }, ct);

    public Task<object> StartManualMissionAsync(Guid id, Guid actor, CancellationToken ct) => Locked(id, actor, async (mission, row, state) =>
    {
        var now = Now;
        if (mission.AutomaticFlightRequested)
            throw new InvalidOperationException("Use ARM & START MISSION for automatic flights.");
        var existing = await db.MissionFlightExecutions.SingleOrDefaultAsync(e => e.MissionId == id, ct);
        if (mission.Status is "InProgress" or "In Progress" && existing != null && existing.CompletedAt == null)
        {
            return new { started = true, missionStatus = mission.Status, startedAt = existing.StartedAt, stage = state.Stage, message = state.Message };
        }
        if (mission.Status != "Approved")
            throw new InvalidOperationException("Only an approved manual mission can be started.");
        if (mission.EndTime is { } plannedEnd && now.UtcDateTime >= plannedEnd)
            throw new InvalidOperationException("The planned flight window has ended.");
        if (await db.MissionUpdateRequests.AsNoTracking().AnyAsync(r => r.MissionId == id && r.Status == "Pending", ct))
            throw new InvalidOperationException("A pending mission change must be reviewed before starting.");
        var eligibilityBlock = await FlightEligibility.BlockingReasonAsync(db, mission, ct);
        if (eligibilityBlock is not null)
            throw new InvalidOperationException(eligibilityBlock);
        var connection = await db.DroneConnections.AsNoTracking()
            .Where(c => c.MissionId == id && c.UavId == mission.UAVId && c.OwnerId == actor
                && c.PairedAt != null && c.RevokedAt == null && c.ExpiresAt > now)
            .OrderByDescending(c => c.CreatedAt).FirstOrDefaultAsync(ct);
        if (connection == null || (connection.LastGatewayAt < now.AddSeconds(-30) && connection.LastSampleAt < now.AddSeconds(-30)))
            throw new InvalidOperationException("Connect the assigned drone to this mission before starting.");
        if (await db.MissionFlightExecutions.AnyAsync(e => e.UavId == connection.UavId && e.CompletedAt == null && e.MissionId != id, ct))
            throw new InvalidOperationException("Aircraft already has an active execution.");
        var approvedPlanJson = JsonSerializer.Serialize(MissionPlans.Dto(mission), Json);
        if (existing == null)
        {
            mission.StartTime = now.UtcDateTime;
        }
        var execution = existing ?? new MissionFlightExecution
        {
            MissionId = mission.Id,
            UavId = connection.UavId,
            ConnectionId = connection.Id,
            PlanHash = MissionValidationService.Hash(mission),
            CompiledHash = "",
            ApprovedPlanJson = approvedPlanJson,
            WaypointCommandsJson = "[]",
            ReachedCommandsJson = "[]",
            StartedAt = now
        };
        if (existing == null) db.MissionFlightExecutions.Add(execution);
        mission.Status = "InProgress";
        state.ConnectionId = connection.Id;
        state.ManualStarted = true;
        state.ManualStartedAt = now;
        state.FlightObservedAt = now;
        state.SawArmedAfterStart = state.Fresh(now) && state.Evidence?.Armed == true;
        state.LandedSamples = 0;
        state.FirstLandedObservedAt = null;
        state.Stage = "Running";
        state.Message = "Manual mission started. Land and disarm the drone, then click End Mission to finish.";
        return new { started = true, missionStatus = mission.Status, startedAt = execution.StartedAt, stage = state.Stage, message = state.Message };
    }, ct, allowObservedOnly: true);

    public Task<object> EndMissionAsync(Guid id, Guid actor, Guid operationId, CancellationToken ct) => Locked(id, actor, async (mission, row, state) =>
    {
        var now = Now;
        if (operationId == Guid.Empty) operationId = Guid.NewGuid();
        var execution = await db.MissionFlightExecutions.SingleOrDefaultAsync(e => e.MissionId == id, ct);

        if (!mission.AutomaticFlightRequested)
        {
            if (mission.Status == "Completed")
                return new { ended = true, missionStatus = mission.Status, completedAt = execution?.CompletedAt, stage = state.Stage, message = state.Message };
            if (mission.Status is not ("InProgress" or "In Progress"))
                throw new InvalidOperationException("Only an in-progress manual mission can be ended.");

            var latestSample = await db.TelemetryRecords.AsNoTracking()
                .Where(t => t.MissionId == id && t.UAVId == mission.UAVId && t.IsValid
                    && t.SourceTimestamp >= now.AddSeconds(-15) && t.SourceTimestamp <= now.AddSeconds(5)
                    && t.ReceivedAt >= now.AddSeconds(-15) && t.ReceivedAt <= now.AddSeconds(5))
                .OrderByDescending(t => t.SourceTimestamp).FirstOrDefaultAsync(ct);
            var isArmed = (state.Fresh(now) && state.Evidence?.Armed == true) || latestSample?.Armed == true;
            if (isArmed)
                throw new InvalidOperationException("The drone is currently ARMED (may still be in flight). Please land and disarm the drone first, then click End Mission again.");

            var completedAt = now;
            if (execution != null && completedAt < execution.StartedAt) completedAt = now;
            if (execution != null)
            {
                execution.CompletedAt = completedAt;
                execution.Outcome = "Completed";
            }
            mission.Status = "Completed";
            mission.EndTime = completedAt.UtcDateTime;
            state.Stage = "Completed";
            state.Message = "Manual mission completed after drone disarm.";
            if (!await db.FlightCompletionEvents.AnyAsync(e => e.MissionId == mission.Id && e.IsTrusted, ct))
            {
                var sourceId = state.ConnectionId.HasValue ? $"gateway-{state.ConnectionId.Value:N}" : $"pilot-{actor:N}";
                var uavId = execution?.UavId ?? mission.UAVId ?? throw new InvalidOperationException("Mission has no assigned UAV.");
                db.FlightCompletionEvents.Add(new FlightCompletionEvent
                {
                    Id = Guid.NewGuid(),
                    MissionId = mission.Id,
                    UAVId = uavId,
                    SourceId = sourceId,
                    IdempotencyKey = $"manual-end:{mission.Id:N}",
                    EventType = "MISSION_COMPLETED",
                    CompletedAt = completedAt,
                    ReceivedAt = now,
                    IsTrusted = true,
                    Evidence = JsonSerializer.Serialize(new { manualEnd = true, sawArmedAfterStart = state.SawArmedAfterStart, armed = false }, Json)
                });
                db.PostFlightReports.Add(new PostFlightReport
                {
                    Id = Guid.NewGuid(),
                    MissionId = mission.Id,
                    Status = "Completed",
                    GenerationStatus = "Queued",
                    CoveredTelemetryFrom = execution?.StartedAt ?? state.ManualStartedAt ?? completedAt,
                    CoveredTelemetryThrough = completedAt,
                    CreatedAt = now,
                    GenerationReason = "Manual mission completed after disarm"
                });
            }
            return new { ended = true, missionStatus = mission.Status, completedAt, stage = state.Stage, message = state.Message };
        }

        // Automatic mission: send nearest-waypoint hover & LAND command via Jetson/gateway to FC.
        if (mission.Status is "Completed" or "Aborted")
            return View(mission, state, await preparation.ReadAsync(mission, row, ct), now, null, execution);
        if (!Enabled)
            throw new InvalidOperationException("Aircraft commands are disabled. Enable FlightExecution:Enabled on the backend and --enable-flight-control on the gateway.");
        if (state.Commands.Any(c => c.Id == operationId))
            return View(mission, state, await preparation.ReadAsync(mission, row, ct), now, null, execution);
        var ready = await preparation.ReadAsync(mission, row, ct);
        var sample = await db.TelemetryRecords.AsNoTracking()
            .Where(t => t.MissionId == id && t.UAVId == mission.UAVId && t.IsValid && t.Latitude != null && t.Longitude != null)
            .OrderByDescending(t => t.SourceTimestamp).FirstOrDefaultAsync(ct);

        var waypoints = mission.Waypoints.OrderBy(w => w.SequenceOrder).ToList();
        if (waypoints.Count == 0)
            throw new InvalidOperationException("Mission has no waypoints to select a nearest landing point.");

        var nearest = waypoints[0];
        if (sample?.Latitude is { } lat && sample.Longitude is { } lon)
        {
            nearest = waypoints.MinBy(w => MissionRouteGeometry.DistanceMeters(lat, lon, w.Latitude, w.Longitude))!;
        }
        else if (state.Evidence?.HomeLatitudeDegrees is { } homeLat && state.Evidence.HomeLongitudeDegrees is { } homeLon)
        {
            nearest = waypoints.MinBy(w => MissionRouteGeometry.DistanceMeters(homeLat, homeLon, w.Latitude, w.Longitude))!;
        }

        var targetAlt = (double)(nearest.Altitude > 0 ? nearest.Altitude : (sample?.Altitude ?? 10m));
        state.LandTarget = new LandTarget((double)nearest.Latitude, (double)nearest.Longitude, targetAlt, HoverSeconds: 5, WaypointSequence: nearest.SequenceOrder);
        if (state.Pending is { Action: not "LandAtWaypoint" } pending)
        {
            pending.Result = pending.DeliveredAt == null ? "Cancelled" : "Unknown";
        }
        row.LastPresenceAt = now;
        state.PilotAt = now;
        if (state.Pending == null)
        {
            state.Queue("LandAtWaypoint", now, operationId);
            state.Message = $"Nearest-waypoint landing requested: flying to WP{nearest.SequenceOrder}, hovering 5s, then switching to LAND mode.";
        }
        return View(mission, state, ready, now, sample, execution);
    }, ct, allowObservedOnly: true);

    public async Task<object> StartMissionAsync(Guid id, Guid actor, Guid operationId, string hash, CancellationToken ct)
    {
        if (operationId == Guid.Empty) throw new InvalidOperationException("An operation ID is required.");
        if (!Enabled) throw new InvalidOperationException("Aircraft commands are disabled. Enable FlightExecution:Enabled on the backend and --enable-flight-control on the gateway.");
        var preflight = await preparation.RevalidatePreflightAsync(id, actor, ct);
        if (!preflight.IsValid || preflight.Error || preflight.Stale || preflight.Incomplete)
            throw new InvalidOperationException("Preflight did not pass: " + preflight.Message);
        return await Locked(id, actor, async (mission, row, state) =>
        {
            var now = Now;
            row.LastPresenceAt = now;
            state.PilotAt = now;
            var ready = await preparation.ReadAsync(mission, row, ct);
            if (state.StartOperationId == operationId || state.Commands.Any(c => c.Id == operationId))
                return View(mission, state, ready, now);
            state.Tick(now, Authorized(ready, now) && Enabled && EnvelopeVerified(state));
            if (hash != state.CompiledHash)
                throw new InvalidOperationException("The FC plan changed. Refresh and review again.");
            if (state.DispatchAttemptedAt != null)
            {
                if (!state.OnGround(now) || state.Evidence?.Armed != false || state.Pending != null
                    || state.Stage is "Arming" or "Countdown" or "Starting" or "AwaitingFlight" or "Running" or "Completed" or "Aborted")
                    throw new InvalidOperationException("Dispatch has already been attempted for this mission.");
                state.DispatchAttemptedAt = null;
                state.DispatchDeadline = null;
                state.DispatchId = null;
            }
            if (await db.MissionUpdateRequests.AsNoTracking().AnyAsync(r => r.MissionId == id && r.Status == "Pending", ct))
                throw new InvalidOperationException("A pending mission change must be reviewed before starting.");
            var eligibilityBlock = await FlightEligibility.BlockingReasonAsync(db, mission, ct);
            if (eligibilityBlock is not null)
                throw new InvalidOperationException(eligibilityBlock);
            if (!CanStart(mission, state, ready, now))
                throw new InvalidOperationException("Start Mission requires an approved mission before planned end time, fresh bound FC on the ground, verified FC flight limits, and passing FC pre-arm checks.");
            state.ApprovedPlanJson ??= JsonSerializer.Serialize(MissionPlans.Dto(mission), Json);
            mission.StartTime = now.UtcDateTime;
            var updatedPlanHash = MissionValidationService.Hash(mission);
            await db.MissionValidationRuns.Where(r => r.Id == preflight.Id)
                .ExecuteUpdateAsync(r => r.SetProperty(x => x.PlanHash, updatedPlanHash), ct);
            var recompiled = MissionCommandCompiler.Compile(mission, state.Options!, state.Evidence?.FirmwareParameters);
            if (!recompiled.CanEncode || recompiled.CompiledMissionHash == null)
                throw new InvalidOperationException(string.Join(" ", recompiled.Errors));
            var compiledHashChanged = recompiled.CompiledMissionHash != state.CompiledHash;
            state.PlanHash = recompiled.SourcePlanHash;
            state.CompiledHash = recompiled.CompiledMissionHash;
            state.WaypointCommands = recompiled.WaypointCommands?.ToList() ?? [];
            if (compiledHashChanged) state.UploadVerified = false;
            row.ConfirmedAt = now;
            row.ConfirmedPlanHash = updatedPlanHash;
            row.ConnectionId = state.ConnectionId;
            state.StartRequestedAt = now;
            state.StartOperationId = operationId;
            await db.SaveChangesAsync(ct);
            ready = await preparation.ReadAsync(mission, row, ct);
            if (compiledHashChanged)
            {
                state.Stage = "AwaitingFcProfile";
                state.Message = "Start Mission requested: start time updated; verifying FC flight limits and uploading mission before ARM.";
            }
            else if (!state.UploadVerified)
            {
                state.Queue("Upload", now);
                state.Message = "Start Mission requested: uploading verified mission to FC before ARM.";
            }
            else
            {
                Dispatch(mission, state, ready, now, operationId);
            }
            return View(mission, state, ready, now);
        }, ct);
    }

    // Invoked only after the existing gateway token + hardware UID validation.
    public async Task<object> PollAsync(Guid connectionId, FlightControllerEvidence evidence, FlightControlReport? report, CancellationToken ct)
    {
        var connection = await db.DroneConnections.AsNoTracking().SingleAsync(c => c.Id == connectionId, ct);
        var observedNow = Now;
        if (connection.RevokedAt != null || connection.ExpiresAt <= observedNow)
            throw new InvalidOperationException("Connection is no longer eligible for telemetry.");
        // Parameter discovery is useful for manual missions too. Keep it outside
        // the automatic-execution lock, after gateway identity validation.
        if (evidence.FirmwareParameters is { } candidate && (candidate.Values == null || candidate.Values.Count > 64
            || string.IsNullOrWhiteSpace(candidate.FirmwareVersion) || candidate.FirmwareVersion.Length > 64
            || candidate.ObservedAtUtc > observedNow.AddSeconds(2) || candidate.ObservedAtUtc < observedNow.AddMinutes(-1)))
            evidence = evidence with { FirmwareParameters = null };
        if (evidence.FirmwareParameters is { } snapshot && snapshot.ObservedAtUtc <= observedNow.AddSeconds(2)
            && snapshot.ObservedAtUtc >= observedNow.AddMinutes(-1) && snapshot.Values.Count <= 64)
        {
            var signature = snapshot.FirmwareVersion + "|" + string.Join(",", snapshot.Values.OrderBy(kv => kv.Key, StringComparer.Ordinal).Select(kv => $"{kv.Key}={kv.Value:G9}"));
            if (!FirmwareDefaultsCache.TryGetValue(connection.UavId, out var cached)
                || cached.Signature != signature
                || observedNow - cached.WrittenAt >= TimeSpan.FromMinutes(5))
            {
                var trustedSnapshot = snapshot with { HardwareIdentity = connection.HardwareIdentity, Source = "FC MAVLink (planning cache; reverify before ARM)" };
                var cachedJson = JsonSerializer.Serialize(trustedSnapshot, Json);
                await db.UAVs.Where(u => u.Id == connection.UavId).ExecuteUpdateAsync(u => u.SetProperty(x => x.FirmwareNavigationDefaultsJson, cachedJson), ct);
                FirmwareDefaultsCache[connection.UavId] = (signature, observedNow);
            }
        }
        if (connection.MissionId is not Guid missionId) return new { enabled = false };
        return await Locked(missionId, connection.OwnerId, async (mission, row, state) =>
        {
            var now = Now;
            if (mission.UAVId != connection.UavId || connection.RevokedAt != null || connection.ExpiresAt <= now)
                throw new InvalidOperationException("Connection is no longer eligible for flight control.");
            if (evidence.GatewayInstance == Guid.Empty) throw new InvalidOperationException("Gateway instance is required.");
            if (!mission.AutomaticFlightRequested)
            {
                state.ConnectionId = connectionId; state.GatewayInstance = evidence.GatewayInstance;
                state.Evidence = evidence; state.EvidenceAt = now;
                await ReconcileObservedAsync(mission, connection, state, evidence, now, ct);
                return new { enabled = false, serverNow = now, missionId = mission.Id, connectionId,
                    stage = state.Stage, leaseSeconds = 0 };
            }
            var currentPlanHash = MissionValidationService.Hash(mission);
            if (mission.Status is not ("Completed" or "Aborted") && (state.ConnectionId != connectionId || state.GatewayInstance != evidence.GatewayInstance || state.PlanHash != currentPlanHash))
            {
                state.Cancel("Gateway, connection or mission changed. Confirm again after verification.");
                state.UploadVerified = false; state.ConnectionId = connectionId; state.GatewayInstance = evidence.GatewayInstance;
                if (state.PlanHash != currentPlanHash)
                {
                    state.PlanHash = null;
                    state.CompiledHash = null;
                }
                row.ConfirmedAt = null; row.ConfirmedPlanHash = null; row.ConnectionId = null;
            }
            state.Evidence = evidence; state.EvidenceAt = now;
            // Resolve optional authoring data after connection, not by asking the
            // pilot to invent autopilot parameters or a remote landing elevation.
            var landingGround = mission.Waypoints.OrderBy(w => w.SequenceOrder).LastOrDefault()?.Navigation?.LandingGroundAltitudeMeters;
            if (mission.Status == "Approved" && (state.Options == null || state.PlanHash != currentPlanHash) && evidence.Firmware is "ArduPilot" or "PX4" && evidence.Armed == false
                && evidence.LandedState == 1 && (evidence.Firmware == "ArduPilot" || landingGround != null))
            {
                var automaticOptions = state.Options ?? new MissionCompileOptions(evidence.Firmware, YawPolicy: "Autopilot", LandingGroundAltitudeMeters: landingGround,
                    ConfigureRecovery: configuration.GetValue<bool>("FlightExecution:ConfigureRecovery"));
                var resolved = MissionCommandCompiler.Compile(mission, automaticOptions, evidence.FirmwareParameters);
                if (resolved.CanEncode)
                {
                    state.WaypointCommands = resolved.WaypointCommands?.ToList() ?? [];
                    state.Options = automaticOptions; state.PlanHash = resolved.SourcePlanHash; state.CompiledHash = resolved.CompiledMissionHash;
                    state.UploadVerified = false; state.Stage = "AwaitingGateway";
                    state.Message = "Approved waypoint route resolved; waiting for FC flight-limit verification.";
                    row.ConfirmedAt = null; row.ConfirmedPlanHash = null; row.ConnectionId = null;
                }
            }
            var ready = await preparation.ReadAsync(mission, row, ct);
            var authorized = Authorized(ready, now) && Enabled && EnvelopeVerified(state) && row.ConfirmedPlanHash == ready.PlanHash && row.ConnectionId == connectionId;
            state.Tick(now, authorized);
            if (report != null) state.Complete(report.CommandId, report.Succeeded, report.UploadedHash, now);
            await ReconcileAsync(mission, connection, state, evidence, now, ct);
            // Cancellation/expiry never becomes a new upload/start automatically.
            var compiled = state.Options == null ? null : MissionCommandCompiler.Compile(mission, state.Options, evidence.FirmwareParameters);
            var compatible = compiled?.CanEncode == true && compiled.CompiledMissionHash == state.CompiledHash
                && evidence.Firmware == state.Options?.FirmwareTarget;
            if (state.UploadVerified && evidence.UploadedHash != state.CompiledHash)
            {
                state.Cancel("FC mission verification was lost."); state.UploadVerified = false;
            }
            if (Enabled && compatible && !EnvelopeVerified(state) && !state.UploadVerified && state.Pending == null)
            {
                state.Stage = "AwaitingFcProfile";
                state.Message = evidence.FcProfileError ?? "Waiting for the gateway to apply and read back this exact FC operating envelope.";
            }
            if (mission.Status == "Approved" && Enabled && now >= ready.ScheduledAt && now < ready.EndsAt && compatible && EnvelopeVerified(state) && !state.UploadVerified && state.Pending == null && state.OnGround(now)
                && evidence.Armed == false && state.Stage is "AwaitingGateway" or "AwaitingFcProfile" or "NeedsPlan" or "Cancelled")
                state.Queue("Upload", now);
            else if (mission.Status == "Approved" && Enabled && now < ready.ScheduledAt && compatible && EnvelopeVerified(state) && !state.UploadVerified && state.Pending == null && state.OnGround(now)
                && evidence.Armed == false && state.Stage is "AwaitingGateway" or "AwaitingFcProfile" or "NeedsPlan")
            {
                state.Message = "FC flight limits verified. Click START MISSION to upload and start early, or wait for scheduled start time.";
            }
            if (mission.Status == "Approved" && state.DispatchAttemptedAt == null
                && (state.StartRequestedAt != null || (now >= ready.ScheduledAt && ready.ReadinessConfirmed)))
                Dispatch(mission, state, ready, now, state.StartOperationId);
            if (state.Stage == "Countdown" && now < state.DispatchDeadline && authorized && compatible && state.UploadVerified
                && state.LaunchAt is { } launch && now >= launch && state.Pending == null)
            {
                var startCommand = state.Queue("Start", now);
                if (startCommand.ExpiresAt > state.DispatchDeadline!.Value) startCommand.ExpiresAt = state.DispatchDeadline.Value;
            }
            FlightControlCommand? outgoing = null;
            if (state.Pending is { DeliveredAt: null } pending)
            {
                // Mark before writing to the socket. A lost response has an unknown outcome,
                // never a replayable command. Start also requires a current pilot lease.
                if (pending.Action is "Arm" or "Start" && (!authorized || !state.PilotPresent(now) || !compatible)) state.Cancel("Command authorization expired.");
                else if (pending.Action == "ArmTest" && (!Enabled || !state.PilotPresent(now) || !ready.OperatorOnline || !state.OnGround(now))) state.Cancel("Ground ARM test authorization expired.");
                else if (pending.Action == "LandAtWaypoint" && !Enabled) state.Cancel("Aircraft commands are disabled.");
                else { pending.DeliveredAt = now; outgoing = pending; }
            }
            var leaseActive = Enabled && (state.Stage is "Running" or "Landing" || now < ready.EndsAt)
                && (state.Stage is "Running" or "AwaitingFlight" or "Landing" || state.Stage is not ("Arming" or "ArmingTest" or "Countdown" or "Starting") || state.PilotPresent(now) && ready.OperatorOnline);
            return new { enabled = Enabled, serverNow = now, missionId = mission.Id, connectionId,
                controllerUid = connection.HardwareIdentity, planHash = state.PlanHash, adapterVersion = "arducopter-4.7.1-v1",
                scheduledAtUtc = ready.ScheduledAt, dispatchId = state.DispatchId, leaseSeconds = leaseActive ? 15 : 0, stage = state.Stage, launchAt = state.LaunchAt,
                compiledHash = state.CompiledHash, command = outgoing,
                landTarget = outgoing?.Action == "LandAtWaypoint" ? state.LandTarget : null,
                operatingEnvelope = compiled?.OperationalEnvelope,
                plannedHome = compiled?.PlannedHome,
                requiredEnvelopeHash = state.CompiledHash,
                mission = outgoing?.Action == "Upload" ? compiled : null };
        }, ct, allowObservedOnly: true);
    }

    public async Task DispatchDueAsync(CancellationToken ct)
    {
        if (!Enabled) return;
        var now = Now.UtcDateTime;
        var due = await db.Missions.AsNoTracking().Where(m => m.AutomaticFlightRequested && m.Status == "Approved"
            && m.StartTime <= now && m.EndTime > now).Select(m => new { m.Id, m.CreatedBy }).ToListAsync(ct);
        foreach (var candidate in due)
            await Locked(candidate.Id, candidate.CreatedBy, async (mission, row, state) =>
            {
                var ready = await preparation.ReadAsync(mission, row, ct);
                if (state.DispatchAttemptedAt == null && (state.StartRequestedAt != null || ready.ReadinessConfirmed))
                    Dispatch(mission, state, ready, Now);
                return (object)state.Stage;
            }, ct);
    }

    private void Dispatch(Mission mission, FlightControlState state, FlightPreparation ready, DateTimeOffset now, Guid? operationId = null)
    {
        if (state.DispatchAttemptedAt != null || !CanArm(state, ready, now)) return;
        state.DispatchAttemptedAt = now; state.DispatchDeadline = now.AddSeconds(30) < ready.EndsAt ? now.AddSeconds(30) : ready.EndsAt;
        state.DispatchId = operationId ?? Guid.NewGuid();
        state.ApprovedPlanJson ??= JsonSerializer.Serialize(MissionPlans.Dto(mission), Json);
        var armCommand = state.Queue("Arm", now, state.DispatchId);
        if (armCommand.ExpiresAt > state.DispatchDeadline.Value) armCommand.ExpiresAt = state.DispatchDeadline.Value;
    }

    private async Task ReconcileAsync(Mission mission, DroneConnection connection, FlightControlState state,
        FlightControllerEvidence evidence, DateTimeOffset now, CancellationToken ct)
    {
        var execution = await db.MissionFlightExecutions.SingleOrDefaultAsync(e => e.MissionId == mission.Id, ct);
        if (execution != null && execution.CompletedAt == null && string.IsNullOrEmpty(execution.CompiledHash))
        {
            await ReconcileObservedAsync(mission, connection, state, evidence, now, ct);
            return;
        }
        var started = state.Commands.Any(c => c.Action == "Start" && c.DeliveredAt != null);
        // Connecting or arming on the ground before an explicit Start Mission never auto-starts an automatic mission.
        var bound = state.ConnectionId == connection.Id && state.CompiledHash != null && evidence.UploadedHash == state.CompiledHash;
        if (!bound) return; // Unknown outcome never authorizes another start.
        if (execution == null && started && evidence.Armed == true && evidence.LandedState is 2 or 3 && evidence.MissionMode
            && state.ApprovedPlanJson != null && state.WaypointCommands.Count > 0)
        {
            if (await db.MissionFlightExecutions.AnyAsync(e => e.UavId == connection.UavId && e.CompletedAt == null, ct))
                throw new InvalidOperationException("Aircraft already has an active execution.");
            execution = new MissionFlightExecution { MissionId = mission.Id, UavId = connection.UavId,
                ConnectionId = connection.Id, PlanHash = state.PlanHash!, CompiledHash = state.CompiledHash!,
                ApprovedPlanJson = state.ApprovedPlanJson, WaypointCommandsJson = JsonSerializer.Serialize(state.WaypointCommands),
                StartedAt = now };
            db.MissionFlightExecutions.Add(execution);
            mission.Status = "InProgress"; state.FlightObservedAt = now;
            state.MaxMissionCurrent = evidence.MissionCurrent ?? 0;
            state.Stage = "Running"; state.Message = "Trusted FC evidence confirms in-air mission execution.";
        }
        if (execution == null || execution.CompletedAt != null) return;
        if (evidence.Armed == true && evidence.LandedState is 2 or 3) state.Stage = "Running";
        if (evidence.MissionCurrent is { } currentSeq && currentSeq > state.MaxMissionCurrent)
            state.MaxMissionCurrent = currentSeq;
        var planned = JsonSerializer.Deserialize<int[]>(execution.WaypointCommandsJson)!;
        var reached = (JsonSerializer.Deserialize<int[]>(execution.ReachedCommandsJson) ?? []).ToHashSet();
        var approved = JsonSerializer.Deserialize<DroneOps.Application.DTOs.Request.Missions.CreateMissionRequest>(execution.ApprovedPlanJson, Json);
        var orderedWaypoints = approved?.Waypoints.OrderBy(w => w.SequenceOrder).ToList();
        var startsWithTakeoff = string.Equals(orderedWaypoints?.FirstOrDefault()?.ActionType, "TakeOff", StringComparison.OrdinalIgnoreCase);
        var returnsHome = string.Equals(orderedWaypoints?.LastOrDefault()?.ActionType, "Return", StringComparison.OrdinalIgnoreCase);
        foreach (var seq in evidence.ReachedCommands ?? [])
            if (planned.Contains(seq) && (!returnsHome || seq != planned[^1]) || returnsHome && seq == planned[^1] - 1)
                reached.Add(seq);
        if (evidence.LandedObservedAtUtc is { } observed && observed <= now && now - observed <= TimeSpan.FromSeconds(15)
            && (state.LastTerminalObservationAt == null || observed > state.LastTerminalObservationAt))
        {
            state.LandedSamples = evidence.LandedState == 1 && evidence.Armed == false ? state.LandedSamples + 1 : 0;
            state.LastTerminalObservationAt = observed;
        }
        if (state.LandedSamples >= 2)
        {
            var completed = HasReachedPlannedRoute(planned, reached, evidence.MissionCurrent, state.MaxMissionCurrent,
                evidence.ReachedCommands, startsWithTakeoff, returnsHome);
            if (completed && returnsHome)
            {
                var position = await db.TelemetryRecords.AsNoTracking().Where(t => t.MissionId == mission.Id && t.IsValid
                    && t.SourceTimestamp >= now.AddSeconds(-15) && t.SourceTimestamp <= now.AddSeconds(5)
                    && t.ReceivedAt >= now.AddSeconds(-15) && t.ReceivedAt <= now.AddSeconds(5))
                    .OrderByDescending(t => t.SourceTimestamp).FirstOrDefaultAsync(ct);
                completed = position?.Latitude is { } latitude && position.Longitude is { } longitude
                    && evidence.HomeLatitudeDegrees is { } homeLat && evidence.HomeLongitudeDegrees is { } homeLon
                    && MissionRouteGeometry.DistanceMeters(latitude, longitude, homeLat, homeLon) <= 10;
            }
            if (completed) reached.Add(planned[^1]);
            execution.CompletedAt = now; execution.Outcome = completed ? "Completed" : "Aborted";
            mission.Status = execution.Outcome; mission.EndTime = now.UtcDateTime; state.Stage = execution.Outcome;
            state.Message = completed ? "The verified waypoint route finished and FC confirmed landing." : "Flight landed before all planned waypoints were confirmed; partial evidence retained.";
            if (!await db.FlightCompletionEvents.AnyAsync(e => e.MissionId == mission.Id && e.IsTrusted, ct))
            {
                db.FlightCompletionEvents.Add(new FlightCompletionEvent { Id = Guid.NewGuid(), MissionId = mission.Id,
                    UAVId = connection.UavId, SourceId = $"gateway-{connection.Id:N}",
                    IdempotencyKey = $"execution-terminal:{mission.Id:N}", EventType = completed ? "MISSION_COMPLETED" : "MISSION_ABORTED",
                    CompletedAt = now, ReceivedAt = now, IsTrusted = true,
                    Evidence = JsonSerializer.Serialize(new { state.DispatchId, execution.CompiledHash, landedState = evidence.LandedState, evidence.Armed, reached, evidence.MissionCurrent, state.MaxMissionCurrent }, Json) });
                db.PostFlightReports.Add(new PostFlightReport { Id = Guid.NewGuid(), MissionId = mission.Id,
                    Status = execution.Outcome, GenerationStatus = "Queued", CoveredTelemetryFrom = execution.StartedAt,
                    CoveredTelemetryThrough = now, CreatedAt = now, GenerationReason = "Trusted FC terminal observation" });
            }
        }
        execution.ReachedCommandsJson = JsonSerializer.Serialize(reached.Order().ToArray());
    }

    public static bool HasReachedPlannedRoute(int[] planned, IReadOnlySet<int> reached, int? missionCurrent,
        int maxMissionCurrent, IReadOnlyCollection<int>? latestReached, bool startsWithTakeoff, bool returnsHome)
    {
        if (planned.Length == 0) return false;
        // ArduCopter does not always emit MISSION_ITEM_REACHED for NAV_TAKEOFF (planned[0])
        // and resets MISSION_CURRENT to 0 after RTL lands and disarms.
        var requiredBeforeTerminal = startsWithTakeoff ? planned.Skip(1).SkipLast(1) : planned.SkipLast(1);
        var allBeforeLand = requiredBeforeTerminal.All(reached.Contains);
        var terminalSeq = planned[^1];
        var atTerminal = (missionCurrent ?? 0) >= terminalSeq || maxMissionCurrent >= terminalSeq;
        if (returnsHome)
        {
            var arrivalSeq = terminalSeq - 1;
            return allBeforeLand
                && reached.Contains(arrivalSeq)
                && (atTerminal || (latestReached?.Contains(terminalSeq) ?? false) || maxMissionCurrent >= arrivalSeq);
        }
        return allBeforeLand && (atTerminal || reached.Contains(terminalSeq));
    }

    private async Task ReconcileObservedAsync(Mission mission, DroneConnection connection, FlightControlState state,
        FlightControllerEvidence evidence, DateTimeOffset now, CancellationToken ct)
    {
        var execution = await db.MissionFlightExecutions.SingleOrDefaultAsync(e => e.MissionId == mission.Id, ct);
        TelemetryRecord? freshSample = null;
        if (evidence.LandedState is null or 0)
        {
            freshSample = await db.TelemetryRecords.AsNoTracking()
                .Where(t => t.MissionId == mission.Id && t.UAVId == connection.UavId && t.IsValid
                    && t.SourceTimestamp >= now.AddSeconds(-15) && t.SourceTimestamp <= now.AddSeconds(5)
                    && t.ReceivedAt >= now.AddSeconds(-15) && t.ReceivedAt <= now.AddSeconds(5))
                .OrderByDescending(t => t.SourceTimestamp)
                .FirstOrDefaultAsync(ct);
        }
        var airborne = evidence.Armed == true && (evidence.LandedState is 2 or 3
            || (evidence.LandedState is null or 0 && freshSample?.Armed == true && freshSample.Altitude is >= 1.5m));
        // Connecting or arming on the ground never auto-starts a mission; an explicit Start Mission is required first.
        if (execution == null || execution.CompletedAt != null || !string.IsNullOrEmpty(execution.CompiledHash)) return;
        if (evidence.Armed == true || freshSample?.Armed == true)
            state.SawArmedAfterStart = true;
        if (airborne)
        {
            state.Stage = "Running";
            state.LandedSamples = 0;
            state.FirstLandedObservedAt = null;
        }
        if (!state.SawArmedAfterStart) return;
        if (evidence.LandedObservedAtUtc is { } observed && observed <= now && now - observed <= TimeSpan.FromSeconds(15)
            && (state.LastTerminalObservationAt == null || observed > state.LastTerminalObservationAt))
        {
            if (evidence.LandedState == 1 && evidence.Armed == false)
            {
                if (state.LandedSamples == 0) state.FirstLandedObservedAt = observed;
                state.LandedSamples += 1;
            }
            else
            {
                state.LandedSamples = 0;
                state.FirstLandedObservedAt = null;
            }
            state.LastTerminalObservationAt = observed;
        }
        else if (evidence.LandedState is null or 0
            && (state.LastTerminalObservationAt == null || now - state.LastTerminalObservationAt >= TimeSpan.FromSeconds(1)))
        {
            var disarmedOnGround = evidence.Armed == false && (freshSample == null || (freshSample.Armed == false && (freshSample.Altitude == null || freshSample.Altitude <= 1.0m)));
            if (disarmedOnGround)
            {
                if (state.LandedSamples == 0) state.FirstLandedObservedAt = now;
                state.LandedSamples += 1;
            }
            else
            {
                state.LandedSamples = 0;
                state.FirstLandedObservedAt = null;
            }
            state.LastTerminalObservationAt = now;
        }
        // Manual missions stay InProgress until the pilot explicitly clicks End Mission.
        if (!mission.AutomaticFlightRequested) return;
        if (state.LandedSamples >= 2)
        {
            var completedAt = state.FirstLandedObservedAt is { } first && first >= execution.StartedAt ? first : now;
            execution.CompletedAt = completedAt;
            execution.Outcome = "Completed";
            mission.Status = "Completed";
            mission.EndTime = completedAt.UtcDateTime;
            state.Stage = "Completed";
            state.Message = "Bound FC confirmed landing and disarm.";
            if (!await db.FlightCompletionEvents.AnyAsync(e => e.MissionId == mission.Id && e.IsTrusted, ct))
            {
                db.FlightCompletionEvents.Add(new FlightCompletionEvent
                {
                    Id = Guid.NewGuid(),
                    MissionId = mission.Id,
                    UAVId = connection.UavId,
                    SourceId = $"gateway-{connection.Id:N}",
                    IdempotencyKey = $"execution-terminal:{mission.Id:N}",
                    EventType = "MISSION_COMPLETED",
                    CompletedAt = completedAt,
                    ReceivedAt = now,
                    IsTrusted = true,
                    Evidence = JsonSerializer.Serialize(new { observedExecution = true, manualStarted = state.ManualStarted, landedState = evidence.LandedState, evidence.Armed, evidence.MissionCurrent }, Json)
                });
                db.PostFlightReports.Add(new PostFlightReport
                {
                    Id = Guid.NewGuid(),
                    MissionId = mission.Id,
                    Status = "Completed",
                    GenerationStatus = "Queued",
                    CoveredTelemetryFrom = execution.StartedAt,
                    CoveredTelemetryThrough = completedAt,
                    CreatedAt = now,
                    GenerationReason = "Trusted FC terminal observation"
                });
            }
        }
    }

    private bool CanStart(Mission mission, FlightControlState state, FlightPreparation ready, DateTimeOffset now) => Enabled
        && mission.Status == "Approved" && now < ready.EndsAt
        && ready.DroneConnected && ready.OperatorOnline
        && state.Fresh(now) && state.OnGround(now) && state.PilotPresent(now)
        && state.Pending == null
        && state.Options != null && state.CompiledHash != null && state.PlanHash == ready.PlanHash
        && EnvelopeVerified(state)
        && state.Evidence is { Armed: false, NavigationReady: true, PreArmReady: true }
        && state.Evidence.Firmware == "ArduPilot" && state.Options.FirmwareTarget == "ArduPilot"
        && (!state.UploadVerified || state.Evidence.UploadedHash == state.CompiledHash)
        && state.Stage is "AwaitingGateway" or "AwaitingFcProfile" or "NeedsPlan" or "Ready" or "Cancelled" or "Failed" or "Unknown";

    private bool CanUpload(Mission mission, FlightControlState state, FlightPreparation ready, DateTimeOffset now) => Enabled
        && mission.Status == "Approved" && now < ready.EndsAt
        && state.Fresh(now) && state.OnGround(now) && state.Evidence?.Armed == false
        && state.Pending == null && !state.UploadVerified
        && state.Options != null && state.CompiledHash != null && state.PlanHash == ready.PlanHash
        && EnvelopeVerified(state) && state.Evidence.Firmware == state.Options.FirmwareTarget
        && state.Stage is "AwaitingGateway" or "AwaitingFcProfile" or "NeedsPlan" or "Cancelled" or "Failed";

    private bool CanArmTest(Mission mission, FlightControlState state, FlightPreparation ready, DateTimeOffset now) => Enabled
        && mission.Status == "Approved" && now < ready.EndsAt
        && ready.DroneConnected && ready.OperatorOnline
        && state.Fresh(now) && state.OnGround(now) && state.PilotPresent(now)
        && state.Pending == null
        && state.Evidence is { Armed: false, NavigationReady: true, PreArmReady: true }
        && state.Evidence.Firmware == "ArduPilot"
        && state.Stage is not ("Arming" or "ArmingTest" or "Countdown" or "Starting" or "AwaitingFlight" or "Running" or "Disarming" or "Landing" or "Completed" or "Aborted");

    private bool CanArm(FlightControlState state, FlightPreparation ready, DateTimeOffset now) => Enabled
        && ready.DroneConnected && ready.OperatorOnline && ready.PreflightReady
        && EnvelopeVerified(state) && state.DispatchAttemptedAt == null
        && now < ready.EndsAt && state.PilotPresent(now) && state.UploadVerified && state.OnGround(now)
        && state.Evidence is { Armed: false, NavigationReady: true, PreArmReady: true }
        && state.Evidence.Firmware == "ArduPilot" && state.Options?.FirmwareTarget == "ArduPilot" && state.Evidence.UploadedHash == state.CompiledHash
        && state.Stage is ("Ready" or "Cancelled") && state.Pending == null && state.PlanHash == ready.PlanHash;

    private static bool Authorized(FlightPreparation ready, DateTimeOffset now) => ready.ReadinessConfirmed
        && ready.DroneConnected && ready.OperatorOnline && now < ready.EndsAt;

    private static bool EnvelopeVerified(FlightControlState state) => state.CompiledHash != null && state.Evidence?.VerifiedEnvelopeHash == state.CompiledHash;

    private static string PreArmDetail(FlightControlState state, DateTimeOffset now)
    {
        if (!state.Fresh(now)) return "Waiting for fresh FC status from the bound drone";
        if (state.Evidence?.PreArmReady == true && state.Evidence.NavigationReady && state.OnGround(now))
            return "Fresh FC pre-arm and navigation checks; aircraft on ground";
        if (!string.IsNullOrWhiteSpace(state.Evidence?.PreArmError))
            return state.Evidence.PreArmError!;
        if (!state.OnGround(now))
            return "Aircraft must be on the ground (waiting for EXTENDED_SYS_STATE ON_GROUND)";
        if (state.Evidence?.NavigationReady != true)
            return "Waiting for FC navigation and core sensor readiness (GPS 3D fix, Home, healthy core sensors)";
        return "FC pre-arm checks are not passing yet";
    }

    private object View(Mission mission, FlightControlState state, FlightPreparation ready, DateTimeOffset now, TelemetryRecord? sample = null, MissionFlightExecution? execution = null) => new {
        automatic = true,
        missionStatus = mission.Status,
        droneConnected = ready.DroneConnected,
        actualStartedAt = execution?.StartedAt,
        actualEndedAt = execution?.CompletedAt,
        recoveryAssessment = RecoveryEnergyCalculator.Assess(mission, sample,
            state.Fresh(now) && state.Evidence?.HomeLatitudeDegrees is { } lat && state.Evidence.HomeLongitudeDegrees is { } lon
                ? new RecoveryPosition(lat, lon, 0) : null, now),
        readinessChecks = new[] {
            new { key = "connection", label = "Bound drone connection", satisfied = ready.DroneConnected, detail = ready.DroneConnected ? "Fresh bound connection" : "Connect the assigned drone" },
            new { key = "operator", label = "Pilot online", satisfied = ready.OperatorOnline, detail = "Keep Live Monitoring visible and online" },
            new { key = "preflight", label = "Preflight validation", satisfied = ready.PreflightReady, detail = "Fresh passing validation for this exact plan" },
            new { key = "fc-profile", label = "FC flight limits", satisfied = state.Fresh(now) && state.PlanHash == ready.PlanHash && EnvelopeVerified(state), detail = state.Evidence?.FcProfileError ?? "Gateway applies and reads back the supported FC profile before upload" },
            new { key = "prearm", label = "FC pre-arm checks", satisfied = state.Fresh(now) && state.Evidence?.PreArmReady == true && state.Evidence.NavigationReady && state.OnGround(now), detail = PreArmDetail(state, now) },
            new { key = "upload", label = "Mission read-back", satisfied = state.Fresh(now) && state.PlanHash == ready.PlanHash && state.UploadVerified, detail = "Uploaded items must match the compiled plan" }
        },
        enabled = Enabled, serverNow = now, scheduledAt = ready.ScheduledAt, endsAt = ready.EndsAt,
        state.Stage, state.Message, state.Options, state.CompiledHash, state.UploadVerified, state.LaunchAt, state.LandTarget,
        armed = state.Fresh(now) ? state.Evidence?.Armed : null,
        landedState = state.Fresh(now) ? state.Evidence?.LandedState : null,
        navigationReady = state.Fresh(now) ? state.Evidence?.NavigationReady : null,
        preArmReady = state.Fresh(now) ? state.Evidence?.PreArmReady : null,
        homeLatitudeDegrees = state.Fresh(now) ? state.Evidence?.HomeLatitudeDegrees : null,
        homeLongitudeDegrees = state.Fresh(now) ? state.Evidence?.HomeLongitudeDegrees : null,
        homeAltitudeMslMeters = state.Fresh(now) ? state.Evidence?.HomeAltitudeMslMeters : null,
        onGround = state.OnGround(now), canStart = CanStart(mission, state, ready, now), startRequested = state.StartRequestedAt != null,
        canUpload = CanUpload(mission, state, ready, now), canArm = CanArm(state, ready, now),
        canArmTest = CanArmTest(mission, state, ready, now),
        canDisarm = Enabled && state.OnGround(now) && state.Evidence?.Armed == true && state.Stage is not ("Starting" or "Running" or "Disarming" or "Landing"),
        canEndMission = Enabled && (mission.Status is "InProgress" or "In Progress" || state.Stage is "Starting" or "AwaitingFlight" or "Running") && state.Stage is not ("Landing" or "Completed" or "Aborted"),
        fcProfileError = state.Fresh(now) ? state.Evidence?.FcProfileError : null,
        reason = Enabled ? null : "Aircraft commands are disabled. Enable FlightExecution:Enabled on the backend and --enable-flight-control on the gateway."
    };

    private async Task<object> Locked(Guid id, Guid actor, Func<Mission, MissionAutomationState, FlightControlState, Task<object>> action, CancellationToken ct, bool allowObservedOnly = false, bool lockAircraft = true)
    {
        object? response = null;
        await db.Database.CreateExecutionStrategy().ExecuteAsync(async () =>
        {
            db.ChangeTracker.Clear();
            // Every writer of execution/consent takes this same mission row lock.
            // READ COMMITTED sees the preceding writer after waiting for the lock.
            await using var transaction = await db.Database.BeginTransactionAsync(IsolationLevel.ReadCommitted, ct);
            await db.Database.ExecuteSqlInterpolatedAsync($"SELECT 1 FROM public.\"Mission\" WHERE \"Id\" = {id} FOR UPDATE", ct);
            var mission = await db.Missions.Include(m => m.Waypoints).SingleOrDefaultAsync(m => m.Id == id && m.CreatedBy == actor, ct)
                ?? throw new KeyNotFoundException("Mission not found.");
            if (allowObservedOnly)
            {
                if (mission.Status is not ("Approved" or "InProgress" or "Completed" or "Aborted"))
                    throw new InvalidOperationException("Flight observation requires an approved or active mission.");
            }
            else if (!mission.AutomaticFlightRequested || mission.Status is not ("Approved" or "InProgress" or "Completed" or "Aborted") || mission.StartTime == null)
                throw new InvalidOperationException("Flight control requires an approved automatic mission.");
            if (lockAircraft)
                await FlightEligibility.LockAircraftAsync(db, mission.UAVId, ct);
            var row = await db.MissionAutomationStates.SingleOrDefaultAsync(s => s.MissionId == id && s.OwnerId == actor, ct);
            if (row == null) { row = new() { MissionId = id, OwnerId = actor }; db.Add(row); }
            var state = row.ExecutionJson == null ? new() : JsonSerializer.Deserialize<FlightControlState>(row.ExecutionJson, Json) ?? new();
            response = await action(mission, row, state);
            row.ExecutionJson = JsonSerializer.Serialize(state, Json);
            await db.SaveChangesAsync(ct);
            await transaction.CommitAsync(ct);
        });
        return response!;
    }
}

public sealed record FlightControlReport(Guid CommandId, bool Succeeded, string? UploadedHash);
