using System.Net.Http.Json;
using System.Text.Json;
using DroneOps.Application.DTOs.Options;
using DroneOps.Application.DTOs.Request.Missions;
using DroneOps.Application.DTOs.Response.Missions;
using DroneOps.Application.Interfaces.Missions;
using DroneOps.Application.Validators.Missions;
using DroneOps.Domain.Entities;
using DroneOps.Persistence.Data;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace DroneOps.Application.Services.Missions;

public sealed class MissionSimulationService(
    AppDbContext db,
    IMissionWeatherQueryService weatherService,
    HttpClient httpClient,
    IOptions<MissionSimulationOptions> options,
    ILogger<MissionSimulationService> logger)
    : IMissionSimulationService
{
    private static readonly SemaphoreSlim ConcurrencyGate = new(2, 2);

    public async Task<MissionSimulationResponse> GetPresetsAsync(
        Guid missionId,
        Guid actorId,
        bool isManager,
        Guid? updateRequestId,
        CancellationToken cancellationToken = default)
    {
        var context = await LoadSimulationContextAsync(missionId, actorId, isManager, updateRequestId, cancellationToken);
        var (forecastPreset, counterfactualPreset) = MissionSimulationEngine.BuildDualPresets(
            context.PlanningWaypoints,
            context.Uav,
            context.Weather,
            options.Value.DefaultSpeedup);

        var (engineName, engineNote) = DescribeConfiguredEngine();

        return new MissionSimulationResponse
        {
            MissionId = context.Mission.Id,
            UpdateRequestId = updateRequestId,
            MissionName = context.Mission.Name,
            MissionStatus = context.Mission.Status,
            PlanHash = context.PlanHash,
            Engine = engineName,
            EngineNote = engineNote,
            SimulatedAt = DateTimeOffset.UtcNow,
            Recommendation = "Pending",
            RecommendationSummary = "Presets loaded. Review or adjust wind parameters and click Run Simulation.",
            Uav = context.Uav,
            ForecastPreset = forecastPreset,
            CounterfactualPreset = counterfactualPreset,
            Scenarios = [],
            PlannedWaypoints = MapPlannedWaypoints(context.PlanningWaypoints),
        };
    }

    public async Task<MissionSimulationResponse> RunAsync(
        Guid missionId,
        Guid actorId,
        bool isManager,
        MissionSimulationRequest request,
        CancellationToken cancellationToken = default)
    {
        var context = await LoadSimulationContextAsync(missionId, actorId, isManager, request.UpdateRequestId, cancellationToken);
        var (baseForecast, baseCounterfactual) = MissionSimulationEngine.BuildDualPresets(
            context.PlanningWaypoints,
            context.Uav,
            context.Weather,
            options.Value.DefaultSpeedup);

        var mode = (request.ScenarioMode ?? "dual").Trim().ToLowerInvariant();
        if (mode is not ("dual" or "forecast" or "counterfactual"))
            throw new ArgumentException("ScenarioMode must be 'dual', 'forecast', or 'counterfactual'.");

        var presetsToRun = new List<SimulationWeatherPreset>();
        if (mode == "forecast")
        {
            presetsToRun.Add(MissionSimulationEngine.ApplyOverrides(baseForecast, request.CustomWeather, context.Uav.MaxWindSpeedMps));
        }
        else if (mode == "counterfactual")
        {
            presetsToRun.Add(MissionSimulationEngine.ApplyOverrides(baseCounterfactual, request.CustomWeather, context.Uav.MaxWindSpeedMps));
        }
        else
        {
            // Dual-run: Forecast baseline + Counterfactual (if custom overrides supplied, apply to counterfactual or primary)
            presetsToRun.Add(baseForecast);
            presetsToRun.Add(request.CustomWeather is null
                ? baseCounterfactual
                : MissionSimulationEngine.ApplyOverrides(baseCounterfactual, request.CustomWeather, context.Uav.MaxWindSpeedMps));
        }

        var geofences = await db.Geofences.AsNoTracking().ToListAsync(cancellationToken);
        double? plannedWindowSeconds = context.Mission.StartTime.HasValue && context.Mission.EndTime.HasValue && context.Mission.EndTime > context.Mission.StartTime
            ? (context.Mission.EndTime.Value - context.Mission.StartTime.Value).TotalSeconds
            : null;

        var acquired = await ConcurrencyGate.WaitAsync(TimeSpan.FromSeconds(Math.Max(5, options.Value.TimeoutSeconds)), cancellationToken);
        if (!acquired)
            throw new InvalidOperationException("Simulation worker queue is busy. Please retry in a few seconds.");

        try
        {
            var sitlUrl = options.Value.SitlWorkerUrl;
            var engineMode = (options.Value.Mode ?? "Auto").Trim();
            var trySitl = !string.IsNullOrWhiteSpace(sitlUrl) &&
                          (engineMode.Equals("Sitl", StringComparison.OrdinalIgnoreCase) ||
                           engineMode.Equals("Auto", StringComparison.OrdinalIgnoreCase));

            List<SimulationScenarioResult>? scenarioResults = null;
            string engineUsed = "Kinematic Physics Model";
            string engineNote = "Simulated using DroneOps deterministic multi-rotor wind/battery kinematic model.";

            if (trySitl)
            {
                try
                {
                    scenarioResults = await RunOnExternalSitlWorkerAsync(
                        sitlUrl!,
                        context.PlanningWaypoints,
                        context.Uav,
                        presetsToRun,
                        plannedWindowSeconds,
                        cancellationToken);
                    engineUsed = "ArduPilot SITL";
                    engineNote = "Simulated via headless ArduCopter SITL worker with MAVLink SIM_WIND_* parameter injection.";
                }
                catch (Exception ex) when (engineMode.Equals("Auto", StringComparison.OrdinalIgnoreCase))
                {
                    logger.LogWarning(ex, "External SITL worker at {Url} unavailable; falling back to built-in kinematic physics engine.", sitlUrl);
                    engineNote = "ArduPilot SITL worker unreachable; fell back to DroneOps deterministic multi-rotor kinematic model.";
                }
            }

            if (scenarioResults is null)
            {
                // Run scenarios in parallel (bounded by at most 2 scenarios per dual-run)
                var tasks = presetsToRun.Select(preset => Task.Run(() =>
                    MissionSimulationEngine.RunKinematicSimulation(
                        context.PlanningWaypoints,
                        context.Uav,
                        preset,
                        geofences,
                        plannedWindowSeconds), cancellationToken));
                scenarioResults = (await Task.WhenAll(tasks)).ToList();
            }

            var (recommendation, summary) = MissionSimulationEngine.BuildRecommendation(scenarioResults);

            return new MissionSimulationResponse
            {
                MissionId = context.Mission.Id,
                UpdateRequestId = request.UpdateRequestId,
                MissionName = context.Mission.Name,
                MissionStatus = context.Mission.Status,
                PlanHash = context.PlanHash,
                Engine = engineUsed,
                EngineNote = engineNote,
                SimulatedAt = DateTimeOffset.UtcNow,
                Recommendation = recommendation,
                RecommendationSummary = summary,
                Uav = context.Uav,
                ForecastPreset = baseForecast,
                CounterfactualPreset = baseCounterfactual,
                Scenarios = scenarioResults,
                PlannedWaypoints = MapPlannedWaypoints(context.PlanningWaypoints),
            };
        }
        finally
        {
            ConcurrencyGate.Release();
        }
    }

    private async Task<List<SimulationScenarioResult>> RunOnExternalSitlWorkerAsync(
        string workerUrl,
        List<Waypoint> planningWaypoints,
        SimulationUavSnapshot uav,
        List<SimulationWeatherPreset> presets,
        double? plannedWindowSeconds,
        CancellationToken cancellationToken)
    {
        var payload = new
        {
            uav,
            plannedWindowSeconds,
            waypoints = MapPlannedWaypoints(planningWaypoints),
            scenarios = presets,
        };

        using var cts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        cts.CancelAfter(TimeSpan.FromSeconds(Math.Clamp(options.Value.TimeoutSeconds, 15, 180)));

        using var response = await httpClient.PostAsJsonAsync(workerUrl, payload, cts.Token);
        response.EnsureSuccessStatusCode();

        var workerResult = await response.Content.ReadFromJsonAsync<List<SimulationScenarioResult>>(
            MissionValidationService.JsonOptions, cts.Token);

        return workerResult is { Count: > 0 }
            ? workerResult
            : throw new InvalidOperationException("SITL worker returned no scenario results.");
    }

    private (string Engine, string Note) DescribeConfiguredEngine()
    {
        var mode = (options.Value.Mode ?? "Auto").Trim();
        if (!string.IsNullOrWhiteSpace(options.Value.SitlWorkerUrl) && !mode.Equals("Physics", StringComparison.OrdinalIgnoreCase))
            return ("ArduPilot SITL (configured)", "Headless ArduCopter SITL worker is configured for execution.");

        return ("Kinematic Physics Model", "Ready to run deterministic multi-rotor wind/battery simulation (configure MissionSimulation:SitlWorkerUrl to attach ARM64 ArduPilot SITL).");
    }

    private async Task<SimulationContext> LoadSimulationContextAsync(
        Guid missionId,
        Guid actorId,
        bool isManager,
        Guid? updateRequestId,
        CancellationToken ct)
    {
        var mission = await db.Missions
            .AsNoTracking()
            .Include(m => m.Waypoints)
            .Include(m => m.UAV)
            .SingleOrDefaultAsync(m => m.Id == missionId, ct)
            ?? throw new KeyNotFoundException("Mission not found.");

        if (!isManager && mission.CreatedBy != actorId)
            throw new UnauthorizedAccessException("Mission is outside your scope.");

        var normalizedStatus = NormalizeStatus(mission.Status);
        var isApproved = normalizedStatus is "approved" or "ready";
        var isPendingReview = normalizedStatus is "pendingreview" or "pendingapproval" or "pending" or "submitted";

        if (!isManager && !isApproved)
            throw new InvalidOperationException("Flight simulation is only available for Approved missions.");

        if (isManager && !isApproved && !isPendingReview && !updateRequestId.HasValue)
            throw new InvalidOperationException("Managers can only simulate Approved or Pending Review missions.");

        var effectiveMission = mission;
        UAV? effectiveUav = mission.UAV;

        if (updateRequestId.HasValue)
        {
            var review = await db.MissionUpdateRequests
                .AsNoTracking()
                .SingleOrDefaultAsync(r => r.Id == updateRequestId.Value && r.MissionId == missionId, ct)
                ?? throw new KeyNotFoundException("Mission review request not found.");

            var dto = JsonSerializer.Deserialize<CreateMissionRequest>(review.ProposedPlanJson, MissionValidationService.JsonOptions)
                ?? throw new InvalidOperationException("Proposed plan payload is missing.");

            effectiveMission = MissionPlans.Propose(mission, dto);
            if (effectiveMission.UAVId.HasValue && effectiveMission.UAVId != mission.UAVId)
            {
                effectiveUav = await db.UAVs.AsNoTracking()
                    .SingleOrDefaultAsync(u => u.Id == effectiveMission.UAVId.Value, ct);
            }
        }
        else if (effectiveUav is null && effectiveMission.UAVId.HasValue)
        {
            effectiveUav = await db.UAVs.AsNoTracking()
                .SingleOrDefaultAsync(u => u.Id == effectiveMission.UAVId.Value, ct);
        }

        var planningWaypoints = MissionRouteGeometry.PlanningWaypoints(effectiveMission);
        if (planningWaypoints.Count < 2)
            throw new InvalidOperationException("Mission must have at least 2 waypoints to simulate.");

        WeatherAdvisory? weather = null;
        try
        {
            weather = await weatherService.ReadAsync(missionId, actorId, isManager, refresh: false, ct, updateRequestId);
        }
        catch (Exception ex)
        {
            logger.LogWarning(ex, "Weather advisory lookup failed for simulation of mission {MissionId}; proceeding with fallback defaults.", missionId);
        }

        var planHash = MissionValidationService.Hash(effectiveMission);
        var uavSnapshot = MissionSimulationEngine.BuildUavSnapshot(effectiveMission, effectiveUav);

        return new SimulationContext(effectiveMission, planningWaypoints, uavSnapshot, weather, planHash);
    }

    private static string NormalizeStatus(string? status) =>
        (status ?? "").Trim().ToLowerInvariant().Replace(" ", "").Replace("_", "");

    private static List<SimulationPlannedWaypoint> MapPlannedWaypoints(IReadOnlyList<Waypoint> waypoints) =>
        waypoints.Select(w => new SimulationPlannedWaypoint
        {
            SequenceOrder = w.SequenceOrder,
            Latitude = (double)w.Latitude,
            Longitude = (double)w.Longitude,
            AltitudeMeters = (double)(w.Altitude ?? 20m),
            ActionType = w.ActionType ?? "FlyThrough",
        }).ToList();

    private sealed record SimulationContext(
        Mission Mission,
        List<Waypoint> PlanningWaypoints,
        SimulationUavSnapshot Uav,
        WeatherAdvisory? Weather,
        string PlanHash);
}
