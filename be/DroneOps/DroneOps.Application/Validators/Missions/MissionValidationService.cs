using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using DroneOps.Application.DTOs.Request.Missions;
using DroneOps.Application.DTOs.Response.Missions;
using DroneOps.Application.Interfaces.Validators;
using DroneOps.Application.Interfaces.Missions;
using DroneOps.Application.Services.Missions;
using DroneOps.Domain.Entities;
using DroneOps.Persistence.Interfaces;


namespace DroneOps.Application.Validators.Missions;

public sealed class MissionValidationService(
    IMissionValidationRepository repository,
    IMissionWeatherService weather)
    : IMissionValidationService
{
    public static string DescribeScheduleConflict(MissionScheduleConflict conflict)
    {
        var resource = conflict.UavConflict && conflict.OperatorConflict ? "The selected UAV and your operator schedule"
            : conflict.UavConflict ? "The selected UAV" : "Your operator schedule";
        // Database schedules are UTC; always show Vietnam time, independently of server locale.
        static string Local(DateTime utc) => new DateTimeOffset(DateTime.SpecifyKind(utc, DateTimeKind.Utc))
            .ToOffset(TimeSpan.FromHours(7)).ToString("dd/MM/yyyy HH:mm", System.Globalization.CultureInfo.InvariantCulture);
        var guidance = conflict.OperatorConflict
            ? "Choose a non-overlapping time; changing UAV alone does not resolve the operator conflict."
            : "Choose another UAV or a non-overlapping time.";
        return $"{resource}: overlap with mission \"{conflict.MissionName}\" ({conflict.Status}), "
            + $"{Local(conflict.StartTime)} – {Local(conflict.EndTime)} (GMT+7). {guidance}";
    }

    public async Task<List<MissionUpdateSummary>> HistoryAsync(Guid missionId, Guid actor, bool manager,
        CancellationToken cancellationToken = default)
    {
        var mission = await repository.GetMissionAsync(missionId, false, cancellationToken)
            ?? throw new KeyNotFoundException("Mission not found.");
        if (!manager && mission.CreatedBy != actor)
            throw new UnauthorizedAccessException("Mission is outside your scope.");
        var history = await repository.GetReviewHistoryAsync(missionId, cancellationToken);
        var restrictionHash = await CurrentRestrictionHashAsync(cancellationToken);
        var parsedPlans = history.Select(row => (
            Row: row,
            BasePlan: row.Request.IsInitial ? null : JsonSerializer.Deserialize<CreateMissionRequest>(row.Request.BasePlanJson, JsonOptions),
            ProposedPlan: JsonSerializer.Deserialize<CreateMissionRequest>(row.Request.ProposedPlanJson, JsonOptions) ?? new()
        )).ToList();
        var userIds = parsedPlans
            .SelectMany(x => new[] { (Guid?)x.Row.Request.ActorId, x.Row.Request.ReviewedBy })
            .Where(id => id.HasValue && id.Value != Guid.Empty)
            .Select(id => id!.Value)
            .Distinct()
            .ToList();
        var uavIds = parsedPlans
            .SelectMany(x => new[] { x.BasePlan?.UavId, (Guid?)x.ProposedPlan.UavId })
            .Where(id => id.HasValue && id.Value != Guid.Empty)
            .Select(id => id!.Value)
            .Distinct()
            .ToList();
        var userNames = await repository.GetUserNamesAsync(userIds, cancellationToken);
        var uavNames = await repository.GetUavNamesAsync(uavIds, cancellationToken);

        return parsedPlans.Select(item => {
            var row = item.Row;
            var evidence = Decode(row.Validation);
            if (evidence is not null && row.Validation is not null)
                evidence.Stale = evidence.RestrictionRevision != restrictionHash;
            userNames.TryGetValue(row.Request.ActorId, out var actorName);
            string? reviewedByName = row.Request.ReviewedBy.HasValue && userNames.TryGetValue(row.Request.ReviewedBy.Value, out var rName) ? rName : null;
            string? baseUavName = item.BasePlan is { UavId: var bId } && bId != Guid.Empty && uavNames.TryGetValue(bId, out var bn) ? bn : null;
            string? proposedUavName = item.ProposedPlan.UavId != Guid.Empty && uavNames.TryGetValue(item.ProposedPlan.UavId, out var pn) ? pn : null;
            return new MissionUpdateSummary {
                Id = row.Request.Id, Status = row.Request.Status, IsInitial = row.Request.IsInitial,
                CreatedAt = row.Request.CreatedAt, ActorId = row.Request.ActorId, ActorName = actorName,
                ReviewedBy = row.Request.ReviewedBy, ReviewedByName = reviewedByName, ReviewedAt = row.Request.ReviewedAt, Reason = row.Request.Reason,
                RequiresPilotConfirmation = row.Request.Status == "Pending" && MissionReviewPolicy.NeedsConfirmation(row.Request, evidence),
                PilotConfirmedBy = row.Request.PilotConfirmedBy, PilotConfirmedAt = row.Request.PilotConfirmedAt,
                BasePlan = item.BasePlan, ProposedPlan = item.ProposedPlan,
                BaseUavName = baseUavName, ProposedUavName = proposedUavName,
                Validation = evidence
            };
        }).ToList();
    }

    public static readonly JsonSerializerOptions JsonOptions =
        new(JsonSerializerDefaults.Web)
        {
            PropertyNameCaseInsensitive = true
        };

    // =========================================================
    // Decode
    // =========================================================

    public static MissionValidationResult? Decode(
        MissionValidationRun? run)
    {
        return run is null
            ? null
            : JsonSerializer.Deserialize<MissionValidationResult>(
                run.ResultJson,
                JsonOptions);
    }

    // =========================================================
    // Restriction Hash
    // =========================================================

    public static string RestrictionHash(
        IEnumerable<Geofence> zones)
    {
        return HashRestrictionRevisions(
            zones.Select(x => (x.Id, x.Revision)));
    }

    private static string HashRestrictionRevisions(
        IEnumerable<(Guid Id, long Revision)> zones)
    {
        var data = zones
            .OrderBy(x => x.Id)
            .Select(x => new
            {
                x.Id,
                x.Revision
            });

        var json = JsonSerializer.Serialize(
            data,
            JsonOptions);

        return Convert.ToHexString(
            SHA256.HashData(
                Encoding.UTF8.GetBytes(json)));
    }

    private async Task<string> CurrentRestrictionHashAsync(
        CancellationToken cancellationToken)
    {
        var revisions =
            await repository.GetGeofenceRevisionsAsync(
                cancellationToken);

        return HashRestrictionRevisions(revisions);
    }

    // =========================================================
    // Latest Validation
    // =========================================================

    public async Task<MissionValidationRun?> LatestRunAsync(
        Guid missionId,
        CancellationToken cancellationToken = default)
    {
        return await repository.GetLatestRunAsync(
            missionId,
            cancellationToken);
    }

    public async Task<MissionValidationResult?> LatestAsync(
        Guid missionId,
        CancellationToken cancellationToken = default)
    {
        var run = await LatestRunAsync(
            missionId,
            cancellationToken);

        return Decode(run);
    }

    public async Task<MissionValidationResult?> LatestPreflightAsync(
        Guid missionId,
        CancellationToken cancellationToken = default)
    {
        var run =
            await repository.GetLatestPreflightRunAsync(
                missionId,
                cancellationToken);

        return Decode(run);
    }

    // =========================================================
    // Read Validation
    // =========================================================

    public async Task<MissionValidationResult?> ReadAsync(
        Guid missionId,
        Guid actor,
        bool manager,
        CancellationToken cancellationToken = default)
    {
        var mission =
            await repository.GetMissionWithWaypointsAsync(
                missionId,
                false,
                cancellationToken)
            ?? throw new KeyNotFoundException(
                "Mission not found.");

        if (!manager && mission.CreatedBy != actor)
        {
            throw new UnauthorizedAccessException(
                "Mission is outside your scope.");
        }

        var run = await repository.GetLatestRunAsync(
            missionId,
            cancellationToken);

        var result = Decode(run);

        if (result is not null && run is not null)
        {
            result.Stale =
                run.PlanHash != Hash(mission) ||
                result.RestrictionRevision !=
                await CurrentRestrictionHashAsync(
                    cancellationToken);
        }

        return result;
    }

    public async Task<MissionValidationResult?> ReadLatestRunAsync(
        Guid missionId,
        Guid actor,
        bool manager,
        CancellationToken cancellationToken = default)
    {
        var mission =
            await repository.GetMissionAsync(
                missionId,
                false,
                cancellationToken)
            ?? throw new KeyNotFoundException(
                "Mission not found.");

        if (!manager && mission.CreatedBy != actor)
        {
            throw new UnauthorizedAccessException(
                "Mission is outside your scope.");
        }

        return Decode(
            await repository.GetLatestRunAsync(
                missionId,
                cancellationToken));
    }

    public async Task<IReadOnlyDictionary<Guid, MissionValidationReadSnapshot>> ReadManyAsync(
        IReadOnlyCollection<Mission> missions,
        Guid actor,
        bool manager,
        CancellationToken cancellationToken = default)
    {
        if (!manager && missions.Any(mission => mission.CreatedBy != actor))
        {
            throw new UnauthorizedAccessException("A mission is outside your scope.");
        }

        var missionIds = missions.Select(mission => mission.Id).Distinct().ToArray();
        if (missionIds.Length == 0)
        {
            return new Dictionary<Guid, MissionValidationReadSnapshot>();
        }

        var latestRuns = (await repository.GetLatestRunsAsync(
                missionIds, false, cancellationToken))
            .Where(run => run.MissionId.HasValue)
            .ToDictionary(run => run.MissionId!.Value);
        var preflightRuns = (await repository.GetLatestRunsAsync(
                missionIds, true, cancellationToken))
            .Where(run => run.MissionId.HasValue)
            .ToDictionary(run => run.MissionId!.Value);

        string? restrictionHash = null;
        if (latestRuns.Count > 0)
        {
            restrictionHash = await CurrentRestrictionHashAsync(cancellationToken);
        }

        var result = new Dictionary<Guid, MissionValidationReadSnapshot>(missionIds.Length);
        foreach (var mission in missions)
        {
            latestRuns.TryGetValue(mission.Id, out var latestRun);
            preflightRuns.TryGetValue(mission.Id, out var preflightRun);

            var validation = Decode(latestRun);
            var latestValidation = Decode(latestRun);
            if (validation is not null && latestRun is not null)
            {
                validation.Stale = latestRun.PlanHash != Hash(mission) ||
                                   validation.RestrictionRevision != restrictionHash;
            }

            result[mission.Id] = new MissionValidationReadSnapshot(
                validation,
                latestValidation,
                Decode(preflightRun));
        }

        return result;
    }

    public async Task<MissionValidationResult?> ReadRunAsync(
        Guid missionId,
        Guid runId,
        Guid actor,
        bool manager,
        CancellationToken cancellationToken = default)
    {
        var mission =
            await repository.GetMissionAsync(
                missionId,
                false,
                cancellationToken)
            ?? throw new KeyNotFoundException(
                "Mission not found.");

        if (!manager && mission.CreatedBy != actor)
        {
            throw new UnauthorizedAccessException(
                "Mission is outside your scope.");
        }

        var run =
            await repository.GetRunAsync(
                missionId,
                runId,
                cancellationToken)
            ?? throw new KeyNotFoundException(
                "Validation result not found.");

        var result = Decode(run);
        if (result is not null)
        {
            result.Stale = result.RestrictionRevision != await CurrentRestrictionHashAsync(cancellationToken);
            if (run.UpdateRequestId is { } requestId)
            {
                var request = await repository.GetReviewRequestAsync(missionId, requestId, cancellationToken);
                result.Stale |= request is null || request.Status != "Pending" || request.ValidationRunId != run.Id;
            }
        }
        return result;
    }

    // =========================================================
    // Mission Hash
    // =========================================================

    private static string? CanonicalTime(DateTime? value)
    {
        return value.HasValue
            ? DateTime.SpecifyKind(
                    value.Value,
                    DateTimeKind.Utc)
                .ToString(
                    "yyyy-MM-dd'T'HH:mm:ss.ffffff'Z'",
                    System.Globalization.CultureInfo.InvariantCulture)
            : null;
    }

    private static string? CanonicalNumber(decimal? value)
    {
        return value?.ToString(
            "G29",
            System.Globalization.CultureInfo.InvariantCulture);
    }

    public static object Snapshot(Mission mission)
    {
        return new
        {
            mission.Id,
            mission.CreatedBy,
            mission.UAVId,
            mission.Name,
            mission.Description,
            mission.AltitudeReference,

            StartTime = CanonicalTime(mission.StartTime),
            EndTime = CanonicalTime(mission.EndTime),
            AverageSpeedMetersPerSecond =
    CanonicalNumber(
        mission.AverageSpeedMetersPerSecond),

            MaxSpeedMetersPerSecond =
    CanonicalNumber(
        mission.MaxSpeedMetersPerSecond),

            Waypoints = mission.Waypoints
                .OrderBy(x => x.SequenceOrder)
                .Select(x => new
                {
                    x.SequenceOrder,
                    Latitude = CanonicalNumber(x.Latitude),
                    Longitude = CanonicalNumber(x.Longitude),
                    Altitude = CanonicalNumber(x.Altitude),
                    x.ActionType
                })
        };
    }

    public static string Hash(Mission mission)
    {
        var json = JsonSerializer.Serialize(
            Snapshot(mission),
            JsonOptions);

        // Preserve existing manual-plan evidence; opt-in changes invalidate approval evidence.
        if (mission.AutomaticFlightRequested) json += "|automatic-flight-v1|envelope-v1|" + JsonSerializer.Serialize(mission.AutomaticFlightLimits, JsonOptions) + "|navigation-v1|" + JsonSerializer.Serialize(mission.Waypoints.OrderBy(w => w.SequenceOrder).Select(w => w.Navigation), JsonOptions);
        else if (mission.Waypoints.Any(w => w.Navigation?.PlannedHome != null))
            json += "|planned-home-v1|" + JsonSerializer.Serialize(mission.Waypoints.OrderBy(w => w.SequenceOrder).Select(w => w.Navigation?.PlannedHome), JsonOptions);
        if (!mission.AutomaticFlightRequested && mission.Waypoints.Any(w => w.Navigation?.MissionFences?.Count > 0))
            json += "|mission-fences-v1|" + JsonSerializer.Serialize(mission.Waypoints.OrderBy(w => w.SequenceOrder).Select(w => w.Navigation?.MissionFences), JsonOptions);

        if (mission.FlightPurpose is not null) json += "|flight-purpose|" + mission.FlightPurpose;

        return Convert.ToHexString(
            SHA256.HashData(
                Encoding.UTF8.GetBytes(json)));
    }

    // =========================================================
    // Store Validation
    // =========================================================

    public async Task StoreAsync(
        Mission mission,
        Guid actor,
        MissionValidationResult result,
        bool persisted = true,
        CancellationToken cancellationToken = default)
    {
        result.MissionId = persisted
            ? mission.Id
            : null;

        var run = new MissionValidationRun
        {
            Id = result.Id,
            MissionId = result.MissionId,
            UpdateRequestId = result.UpdateRequestId,
            ActorId = actor,
            Stage = result.Stage,
            IsValid = result.IsValid,
            ResultStatus = result.Outcome,
            CheckedAt = result.CheckedAt,

            PlanHash = Hash(mission),
            RestrictionRevision = result.RestrictionRevision,

            EvidenceJson = JsonSerializer.Serialize(
                new
                {
                    planHash = Hash(mission),
                    plan = Snapshot(mission),
                    automaticFlightLimits = mission.AutomaticFlightLimits,
                    waypointNavigation = mission.Waypoints.OrderBy(w => w.SequenceOrder).Select(w => new { w.SequenceOrder, w.Navigation }),
                    findings = result.Findings,
                    restrictions = result.RestrictionEvidence
                },
                JsonOptions),

            PlanJson = JsonSerializer.Serialize(
                Snapshot(mission),
                JsonOptions),

            ResultJson = JsonSerializer.Serialize(
                result,
                JsonOptions)
        };

        await repository.AddValidationRunAsync(
            run,
            cancellationToken);
    }

    // =========================================================
    // Evaluate
    // =========================================================

    public async Task<MissionValidationResult> EvaluateAsync(
        Mission mission,
        string stage,
        CancellationToken cancellationToken = default)
    {
        var result = new MissionValidationResult
        {
            MissionId = mission.Id,
            Stage = stage
        };

        // -----------------------------------------------------
        // Structural validation
        // -----------------------------------------------------
        result.AutomaticFlightLimits = mission.AutomaticFlightLimits;
        if (mission.AutomaticFlightRequested && mission.AutomaticFlightLimits == null)
            result.Issues.Add("Automatic flight requires a newly approved operational envelope. Resubmit the mission.");

        var dto = new CreateMissionRequest
        {
            AutomaticFlightRequested = mission.AutomaticFlightRequested,
            AutomaticFlightLimits = mission.AutomaticFlightLimits,
            Name = mission.Name,
            Description = mission.Description,
            AltitudeReference = mission.AltitudeReference,
            UavId = mission.UAVId ?? Guid.Empty,
            StartTime = mission.StartTime ?? default,
            EndTime = mission.EndTime ?? default,
            AverageSpeedMetersPerSecond =
    mission.AverageSpeedMetersPerSecond ?? 0,

            MaxSpeedMetersPerSecond =
    mission.MaxSpeedMetersPerSecond ?? 0,

            Waypoints = mission.Waypoints
                .Select(x => new CreateWaypointRequest
                {
                    SequenceOrder = x.SequenceOrder,
                    Latitude = x.Latitude,
                    Longitude = x.Longitude,
                    Altitude = x.Altitude,
                    Navigation = x.Navigation,
                    ActionType = x.ActionType
                })
                .ToList()
        };

        var structural =
            await new CreateMissionRequestValidator()
                .ValidateAsync(
                    dto,
                    cancellationToken);

        result.Issues.AddRange(
            structural.Errors
                .Select(x => x.ErrorMessage)
                .Distinct());

        // -----------------------------------------------------
        // Flight window validation
        // -----------------------------------------------------

        if (mission.StartTime is null ||
            mission.EndTime is null)
        {
            result.Issues.Add(
                "A complete flight window is required.");
        }

        if (result.Issues.Count > 0)
        {
            return result;
        }
        else
        {
            if ((stage is "Creation" or
                    "Update" or
                    "Manager" or
                    "Approval") &&
                mission.StartTime <= DateTime.UtcNow)
            {
                result.Issues.Add(
                    "Flight start time must be in the future.");
            }

            if (mission.EndTime <= DateTime.UtcNow)
            {
                result.Issues.Add(
                    "The planned flight window has ended.");
            }
        }
        if (result.Issues.Count > 0)
        {
            return result;
        }
        // -----------------------------------------------------
        // Pilot validation
        // -----------------------------------------------------

        var pilot =
            await repository.GetPilotByUserIdAsync(
                mission.CreatedBy,
                cancellationToken);

        if (pilot is null)
        {
            result.Issues.Add(
                "Operator pilot profile is missing.");
        }
        else
        {
            if (pilot.User is null || !pilot.User.IsActive)
                result.Issues.Add("The mission operator must have an active account.");
            var currentDate =
                DateOnly.FromDateTime(
                    DateTime.UtcNow);

            var licenseInvalid =
                string.IsNullOrWhiteSpace(
                    pilot.PilotLicenseNo) ||
                pilot.LicenseIssuedDate is null ||
                pilot.LicenseExpiredDate is null ||
                pilot.LicenseIssuedDate > currentDate ||
                pilot.LicenseExpiredDate < currentDate;

            if (!licenseInvalid &&
                mission.StartTime is not null)
            {
                licenseInvalid =
                    pilot.LicenseIssuedDate >
                    DateOnly.FromDateTime(
                        mission.StartTime.Value);
            }

            if (!licenseInvalid &&
                mission.EndTime is not null)
            {
                licenseInvalid =
                    pilot.LicenseExpiredDate <
                    DateOnly.FromDateTime(
                        mission.EndTime.Value);
            }

            if (licenseInvalid)
            {
                result.Issues.Add(
                    "Pilot license must be valid throughout the scheduled flight.");
            }

        }

        if (result.Issues.Count > 0)
        {
            return result;
        }

        // -----------------------------------------------------
        // UAV validation
        // -----------------------------------------------------

        UAV? uav = null;

        if (mission.UAVId.HasValue)
        {
            uav = await repository.GetUavByIdAsync(
                mission.UAVId.Value,
                cancellationToken);
        }

        if (uav is null ||
            pilot is null ||
            uav.PilotId != pilot.Id)
        {
            result.Issues.Add(
                "The UAV must belong to the mission operator.");
        }

        if (uav is not null &&
            !string.Equals(
                uav.Status,
                "Active",
                StringComparison.OrdinalIgnoreCase))
        {
            result.Issues.Add(
                "The assigned UAV is not active.");
        }
        if (result.Issues.Count > 0)
        {
            return result;
        }


        // -----------------------------------------------------
        // Mission schedule conflict
        // -----------------------------------------------------

        var conflicts =
            await repository.GetScheduleConflictsAsync(
                mission.Id,
                mission.UAVId,
                mission.CreatedBy,
                mission.StartTime,
                mission.EndTime,
                cancellationToken);

        foreach (var conflict in conflicts)
            result.Issues.Add(DescribeScheduleConflict(conflict));
        if (result.Issues.Count > 0)
        {
            return result;
        }
        // -----------------------------------------------------
        // Route validation
        // -----------------------------------------------------

        var orderedPoints = MissionRouteGeometry.PlanningWaypoints(mission);
        // -----------------------------------------------------
        // Route duration / average speed validation
        // -----------------------------------------------------

        if (mission.AverageSpeedMetersPerSecond.HasValue &&
            mission.AverageSpeedMetersPerSecond.Value > 0 &&
            mission.StartTime.HasValue &&
            mission.EndTime.HasValue &&
            orderedPoints.Count >= 2)
        {
            var routeDistanceMeters =
                CalculateRouteDistanceMeters(
                    orderedPoints);

            var requiredFlightSeconds =
                routeDistanceMeters /
                (double)mission
                    .AverageSpeedMetersPerSecond
                    .Value;

            var availableFlightSeconds =
                (mission.EndTime.Value -
                 mission.StartTime.Value)
                .TotalSeconds;

            if (requiredFlightSeconds >
                availableFlightSeconds)
            {
                result.Issues.Add(
                    "The scheduled flight window is too short " +
                    "for the route at the configured average speed.");
            }
        }

        if (result.Issues.Count > 0)
        {
            return result;
        }
        if (orderedPoints
            .Zip(orderedPoints.Skip(1))
            .Any(x =>
                Math.Abs(
                    x.First.Longitude -
                    x.Second.Longitude) > 180))
        {
            result.Issues.Add(
                "Routes crossing the antimeridian require an unsupported geospatial model.");
        }
        if (result.Issues.Count > 0)
        {
            return result;
        }
        // -----------------------------------------------------
        // Geofence validation
        // -----------------------------------------------------

        var zones =
            await repository.GetGeofencesAsync(
                cancellationToken);

        result.RestrictionRevision =
            RestrictionHash(zones);

        var route = orderedPoints
            .Select(x =>
                new MissionRouteGeometry.Point(
                    (double)x.Latitude,
                    (double)x.Longitude))
            .ToList();

        if (zones.Count == 0)
        {
            result.Incomplete = true;

            result.Issues.Add(
                "No airspace restriction data is configured.");
        }

        foreach (var zone in zones)
        {
            try
            {
                var polygon =
                    JsonSerializer.Deserialize<
                        List<MissionRouteGeometry.Point>>(
                        zone.Coordinates,
                        JsonOptions);

                // =============================================
                // VALIDATE POLYGON DATA
                // =============================================

                if (polygon is null ||
                    polygon.Count < 3 ||
                    polygon.Any(point =>
                        point is null ||
                        !double.IsFinite(point.Latitude) ||
                        !double.IsFinite(point.Longitude) ||
                        Math.Abs(point.Latitude) > 90 ||
                        Math.Abs(point.Longitude) > 180))
                {
                    result.Incomplete = true;

                    result.Issues.Add(
                        $"Airspace restriction '{zone.Name}' " +
                        "has invalid coordinates and cannot be checked.");

                    continue;
                }

                // Route không giao với vùng cấm này thì bỏ qua.
                if (!MissionRouteGeometry.Intersects(
                        route,
                        polygon))
                {
                    continue;
                }

                // Polygon không hợp lệ nhưng đang giao với route.
                if (!MissionRouteGeometry.ValidPolygon(
                        polygon))
                {
                    result.Incomplete = true;

                    result.Issues.Add(
                        $"Airspace restriction '{zone.Name}' " +
                        "intersects the submitted route, " +
                        "but its geometry is invalid.");

                    continue;
                }

                // =============================================
                // CHECK WAYPOINT INSIDE RESTRICTED AREA
                // =============================================

                foreach (var point in orderedPoints.Where(
                             waypoint =>
                                 MissionRouteGeometry.Inside(
                                     new MissionRouteGeometry.Point(
                                         (double)waypoint.Latitude,
                                         (double)waypoint.Longitude),
                                     polygon)))
                {
                    var reason =
                        $"Waypoint {point.SequenceOrder} " +
                        $"violates restricted airspace '{zone.Name}'.";

                    result.Issues.Add(reason);

                    result.Findings.Add(
                        new RestrictionFinding
                        {
                            GeofenceId = zone.Id,
                            Revision = zone.Revision,

                            WaypointSequence =
                                point.SequenceOrder,

                            SegmentFrom = null,
                            SegmentTo = null,

                            Rule =
                                "RestrictedAirspaceIntersection",

                            Reason = reason
                        });
                }

                // =============================================
                // CHECK ROUTE SEGMENTS CROSSING RESTRICTED AREA
                // =============================================

                for (var index = 1;
                     index < orderedPoints.Count;
                     index++)
                {
                    var first =
                        orderedPoints[index - 1];

                    var last =
                        orderedPoints[index];

                    var intervals =
                        MissionRouteGeometry.InsideIntervals(
                            new MissionRouteGeometry.Point(
                                (double)first.Latitude,
                                (double)first.Longitude),

                            new MissionRouteGeometry.Point(
                                (double)last.Latitude,
                                (double)last.Longitude),

                            polygon);

                    if (intervals.Count == 0)
                    {
                        continue;
                    }

                    var reason =
                        $"Segment {first.SequenceOrder}-{last.SequenceOrder} " +
                        $"violates restricted airspace '{zone.Name}'.";

                    result.Issues.Add(reason);

                    result.Findings.Add(
                        new RestrictionFinding
                        {
                            GeofenceId = zone.Id,
                            Revision = zone.Revision,

                            WaypointSequence = null,

                            SegmentFrom =
                                first.SequenceOrder,

                            SegmentTo =
                                last.SequenceOrder,

                            Rule =
                                "RestrictedAirspaceIntersection",

                            Reason = reason
                        });
                }
            }
            catch (JsonException)
            {
                result.Incomplete = true;

                result.Issues.Add(
                    $"Airspace restriction '{zone.Name}' " +
                    "could not be checked.");
            }
        }

        // -----------------------------------------------------
        // Pilot-defined mission geofence (keep-in) validation
        // -----------------------------------------------------
        var missionFences = orderedPoints.FirstOrDefault()?.Navigation?.MissionFences;
        if (missionFences is { Count: > 0 })
        {
            if (missionFences.Any(f => !MissionFenceGeometry.Valid(f)))
            {
                result.Issues.Add("Mission geofence configuration is invalid.");
            }
            else
            {
                foreach (var point in orderedPoints)
                {
                    if (!MissionFenceGeometry.InsideAny(missionFences, point.Latitude, point.Longitude))
                    {
                        var reason = $"Waypoint {point.SequenceOrder} is outside the permitted mission geofence.";
                        result.Issues.Add(reason);
                        result.Findings.Add(new RestrictionFinding
                        {
                            GeofenceId = Guid.Empty,
                            Revision = 0,
                            WaypointSequence = point.SequenceOrder,
                            SegmentFrom = null,
                            SegmentTo = null,
                            Rule = "MissionGeofenceKeepIn",
                            Reason = reason
                        });
                    }
                }
            }
        }

        if (result.Issues.Count > 0 ||
    result.Incomplete)
        {
            return result;
        }
        // -----------------------------------------------------
        // Weather validation
        // -----------------------------------------------------

        var weatherMission = mission;
        if (stage == "Preflight" && mission.StartTime is { } plannedStart && plannedStart > DateTime.UtcNow.AddMinutes(5))
        {
            var nowUtc = DateTime.UtcNow;
            var duration = mission.EndTime is { } plannedEnd && plannedEnd > plannedStart
                ? plannedEnd - plannedStart
                : TimeSpan.FromMinutes(30);
            weatherMission = new Mission
            {
                Id = mission.Id,
                Name = mission.Name,
                UAVId = mission.UAVId,
                CreatedBy = mission.CreatedBy,
                Status = mission.Status,
                StartTime = nowUtc,
                EndTime = nowUtc + duration,
                AverageSpeedMetersPerSecond = mission.AverageSpeedMetersPerSecond,
                MaxSpeedMetersPerSecond = mission.MaxSpeedMetersPerSecond,
                AutomaticFlightRequested = mission.AutomaticFlightRequested,
                AutomaticFlightLimits = mission.AutomaticFlightLimits,
                AltitudeReference = mission.AltitudeReference,
                Waypoints = mission.Waypoints
            };
        }

        result.Weather =
        await weather.GetAsync(
            weatherMission,
            cancellationToken);

        result.Warnings.AddRange(
            result.Weather.Warnings);
        if (mission.AutomaticFlightRequested && mission.AutomaticFlightLimits is { } envelope)
        {
            var hasFreshWindAndGust =
                result.Weather.Status is "Available" or "Partial"
                && result.Weather.ExpiresAt > DateTimeOffset.UtcNow
                && result.Weather.MaxWindMetersPerSecond.HasValue
                && result.Weather.MaxGustMetersPerSecond.HasValue
                && (result.Weather.Status == "Available"
                    || (result.Weather.Waypoints.Count > 0
                        && result.Weather.Waypoints.All(w =>
                            w.WindSpeedMetersPerSecond.HasValue && w.WindGustMetersPerSecond.HasValue)));

            if (!hasFreshWindAndGust)
            {
                result.Incomplete = true;
                result.Issues.Add("Automatic flight requires a fresh wind and gust forecast within the approved envelope.");
            }
            else if (result.Weather.MaxWindMetersPerSecond > envelope.MaxWindMetersPerSecond
                || result.Weather.MaxGustMetersPerSecond > envelope.MaxGustMetersPerSecond)
                result.Issues.Add("Forecast wind or gust exceeds the automatic mission's approved operating envelope.");
        }

        // -----------------------------------------------------
        // Battery risk validation
        // -----------------------------------------------------

        result.Battery =
            MissionBatteryRiskCalculator.Calculate(
                mission,
                uav!,
                result.Weather);

        result.Warnings.AddRange(
            result.Battery.Warnings);

        return result;
    }

    // =========================================================
    // Revalidate
    // =========================================================

    public async Task<MissionValidationResult> RevalidateAsync(
        Guid missionId,
        Guid actor,
        bool manager,
        string stage,
        CancellationToken cancellationToken = default, Guid? updateRequestId = null)
    {
        return await repository.ExecuteSerializableAsync(
            async ct =>
            {
                var mission =
                    await repository
                        .GetMissionWithWaypointsAsync(
                            missionId,
                            true,
                            ct)
                    ?? throw new KeyNotFoundException(
                        "Mission not found.");

                if (!manager &&
                    mission.CreatedBy != actor)
                {
                    throw new UnauthorizedAccessException(
                        "You may only validate your own mission.");
                }

                // ---------------------------------------------
                // Preflight
                // ---------------------------------------------

                if (stage == "Preflight")
                {
                    if (mission.Status != "Approved")
                    {
                        throw new InvalidOperationException(
                            "Preflight checks require an approved mission.");
                    }

                    var recent =
                        await repository
                            .GetRecentPreflightRunAsync(
                                missionId,
                                DateTimeOffset.UtcNow
                                    .AddMinutes(-1),
                                ct);

                    if (recent is not null &&
                        recent.PlanHash ==
                        Hash(mission))
                    {
                        var recentResult =
                            Decode(recent);

                        if (recentResult is not null)
                        {
                            var currentRestriction =
                                await CurrentRestrictionHashAsync(
                                    ct);

                            if (recentResult
                                    .RestrictionRevision ==
                                currentRestriction)
                            {
                                return recentResult;
                            }
                        }
                    }
                }

                // ---------------------------------------------
                // Run validation
                // ---------------------------------------------

                MissionUpdateRequest? review = null;
                var target = mission;
                if (updateRequestId.HasValue)
                {
                    if (stage == "Preflight" || !MissionReviewPolicy.CanEdit(mission.Status))
                        throw new InvalidOperationException("Proposal validation requires a pre-flight mission.");
                    review = await repository.GetReviewRequestAsync(missionId, updateRequestId.Value, ct)
                        ?? throw new KeyNotFoundException("Review request not found.");
                    if (review.Status != "Pending" || review.BasePlanHash != Hash(mission))
                        throw new InvalidOperationException("The request is superseded, decided or based on a stale plan.");
                    var dto = JsonSerializer.Deserialize<CreateMissionRequest>(review.ProposedPlanJson, JsonOptions)
                        ?? throw new InvalidOperationException("Proposed plan is missing.");
                    target = MissionPlans.Propose(mission, dto);
                }
                else if (stage != "Preflight" && !MissionReviewPolicy.CanEdit(mission.Status))
                    throw new InvalidOperationException("Only pre-flight missions can be revalidated.");

                var result =
                    await EvaluateAsync(
                        target,
                        stage,
                        ct);

                result.UpdateRequestId = review?.Id;
                if (review is not null)
                {
                    review.ValidationRunId = result.Id;
                    MissionReviewPolicy.ClearConfirmation(review);
                }

                await StoreAsync(
                    target,
                    actor,
                    result,
                    true,
                    ct);

                if (stage == "Preflight")
                {
                    await SyncPreflightAlertAsync(
                        missionId,
                        result,
                        ct);
                }

                return result;
            },
            cancellationToken);
    }

    // =========================================================
    // Preflight Incident
    // =========================================================

    public async Task SyncPreflightAlertAsync(
        Guid missionId,
        MissionValidationResult result,
        CancellationToken cancellationToken = default)
    {
        var existing =
            await repository
                .GetOpenPreflightIncidentAsync(
                    missionId,
                    cancellationToken);

        // A blocked check or a warning can open a preflight incident using validation results as evidence.
        if ((!result.IsValid ||
             result.Warnings.Count > 0) &&
            existing is null)
        {
            var incident = new Incident
            {
                Id = Guid.NewGuid(),
                MissionId = missionId,

                Title = result.IsValid
                    ? "Preflight weather advisory"
                    : "Preflight blocked",

                Description =
                    result.Message +
                    " " +
                    string.Join(
                        " ",
                        result.Warnings),

                Type = "PreflightValidation",

                Severity = result.IsValid
                    ? "Medium"
                    : "High",

                Status = "Open",

                CreatedAt =
                    DateTimeOffset.UtcNow,

                Evidence =
                    JsonSerializer.Serialize(
                        result,
                        JsonOptions)
            };

            await repository.AddIncidentAsync(
                incident,
                cancellationToken);

            return;
        }

        if (existing is null)
        {
            return;
        }

        // A later check that passes without warnings closes the existing preflight incident.
        if (result.IsValid &&
            result.Warnings.Count == 0)
        {
            existing.Status = "Resolved";

            existing.ResolvedAt =
                DateTimeOffset.UtcNow;

            existing.ResolutionNotes =
                "A later preflight check passed without warnings.";

            return;
        }

        // Update existing alert
        existing.Title = result.IsValid
            ? "Preflight weather advisory"
            : "Preflight blocked";

        existing.Severity = result.IsValid
            ? "Medium"
            : "High";

        existing.Description =
            result.Message +
            " " +
            string.Join(
                " ",
                result.Warnings);

        existing.Evidence =
            JsonSerializer.Serialize(
                result,
                JsonOptions);
    }
    // =========================================================
    // Route distance
    // =========================================================

    private static double CalculateRouteDistanceMeters(
        IReadOnlyList<Waypoint> waypoints)
    {
        var totalDistanceMeters = 0d;

        for (var index = 1;
             index < waypoints.Count;
             index++)
        {
            var previous =
                waypoints[index - 1];

            var current =
                waypoints[index];

            totalDistanceMeters +=
                HaversineDistanceMeters(
                    previous.Latitude,
                    previous.Longitude,
                    current.Latitude,
                    current.Longitude);
        }

        return totalDistanceMeters;
    }

    private static double HaversineDistanceMeters(
        decimal latitudeA,
        decimal longitudeA,
        decimal latitudeB,
        decimal longitudeB)
    {
        const double earthRadiusMeters =
            6_371_000d;

        static double ToRadians(
            double degrees)
        {
            return degrees *
                   Math.PI /
                   180d;
        }

        var latitude1 =
            ToRadians(
                (double)latitudeA);

        var latitude2 =
            ToRadians(
                (double)latitudeB);

        var latitudeDifference =
            ToRadians(
                (double)(
                    latitudeB -
                    latitudeA));

        var longitudeDifference =
            ToRadians(
                (double)(
                    longitudeB -
                    longitudeA));

        var haversine =
            Math.Sin(
                latitudeDifference / 2d) *
            Math.Sin(
                latitudeDifference / 2d) +
            Math.Cos(latitude1) *
            Math.Cos(latitude2) *
            Math.Sin(
                longitudeDifference / 2d) *
            Math.Sin(
                longitudeDifference / 2d);

        var centralAngle =
            2d *
            Math.Atan2(
                Math.Sqrt(haversine),
                Math.Sqrt(1d - haversine));

        return earthRadiusMeters *
               centralAngle;
    }
}
