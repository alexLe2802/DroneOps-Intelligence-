using DroneOps.Application.DTOs.Request.PostFlight;
using DroneOps.Application.DTOs.Request.AI;
using DroneOps.Application.Services.PostFlight;
using DroneOps.Application.Services.AI;
using DroneOps.Domain.Entities;
using DroneOps.Persistence.Data;
using DroneOps.Persistence.Repositories;
using Microsoft.EntityFrameworkCore;

if (args.Length == 2 && args[0] == "--read-performance")
{
    await ReadPerformanceChecks.RunAsync(Path.GetFullPath(args[1]));
    return;
}

if (args.Length == 2 && args[0] == "--analytics-postgres")
{
    await AnalyticsPostgresChecks.RunAsync(Path.GetFullPath(args[1]));
    return;
}

if (args.Length == 1 && args[0] == "--lifecycle-postgres")
{
    await PostFlightPostgresChecks.RunIsolatedAsync();
    return;
}

if (args.Length == 2 && args[0] == "--lifecycle-postgres")
{
    await PostFlightPostgresChecks.RunAsync(Path.GetFullPath(args[1]));
    return;
}

await OperatorAllocationChecks.RunAsync();
await PostFlightCoverageChecks.RunAsync();

var cancellationOptions = new DbContextOptionsBuilder<AppDbContext>()
    .UseInMemoryDatabase($"cancellation-history-checks-{Guid.NewGuid()}")
    .Options;
await using (var cancellationDb = new AppDbContext(cancellationOptions))
    await CancellationHistoryChecks.RunAsync(cancellationDb);

var options = new DbContextOptionsBuilder<AppDbContext>()
    .UseInMemoryDatabase($"post-flight-checks-{Guid.NewGuid()}")
    .Options;
await using var db = new AppDbContext(options);
var service = new PostFlightService(new PostFlightRepository(db));
var passed = 0;
var pilotId = Guid.NewGuid();
var managerId = Guid.NewGuid();
var uavId = Guid.NewGuid();
var missionId = Guid.NewGuid();
var noTelemetryMissionId = Guid.NewGuid();
var failedMissionId = Guid.NewGuid();
var overdueActiveMissionId = Guid.NewGuid();
var overdueApprovedMissionId = Guid.NewGuid();
var overdueDraftMissionId = Guid.NewGuid();
var overdueNoTelemetryMissionId = Guid.NewGuid();
var historySyncMissionId = Guid.NewGuid();
var legacyAvailableReportMissionId = Guid.NewGuid();
var now = DateTimeOffset.UtcNow;

db.Users.AddRange(
    new User { Id = pilotId, FullName = "Pilot One", Email = "pilot@example.test", CreatedAt = now },
    new User { Id = managerId, FullName = "Manager", Email = "manager@example.test", CreatedAt = now });
db.UAVs.Add(new UAV { Id = uavId, Code = "UAV-01", Name = "Test UAV", Status = "Active", CreatedAt = now.UtcDateTime });
db.Missions.AddRange(
    Mission(missionId, "Completed route", "Approved"),
    Mission(noTelemetryMissionId, "Missing telemetry", "Approved"),
    Mission(failedMissionId, "Failed flight", "Failed"),
    OverdueMission(overdueActiveMissionId, "Overdue active flight", "Active"),
    OverdueMission(overdueApprovedMissionId, "Overdue approved flight", "Approved"),
    OverdueMission(overdueNoTelemetryMissionId, "Overdue flight without telemetry", "Approved"),
    OverdueMission(overdueDraftMissionId, "Expired draft", "Draft"));
db.TelemetryRecords.AddRange(
    Sample(missionId, now.AddMinutes(-30), armed: false, 0m, 0m, 100),
    Sample(missionId, now.AddMinutes(-10), armed: true, 80m, 12m, 90),
    Sample(missionId, now, armed: false, 20m, 0m, 60),
    Sample(missionId, now.AddMinutes(1), armed: false, 0m, 0m, 55),
    Sample(overdueActiveMissionId, now.AddMinutes(-20), armed: true, 40m, 8m, 90),
    Sample(overdueActiveMissionId, now.AddMinutes(-11), armed: false, 5m, 1m, 70),
    Sample(overdueApprovedMissionId, now.AddMinutes(-20), armed: true, 30m, 7m, 85),
    Sample(overdueApprovedMissionId, now.AddMinutes(-11), armed: false, 3m, 0m, 75));
db.Incidents.AddRange(
    new Incident
    {
        Id = Guid.NewGuid(), MissionId = missionId, Title = "Low battery", Type = "LowBattery",
        Severity = "High", Status = "Resolved", CreatedAt = now.AddMinutes(-2)
    },
    new Incident
    {
        Id = Guid.NewGuid(), MissionId = overdueActiveMissionId, Title = "Route deviation",
        Type = "RouteDeviation", Severity = "Low", Status = "Resolved", CreatedAt = now.AddMinutes(-15)
    });
db.FlightCompletionEvents.Add(new FlightCompletionEvent
{
    Id = Guid.NewGuid(), MissionId = overdueActiveMissionId, UAVId = uavId,
    SourceId = "trusted-simulator", IdempotencyKey = "overdue-trusted-completion",
    EventType = "MISSION_COMPLETED", CompletedAt = now.AddMinutes(-11),
    ReceivedAt = now.AddMinutes(-10), IsTrusted = true,
    Evidence = "Trusted landed evidence for lifecycle reconciliation."
});
await db.SaveChangesAsync();

Check((await db.Missions.FindAsync(missionId))!.Status == "Approved",
    "armed-to-disarmed telemetry alone does not complete a flight");

await ExpectThrowsAsync<KeyNotFoundException>(
    () => service.GetReportByMissionIdAsync(missionId, pilotId, false),
    "reading a missing report does not create one");
Check((await db.Missions.FindAsync(missionId))!.Status == "Approved",
    "reading a missing report does not mutate mission status");
await ExpectThrowsAsync<InvalidOperationException>(
    () => service.FinalizeAndGenerateReportAsync(
        missionId, new FinalizeFlightRequest(), managerId, true),
    "manager finalize requires a trusted completion event");
Check((await db.Missions.FindAsync(missionId))!.Status == "Approved",
    "rejected finalize does not mutate mission status");
await ExpectThrowsAsync<InvalidOperationException>(
    () => service.RecordTrustedCompletionAsync("completion-before-start", new RecordFlightCompletionRequest
    {
        MissionId = missionId, UavId = uavId, SourceId = "trusted-simulator",
        EventType = "MISSION_COMPLETED", CompletedAt = now
    }),
    "trusted completion cannot bypass the flight start state");
Check(!await db.FlightCompletionEvents.AnyAsync(x => x.MissionId == missionId) &&
      !await db.PostFlightReports.AnyAsync(x => x.MissionId == missionId),
    "rejected pre-start completion creates neither flight event nor report");
(await db.Missions.FindAsync(missionId))!.Status = "InProgress";
await db.SaveChangesAsync();

var queued = await service.RecordTrustedCompletionAsync("completion-1", new RecordFlightCompletionRequest
{
    MissionId = missionId, UavId = uavId, SourceId = "trusted-simulator",
    EventType = "MISSION_COMPLETED", CompletedAt = now
});
Check(queued.GenerationStatus == "Queued", "trusted completion queues report revision 1");
Check((await db.Missions.FindAsync(missionId))!.Status == "Completed", "trusted event completes mission");
var queuedEvidence = await service.GetReportTelemetryEvidenceAsync(missionId, queued.ReportId, pilotId, false);
Check(queuedEvidence.EvidenceStatus == "Unavailable" && queuedEvidence.UnavailableReason == "ReportNotReady" &&
      queuedEvidence.Samples.Count == 0, "queued reports do not expose mission telemetry as report evidence");

var duplicate = await service.RecordTrustedCompletionAsync("completion-1", new RecordFlightCompletionRequest
{
    MissionId = missionId, UavId = uavId, SourceId = "trusted-simulator",
    EventType = "MISSION_COMPLETED", CompletedAt = now
});
Check(duplicate.ReportId == queued.ReportId, "completion ingestion is idempotent");
var alternateReplay = await service.RecordTrustedCompletionAsync("completion-1-alternate-key", new RecordFlightCompletionRequest
{
    MissionId = missionId, UavId = uavId, SourceId = "trusted-simulator",
    EventType = "MISSION_COMPLETED", CompletedAt = now
});
Check(alternateReplay.ReportId == queued.ReportId &&
      await db.FlightCompletionEvents.CountAsync(x => x.MissionId == missionId) == 1 &&
      await db.PostFlightReports.CountAsync(x => x.MissionId == missionId) == 1,
    "semantic replay with another key does not duplicate a flight or report");

Check(await service.ProcessQueuedReportsAsync() == 1, "queued report is processed");
var report = await service.GetReportByMissionIdAsync(missionId, pilotId, false);
Check(report.GenerationStatus == "Available" && report.Revision == 1, "report becomes available");
Check(report.TotalTelemetryRecords == 2 && report.TotalIncidents == 1, "report consolidates evidence");
Check((await service.GetTelemetryPlaybackAsync(missionId, pilotId, false)).Count == 4,
    "generation filters the report window without reducing the existing playback evidence");
var firstEvidence = await service.GetReportTelemetryEvidenceAsync(missionId, report.ReportId, pilotId, false);
Check(firstEvidence.EvidenceStatus == "Exact" && firstEvidence.ReportId == report.ReportId &&
      firstEvidence.TotalTelemetryRecords == firstEvidence.Samples.Count &&
      firstEvidence.Samples.Select(sample => sample.RecordedAt).SequenceEqual(new[] { now.AddMinutes(-10), now }),
     "report evidence returns exactly the generating samples at both coverage boundaries");
await ExpectThrowsAsync<UnauthorizedAccessException>(
    () => service.GetReportTelemetryEvidenceAsync(missionId, report.ReportId, Guid.NewGuid(), false),
    "report telemetry evidence enforces operator ownership");
await ExpectThrowsAsync<KeyNotFoundException>(
    () => service.GetReportTelemetryEvidenceAsync(noTelemetryMissionId, report.ReportId, pilotId, false),
    "a report ID cannot be used through a different mission");
Check(report.TotalFlightDurationMinutes == 10 && report.BatteryConsumedPercentage == 30,
    "report metrics use covered telemetry window");
Check(report.ExecutionRoute is null, "legacy flight without execution snapshot does not borrow the current mission route");
var execution = new MissionFlightExecution
{
    MissionId=missionId,UavId=uavId,PlanHash="immutable-fixture",StartedAt=now.AddMinutes(-10),CompletedAt=now,
    ApprovedPlanJson="""{"altitudeReference":"MSL","waypoints":[{"sequenceOrder":2,"latitude":12.1,"longitude":108.1,"altitude":40,"actionType":"Return"},{"sequenceOrder":1,"latitude":12,"longitude":108,"altitude":null}]}"""
};
db.MissionFlightExecutions.Add(execution);
var currentWaypoint = new Waypoint {Id=Guid.NewGuid(),MissionId=missionId,SequenceOrder=1,Latitude=20,Longitude=110};
db.Waypoints.Add(currentWaypoint);
await db.SaveChangesAsync();
var route = (await service.GetReportByMissionIdAsync(missionId,pilotId,false)).ExecutionRoute;
Check(route?.PlanHash=="immutable-fixture"&&route.AltitudeReference=="MSL"&&route.Waypoints[0].Latitude==12&&route.Waypoints[0].Altitude is null&&route.Waypoints[0].ActionType is null&&route.Waypoints[1].ActionType=="Return",
    "report reads ordered immutable execution waypoints, nullable altitude and action independently of the current plan");
db.Waypoints.Remove(currentWaypoint);
var savedSnapshot = execution.ApprovedPlanJson;
foreach(var malformed in new[]{"not-json","[]","""{"waypoints":[{"longitude":108}]}""","""{"waypoints":[{"latitude":null,"longitude":108}]}"""})
{
    execution.ApprovedPlanJson=malformed;await db.SaveChangesAsync();
    Check((await service.GetReportByMissionIdAsync(missionId,pilotId,false)).ExecutionRoute is null,
        "unusable execution snapshot remains unavailable without fabricated coordinates");
}
execution.ApprovedPlanJson=savedSnapshot;await db.SaveChangesAsync();
await ExpectThrowsAsync<UnauthorizedAccessException>(()=>service.GetReportByMissionIdAsync(missionId,Guid.NewGuid(),false),
    "immutable execution route remains protected by report ownership");
var scopedHistory = await service.GetFlightHistoryAsync(new GetFlightHistoryRequest {UavId=uavId,MissionId=missionId},pilotId);
Check(scopedHistory.TotalItems==1&&scopedHistory.Items.Single().MissionId==missionId,"flight history combines exact mission and UAV filters");
Check((await service.GetFlightHistoryAsync(new GetFlightHistoryRequest {UavId=uavId,MissionId=missionId},Guid.NewGuid())).TotalItems==0,
    "exact mission filter cannot bypass ownership");

var generatedAt = report.GeneratedAt!.Value;
var beforeWindow = Sample(missionId, now.AddMinutes(-25), armed: true, 99m, 5m, 75);
beforeWindow.ReceivedAt = generatedAt.AddSeconds(1);
var otherUav = Sample(missionId, now.AddMinutes(-7), armed: true, 99m, 5m, 75);
otherUav.UAVId = Guid.NewGuid();
var invalid = Sample(missionId, now.AddMinutes(-7), armed: true, 99m, 5m, 75);
invalid.IsValid = false;
db.TelemetryRecords.AddRange(beforeWindow, otherUav, invalid);
await db.SaveChangesAsync();
await service.ProcessQueuedReportsAsync();
Check((await service.GetReportByMissionIdAsync(missionId, pilotId, false)).GenerationStatus == "Available",
    "samples outside the report window, from another UAV or invalid do not make the report outdated");

var late = Sample(missionId, now.AddMinutes(-5), armed: true, 50m, 5m, 75);
late.ReceivedAt = generatedAt.AddTicks(-1);
db.TelemetryRecords.Add(late);
await db.SaveChangesAsync();
await service.ProcessQueuedReportsAsync();
report = await service.GetReportByMissionIdAsync(missionId, pilotId, false);
Check(report.GenerationStatus == "Outdated", "late telemetry marks current report outdated");
var outdatedEvidence = await service.GetReportTelemetryEvidenceAsync(missionId, report.ReportId, pilotId, false);
Check(outdatedEvidence.EvidenceStatus == "Exact" && outdatedEvidence.GenerationStatus == "Outdated" &&
      outdatedEvidence.Samples.Select(sample => sample.RecordedAt).SequenceEqual(firstEvidence.Samples.Select(sample => sample.RecordedAt)),
    "late telemetry never changes the evidence of the original report, even after a delayed database commit");

var regenerated = await service.RegenerateReportAsync(missionId,
    new RegeneratePostFlightReportRequest { Reason = "Include late telemetry" }, managerId);
Check(regenerated.GenerationStatus == "Queued" && regenerated.Revision == 2,
    "manager can queue a new immutable revision");
await service.ProcessQueuedReportsAsync();
var revisions = await service.GetReportRevisionsAsync(missionId, managerId, true);
Check(revisions.Count == 2 && revisions.Single(x => x.Revision == 1).IsCurrent == false &&
      revisions.Single(x => x.Revision == 2).GenerationStatus == "Available",
    "older report revision is preserved");
Check(revisions.Single(x => x.Revision == 2).TotalTelemetryRecords == 3,
    "regenerated report includes late telemetry");
var secondEvidence = await service.GetReportTelemetryEvidenceAsync(missionId, regenerated.ReportId, managerId, true);
Check(secondEvidence.EvidenceStatus == "Exact" && secondEvidence.Samples.Count == 3 &&
      secondEvidence.Samples[1].RecordedAt == late.SourceTimestamp,
     "the regenerated report pins its own evidence and is accessible to a manager");
Check((await service.GetReportTelemetryEvidenceAsync(missionId, report.ReportId, pilotId, false)).Samples.Count == 2,
     "reading a specific old revision does not fall back to the current revision");

var firstReportRow = await db.PostFlightReports.FindAsync(report.ReportId) ?? throw new Exception("Missing report fixture");
var persistedIds = firstReportRow.TelemetrySampleIds!;
firstReportRow.TelemetrySampleIds = [persistedIds[0], Guid.NewGuid()];
await db.SaveChangesAsync();
var incomplete = await service.GetReportTelemetryEvidenceAsync(missionId, report.ReportId, pilotId, false);
Check(incomplete.EvidenceStatus == "Unavailable" && incomplete.UnavailableReason == "SnapshotIncomplete" &&
      incomplete.Samples.Count == 0, "missing exact evidence is disclosed rather than filled with another sample");

firstReportRow.TelemetrySampleIds = null;
await db.SaveChangesAsync();
var ambiguousLegacy = await service.GetReportTelemetryEvidenceAsync(missionId, report.ReportId, pilotId, false);
Check(ambiguousLegacy.EvidenceStatus == "Unavailable" && ambiguousLegacy.UnavailableReason == "LegacyEvidenceUnverifiable" &&
      ambiguousLegacy.Samples.Count == 0, "legacy playback fails closed when scoped candidates disagree with the stored count");
late.ReceivedAt = generatedAt.AddSeconds(1);
await db.SaveChangesAsync();
var reconstructed = await service.GetReportTelemetryEvidenceAsync(missionId, report.ReportId, pilotId, false);
Check(reconstructed.EvidenceStatus == "Reconstructed" && reconstructed.Samples.Count == 2,
     "legacy evidence is labelled reconstructed when time, UAV and stored count agree");
firstReportRow.TelemetrySampleIds = persistedIds;
db.TelemetryRecords.RemoveRange(beforeWindow, otherUav, invalid);
await db.SaveChangesAsync();

(await db.Missions.FindAsync(noTelemetryMissionId))!.Status = "InProgress";
await db.SaveChangesAsync();
await service.RecordTrustedCompletionAsync("completion-no-data", new RecordFlightCompletionRequest
{
    MissionId = noTelemetryMissionId, UavId = uavId, SourceId = "trusted-simulator",
    EventType = "FLIGHT_COMPLETED", CompletedAt = now
});
await service.ProcessQueuedReportsAsync();
var failedReport = await service.GetReportByMissionIdAsync(noTelemetryMissionId, pilotId, false);
Check(failedReport.GenerationStatus == "Failed" && !string.IsNullOrWhiteSpace(failedReport.FailureReason),
    "generation failure is explicit and flight evidence is preserved");
Check((await service.GetReportTelemetryEvidenceAsync(noTelemetryMissionId, failedReport.ReportId, pilotId, false)).Samples.Count == 0,
     "failed reports expose no report telemetry evidence");
Check(await db.FlightCompletionEvents.AnyAsync(x => x.MissionId == noTelemetryMissionId) &&
      await db.PostFlightReports.AnyAsync(x => x.MissionId == noTelemetryMissionId),
    "generation failure retains trusted completion evidence and report state");

Check(await service.SynchronizeOverdueMissionsAsync() == 4,
    "scheduled lifecycle synchronization runs explicitly before analytics");
var analytics = await service.GetOperationalAnalyticsAsync(new GetOperationalAnalyticsRequest(), pilotId);
Check(analytics.TotalFlights == 4 && analytics.CompletedFlights == 3 &&
      analytics.SuccessRatePercentage == 75 && analytics.CompletionRateStatus == "Available",
    "completion rate uses completed over all started flights instead of reports or unstarted cancellations");
Check(analytics.ReportsAvailable == 2 && analytics.ReportsExcluded == 2 &&
      analytics.ReportCoveragePercentage == 50,
    "analytics discloses report coverage and exclusions");
Check(analytics.TotalIncidentsRecorded == 2 && analytics.IncidentSeverityBreakdown["High"] == 1 &&
      analytics.IncidentSeverityBreakdown["Low"] == 1 && analytics.IncidentTypeBreakdown["LowBattery"] == 1 &&
      analytics.IncidentTypeBreakdown["RouteDeviation"] == 1 && analytics.CompletionTrend.Count == 1,
    "analytics includes distinct incident type/severity breakdowns and daily trend");
Check((await db.Missions.FindAsync(overdueActiveMissionId))!.Status == "Completed",
    "scheduled lifecycle reconciles an overdue active flight only from trusted completion evidence");
Check((await db.Missions.FindAsync(overdueApprovedMissionId))!.Status == "Cancelled" &&
      (await db.Missions.FindAsync(overdueNoTelemetryMissionId))!.Status == "Cancelled" &&
      (await db.Missions.FindAsync(overdueDraftMissionId))!.Status == "Cancelled",
    "scheduled lifecycle cancels overdue unstarted missions without fabricating flights");
var incidentReport = await service.GetReportByMissionIdAsync(overdueActiveMissionId, pilotId, false);
Check(incidentReport.GenerationStatus == "Available" && incidentReport.TotalIncidents == 1 &&
      incidentReport.SafetyEvaluation!.Contains("RISK", StringComparison.OrdinalIgnoreCase),
    "trusted overdue completion report records incidents");
await ExpectThrowsAsync<KeyNotFoundException>(
    () => service.GetReportByMissionIdAsync(overdueApprovedMissionId, pilotId, false),
    "overdue approved mission creates no fabricated post-flight report");
await ExpectThrowsAsync<KeyNotFoundException>(
    () => service.GetReportByMissionIdAsync(overdueNoTelemetryMissionId, pilotId, false),
    "overdue approved mission without telemetry creates no report");

db.Missions.Add(OverdueMission(historySyncMissionId, "History synchronization", "Active"));
db.TelemetryRecords.AddRange(
    Sample(historySyncMissionId, now.AddMinutes(-20), armed: true, 25m, 5m, 80),
    Sample(historySyncMissionId, now.AddMinutes(-11), armed: false, 2m, 0m, 72));
await db.SaveChangesAsync();
var history = await service.GetFlightHistoryAsync(new GetFlightHistoryRequest
{
    Search = "History synchronization"
}, pilotId);
Check(history.Items.Single().Status == "Active" &&
      history.Items.Single().ReportStatus == "NotQueued",
    "flight history reads without running scheduled synchronization");
await service.SynchronizeOverdueMissionsAsync();
history = await service.GetFlightHistoryAsync(new GetFlightHistoryRequest { Search = "History synchronization" }, pilotId);
Check(history.Items.Single().Status == "Active" && history.Items.Single().ReportStatus == "NotQueued",
    "scheduled worker does not fabricate completion without trusted terminal evidence");

db.Missions.Add(OverdueMission(
    legacyAvailableReportMissionId, "Legacy active mission with available report", " Active "));
db.PostFlightReports.Add(new PostFlightReport
{
    Id = Guid.NewGuid(), MissionId = legacyAvailableReportMissionId, Revision = 1,
    IsCurrent = true, GenerationStatus = "Available", Status = "Completed",
    GeneratedAt = now.AddMinutes(-5), CreatedAt = now.AddMinutes(-10),
    GenerationReason = "Legacy imported report"
});
db.Incidents.AddRange(
    new Incident
    {
        Id = Guid.NewGuid(), MissionId = legacyAvailableReportMissionId, Title = "Legacy incident 1",
        Type = "Safety", Severity = "Medium", Status = "Resolved", CreatedAt = now.AddMinutes(-15)
    },
    new Incident
    {
        Id = Guid.NewGuid(), MissionId = legacyAvailableReportMissionId, Title = "Legacy incident 2",
        Type = "Safety", Severity = "Low", Status = "Resolved", CreatedAt = now.AddMinutes(-14)
    });
await db.SaveChangesAsync();
await service.SynchronizeOverdueMissionsAsync();
var legacyHistory = await service.GetFlightHistoryAsync(new GetFlightHistoryRequest
{
    Search = "Legacy active mission"
}, pilotId);
Check(legacyHistory.Items.Single().Status.Trim() == "Active" &&
      legacyHistory.Items.Single().ReportStatus == "Available" &&
      legacyHistory.Items.Single().TotalIncidents == 2,
    "legacy report remains readable without fabricating a mission completion transition");
var legacyReport = await service.GetReportByMissionIdAsync(legacyAvailableReportMissionId, pilotId, false);
Check(legacyReport.TotalIncidents == 0 && legacyReport.SafetyEvaluation == null,
    "legacy report evidence is not rewritten without trusted completion reconciliation");

var emptyAnalytics = await service.GetOperationalAnalyticsAsync(new GetOperationalAnalyticsRequest
{
    UavId = Guid.NewGuid()
}, pilotId);
Check(emptyAnalytics.SuccessRatePercentage == null && emptyAnalytics.ReportCoveragePercentage == null,
    "no data is not represented as 100 percent success");
Check(emptyAnalytics.CompletionRateStatus == "Unavailable" &&
      emptyAnalytics.Contract.WindowBasis == "MissionFlightExecution.StartedAt (fallback: Mission.StartTime)" &&
      emptyAnalytics.Contract.Units["totalDistanceKilometers"] == "kilometers" &&
      emptyAnalytics.Contract.SourceLinks.ContainsKey("telemetry"),
    "empty denominator and analytics metadata are explicit in the response contract");

await ExpectThrowsAsync<ArgumentException>(
    () => service.GetOperationalAnalyticsAsync(new GetOperationalAnalyticsRequest
    {
        FromDate = now.UtcDateTime, ToDate = now.AddDays(-1).UtcDateTime
    }, pilotId),
    "invalid analytics date range is rejected");

var similarityTarget = new FlightFeature(Guid.NewGuid(), "Target", 10, 106, 20, 80, uavId, 0, [], [new(10, 106), new(10, 106.2)]);
var closestId = Guid.NewGuid();
var similarityRank = HistoricalSimilarity.Rank(similarityTarget,
[
    new FlightFeature(closestId, "Closest", 10, 106, 20, 80, uavId, 0, [Guid.NewGuid()], similarityTarget.Route),
    new FlightFeature(Guid.NewGuid(), "Distant", 20, 116, 120, 500, Guid.NewGuid(), 4, [], [new(20, 116), new(20, 116.2)]),
    similarityTarget with { MissionId = Guid.NewGuid(), Route = [new(10, 105.8), new(10, 106.2)] }
]);
Check(similarityRank.Count == 2 && similarityRank[0].Flight.MissionId == closestId &&
      similarityRank[0].Score > similarityRank[1].Score,
    "identical route outranks a crossing track with endpoints outside 10 km; distant flight excluded");
Check(HistoricalSimilarity.Rank(similarityTarget, [], 5).Count == 0,
    "historical similarity returns explicit empty evidence without synthetic matches");
var assessmentService = new AiAssessmentService(db);
var assessmentMission = (await db.Missions.FindAsync(missionId))!;
assessmentMission.AverageSpeedMetersPerSecond = 5;
assessmentMission.MaxSpeedMetersPerSecond = 10;
db.Waypoints.AddRange(
    new Waypoint { Id = Guid.NewGuid(), MissionId = missionId, SequenceOrder = 1, Latitude = 10, Longitude = 106, Altitude = 30 },
    new() { Id = Guid.NewGuid(), MissionId = missionId, SequenceOrder = 2, Latitude = 10.001m, Longitude = 106, Altitude = 30 });
await db.SaveChangesAsync();
var assessment = await assessmentService.CreateAsync(new CreateAiAssessmentRequest
{
    MissionRef = missionId.ToString(), MissionVersion = 1
}, pilotId, false, CancellationToken.None);
Check(assessment.Status == "Available" && assessment.Result != null &&
      assessment.Result.HistoricalFlights.Count <= 5 &&
      await db.AiAssessments.AnyAsync(x => x.Id == assessment.Id && x.ContextHash.Length == 64),
    "assessment persists reproducible Top-5 source and feature evidence");
Check((await assessmentService.GetByMissionAsync(missionId.ToString(), pilotId, false, CancellationToken.None)).Count == 1,
    "authorized assessment history returns the stored immutable result");
var changedMission = await db.Missions.FindAsync(missionId);
changedMission!.Name = "Completed route updated";
await db.SaveChangesAsync();
var outdatedAssessment = (await assessmentService.GetByMissionAsync(
    missionId.ToString(), pilotId, false, CancellationToken.None)).Single();
Check(outdatedAssessment.IsOutdated && !string.IsNullOrWhiteSpace(outdatedAssessment.OutdatedReason),
    "assessment history marks captured advice outdated after the mission plan changes");
await ExpectThrowsAsync<KeyNotFoundException>(
    () => assessmentService.GetByMissionAsync(missionId.ToString(), Guid.NewGuid(), false, CancellationToken.None),
    "out-of-scope assessment history is not disclosed");

var planned = Mission(Guid.NewGuid(), "Battery planning fixture", "Approved");
planned.StartTime = DateTime.UtcNow.AddMinutes(5); planned.EndTime = DateTime.UtcNow.AddMinutes(30);
planned.AverageSpeedMetersPerSecond = 5; planned.MaxSpeedMetersPerSecond = 10;
planned.Waypoints = [new Waypoint { Id = Guid.NewGuid(), MissionId = planned.Id, SequenceOrder = 1, Latitude = 10, Longitude = 106, Altitude = 30 },
    new Waypoint { Id = Guid.NewGuid(), MissionId = planned.Id, SequenceOrder = 2, Latitude = 10.001m, Longitude = 106, Altitude = 30 }];
var configuredUav = await db.UAVs.SingleAsync(u => u.Id == uavId);
configuredUav.BatteryCapacityMah = 5200; configuredUav.MaxFlightTimeMinutes = 30;
db.Missions.Add(planned);
var batterySample = Sample(planned.Id, DateTimeOffset.UtcNow, false, 0, 0, 70);
batterySample.BatteryConsumedMah = 300;
db.TelemetryRecords.Add(batterySample);
await db.SaveChangesAsync();
var withBattery = await assessmentService.CreateAsync(new CreateAiAssessmentRequest { MissionRef = planned.Id.ToString() }, pilotId, false, default);
Check(withBattery.Result?.Battery is { Status: "EstimateOnly", CurrentBatteryPercent: 70, ConsumedMah: 300, EstimatedRemainingChargeMah: 3640 },
    "assessment uses backend-owned planned waypoints, configured capacity and fresh FC battery evidence");
Check((await db.AiAssessments.SingleAsync(a => a.Id == withBattery.Id)).ContextSnapshot.Contains("configuredCapacityMah"),
    "battery provenance and calculation inputs are preserved in immutable assessment evidence");
var unknownBattery = Sample(planned.Id, DateTimeOffset.UtcNow.AddSeconds(1), false, 0, 0, 0);
unknownBattery.BatteryLevel = null;
db.TelemetryRecords.Add(unknownBattery); await db.SaveChangesAsync();
var unknownAssessment = await assessmentService.CreateAsync(new CreateAiAssessmentRequest { MissionRef = planned.Id.ToString() }, pilotId, false, default);
Check(unknownAssessment.Result?.Battery is { CurrentBatteryPercent: null, EstimatedRemainingChargeMah: null, MeetsEstimatedRequirement: null } unknown
      && unknown.TelemetrySourceTimestamp == unknownBattery.SourceTimestamp
      && unknown.MissingData.Any(message => message.Contains("remaining battery percentage")),
    "newer unknown battery sample cannot fall back to an older plausible percentage");
Check(unknownAssessment.Result?.Battery is { Status: "EstimateOnly", RequiredBatteryPercent: > 0 } planningEstimate
      && planningEstimate.RequiredBatteryPercent == withBattery.Result!.Battery!.RequiredBatteryPercent
      && planningEstimate.EstimatedRequiredChargeMah == withBattery.Result.Battery.EstimatedRequiredChargeMah,
    "unknown current battery preserves the independent route estimate without establishing available charge");

Console.WriteLine($"{passed} post-flight checks passed.");

Mission Mission(Guid id, string name, string status) => new()
{
    Id = id, CreatedBy = pilotId, UAVId = uavId, Name = name, Status = status,
    StartTime = now.AddMinutes(-10).UtcDateTime, EndTime = status == "Failed" ? now.UtcDateTime : null,
    CreatedAt = now.AddHours(-1).UtcDateTime
};

Mission OverdueMission(Guid id, string name, string status) => new()
{
    Id = id, CreatedBy = pilotId, UAVId = uavId, Name = name, Status = status,
    StartTime = now.AddMinutes(-20).UtcDateTime, EndTime = now.AddMinutes(-10).UtcDateTime,
    CreatedAt = now.AddHours(-1).UtcDateTime
};

void Check(bool condition, string name)
{
    if (!condition) throw new InvalidOperationException($"FAIL: {name}");
    passed++;
    Console.WriteLine($"PASS: {name}");
}

async Task ExpectThrowsAsync<TException>(Func<Task> action, string name) where TException : Exception
{
    try { await action(); throw new InvalidOperationException($"FAIL: {name}"); }
    catch (TException) { Check(true, name); }
}

TelemetryRecord Sample(Guid mission, DateTimeOffset timestamp, bool armed,
    decimal altitude, decimal speed, int battery) => new()
{
    Id = Guid.NewGuid(), MissionId = mission, UAVId = uavId, SourceId = "post-flight-fixture",
    SourceTimestamp = timestamp, ReceivedAt = timestamp, RecordedAt = timestamp,
    Armed = armed, Latitude = 10.762622m + altitude / 100000m,
    Longitude = 106.660172m + altitude / 100000m, Altitude = altitude,
    Speed = speed, BatteryLevel = battery, IsValid = true
};
