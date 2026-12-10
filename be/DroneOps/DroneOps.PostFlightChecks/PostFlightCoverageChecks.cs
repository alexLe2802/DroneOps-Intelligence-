using DroneOps.Application.DTOs.Request.PostFlight;
using DroneOps.Application.Services.PostFlight;
using DroneOps.Application.Settings;
using DroneOps.Domain.Entities;
using DroneOps.Persistence.Data;
using DroneOps.Persistence.Repositories;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;

internal static class PostFlightCoverageChecks
{
    internal static async Task RunAsync()
    {
        var options = new DbContextOptionsBuilder<AppDbContext>()
            .UseInMemoryDatabase($"postflight-coverage-{Guid.NewGuid()}").Options;
        await using var db = new AppDbContext(options);
        await RunAsync(db);
    }

    internal static async Task RunAsync(AppDbContext db)
    {
        const int gapSeconds = 30;
        var repository = new PostFlightRepository(db);
        var service = new PostFlightService(repository,
            Options.Create(new TelemetryMonitoringOptions { CommunicationLossSeconds = gapSeconds }));
        var end = new DateTimeOffset(2026, 12, 1, 9, 59, 30, TimeSpan.Zero);
        var role = new Role { Id = Guid.NewGuid(), Name = $"coverage-{Guid.NewGuid():N}" };
        var owner = new User { Id = Guid.NewGuid(), RoleId = role.Id, FullName = "Coverage owner", Email = $"coverage-{Guid.NewGuid():N}@test.invalid" };
        var pilot = new Pilot { Id = Guid.NewGuid(), UserId = owner.Id, PilotLicenseNo = $"coverage-{Guid.NewGuid():N}" };
        var uav = new UAV { Id = Guid.NewGuid(), PilotId = pilot.Id, Code = $"coverage-{Guid.NewGuid():N}", Name = "Coverage UAV" };
        db.Roles.Add(role);
        db.Users.Add(owner);
        db.Pilots.Add(pilot);
        db.UAVs.Add(uav);

        // Test a 20-minute flight with seven samples in the final minute and one before takeoff.
        var partial = AddFlight(end.AddMinutes(-20));
        AddSample(partial.MissionId, end.AddMinutes(-21), 10.5m);
        for (var i = 0; i <= 6; i++)
            AddSample(partial.MissionId, end.AddSeconds(-60 + i * 10), 10m + i * 0.000015m);

        var gaps = AddFlight(end.AddMinutes(-15));
        AddSample(gaps.MissionId, end.AddMinutes(-15), 10m);
        AddSample(gaps.MissionId, end.AddSeconds(-20), 10.01m);
        AddSample(gaps.MissionId, end.AddSeconds(-10), null);
        AddSample(gaps.MissionId, end, 10.02m);

        var complete = AddFlight(end.AddMinutes(-1));
        AddSample(complete.MissionId, end.AddMinutes(-1), 10m);
        AddSample(complete.MissionId, end.AddSeconds(-30), 10.00005m);
        AddSample(complete.MissionId, end, 10.0001m);

        var single = AddFlight(end.AddMinutes(-1));
        AddSample(single.MissionId, end.AddSeconds(-30), 10m);

        var fallback = AddFlight(end.AddMinutes(-5), hasExecution: false);
        AddSample(fallback.MissionId, end.AddSeconds(-30), 10m);
        AddSample(fallback.MissionId, end, 10m);

        await db.SaveChangesAsync();
        db.ChangeTracker.Clear();
        await service.ProcessQueuedReportsAsync();
        db.ChangeTracker.Clear();

        var partialReport = await service.GetReportByMissionIdAsync(partial.MissionId, owner.Id, false);
        var history = await service.GetFlightHistoryAsync(new GetFlightHistoryRequest { MissionId = partial.MissionId }, owner.Id);
        Check(partialReport.GenerationStatus == "Available" && partialReport.CoveredTelemetryFrom == end.AddMinutes(-20) &&
              partialReport.TotalTelemetryRecords == 7 && partialReport.TotalFlightDurationMinutes == 20 &&
              partialReport.TelemetrySampleSpanMinutes == 1 && partialReport.FlightDurationSource == "ExecutionWindow" &&
              partialReport.TelemetryCoverageComplete == false && !history.Items.Single().TelemetryCoverageComplete,
            "20-minute flight with only the final minute sampled is partial and excludes pre-execution points");

        var gapReport = await service.GetReportByMissionIdAsync(gaps.MissionId, owner.Id, false);
        var widerGapService = new PostFlightService(repository,
            Options.Create(new TelemetryMonitoringOptions { CommunicationLossSeconds = 3600 }));
        var gapEvidence = await widerGapService.GetReportTelemetryEvidenceAsync(gaps.MissionId, gaps.Id, owner.Id, false);
        Check(gapReport.TotalDistanceMeters is null && gapReport.TelemetryCoverageComplete == false &&
              gapEvidence.TelemetryGapThresholdSeconds == gapSeconds &&
              gapEvidence.Samples.Select(sample => sample.TrackSegmentIndex).SequenceEqual(new int?[] { 0, 1, null, 2 }),
            "distance and track both break at long gaps and missing GPS, using the revision's stored threshold");

        var completeReport = await service.GetReportByMissionIdAsync(complete.MissionId, owner.Id, false);
        var completeHistory = await service.GetFlightHistoryAsync(new GetFlightHistoryRequest { MissionId = complete.MissionId }, owner.Id);
        var completeEvidence = await service.GetReportTelemetryEvidenceAsync(complete.MissionId, complete.Id, owner.Id, false);
        Check(completeReport.TotalDistanceMeters is > 10m and < 12m && completeReport.TelemetryCoverageComplete == true &&
              completeHistory.Items.Single().TelemetryCoverageComplete && completeEvidence.Samples.All(sample => sample.TrackSegmentIndex == 0),
            "continuous samples exactly at the configured gap limit cover the execution and retain measured distance");

        var singleReport = await service.GetReportByMissionIdAsync(single.MissionId, owner.Id, false);
        Check(singleReport.TelemetryCoverageComplete == false && singleReport.TelemetrySampleSpanMinutes == 0 &&
              singleReport.TotalDistanceMeters is null, "one sample cannot establish complete coverage or distance");

        var fallbackReport = await service.GetReportByMissionIdAsync(fallback.MissionId, owner.Id, false);
        Check(fallbackReport.FlightDurationSource == "TelemetrySpan" && fallbackReport.TotalFlightDurationMinutes == 0.5 &&
              fallbackReport.TelemetrySampleSpanMinutes == 0.5 && fallbackReport.TelemetryCoverageComplete is null &&
              fallbackReport.TotalDistanceMeters == 0, "missing trusted start keeps telemetry span and unknown coverage, and observed zero distance stays zero");

        PostFlightReport AddFlight(DateTimeOffset start, bool hasExecution = true)
        {
            var missionId = Guid.NewGuid();
            var scheduledStart = start.AddMinutes(-2);
            db.Missions.Add(new Mission
            {
                Id = missionId, CreatedBy = owner.Id, UAVId = uav.Id, Name = "Coverage fixture",
                Status = "Completed", StartTime = scheduledStart.UtcDateTime, EndTime = end.UtcDateTime
            });
            if (hasExecution)
                db.MissionFlightExecutions.Add(new MissionFlightExecution
                {
                    MissionId = missionId, UavId = uav.Id, StartedAt = start, CompletedAt = end, Outcome = "Completed"
                });
            db.FlightCompletionEvents.Add(new FlightCompletionEvent
            {
                Id = Guid.NewGuid(), MissionId = missionId, UAVId = uav.Id, IsTrusted = true,
                SourceId = "coverage-fixture", IdempotencyKey = missionId.ToString(), EventType = "MISSION_COMPLETED",
                CompletedAt = end, ReceivedAt = end
            });
            var report = new PostFlightReport
            {
                Id = Guid.NewGuid(), MissionId = missionId, CoveredTelemetryFrom = scheduledStart,
                CoveredTelemetryThrough = end, CreatedAt = end
            };
            db.PostFlightReports.Add(report);
            return report;
        }

        void AddSample(Guid missionId, DateTimeOffset at, decimal? latitude)
        {
            db.TelemetryRecords.Add(new TelemetryRecord
            {
                Id = Guid.NewGuid(), MissionId = missionId, UAVId = uav.Id, Latitude = latitude,
                Longitude = latitude.HasValue ? 106m : null, SourceTimestamp = at, ReceivedAt = at, RecordedAt = at
            });
        }
    }

    private static void Check(bool condition, string label)
    {
        if (!condition) throw new InvalidOperationException(label);
        Console.WriteLine($"PASS: {label}");
    }
}
