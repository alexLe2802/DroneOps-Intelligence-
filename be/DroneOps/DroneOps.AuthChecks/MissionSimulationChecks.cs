using DroneOps.Application.DTOs.Options;
using DroneOps.Application.DTOs.Request.Missions;
using DroneOps.Application.DTOs.Response.Missions;
using DroneOps.Application.Interfaces.Missions;
using DroneOps.Application.Services.Missions;
using DroneOps.Domain.Entities;
using DroneOps.Persistence.Data;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;

namespace DroneOps.AuthChecks;

public static class MissionSimulationChecks
{
    public static async Task RunAsync()
    {
        var passed = 0;

        void Assert(bool condition, string message)
        {
            if (!condition) throw new InvalidOperationException($"MissionSimulationCheck FAILED: {message}");
            passed++;
        }

        // 1. Dual preset generation: Favorable forecast -> Adverse counterfactual
        var waypoints = SampleWaypoints();
        var uav = new SimulationUavSnapshot
        {
            Code = "UAV-SIM-01",
            Name = "Quad Test",
            WeightKg = 1.6,
            MaxWindSpeedMps = 8.5,
            MaxFlightTimeMinutes = 25,
            CruiseSpeedMps = 8.0,
            MaxSpeedMps = 14.0,
        };

        var calmWeather = new WeatherAdvisory
        {
            Available = true,
            Status = "Available",
            Provider = "Open-Meteo",
            MaxWindMetersPerSecond = 2.5m,
            MaxGustMetersPerSecond = 4.0m,
            MaxRainMillimetersPerHour = 0m,
            OverallRisk = "Low",
            Waypoints = [new WaypointWeather { SequenceOrder = 1, WindDirectionDegrees = 90m }],
        };

        var (forecastCalm, cfAdverse) = MissionSimulationEngine.BuildDualPresets(waypoints, uav, calmWeather, 5);
        Assert(forecastCalm.ConditionSummary == "Favorable", "Calm forecast should be classified Favorable.");
        Assert(cfAdverse.ConditionSummary == "Adverse", "Counterfactual for calm forecast should be Adverse.");
        Assert(cfAdverse.WindSpeedMps >= 8.0, "Adverse stress-test wind speed should be elevated.");
        Assert(cfAdverse.SitlParameters.ContainsKey("SIM_WIND_SPD") && cfAdverse.SitlParameters.ContainsKey("SIM_WIND_TURB"),
            "SITL parameters must include SIM_WIND_SPD and SIM_WIND_TURB.");
        Assert(cfAdverse.SitlParamText.Contains("SIM_WIND_SPD,", StringComparison.Ordinal),
            "SITL param text must serialize ArduPilot parameter format.");

        // 2. Dual preset generation: Adverse forecast -> Calm counterfactual
        var badWeather = new WeatherAdvisory
        {
            Available = true,
            Status = "Available",
            Provider = "Visual Crossing",
            MaxWindMetersPerSecond = 10.5m,
            MaxGustMetersPerSecond = 15.0m,
            MaxRainMillimetersPerHour = 5.0m,
            ThunderstormForecast = true,
            OverallRisk = "High",
        };
        var (forecastBad, cfCalm) = MissionSimulationEngine.BuildDualPresets(waypoints, uav, badWeather, 5);
        Assert(forecastBad.ConditionSummary == "Adverse", "Storm forecast should be classified Adverse.");
        Assert(cfCalm.ConditionSummary == "Favorable", "Counterfactual for adverse forecast should be Favorable.");
        Assert(cfCalm.WindSpeedMps <= 2.0, "Calm counterfactual wind speed should be low.");

        // 3. Kinematic simulation: calm completes Go; extreme stress triggers incidents & NoGo/ConditionalGo
        var calmRun = MissionSimulationEngine.RunKinematicSimulation(waypoints, uav, forecastCalm, [], 1800);
        Assert(calmRun.Outcome == "Completed", $"Calm run should complete, got {calmRun.Outcome}.");
        Assert(calmRun.CriticalIncidentCount == 0, "Calm run should have 0 critical incidents.");
        Assert(calmRun.Track.Count >= 3, "Calm run must emit trajectory track points.");

        var extremeOverride = MissionSimulationEngine.ApplyOverrides(cfAdverse, new SimulationWeatherOverrides
        {
            WindSpeedMps = 14.0,
            WindGustMps = 19.0,
            WindDirectionDeg = 270.0,
            InitialBatteryPercent = 28.0,
            BaroNoiseLevel = "heavy",
            GpsNoiseLevel = "heavy",
            Speedup = 8,
        }, uav.MaxWindSpeedMps);
        Assert(extremeOverride.Speedup == 8 && extremeOverride.SitlParameters["SIM_SPEEDUP"] == 8, "Custom speedup must propagate.");

        var stressRun = MissionSimulationEngine.RunKinematicSimulation(waypoints, uav, extremeOverride, [], 1800);
        Assert(stressRun.CriticalIncidentCount > 0, "Extreme wind + low initial battery must produce critical incidents.");
        Assert(stressRun.Incidents.Any(i => i.Type is "WindLimitExceeded" or "LowBatteryFailsafe" or "RtlIncomplete"),
            "Extreme run must detect wind/battery incident.");

        var badForecastRun = MissionSimulationEngine.RunKinematicSimulation(waypoints, uav, forecastBad, [], 1800);
        var calmCfRun = MissionSimulationEngine.RunKinematicSimulation(waypoints, uav, cfCalm, [], 1800);
        var (recNoGo, _) = MissionSimulationEngine.BuildRecommendation([badForecastRun, calmCfRun]);
        Assert(recNoGo == "NoGo", $"Bad forecast + calm counterfactual must recommend NoGo, got {recNoGo}.");

        var (recCond, _) = MissionSimulationEngine.BuildRecommendation([calmRun, stressRun]);
        Assert(recCond == "ConditionalGo", $"Calm forecast + failing stress test must recommend ConditionalGo, got {recCond}.");

        // 4. Service authorization & status gates (InMemory DB)
        var dbOptions = new DbContextOptionsBuilder<AppDbContext>()
            .UseInMemoryDatabase($"sim-checks-{Guid.NewGuid():N}")
            .Options;
        await using var db = new AppDbContext(dbOptions);

        var pilotId = Guid.NewGuid();
        var otherPilotId = Guid.NewGuid();
        var managerId = Guid.NewGuid();
        var uavId = Guid.NewGuid();
        var approvedMissionId = Guid.NewGuid();
        var draftMissionId = Guid.NewGuid();
        var pendingMissionId = Guid.NewGuid();

        db.UAVs.Add(new UAV
        {
            Id = uavId,
            Code = "SITL-1",
            Name = "SITL Quad",
            Status = "Active",
            WeightKg = 1.5m,
            MaxWindSpeedMps = 8.5m,
            MaxFlightTimeMinutes = 25,
            BatteryCapacityMah = 5000,
        });

        db.Missions.AddRange(
            BuildMission(approvedMissionId, pilotId, uavId, "Approved", waypoints),
            BuildMission(draftMissionId, pilotId, uavId, "Draft", waypoints),
            BuildMission(pendingMissionId, pilotId, uavId, "Pending Review", waypoints));
        await db.SaveChangesAsync();

        var service = new MissionSimulationService(
            db,
            new StubWeatherQueryService(calmWeather),
            new HttpClient(),
            Options.Create(new MissionSimulationOptions { Mode = "Physics", DefaultSpeedup = 5 }),
            NullLogger<MissionSimulationService>.Instance);

        // Operator can simulate own Approved mission
        var opRun = await service.RunAsync(approvedMissionId, pilotId, isManager: false, new MissionSimulationRequest { ScenarioMode = "dual" });
        Assert(opRun.Scenarios.Count == 2, "Dual-run must return 2 scenarios.");
        Assert(opRun.Engine == "Kinematic Physics Model", "Engine label must honestly report Kinematic Physics Model.");

        // Operator cannot simulate Draft mission
        var draftBlocked = false;
        try { await service.RunAsync(draftMissionId, pilotId, isManager: false, new MissionSimulationRequest()); }
        catch (InvalidOperationException) { draftBlocked = true; }
        Assert(draftBlocked, "Operator must be blocked from simulating Draft missions.");

        // Operator cannot simulate another pilot's mission
        var otherBlocked = false;
        try { await service.RunAsync(approvedMissionId, otherPilotId, isManager: false, new MissionSimulationRequest()); }
        catch (UnauthorizedAccessException) { otherBlocked = true; }
        Assert(otherBlocked, "Operator must be blocked from simulating another operator's mission.");

        // Manager CAN simulate Pending Review mission for approval validation
        var mgrRun = await service.RunAsync(pendingMissionId, managerId, isManager: true, new MissionSimulationRequest { ScenarioMode = "dual" });
        Assert(mgrRun.Scenarios.Count == 2, "Manager must be able to run dual-weather simulation on Pending Review missions.");

        Console.WriteLine($"{passed} mission simulation checks passed.");
    }

    private static List<Waypoint> SampleWaypoints() =>
    [
        new() { Id = Guid.NewGuid(), SequenceOrder = 1, Latitude = 10.8411m, Longitude = 106.8098m, Altitude = 25m, ActionType = "TakeOff" },
        new() { Id = Guid.NewGuid(), SequenceOrder = 2, Latitude = 10.8445m, Longitude = 106.8098m, Altitude = 30m, ActionType = "FlyThrough" },
        new() { Id = Guid.NewGuid(), SequenceOrder = 3, Latitude = 10.8445m, Longitude = 106.8135m, Altitude = 30m, ActionType = "Return" },
    ];

    private static Mission BuildMission(Guid id, Guid pilotId, Guid uavId, string status, List<Waypoint> waypoints) => new()
    {
        Id = id,
        CreatedBy = pilotId,
        UAVId = uavId,
        Name = $"Sim Test {status}",
        Status = status,
        AltitudeReference = "Relative",
        AverageSpeedMetersPerSecond = 8m,
        MaxSpeedMetersPerSecond = 14m,
        StartTime = DateTime.UtcNow.AddHours(1),
        EndTime = DateTime.UtcNow.AddHours(1).AddMinutes(20),
        CreatedAt = DateTime.UtcNow,
        Waypoints = waypoints.Select(w => new Waypoint
        {
            Id = Guid.NewGuid(),
            MissionId = id,
            SequenceOrder = w.SequenceOrder,
            Latitude = w.Latitude,
            Longitude = w.Longitude,
            Altitude = w.Altitude,
            ActionType = w.ActionType,
            CreatedAt = DateTime.UtcNow,
        }).ToList(),
    };

    private sealed class StubWeatherQueryService(WeatherAdvisory advisory) : IMissionWeatherQueryService
    {
        public Task<WeatherAdvisory> ReadDraftAsync(Mission draft, CancellationToken ct) => Task.FromResult(advisory);
        public Task<WeatherAdvisory> ReadAsync(Guid id, Guid actor, bool manager, bool refresh, CancellationToken cancellationToken = default, Guid? updateRequestId = null)
            => Task.FromResult(advisory);
    }
}
