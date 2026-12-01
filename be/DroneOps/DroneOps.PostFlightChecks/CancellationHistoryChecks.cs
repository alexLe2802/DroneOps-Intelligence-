using DroneOps.Application.DTOs.Request.PostFlight;
using DroneOps.Application.Services.PostFlight;
using DroneOps.Domain.Entities;
using DroneOps.Persistence.Data;
using DroneOps.Persistence.Repositories;
using Microsoft.EntityFrameworkCore;

internal static class CancellationHistoryChecks
{
    public static async Task RunAsync(AppDbContext db)
    {
        var service = new PostFlightService(new PostFlightRepository(db));
        var owner = Guid.NewGuid();
        var outsider = Guid.NewGuid();
        var uavId = Guid.NewGuid();
        var actualStart = new DateTimeOffset(2026, 11, 28, 23, 58, 0, TimeSpan.Zero);
        var plannedStart = actualStart.AddDays(1);
        var terminal = actualStart.AddMinutes(10);
        var unflown = Mission("Cancelled", plannedStart);
        var cancelledWithExecution = Mission("Cancelled", plannedStart);
        var aborted = Mission("Aborted", plannedStart);
        var expiredWithExecution = Mission("Approved", plannedStart);
        var expiredWithoutExecution = Mission("Approved", plannedStart);

        var role = new Role { Id = Guid.NewGuid(), Name = $"test-{owner:N}" };
        var pilot = new Pilot
        {
            Id = Guid.NewGuid(), UserId = owner, PilotLicenseNo = $"test-{owner:N}", CreatedAt = actualStart.UtcDateTime
        };
        db.Roles.Add(role);
        db.Users.AddRange(
            new User { Id = owner, RoleId = role.Id, Email = $"{owner:N}@test.invalid", FullName = "Owner" },
            new User { Id = outsider, RoleId = role.Id, Email = $"{outsider:N}@test.invalid", FullName = "Outsider" });
        db.Pilots.Add(pilot);
        db.UAVs.Add(new UAV
        {
            Id = uavId, PilotId = pilot.Id, Code = $"test-{uavId:N}", Name = "Test UAV",
            CreatedAt = actualStart
        });
        db.Missions.AddRange(unflown, cancelledWithExecution, aborted, expiredWithExecution, expiredWithoutExecution);
        db.MissionFlightExecutions.AddRange(
            Execution(cancelledWithExecution, terminal, "Aborted"),
            Execution(aborted, terminal, "Aborted"),
            Execution(expiredWithExecution, null, "InProgress"),
            new MissionFlightExecution
            {
                MissionId = expiredWithoutExecution.Id, UavId = Guid.NewGuid(),
                StartedAt = actualStart, CompletedAt = terminal, Outcome = "Aborted"
            });
        db.PostFlightReports.Add(new PostFlightReport
        {
            Id = Guid.NewGuid(), MissionId = aborted.Id, Status = "Aborted", GenerationStatus = "Available",
            TotalFlightDurationMinutes = 10, CoveredTelemetryFrom = actualStart,
            CoveredTelemetryThrough = terminal, CreatedAt = terminal
        });
        db.TelemetryRecords.Add(new TelemetryRecord
        {
            Id = Guid.NewGuid(), MissionId = unflown.Id, UAVId = uavId,
            SourceTimestamp = plannedStart, ReceivedAt = plannedStart,
            RecordedAt = plannedStart, SourceId = "ground-fixture", IsValid = true, Armed = false
        });
        await db.SaveChangesAsync();
        db.ChangeTracker.Clear();

        var plannedDay = plannedStart.UtcDateTime.Date;
        var actualDay = actualStart.UtcDateTime.Date;
        var scope = new GetOperationalAnalyticsRequest { FromDate = plannedDay, ToDate = plannedDay, UavId = uavId };
        var plannedAnalytics = await service.GetOperationalAnalyticsAsync(scope, owner);
        Check(plannedAnalytics.CancelledMissions == 1 && plannedAnalytics.TotalFlights == 0 &&
              plannedAnalytics.ReportsExcluded == 0 && plannedAnalytics.SuccessRatePercentage == null,
            "planned-day cancellations are counted without adding flights, missing reports or telemetry");
        Check((await service.GetOperationalAnalyticsAsync(scope, outsider)).CancelledMissions == 0 &&
              (await service.GetOperationalAnalyticsAsync(scope)).CancelledMissions == 1,
            "cancellation counts honor the operator owner scope and manager access");

        var history = await service.GetFlightHistoryAsync(new GetFlightHistoryRequest
        {
            Status = "Cancelled", FromDate = plannedDay, ToDate = plannedDay, UavId = uavId
        }, owner);
        var cancellation = history.Items.Single();
        Check(cancellation.MissionId == unflown.Id && cancellation.FlightStartedAt == null &&
              cancellation.ReportStatus == "NotApplicable" && cancellation.DurationMinutes == 0,
            "existing cancelled mission appears in the matching registry without a flight duration or report");
        Check((await service.GetFlightHistoryAsync(new GetFlightHistoryRequest { MissionId = unflown.Id }, outsider))
            .TotalItems == 0, "exact cancelled mission ID keeps the history ownership check");

        var actualAnalytics = await service.GetOperationalAnalyticsAsync(new GetOperationalAnalyticsRequest
        {
            FromDate = actualDay, ToDate = actualDay, UavId = uavId
        }, owner);
        Check(actualAnalytics.TotalFlights == 3 && actualAnalytics.CancelledMissions == 1 &&
              actualAnalytics.ReportsAvailable == 1 && actualAnalytics.CompletionTrend.Single().Date == DateOnly.FromDateTime(actualDay),
            "the trusted UTC start drives filters and trends for aborted and cancelled missions with execution");
        var abort = (await service.GetFlightHistoryAsync(new GetFlightHistoryRequest
        {
            MissionId = aborted.Id, FromDate = actualDay, ToDate = actualDay
        }, owner)).Items.Single();
        Check(abort.FlightStartedAt == actualStart.UtcDateTime && abort.StartTime == actualStart.UtcDateTime &&
              abort.ReportStatus == "Available" && abort.DurationMinutes == 10,
            "aborted flight keeps its report and actual start even when scheduled on a different day");
        var recordedCancellation = (await service.GetFlightHistoryAsync(new GetFlightHistoryRequest
        {
            MissionId = cancelledWithExecution.Id
        }, owner)).Items.Single();
        Check(recordedCancellation.FlightStartedAt == actualStart.UtcDateTime && recordedCancellation.ReportStatus == "NotQueued",
            "a cancelled mission with execution retains its recorded start and missing-report status");

        db.FlightCompletionEvents.Add(new FlightCompletionEvent
        {
            Id = Guid.NewGuid(), MissionId = cancelledWithExecution.Id, UAVId = uavId,
            SourceId = "fixture-gateway", IdempotencyKey = $"fixture-{cancelledWithExecution.Id}",
            EventType = "MISSION_ABORTED", CompletedAt = terminal, ReceivedAt = terminal,
            IsTrusted = true, Evidence = "{}"
        });
        foreach (var timestamp in new[] { actualStart, terminal })
            db.TelemetryRecords.Add(new TelemetryRecord
            {
                Id = Guid.NewGuid(), MissionId = cancelledWithExecution.Id, UAVId = uavId,
                SourceTimestamp = timestamp, ReceivedAt = timestamp, RecordedAt = timestamp,
                SourceId = "fixture-gateway", IsValid = true
            });
        await db.SaveChangesAsync();

        var repository = new PostFlightRepository(db);
        var sync = await repository.SynchronizeOverdueMissionsAsync(plannedStart.AddHours(1));
        Check(sync.CancelledMissions == 1 &&
              (await db.Missions.FindAsync(expiredWithExecution.Id))!.Status == "Approved" &&
              (await db.Missions.FindAsync(expiredWithoutExecution.Id))!.Status == "Cancelled",
            "expiry honors execution for the same UAV and ignores mismatched aircraft evidence");
        Check(sync.FinalizedMissions == 1 && await service.ProcessQueuedReportsAsync() == 1,
            "matching trusted terminal evidence recovers a missing report for a previously cancelled flight");
        var recovered = await service.GetReportByMissionIdAsync(cancelledWithExecution.Id, owner, false);
        Check(recovered.Status == "Aborted" && recovered.GenerationStatus == "Available" &&
              recovered.StartTime == actualStart.UtcDateTime && recovered.TotalFlightDurationMinutes == 10,
            "recovered aborted report retains actual start, duration and outcome");
        var repeated = await repository.SynchronizeOverdueMissionsAsync(plannedStart.AddHours(1));
        Check(repeated.CancelledMissions == 0 && repeated.FinalizedMissions == 0 &&
              !await db.PostFlightReports.AnyAsync(report => report.MissionId == expiredWithoutExecution.Id) &&
              await db.PostFlightReports.CountAsync(report => report.MissionId == cancelledWithExecution.Id) == 1,
            "repeated synchronization retains one recovered report and creates none for unflown missions");

        Mission Mission(string status, DateTimeOffset start) => new()
        {
            Id = Guid.NewGuid(), CreatedBy = owner, UAVId = uavId, Name = $"{status} fixture",
            Status = status, StartTime = start.UtcDateTime, EndTime = start.AddMinutes(30).UtcDateTime,
            CreatedAt = start.AddDays(-1).UtcDateTime
        };

        MissionFlightExecution Execution(Mission mission, DateTimeOffset? completedAt, string outcome) => new()
        {
            MissionId = mission.Id, UavId = uavId, StartedAt = actualStart,
            CompletedAt = completedAt, Outcome = outcome
        };
    }

    private static void Check(bool condition, string label)
    {
        if (!condition) throw new InvalidOperationException($"FAIL: {label}");
        Console.WriteLine($"PASS: {label}");
    }
}
