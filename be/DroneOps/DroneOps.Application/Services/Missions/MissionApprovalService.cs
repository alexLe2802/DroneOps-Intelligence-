using DroneOps.Application.DTOs.Request.Missions;
using DroneOps.Application.DTOs.Response.Missions;
using DroneOps.Application.Interfaces.Missions;
using DroneOps.Application.Interfaces.Notifications;
using DroneOps.Application.Interfaces.Validators;
using DroneOps.Application.Validators.Missions;
using DroneOps.Domain.Entities;
using DroneOps.Persistence.Interfaces;
using DroneOps.Persistence.Data;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;

namespace DroneOps.Application.Services.Missions;

public sealed class MissionApprovalService(
    IMissionApprovalRepository approvalRepository,
    IMissionValidationService validation,
    AppDbContext db,
    INotificationService? notificationService = null,
    ILogger<MissionApprovalService>? logger = null)
    : IMissionApprovalService
{
    // =========================================================
    // GET PENDING APPROVALS
    // =========================================================

    public async Task<PagedPendingApprovalsResponse>
        GetPendingApprovalsAsync(
            GetPendingApprovalsRequest filter,
            Guid managerId,
            CancellationToken ct = default)
    {
        var page = Math.Max(
            1,
            filter.PageNumber);

        var size = Math.Clamp(
            filter.PageSize,
            1,
            100);

        await RepairMissingPendingRequestsAsync(ct);

        var query =
            from request in db.MissionUpdateRequests.AsNoTracking()
            join mission in db.Missions.AsNoTracking() on request.MissionId equals mission.Id
            where request.Status == "Pending" &&
                  (mission.Status == "Awaiting Permit" || mission.Status == "Permit Review" || mission.Status == "Draft" || mission.Status == "Rejected" || mission.Status == "Approved" ||
                   mission.Status == "Pending Confirm" || mission.Status == "Pending Review" || mission.Status == "Pending" ||
                   mission.Status == "PendingApproval" || mission.Status == "Submitted") &&
                  (mission.Status != "Rejected" || !request.IsInitial)
            select new { Request = request, Mission = mission };

        if (!string.IsNullOrWhiteSpace(filter.Search))
        {
            var search = filter.Search.Trim();
            query = query.Where(x => x.Mission.Name.Contains(search));
        }
        if (filter.UavId.HasValue) query = query.Where(x => x.Mission.UAVId == filter.UavId);
        if (filter.FromDate.HasValue) query = query.Where(x => x.Request.CreatedAt >= filter.FromDate.Value);
        if (filter.ToDate.HasValue) query = query.Where(x => x.Request.CreatedAt <= filter.ToDate.Value);

        var rejectedPending = await query
            .Where(x => x.Mission.Status == "Rejected")
            .Select(x => new { x.Request.Id, x.Request.MissionId, x.Request.ProposedPlanJson })
            .ToListAsync(ct);
        if (rejectedPending.Count > 0)
        {
            var rejectedMissionIds = rejectedPending.Select(x => x.MissionId).Distinct().ToArray();
            var rejectedMissions = await db.Missions.AsNoTracking()
                .Include(x => x.Waypoints)
                .Where(x => rejectedMissionIds.Contains(x.Id))
                .ToDictionaryAsync(x => x.Id, ct);
            var unrevisedRequestIds = new HashSet<Guid>();
            foreach (var item in rejectedPending)
            {
                if (!rejectedMissions.TryGetValue(item.MissionId, out var rejectedMission)) continue;
                try
                {
                    var dto = System.Text.Json.JsonSerializer.Deserialize<CreateMissionRequest>(
                        item.ProposedPlanJson,
                        DroneOps.Application.Validators.Missions.MissionValidationService.JsonOptions);
                    if (dto is null ||
                        MissionValidationService.Hash(MissionPlans.Propose(rejectedMission, dto)) ==
                        MissionValidationService.Hash(rejectedMission))
                    {
                        unrevisedRequestIds.Add(item.Id);
                    }
                }
                catch (System.Text.Json.JsonException)
                {
                    unrevisedRequestIds.Add(item.Id);
                }
            }
            if (unrevisedRequestIds.Count > 0)
            {
                query = query.Where(x => !unrevisedRequestIds.Contains(x.Request.Id));
            }
        }

        var totalCount = await query.CountAsync(ct);
        var rows = await query.OrderBy(x => x.Request.CreatedAt)
            .Skip((page - 1) * size).Take(size).ToListAsync(ct);

        var missionIds = rows.Select(x => x.Mission.Id).ToArray();
        var missionsById = await db.Missions.AsNoTracking()
            .AsSplitQuery()
            .Include(x => x.Waypoints)
            .Include(x => x.Creator)
            .Include(x => x.UAV)
            .Where(x => missionIds.Contains(x.Id))
            .ToDictionaryAsync(x => x.Id, ct);

        var permitIds = await db.RegistryDocuments.AsNoTracking()
            .Where(x => x.MissionId.HasValue && missionIds.Contains(x.MissionId.Value))
            .GroupBy(x => x.MissionId!.Value)
            .Select(g => new { MissionId = g.Key, Id = g.OrderByDescending(x => x.UploadedAt).ThenByDescending(x => x.Id).First().Id })
            .ToDictionaryAsync(x => x.MissionId, x => (Guid?)x.Id, ct);

        var requestedRunIds = rows
            .Where(x => x.Request.ValidationRunId.HasValue)
            .Select(x => x.Request.ValidationRunId!.Value)
            .Distinct()
            .ToArray();
        var runsById = await db.MissionValidationRuns.AsNoTracking()
            .Where(x => requestedRunIds.Contains(x.Id))
            .ToDictionaryAsync(x => x.Id, ct);

        var fallbackMissionIds = rows
            .Where(x => !x.Request.ValidationRunId.HasValue)
            .Select(x => x.Mission.Id)
            .Distinct()
            .ToArray();
        var latestRuns = await db.MissionValidationRuns.AsNoTracking()
            .Where(x => x.MissionId.HasValue && fallbackMissionIds.Contains(x.MissionId.Value))
            .GroupBy(x => x.MissionId)
            .Select(group => group
                .OrderByDescending(x => x.CheckedAt)
                .ThenByDescending(x => x.Id)
                .First())
            .ToListAsync(ct);
        var latestRunsByMission = latestRuns
            .Where(x => x.MissionId.HasValue)
            .ToDictionary(x => x.MissionId!.Value);

        var items =
            new List<PendingApprovalItemResponse>();

        var pilotIds = missionsById.Values
            .Select(m => m.CreatedBy)
            .Distinct()
            .ToArray();

        // Batch pilot completed missions (latest 10 per pilot) and distinct incident counts
        var completedMissionsRaw = pilotIds.Length == 0
            ? []
            : await db.Missions.AsNoTracking()
                .Include(m => m.UAV)
                .Where(m => pilotIds.Contains(m.CreatedBy) && m.Status == "Completed")
                .OrderByDescending(m => m.EndTime ?? m.StartTime ?? m.CreatedAt)
                .Select(m => new
                {
                    m.Id,
                    m.CreatedBy,
                    m.Name,
                    UavCode = m.UAV != null ? m.UAV.Code : null,
                    m.StartTime,
                    m.EndTime
                })
                .ToListAsync(ct);

        var pilotIncidentsRaw = pilotIds.Length == 0
            ? []
            : await db.Incidents.AsNoTracking()
                .Where(i => pilotIds.Contains(i.Mission.CreatedBy))
                .Select(i => new
                {
                    i.Id,
                    i.MissionId,
                    PilotId = i.Mission.CreatedBy,
                    i.Status
                })
                .ToListAsync(ct);

        var incidentsByMissionId = pilotIncidentsRaw
            .GroupBy(i => i.MissionId)
            .ToDictionary(g => g.Key, g => g.Select(x => x.Id).Distinct().Count());

        var pilotRecordsById = pilotIds.ToDictionary(
            pid => pid,
            pid =>
            {
                var pilotCompleted = completedMissionsRaw.Where(m => m.CreatedBy == pid).ToList();
                var pilotIncidents = pilotIncidentsRaw.Where(i => i.PilotId == pid)
                    .DistinctBy(i => i.Id)
                    .ToList();

                return new PilotApprovalTrackRecord
                {
                    CompletedMissionsCount = pilotCompleted.Count,
                    TotalIncidentsCount = pilotIncidents.Count,
                    OpenIncidentsCount = pilotIncidents.Count(i =>
                        !string.Equals(i.Status, "Resolved", StringComparison.OrdinalIgnoreCase)),
                    RecentCompletedMissions = pilotCompleted
                        .Take(10)
                        .Select(m => new PilotCompletedMissionSummary
                        {
                            MissionId = m.Id,
                            MissionName = m.Name,
                            UavCode = m.UavCode,
                            StartTime = m.StartTime,
                            EndTime = m.EndTime,
                            IncidentCount = incidentsByMissionId.TryGetValue(m.Id, out var cnt) ? cnt : 0
                        })
                        .ToList()
                };
            });

        // Pre-parse proposed plans so we can batch-load all referenced UAVs (including updated UAV assignments)
        var parsedRows = new List<(MissionUpdateRequest Request, Mission Mission, Mission Proposed)>();
        var uavIds = new HashSet<Guid>();
        foreach (var row in rows)
        {
            if (!missionsById.TryGetValue(row.Mission.Id, out var mission))
            {
                logger?.LogWarning(
                    "Pending review request {RequestId} references a missing mission {MissionId}.",
                    row.Request.Id,
                    row.Mission.Id);
                continue;
            }
            CreateMissionRequest proposedDto;
            try
            {
                proposedDto = System.Text.Json.JsonSerializer.Deserialize<CreateMissionRequest>(
                    row.Request.ProposedPlanJson,
                    DroneOps.Application.Validators.Missions.MissionValidationService.JsonOptions)
                    ?? throw new System.Text.Json.JsonException("Proposed mission plan is missing.");
            }
            catch (System.Text.Json.JsonException ex) when (row.Request.IsInitial)
            {
                // Legacy backfills could persist nullable speed values even though
                // CreateMissionRequest uses non-nullable decimals. For an initial
                // submission the saved mission is the submitted plan, so it is the
                // safe canonical fallback.
                logger?.LogWarning(
                    ex,
                    "Using saved mission plan for legacy initial review request {RequestId}.",
                    row.Request.Id);
                proposedDto = MissionPlans.Dto(mission);
            }
            var proposed = MissionPlans.Propose(mission, proposedDto);
            if (proposed.UAVId.HasValue) uavIds.Add(proposed.UAVId.Value);
            if (mission.UAVId.HasValue) uavIds.Add(mission.UAVId.Value);
            parsedRows.Add((row.Request, mission, proposed));
        }

        var uavsById = uavIds.Count == 0
            ? new Dictionary<Guid, UAV>()
            : await db.UAVs.AsNoTracking()
                .Where(u => uavIds.Contains(u.Id))
                .ToDictionaryAsync(u => u.Id, ct);

        var currentRestrictionHash = MissionValidationService.RestrictionHash(await db.Geofences.AsNoTracking().ToListAsync(ct));
        foreach (var (request, mission, proposed) in parsedRows)
        {
            MissionValidationRun? validationRun = null;
            if (request.ValidationRunId.HasValue)
            {
                runsById.TryGetValue(request.ValidationRunId.Value, out validationRun);
            }
            else
            {
                latestRunsByMission.TryGetValue(mission.Id, out validationRun);
            }
            var evidence =
                DroneOps.Application.Validators.Missions.MissionValidationService.Decode(validationRun);

            if (evidence is not null && validationRun is not null)
                evidence.Stale = validationRun.PlanHash != MissionValidationService.Hash(proposed) ||
                    evidence.RestrictionRevision != currentRestrictionHash;
            if (evidence is not null && MissionReviewPolicy.NeedsConfirmation(request, evidence))
                evidence.Warnings.Add("Pilot High Risk confirmation is required for this review request.");

            var effectiveUavId = proposed.UAVId ?? mission.UAVId;
            UAV? effectiveUav = null;
            if (effectiveUavId.HasValue)
            {
                uavsById.TryGetValue(effectiveUavId.Value, out effectiveUav);
            }
            if (effectiveUavId == mission.UAVId) effectiveUav ??= mission.UAV;

            pilotRecordsById.TryGetValue(mission.CreatedBy, out var pilotRecord);

            items.Add(
                new PendingApprovalItemResponse
                {
                    PermitDocumentId = permitIds.GetValueOrDefault(mission.Id),
                    RequiresPilotConfirmation = MissionReviewPolicy.NeedsConfirmation(request, evidence),
                    ProposalAuthorId = request.ActorId,
                    IsInitial = request.IsInitial,
                    UpdateRequestId = request.Id,
                    CurrentPlan = MissionPlans.Dto(mission),
                    ProposedPlan = MissionPlans.Dto(proposed),
                    MissionId = mission.Id,
                    MissionName = proposed.Name,
                    Description = proposed.Description,
                    Status = mission.Status,
                    CreatedAt = request.CreatedAt.UtcDateTime,
                    StartTime = proposed.StartTime,
                    EndTime = proposed.EndTime,

                    PilotId = mission.CreatedBy,
                    PilotName =
                        mission.Creator?.FullName,
                    PilotEmail =
                        mission.Creator?.Email,

                    UavId = proposed.UAVId,
                    UavCode = effectiveUav?.Code,
                    UavName = effectiveUav?.Name,

                    WaypointCount =
                        proposed.Waypoints.Count,

                    Validation = evidence,

                    ValidationStatus =
                        evidence?.Status
                        ?? "Incomplete",

                    ValidationIssues =
                        evidence?.Issues
                        ?? ["Revalidate this mission."],

                    PilotRecord = pilotRecord,
                    AssignedUav = effectiveUav is null
                        ? null
                        : new ApprovalUavSummary
                        {
                            Id = effectiveUav.Id,
                            Code = effectiveUav.Code,
                            Name = effectiveUav.Name,
                            Status = effectiveUav.Status,
                            HasPendingProposal = effectiveUav.HasPendingProposal,
                            Manufacturer = effectiveUav.Manufacturer,
                            Model = effectiveUav.Model,
                            SerialNumber = effectiveUav.SerialNumber,
                            EmptyWeightKg = effectiveUav.EmptyWeightKg,
                            MaxTakeoffWeightKg = effectiveUav.MaxTakeoffWeightKg,
                            MaxPayloadKg = effectiveUav.MaxPayloadKg,
                            BatteryType = effectiveUav.BatteryType,
                            BatteryCapacityMah = effectiveUav.BatteryCapacityMah,
                            BatteryVoltage = effectiveUav.BatteryVoltage,
                            BatteryCellCount = effectiveUav.BatteryCellCount,
                            MaxFlightTimeMinutes = effectiveUav.MaxFlightTimeMinutes,
                            MaxRangeKm = effectiveUav.MaxRangeKm,
                            MaxSpeedKmh = effectiveUav.MaxSpeedKmh,
                            MaxWindSpeedMps = effectiveUav.MaxWindSpeedMps,
                            MaxOperatingAltitudeMeters = effectiveUav.MaxOperatingAltitudeMeters,
                            LastMaintenanceAt = effectiveUav.LastMaintenanceAt,
                            NextMaintenanceAt = effectiveUav.NextMaintenanceAt,
                            TotalFlightHours = effectiveUav.TotalFlightHours,
                            TotalFlights = effectiveUav.TotalFlights
                        }
                });
        }

        return new PagedPendingApprovalsResponse
        {
            Items = items,
            TotalCount = totalCount,
            PageNumber = page,
            PageSize = size
        };
    }

    /// <summary>
    /// Repairs legacy/incomplete submissions that reached Pending Review before
    /// a MissionUpdateRequest was written. The approval queue is request-based,
    /// so leaving those rows incomplete makes valid missions invisible forever.
    /// </summary>
    private async Task RepairMissingPendingRequestsAsync(CancellationToken ct)
    {
        var pendingStatuses = new[] { "Pending Review", "Pending", "PendingApproval", "Submitted" };
        var missions = await db.Missions
            .Include(x => x.Waypoints)
            .Where(m => pendingStatuses.Contains(m.Status) &&
                        !db.MissionUpdateRequests.Any(r =>
                            r.MissionId == m.Id))
            .ToListAsync(ct);

        foreach (var mission in missions)
        {
            var validationRun = await db.MissionValidationRuns
                .Where(x => x.MissionId == mission.Id)
                .OrderByDescending(x => x.CheckedAt)
                .ThenByDescending(x => x.Id)
                .FirstOrDefaultAsync(ct);
            var requestId = Guid.NewGuid();

            db.MissionUpdateRequests.Add(new MissionUpdateRequest
            {
                Id = requestId,
                MissionId = mission.Id,
                ActorId = mission.CreatedBy,
                IsInitial = true,
                Status = "Pending",
                BasePlanHash = DroneOps.Application.Validators.Missions.MissionValidationService.Hash(mission),
                BasePlanJson = "{}",
                ProposedPlanJson = System.Text.Json.JsonSerializer.Serialize(
                    MissionPlans.Dto(mission),
                    DroneOps.Application.Validators.Missions.MissionValidationService.JsonOptions),
                ValidationRunId = validationRun?.Id,
                CreatedAt = DateTimeOffset.UtcNow
            });

            if (validationRun is not null && validationRun.UpdateRequestId is null)
            {
                validationRun.UpdateRequestId = requestId;
            }
        }

        if (missions.Count > 0)
        {
            await db.SaveChangesAsync(ct);
            logger?.LogWarning(
                "Repaired {Count} pending missions that were missing review requests.",
                missions.Count);
        }
    }

    // =========================================================
    // APPROVE
    // =========================================================

    public async Task<MissionDecisionResponse>
        ApproveMissionAsync(
            Guid id,
            ApproveMissionRequest request,
            Guid manager,
            CancellationToken ct = default)
    {
        var response = await DecideAsync(
     id,
     manager,
     "Approved",
     request.Comment,
     request.UpdateRequestId,
     request.ValidationRunId,
     ct, request);

        await TryPublishDecisionNotificationAsync(
            response,
            manager,
            true,
            request.Comment,
            ct);

        return response;
    }

    // =========================================================
    // REJECT
    // =========================================================

    public async Task<MissionDecisionResponse>
        RejectMissionAsync(
            Guid id,
            RejectMissionRequest request,
            Guid manager,
            CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(request.Reason))
        {
            throw new ArgumentException(
                "Rejection reason is mandatory.");
        }

        var reason = request.Reason.Trim();

        var response = await DecideAsync(
     id,
     manager,
     "Rejected",
     reason,
     request.UpdateRequestId,
     null,
     ct);

        await TryPublishDecisionNotificationAsync(
            response,
            manager,
            false,
            reason,
            ct);

        return response;
    }

    // =========================================================
    // DECISION
    // =========================================================

    private async Task<MissionDecisionResponse> DecideAsync(
      Guid missionId,
Guid managerId,
string decision,
string? comment,
Guid? updateRequestId,
Guid? reviewedValidationRunId,
CancellationToken ct, ApproveMissionRequest? permitReview = null)
    {
        var outcome =
            await approvalRepository.ExecuteSerializableAsync(
                async transactionCt =>
                {
                    var mission =
                        await approvalRepository
                            .GetByIdWithDetailsAsync(
                                missionId,
                                true,
                                transactionCt)
                        ?? throw new KeyNotFoundException(
                            "Mission not found.");

                    // Manager cannot approve/reject own Mission.
                    if (mission.CreatedBy == managerId)
                    {
                        throw new InvalidOperationException(
                            "Self-approval is forbidden.");
                    }

                    if (mission.Status is
                        "Cancelled" or
                        "Completed" or
                        "InProgress" or
                        "In Progress")
                    {
                        throw new InvalidOperationException(
                            "Mission is no longer eligible for review.");
                    }

                    var previousStatus = mission.Status;

                    if (!updateRequestId.HasValue)
                        throw new ArgumentException("Review request identity is required.");
                    var updateRequest = updateRequestId.HasValue
                        ? await db.MissionUpdateRequests.SingleOrDefaultAsync(
                            x => x.Id == updateRequestId.Value && x.MissionId == missionId,
                            transactionCt)
                        : await db.MissionUpdateRequests.SingleOrDefaultAsync(
                            x => x.MissionId == missionId && x.Status == "Pending",
                            transactionCt);

                    if (updateRequest is null)
                    {
                        throw new KeyNotFoundException("Mission review request not found.");
                    }
                    if (updateRequest.Status == decision)
                    {
                        var prior = await db.MissionApprovals.AsNoTracking().SingleOrDefaultAsync(
                            x => x.UpdateRequestId == updateRequest.Id && x.Status == decision && x.UserId == managerId, transactionCt);
                        if (prior is not null) return DecisionOutcome.Success(BuildResponse(prior, mission.Status, mission.Status, true));
                    }
                    if (updateRequest.Status != "Pending")
                        throw new InvalidOperationException("This request is superseded or already decided.");
                    if (decision == "Approved" && updateRequest.ActorId == managerId)
                        throw new InvalidOperationException("The proposal author cannot approve their own update.");
                    if (updateRequest.BasePlanHash != MissionValidationService.Hash(mission))
                        throw new InvalidOperationException("Current plan changed. Save and validate a new proposal.");

                    var proposedDto = System.Text.Json.JsonSerializer.Deserialize<CreateMissionRequest>(
                        updateRequest.ProposedPlanJson,
                        DroneOps.Application.Validators.Missions.MissionValidationService.JsonOptions)
                        ?? throw new InvalidOperationException("Proposed mission plan is missing.");
                    var proposedMission = MissionPlans.Propose(mission, proposedDto);

                    Guid? actualValidationRunId = null;

                    // =========================================
                    // APPROVE
                    // =========================================

                    if (decision == "Approved")
                    {
                        await FlightEligibility.LockAircraftAsync(db, proposedMission.UAVId, transactionCt);
                        var allocationBlock = await FlightEligibility.BlockingReasonAsync(db, proposedMission, transactionCt);
                        if (allocationBlock is not null) throw new InvalidOperationException(allocationBlock);

                        if (!reviewedValidationRunId.HasValue || updateRequest.ValidationRunId != reviewedValidationRunId)
                            throw new InvalidOperationException("Validation changed. Review the latest persisted run.");
                        if (reviewedValidationRunId.HasValue)
                        {
                            var reviewedRun = await db.MissionValidationRuns
                                .SingleOrDefaultAsync(
                                    x => x.Id == reviewedValidationRunId.Value &&
                                         x.MissionId == missionId,
                                    transactionCt);

                            var proposalHash =
                                DroneOps.Application.Validators.Missions.MissionValidationService.Hash(
                                    proposedMission);

                            var reviewedEvidence = MissionValidationService.Decode(reviewedRun);
                            if (reviewedEvidence is null || !reviewedEvidence.IsValid || reviewedEvidence.Error)
                                throw new InvalidOperationException("Reviewed validation must pass before approval.");
                            if (MissionReviewPolicy.NeedsConfirmation(updateRequest, reviewedEvidence))
                                throw new InvalidOperationException("The pilot must confirm High Risk for this request and validation run.");
                            if (reviewedRun is null ||
                                reviewedRun.PlanHash != proposalHash ||
                                (reviewedRun.UpdateRequestId.HasValue &&
                                 reviewedRun.UpdateRequestId != updateRequest.Id))
                            {
                                throw new InvalidOperationException(
                                    "Reviewed validation does not belong to this request or proposal.");
                            }

                            // Legacy requests may have been backfilled after the
                            // validation was stored. Once mission ownership and the
                            // immutable plan hash match, repair both sides atomically.
                            reviewedRun.UpdateRequestId ??= updateRequest.Id;
                            updateRequest.ValidationRunId ??= reviewedRun.Id;
                        }

                        var freshValidation = await validation.EvaluateAsync(
                                proposedMission,
                                "Approval",
                                transactionCt);
                        freshValidation.UpdateRequestId = updateRequest.Id;

                        await validation.StoreAsync(
                            proposedMission,
                            managerId,
                            freshValidation,
                            true,
                            transactionCt);

                        actualValidationRunId =
                            freshValidation.Id;

                        var priorRun = await db.MissionValidationRuns.AsNoTracking().SingleAsync(x => x.Id == reviewedValidationRunId!.Value, transactionCt);
                        var priorEvidence = MissionValidationService.Decode(priorRun);
                        if (MissionReviewPolicy.IsHighRisk(freshValidation) &&
                            (!MissionReviewPolicy.IsHighRisk(priorEvidence) ||
                             MissionReviewPolicy.SafetyFingerprint(freshValidation) != MissionReviewPolicy.SafetyFingerprint(priorEvidence!)))
                        {
                            updateRequest.ValidationRunId = freshValidation.Id;
                            MissionReviewPolicy.ClearConfirmation(updateRequest);
                            return new DecisionOutcome { ConflictReason = "Safety evidence changed. Pilot must review and confirm the new High Risk evidence." };
                        }

                        if (!freshValidation.IsValid)
                        {
                            updateRequest.ValidationRunId = freshValidation.Id;
                            MissionReviewPolicy.ClearConfirmation(updateRequest);
                            return DecisionOutcome.ValidationFailed(
                                freshValidation);
                        }

                        db.Waypoints.RemoveRange(mission.Waypoints);
                        mission.Name = proposedMission.Name;
                        mission.AutomaticFlightRequested = proposedMission.AutomaticFlightRequested;
                        mission.AutomaticFlightLimits = proposedMission.AutomaticFlightLimits;
                        mission.FlightPurpose = proposedMission.FlightPurpose;
                        mission.Description = proposedMission.Description;
                        mission.UAVId = proposedMission.UAVId;
                        mission.AltitudeReference = proposedMission.AltitudeReference;
                        mission.StartTime = proposedMission.StartTime;
                        mission.EndTime = proposedMission.EndTime;
                        mission.AverageSpeedMetersPerSecond = proposedMission.AverageSpeedMetersPerSecond;
                        mission.MaxSpeedMetersPerSecond = proposedMission.MaxSpeedMetersPerSecond;
                        mission.Waypoints = proposedMission.Waypoints;
                        db.Waypoints.AddRange(proposedMission.Waypoints);

                        var permitId = await db.RegistryDocuments.Where(x => x.MissionId == missionId)
                            .OrderByDescending(x => x.UploadedAt).ThenByDescending(x => x.Id)
                            .Select(x => (Guid?)x.Id).FirstOrDefaultAsync(transactionCt);
                        if (permitReview?.PermitDocumentId != permitId)
                            throw new InvalidOperationException("The permit changed. Reload the review.");
                        if (permitReview?.PermitDecision is not ("Valid" or "Supplement" or "Exempt") ||
                            (permitReview.PermitDecision == "Valid" && permitId is null))
                            throw new ArgumentException("Confirm the permit outcome before approving the plan.");
                        if (permitReview.PermitDecision != "Valid" && string.IsNullOrWhiteSpace(comment))
                            throw new ArgumentException("Record the exemption basis or the required correction.");
                        mission.Status = permitReview.PermitDecision == "Supplement" ? "Awaiting Permit" : "Approved";
                        if (mission.Status == "Awaiting Permit")
                            db.Notifications.Add(PermitNotifications.For(mission, mission.CreatedBy, managerId,
                                "Flight permit required", comment!));
                    }
                    else if (updateRequest.IsInitial)
                    {
                        mission.Status = "Rejected";
                    }

                    // =========================================
                    // AUDIT
                    // =========================================

                    var decidedAt =
                        DateTimeOffset.UtcNow;

                    var approval = new MissionApproval
                    {
                        Id = Guid.NewGuid(),
                        MissionId = mission.Id,

                        UpdateRequestId = updateRequest.Id,

                        UserId = managerId,
                        Status = decision,
                        PermitDecision = permitReview?.PermitDecision,
                        PermitDocumentId = permitReview?.PermitDocumentId,
                        Comment = comment,
                        ApprovedAt = decidedAt,

                        ValidationRunId =
           decision == "Approved"
               ? actualValidationRunId
               : null
                    };

                    await approvalRepository.AddApprovalAsync(
                        approval,
                        transactionCt);

                    updateRequest.Status = decision;
                    updateRequest.ReviewedBy = managerId;
                    updateRequest.ReviewedAt = decidedAt;
                    updateRequest.Reason = comment;
                    updateRequest.ValidationRunId = actualValidationRunId ?? updateRequest.ValidationRunId;

                    var response = BuildResponse(
                        approval,
                        previousStatus,
                        mission.Status,
                        false);

                    return DecisionOutcome.Success(response);
                },
                ct);

        if (outcome.ConflictReason is not null) throw new InvalidOperationException(outcome.ConflictReason);
        if (outcome.ValidationFailure is not null)
        {
            throw new MissionValidationException(
                outcome.ValidationFailure);
        }

        return outcome.Response
            ?? throw new InvalidOperationException(
                "Mission decision result is missing.");
    }

    // =========================================================
    // RESPONSE
    // =========================================================

    private static MissionDecisionResponse BuildResponse(
    MissionApproval approval,
    string previousStatus,
    string newStatus,
    bool replay)
    {
        return new MissionDecisionResponse
        {
            MissionId = approval.MissionId,
            UpdateRequestId = approval.UpdateRequestId,
            Decision = approval.Status,
            PreviousStatus = previousStatus,
            NewStatus = newStatus,
            Comment = approval.Comment,

            DecidedAt =
                approval.ApprovedAt
                ?? DateTimeOffset.UtcNow,

            DecidedBy = approval.UserId,
            IdempotentReplay = replay,
            ValidationRunId = approval.ValidationRunId
        };
    }

    // =========================================================
    // NOTIFICATION
    // =========================================================

    private async Task TryPublishDecisionNotificationAsync(
        MissionDecisionResponse response,
        Guid actorUserId,
        bool approved,
        string? reason,
        CancellationToken ct)
    {
        if (response.NewStatus == "Awaiting Permit" || response.IdempotentReplay ||
            notificationService is null)
        {
            return;
        }

        try
        {
            await notificationService
                .PublishMissionDecisionAsync(
                    response.MissionId,
                    actorUserId,
                    approved,
                    reason,
                    ct);
        }
        catch (Exception ex)
            when (!ct.IsCancellationRequested)
        {
            logger?.LogWarning(
                ex,
                "Could not publish mission-decision notification for {MissionId}.",
                response.MissionId);
        }
    }

    // =========================================================
    // INTERNAL TRANSACTION RESULT
    // =========================================================

    private sealed class DecisionOutcome
    {
        public string? ConflictReason { get; init; }
        public MissionDecisionResponse? Response { get; init; }

        public MissionValidationResult? ValidationFailure { get; init; }

        public static DecisionOutcome Success(
            MissionDecisionResponse response)
        {
            return new DecisionOutcome
            {
                Response = response
            };
        }

        public static DecisionOutcome ValidationFailed(
            MissionValidationResult validationResult)
        {
            return new DecisionOutcome
            {
                ValidationFailure = validationResult
            };
        }
    }
}
