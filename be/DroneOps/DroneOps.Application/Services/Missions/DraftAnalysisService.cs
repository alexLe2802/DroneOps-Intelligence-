using System.Text.Json;
using DroneOps.Application.DTOs.Request.Missions;
using DroneOps.Application.Interfaces.AI;
using DroneOps.Application.Interfaces.Missions;
using DroneOps.Application.Validators.Missions;
using DroneOps.Domain.Entities;
using DroneOps.Persistence.Data;
using Microsoft.EntityFrameworkCore;

namespace DroneOps.Application.Services.Missions;

public sealed class DraftAnalysisService(AppDbContext db, IMissionWeatherQueryService weather, IAIService ai)
{
    public async Task<object> AnalyzeAsync(DraftAnalysisRequest r, Guid actor, CancellationToken ct)
    {
        if (r.UavId == Guid.Empty || r.Name?.Trim().Length is null or < 2 or > 200 ||
            r.StartTime <= DateTimeOffset.UtcNow || r.EndTime <= r.StartTime)
            throw new ArgumentException("Select an active aircraft, name the mission and enter a valid future schedule.");
        var automatic = r.Automatic == true;
        if (r.Waypoints is not { Count: >= 2 and <= 500 } || r.Waypoints.Where((w, i) =>
            w == null || w.SequenceOrder != i + 1 || w.Latitude is null or < -90 or > 90 || w.Longitude is null or < -180 or > 180 ||
            w.Altitude is null || (automatic ? w.Altitude <= 10 : w.Altitude <= 0) || w.Altitude > 100000 || (i == 0 ? w.ActionType != "TakeOff" :
            i == r.Waypoints.Count - 1 ? w.ActionType is not ("Land" or "Return") : w.ActionType is not ("FlyThrough" or "Hover"))).Any())
            throw new ArgumentException("Enter a valid ordered route with takeoff and a final Land or Return waypoint.");
        if (r.Cruise is < 0.1m or > 1000 || r.Ceiling is < 0.1m or > 1000)
            throw new ArgumentException("Check speed inputs.");

        var uav = await db.UAVs.AsNoTracking().SingleOrDefaultAsync(u => u.Id == r.UavId &&
            u.Pilot.UserId == actor && u.Status == "Active", ct)
            ?? throw new KeyNotFoundException("Active aircraft unavailable for this pilot.");
        var limits = automatic ? r.Limits ?? AutomaticFlightPolicy.DefaultLimits() : null;
        var findings = new List<string>();
        var hardwareCap = uav.MaxSpeedKmh > 0 ? decimal.Floor(uav.MaxSpeedKmh.Value / 3.6m * 100) / 100 : (decimal?)null;
        decimal? ceiling = hardwareCap;
        if (ceiling.HasValue && automatic)
            ceiling = Math.Min(ceiling.Value, limits!.PolicyVersion == "multicopter-envelope-v2" ? AutomaticFlightPolicy.MaximumHorizontal : 5m);
        if (ceiling.HasValue && r.Ceiling.HasValue) ceiling = Math.Min(ceiling.Value, r.Ceiling.Value);
        decimal? cruise = r.Cruise ?? (automatic && limits!.PolicyVersion == "multicopter-envelope-v2" ? AutomaticFlightPolicy.DefaultCruise : null);
        if (ceiling.HasValue && cruise.HasValue) cruise = Math.Min(cruise.Value, ceiling.Value);
        if (r.Cruise > ceiling || r.Ceiling > hardwareCap)
            findings.Add("Entered speed exceeds the limit. Review the recommended value before applying.");
        if (cruise.HasValue && ceiling.HasValue && automatic && cruise < 0.5m)
        {
            cruise = null;
            findings.Add("Speed limit is below the minimum for automatic flight. Review the UAV and flight mode.");
        }
        if (!ceiling.HasValue) findings.Add("UAV profile is missing maximum speed to verify speed limits.");
        if (!cruise.HasValue) findings.Add("Enter a cruise speed to estimate flight duration.");
        if (r.Automatic == null) findings.Add("Select a flight mode to analyze with the appropriate configuration.");
        if (uav.WeightKg == null) findings.Add("UAV profile is missing weight.");

        var plan = MissionPlans.Propose(new Mission { Id = Guid.Empty, CreatedBy = actor }, new CreateMissionRequest {
            Name = r.Name!, UavId = uav.Id, StartTime = r.StartTime.UtcDateTime, EndTime = (r.EndTime ?? r.StartTime).UtcDateTime,
            Waypoints = r.Waypoints.Select(w => new CreateWaypointRequest {
                SequenceOrder = w.SequenceOrder, Latitude = w.Latitude!.Value, Longitude = w.Longitude!.Value,
                Altitude = w.Altitude, ActionType = w.ActionType, Navigation = w.Navigation }).ToList(),
            AutomaticFlightRequested = automatic, AutomaticFlightLimits = limits,
            AltitudeReference = r.AltitudeReference, AverageSpeedMetersPerSecond = cruise ?? 0, MaxSpeedMetersPerSecond = ceiling ?? 0 });
        var policyErrors = automatic ? AutomaticFlightPolicy.Errors(true, r.AltitudeReference, cruise ?? 0, ceiling ?? 0, limits,
            plan.Waypoints.Select(w => (w.Altitude, w.ActionType))).Concat(AutomaticFlightPolicy.NavigationErrors(
            plan.Waypoints.Select(w => (w.Navigation, w.ActionType)), ceiling ?? 0)).ToList() : [];
        findings.AddRange(policyErrors);
        DateTimeOffset? estimatedEnd = null;
        if (cruise >= 0.1m && policyErrors.Count == 0)
        {
            var minutes = MissionBatteryRiskCalculator.EstimateMinutes(plan, cruise.Value);
            if (minutes is > 0 and <= 1440 && r.StartTime.Year < 9999)
            {
                estimatedEnd = r.StartTime.AddMinutes((double)decimal.Ceiling(minutes));
                if (r.EndTime < estimatedEnd) findings.Add("Entered end time is earlier than the estimated completion time.");
                if (minutes > uav.MaxFlightTimeMinutes)
                    findings.Add("Recommendation to postpone flight: estimated duration exceeds the UAV maximum flight time.");
            }
        }
        if (uav.MaxFlightTimeMinutes is null or <= 0)
            findings.Add("UAV profile is missing maximum flight time to verify mission duration.");
        plan.Name = ""; // Renaming a draft does not change the route forecast.
        plan.EndTime = (estimatedEnd ?? r.EndTime ?? r.StartTime).UtcDateTime;
        var forecast = await weather.ReadDraftAsync(plan, ct);
        if (estimatedEnd == null && r.EndTime == null)
            findings.Add("Forecast uses the start time for the entire route because duration or end time is unavailable.");
        if (forecast.Status != "Available") findings.Add($"Forecast status is {forecast.Status}: current weather data is incomplete along the route.");
        const decimal defaultWindLimitMps = 8.5m;
        decimal? windLimit = uav.MaxWindSpeedMps ?? defaultWindLimitMps;
        if (uav.MaxWindSpeedMps == null)
            findings.Add($"UAV wind limit is not recorded; using default {defaultWindLimitMps} m/s for wind checks.");
        if (automatic) windLimit = Math.Min(windLimit.Value, limits!.MaxWindMetersPerSecond);
        var gustLimit = automatic ? limits!.MaxGustMetersPerSecond : (decimal?)null;
        if (automatic && forecast.Waypoints.Any(w => w.WindGustMetersPerSecond == null))
            findings.Add("Wind gust forecast is missing at some waypoints to verify automatic flight limits.");
        var windAlerts = forecast.Waypoints.Where(w => forecast.Status != "Stale" && (w.Status is "Available" or "Partial") &&
            (w.WindSpeedMetersPerSecond > windLimit || w.WindGustMetersPerSecond > gustLimit || w.RiskLevel == "High"))
            .Select(w => new { w.SequenceOrder, w.IsReturnLeg, w.SegmentFrom, w.SegmentTo, w.EstimatedArrivalTime,
                w.ForecastTime, w.WindSpeedMetersPerSecond, w.WindGustMetersPerSecond, w.RiskLevel }).ToList();
        if (windAlerts.Count > 0) findings.Add("Recommendation to postpone flight and review waypoints with weather alerts.");
        var recommendedLimits = automatic ? RecommendLimits(limits!, uav, r, forecast.MaxWindMetersPerSecond, forecast.MaxGustMetersPerSecond) : null;
        var cruiseBasis = r.Cruise.HasValue ? "Pilot input, limited by the known ceiling" :
            cruise.HasValue ? "Automatic flight policy default, limited by the known ceiling" : null;
        var evidence = new { r.Name, r.StartTime, r.EndTime, waypointCount = r.Waypoints.Count, cruiseBasis, uav.Model, uav.WeightKg,
            r.Automatic, cruise, ceiling, estimatedEnd, windLimit, gustLimit, recommendedLimits, forecast.Status, forecast.Provider,
            forecast.FetchedAt, forecast.MaxWindMetersPerSecond, forecast.MaxGustMetersPerSecond, windAlerts, findings };
        string? explanation;
        using var explanationBudget = CancellationTokenSource.CreateLinkedTokenSource(ct);
        explanationBudget.CancelAfter(TimeSpan.FromSeconds(25));
        try { explanation = await ai.ExplainDraftAsync(JsonSerializer.Serialize(evidence), explanationBudget.Token); }
        catch (Exception e) when (!ct.IsCancellationRequested && e is InvalidOperationException or HttpRequestException or JsonException or OperationCanceledException)
        { explanation = null; }
        return new { cruise, cruiseBasis, ceiling, estimatedEnd, findings, windAlerts, windLimit, gustLimit, recommendedLimits,
            weatherStatus = forecast.Status, forecast.Provider, forecast.FetchedAt, explanation };
    }

    // Deterministic advisory values; the pilot chooses what to apply and mission validation still runs separately.
    private static AutomaticFlightLimits RecommendLimits(AutomaticFlightLimits limits, UAV uav, DraftAnalysisRequest r,
        decimal? forecastWind, decimal? forecastGust)
    {
        var v2 = limits.PolicyVersion == "multicopter-envelope-v2";
        var climbCap = v2 ? 8m : 1.5m;
        var descentCap = v2 ? 6m : 1m;
        var landingCap = v2 ? 1.5m : 0.7m;
        var baseTakeoff = v2 ? 2m : 1m;
        var baseClimb = v2 ? 2m : 1m;
        var baseDescent = v2 ? 1.5m : 0.7m;
        var baseLanding = 0.7m;
        var scale = 1m;
        if (forecastWind >= 2.5m || forecastGust >= 4m) scale = Math.Min(scale, 0.85m);
        static decimal Round(decimal value) => Math.Round(value, 1, MidpointRounding.AwayFromZero);
        var climb = Math.Clamp(Round(baseClimb * scale), 1m, climbCap);
        var takeoff = Math.Clamp(Round(baseTakeoff * scale), 1m, climb);
        var descent = Math.Clamp(Round(baseDescent * scale), 0.6m, descentCap);
        var landing = Math.Clamp(Round(baseLanding * (scale < 1m ? 0.9m : 1m)), 0.6m, Math.Min(landingCap, descent));
        var altitudeCap = uav.MaxOperatingAltitudeMeters is > 10.1m
            ? Math.Min(AutomaticFlightPolicy.MaximumAltitude, uav.MaxOperatingAltitudeMeters.Value)
            : AutomaticFlightPolicy.MaximumAltitude;
        var highest = r.Waypoints.Max(w => w.Altitude ?? 0m);
        var altitude = Math.Clamp(Round(Math.Clamp(Math.Ceiling(highest + 5m), 10.1m, altitudeCap)), 10.1m, altitudeCap);
        var windCap = v2 ? 12m : 3m;
        var gustCap = v2 ? 15m : 5m;
        var defaultWind = v2 ? 8m : 3m;
        var defaultGust = v2 ? 12m : 5m;
        var wind = Math.Clamp(Round(Math.Min(windCap, uav.MaxWindSpeedMps is > 0 ? uav.MaxWindSpeedMps.Value : defaultWind)), 0.1m, windCap);
        var gust = uav.MaxWindSpeedMps is > 0 && uav.MaxWindSpeedMps.Value < windCap ? Math.Clamp(Round(wind * 1.5m), wind, gustCap) : Math.Max(wind, defaultGust);
        return new AutomaticFlightLimits(takeoff, climb, descent, landing, altitude, wind, gust, limits.PolicyVersion);
    }
}
