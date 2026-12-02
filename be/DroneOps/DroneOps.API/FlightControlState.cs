using DroneOps.Application.Services.Missions;

namespace DroneOps.API;

// Persisted transitions. No HTTP timer or observed manual RC arming can launch a mission.
public sealed class FlightControlState
{
    public MissionCompileOptions? Options { get; set; }
    public string? PlanHash { get; set; }
    public string? CompiledHash { get; set; }
    public Guid? ConnectionId { get; set; }
    public Guid? GatewayInstance { get; set; }
    public FlightControllerEvidence? Evidence { get; set; }
    public DateTimeOffset? EvidenceAt { get; set; }
    public DateTimeOffset? PilotAt { get; set; }
    public string Stage { get; set; } = "NeedsPlan";
    public string Message { get; set; } = "Save explicit FC mission settings before upload.";
    public bool UploadVerified { get; set; }
    public DateTimeOffset? LaunchAt { get; set; }
    public Guid? DispatchId { get; set; }
    public DateTimeOffset? DispatchAttemptedAt { get; set; }
    public DateTimeOffset? DispatchDeadline { get; set; }
    public DateTimeOffset? StartRequestedAt { get; set; }
    public Guid? StartOperationId { get; set; }
    public DateTimeOffset? FlightObservedAt { get; set; }
    public bool ManualStarted { get; set; }
    public DateTimeOffset? ManualStartedAt { get; set; }
    public bool SawArmedAfterStart { get; set; }
    public DateTimeOffset? FirstLandedObservedAt { get; set; }
    public LandTarget? LandTarget { get; set; }
    public int MaxMissionCurrent { get; set; }
    public int LandedSamples { get; set; }
    public DateTimeOffset? LastTerminalObservationAt { get; set; }
    public List<int> WaypointCommands { get; set; } = [];
    public string? ApprovedPlanJson { get; set; }
    public List<FlightControlCommand> Commands { get; set; } = [];
    [System.Text.Json.Serialization.JsonIgnore]
    public FlightControlCommand? Pending => Commands.LastOrDefault(c => c.Result == null);

    public bool Fresh(DateTimeOffset now) => EvidenceAt is { } seen && seen <= now && now - seen <= TimeSpan.FromSeconds(15);
    public bool OnGround(DateTimeOffset now) => Fresh(now) && Evidence?.LandedState == 1;
    public bool PilotPresent(DateTimeOffset now) => PilotAt is { } seen && seen <= now && now - seen <= TimeSpan.FromSeconds(15);

    public void Cancel(string reason)
    {
        if (Stage is "Starting" or "AwaitingFlight" or "Running" or "Landing" or "Completed" or "Aborted") return; // No promise to undo an already-issued start.
        if (Pending is { } command) command.Result = command.DeliveredAt == null ? "Cancelled" : "Unknown";
        LaunchAt = null;
        StartRequestedAt = null;
        StartOperationId = null;
        Stage = "Cancelled";
        Message = reason + " Motors are not automatically disarmed.";
    }

    public void Tick(DateTimeOffset now, bool authorized)
    {
        if (Stage == "Uploading" && StartRequestedAt != null)
        {
            if (!Fresh(now) || !OnGround(now) || !PilotPresent(now) || Evidence?.NavigationReady != true || Evidence?.Armed != false)
                Cancel("Start mission cancelled because readiness, pilot presence or the connection changed.");
        }
        if (Stage is "Arming" or "Countdown")
        {
            if (!authorized || !Fresh(now) || !OnGround(now) || !PilotPresent(now) || Evidence?.NavigationReady != true)
                Cancel("Launch cancelled because readiness, pilot presence or the connection changed.");
            else if (Stage == "Countdown" && Evidence.Armed != true)
                Cancel("Launch cancelled because FC is no longer armed.");
        }
        if (Stage == "ArmedOnGround" && Fresh(now) && Evidence?.Armed == false)
        {
            Stage = UploadVerified ? "Ready" : "AwaitingGateway";
            Message = "FC is disarmed on the ground.";
        }
        if (Pending is { } pending && now >= pending.ExpiresAt)
        {
            pending.Result = pending.DeliveredAt == null ? "Expired" : "Unknown";
            if (pending.Action == "LandAtWaypoint")
            {
                Stage = "Running";
                Message = "Nearest-waypoint landing command timed out without confirmation. Check FC status.";
            }
            else
            {
                Stage = "Unknown"; LaunchAt = null; StartRequestedAt = null; StartOperationId = null;
                Message = "Command outcome is unknown. Check FC status; commands are never replayed automatically.";
            }
        }
    }

    public FlightControlCommand Queue(string action, DateTimeOffset now, Guid? operationId = null)
    {
        if (Pending != null) throw new InvalidOperationException("A flight command is already pending.");
        var command = new FlightControlCommand { Id = operationId ?? Guid.NewGuid(), Action = action, CreatedAt = now,
            ExpiresAt = now.AddSeconds(action is "Upload" or "LandAtWaypoint" ? 60 : 15) };
        Commands.Add(command);
        if (Commands.Count > 32) Commands.RemoveAt(0);
        Stage = action switch
        {
            "Upload" => "Uploading",
            "Arm" => "Arming",
            "ArmTest" => "ArmingTest",
            "Disarm" => "Disarming",
            "Start" => "Starting",
            "LandAtWaypoint" => "Landing",
            _ => throw new InvalidOperationException("Unsupported command.")
        };
        Message = "Waiting for FC: " + action;
        return command;
    }

    public void Complete(Guid commandId, bool succeeded, string? uploadedHash, DateTimeOffset now)
    {
        var command = Pending;
        if (command == null || command.Id != commandId || command.DeliveredAt == null || now >= command.ExpiresAt) return;
        if (!succeeded)
        {
            command.Result = "Failed";
            if (command.Action == "LandAtWaypoint")
            {
                Stage = "Running";
                Message = "FC rejected nearest-waypoint LAND command. Aircraft remains in flight.";
                return;
            }
            Stage = "Failed"; LaunchAt = null;
            StartRequestedAt = null; StartOperationId = null;
            if (command.Action == "Arm" && OnGround(now) && Evidence?.Armed == false)
            {
                DispatchAttemptedAt = null;
                DispatchDeadline = null;
                DispatchId = null;
            }
            Message = "FC rejected the command or verification failed. Review the aircraft before trying again.";
            return;
        }
        var verified = command.Action switch {
            "Upload" => OnGround(now) && Evidence?.Armed == false && uploadedHash == CompiledHash,
            "Arm" => OnGround(now) && Evidence?.Armed == true && PilotPresent(now),
            "ArmTest" => OnGround(now) && Evidence?.Armed == true && PilotPresent(now),
            "Disarm" => OnGround(now) && Evidence?.Armed == false,
            "Start" => Fresh(now) && Evidence?.Armed == true,
            "LandAtWaypoint" => Fresh(now),
            _ => false
        };
        command.Result = verified ? "Succeeded" : "Unknown";
        if (!verified)
        {
            StartRequestedAt = null;
            StartOperationId = null;
            Stage = command.Action == "LandAtWaypoint" ? "Running" : "Unknown";
            LaunchAt = null;
            Message = "FC acknowledgement and observed aircraft state do not match.";
            return;
        }
        switch (command.Action)
        {
            case "Upload": UploadVerified = true; Stage = "Ready"; Message = "Mission uploaded and read-back verified on FC."; break;
            case "Arm": Stage = "Countdown"; LaunchAt = now; Message = "FC confirmed ARM; scheduled dispatch will start the verified route."; break;
            case "ArmTest": Stage = "ArmedOnGround"; LaunchAt = null; Message = "FC confirmed ARM on ground (test mode). Click DISARM ON GROUND when finished."; break;
            case "Disarm": Stage = UploadVerified ? "Ready" : "AwaitingGateway"; LaunchAt = null; Message = "FC confirmed DISARM."; break;
            case "Start": Stage = "AwaitingFlight"; LaunchAt = null; Message = "FC accepted START; waiting for observed in-air mission execution."; break;
            case "LandAtWaypoint": Stage = "Landing"; LaunchAt = null; Message = "FC accepted nearest-waypoint hover & LAND. Waiting for landing and disarm."; break;
        }
    }
}

public sealed record FlightControllerEvidence(Guid GatewayInstance, string? Firmware, bool? Armed,
    int? LandedState, bool NavigationReady, bool PreArmReady, string? UploadedHash,
    DroneOps.Domain.Entities.FirmwareParameterSnapshot? FirmwareParameters = null,
    decimal? HomeLatitudeDegrees = null, decimal? HomeLongitudeDegrees = null, decimal? HomeAltitudeMslMeters = null,
    string? VerifiedEnvelopeHash = null, string? FcProfileError = null,
    int? MissionCurrent = null, bool MissionMode = false, int[]? ReachedCommands = null, DateTimeOffset? LandedObservedAtUtc = null,
    string? PreArmError = null);

public sealed record LandTarget(double Latitude, double Longitude, double AltitudeMeters, int HoverSeconds, int WaypointSequence);

public sealed class FlightControlCommand
{
    public Guid Id { get; set; }
    public string Action { get; set; } = "";
    public DateTimeOffset CreatedAt { get; set; }
    public DateTimeOffset ExpiresAt { get; set; }
    public DateTimeOffset? DeliveredAt { get; set; }
    public string? Result { get; set; }
}
