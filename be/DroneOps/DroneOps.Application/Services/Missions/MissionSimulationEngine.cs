using System.Globalization;
using System.Text;
using System.Text.Json;
using DroneOps.Application.DTOs.Request.Missions;
using DroneOps.Application.DTOs.Response.Missions;
using DroneOps.Domain.Entities;

namespace DroneOps.Application.Services.Missions;

public static class MissionSimulationEngine
{
    private const double EarthRadiusMeters = 6_371_000.0;
    private const double BatteryFailsafeRtlPercent = 20.0;
    private const double BatteryWarningPercent = 30.0;
    private const double RouteDeviationWarningMeters = 10.0;
    private const double RouteDeviationCriticalMeters = 25.0;
    private const double GeofenceProximityWarningMeters = 25.0;
    private const double AttitudeWarningDegrees = 30.0;
    private const double AttitudeCriticalDegrees = 38.0;

    public static SimulationUavSnapshot BuildUavSnapshot(Mission mission, UAV? uav)
    {
        var maxWind = uav?.MaxWindSpeedMps is > 0 ? (double)uav.MaxWindSpeedMps.Value : 8.5;
        var weightKg = uav?.WeightKg is > 0 ? (double)uav.WeightKg.Value : 1.5;
        var maxFlightMinutes = uav?.MaxFlightTimeMinutes is > 0 ? uav.MaxFlightTimeMinutes.Value : 25;
        var batteryMah = uav?.BatteryCapacityMah is > 0 ? uav.BatteryCapacityMah.Value : 5000;
        var hardwareMaxMps = uav?.MaxSpeedKmh is > 0 ? (double)uav.MaxSpeedKmh.Value / 3.6 : 15.0;
        var maxSpeed = mission.MaxSpeedMetersPerSecond is > 0
            ? Math.Min((double)mission.MaxSpeedMetersPerSecond.Value, hardwareMaxMps)
            : hardwareMaxMps;
        var cruiseSpeed = mission.AverageSpeedMetersPerSecond is > 0
            ? Math.Min((double)mission.AverageSpeedMetersPerSecond.Value, maxSpeed)
            : Math.Min(8.0, maxSpeed);

        return new SimulationUavSnapshot
        {
            UavId = uav?.Id ?? mission.UAVId,
            Code = string.IsNullOrWhiteSpace(uav?.Code) ? "UNASSIGNED" : uav.Code,
            Name = string.IsNullOrWhiteSpace(uav?.Name) ? "Default Quadcopter" : uav.Name,
            WeightKg = Math.Round(weightKg, 3),
            MaxWindSpeedMps = Math.Round(maxWind, 2),
            BatteryCapacityMah = batteryMah,
            MaxFlightTimeMinutes = maxFlightMinutes,
            CruiseSpeedMps = Math.Round(Math.Max(1.0, cruiseSpeed), 2),
            MaxSpeedMps = Math.Round(Math.Max(2.0, maxSpeed), 2),
        };
    }

    public static (SimulationWeatherPreset Forecast, SimulationWeatherPreset Counterfactual) BuildDualPresets(
        IReadOnlyList<Waypoint> orderedWaypoints,
        SimulationUavSnapshot uav,
        WeatherAdvisory? weather,
        int defaultSpeedup)
    {
        var speedup = Math.Clamp(defaultSpeedup, 1, 10);
        var primaryBearing = ComputePrimaryLegBearing(orderedWaypoints);

        var forecastAvailable = weather is { Available: true };
        var forecastWind = weather?.MaxWindMetersPerSecond is >= 0 ? (double)weather.MaxWindMetersPerSecond.Value : 3.2;
        var forecastGust = weather?.MaxGustMetersPerSecond is >= 0
            ? Math.Max(forecastWind, (double)weather.MaxGustMetersPerSecond.Value)
            : Math.Round(forecastWind * 1.35, 2);
        var forecastRain = weather?.MaxRainMillimetersPerHour is >= 0 ? (double)weather.MaxRainMillimetersPerHour.Value : (double?)null;
        var thunderstorm = weather?.ThunderstormForecast == true;
        var windDir = ExtractWindDirection(weather, (primaryBearing + 45.0) % 360.0);

        var forecastIsAdverse =
            forecastWind >= uav.MaxWindSpeedMps * 0.70 ||
            forecastGust >= uav.MaxWindSpeedMps * 0.85 ||
            (forecastRain ?? 0) >= 2.0 ||
            thunderstorm ||
            string.Equals(weather?.OverallRisk, "High", StringComparison.OrdinalIgnoreCase);

        var forecastBaro = thunderstorm || (forecastRain ?? 0) >= 4.0 ? "heavy"
            : (forecastRain ?? 0) >= 1.0 || forecastGust >= uav.MaxWindSpeedMps * 0.85 ? "light"
            : "none";
        var forecastGps = thunderstorm || (forecastRain ?? 0) >= 5.0 ? "light" : "none";

        var forecastPreset = CreatePreset(
            scenarioKey: "forecast",
            label: "Forecast Baseline (Actual Weather)",
            conditionSummary: forecastIsAdverse ? "Adverse" : "Favorable",
            weatherProvider: weather?.Provider ?? "Open-Meteo (default fallback)",
            fetchedAt: weather?.FetchedAt,
            forecastAvailable: forecastAvailable,
            windSpeedMps: forecastWind,
            windDirectionDeg: windDir,
            windGustMps: forecastGust,
            rainMmPerHour: forecastRain,
            thunderstorm: thunderstorm,
            baroNoise: forecastBaro,
            gpsNoise: forecastGps,
            initialBatteryPercent: 100.0,
            speedup: speedup);

        SimulationWeatherPreset counterfactualPreset;
        if (!forecastIsAdverse)
        {
            // Forecast is favorable -> generate an Adverse Stress-Test scenario
            var stressWind = Math.Round(Math.Max(uav.MaxWindSpeedMps * 0.95, Math.Max(8.5, forecastWind * 1.85)), 2);
            var stressGust = Math.Round(Math.Max(stressWind * 1.45, uav.MaxWindSpeedMps * 1.30), 2);
            // Crosswind/headwind angle relative to primary route bearing for realistic stress test
            var stressDir = Math.Round((primaryBearing + 135.0) % 360.0, 1);

            counterfactualPreset = CreatePreset(
                scenarioKey: "counterfactual",
                label: "Counterfactual Stress-Test (Adverse Weather)",
                conditionSummary: "Adverse",
                weatherProvider: "Counterfactual Stress Generator",
                fetchedAt: weather?.FetchedAt,
                forecastAvailable: forecastAvailable,
                windSpeedMps: stressWind,
                windDirectionDeg: stressDir,
                windGustMps: stressGust,
                rainMmPerHour: 3.5,
                thunderstorm: false,
                baroNoise: "light",
                gpsNoise: "light",
                initialBatteryPercent: 100.0,
                speedup: speedup);
        }
        else
        {
            // Forecast is adverse -> generate a Calm/Ideal Baseline to isolate route vs weather risk
            counterfactualPreset = CreatePreset(
                scenarioKey: "counterfactual",
                label: "Counterfactual Baseline (Calm / Ideal Weather)",
                conditionSummary: "Favorable",
                weatherProvider: "Counterfactual Ideal Generator",
                fetchedAt: weather?.FetchedAt,
                forecastAvailable: forecastAvailable,
                windSpeedMps: 1.5,
                windDirectionDeg: windDir,
                windGustMps: 2.2,
                rainMmPerHour: 0.0,
                thunderstorm: false,
                baroNoise: "none",
                gpsNoise: "none",
                initialBatteryPercent: 100.0,
                speedup: speedup);
        }

        return (forecastPreset, counterfactualPreset);
    }

    public static SimulationWeatherPreset ApplyOverrides(
        SimulationWeatherPreset basePreset,
        SimulationWeatherOverrides? overrides,
        double uavMaxWindSpeedMps)
    {
        if (overrides is null) return basePreset;

        var wind = overrides.WindSpeedMps.HasValue
            ? Math.Clamp(overrides.WindSpeedMps.Value, 0.0, 30.0)
            : basePreset.WindSpeedMps;
        var dir = overrides.WindDirectionDeg.HasValue
            ? ((overrides.WindDirectionDeg.Value % 360.0) + 360.0) % 360.0
            : basePreset.WindDirectionDeg;
        var gust = overrides.WindGustMps.HasValue
            ? Math.Clamp(overrides.WindGustMps.Value, wind, 40.0)
            : Math.Max(wind, basePreset.WindGustMps);
        var baro = NormalizeNoise(overrides.BaroNoiseLevel) ?? basePreset.BaroNoiseLevel;
        var gps = NormalizeNoise(overrides.GpsNoiseLevel) ?? basePreset.GpsNoiseLevel;
        var battery = overrides.InitialBatteryPercent.HasValue
            ? Math.Clamp(overrides.InitialBatteryPercent.Value, 20.0, 100.0)
            : basePreset.InitialBatteryPercent;
        var speedup = overrides.Speedup.HasValue
            ? Math.Clamp(overrides.Speedup.Value, 1, 10)
            : basePreset.Speedup;

        var isAdverse = wind >= uavMaxWindSpeedMps * 0.70 || gust >= uavMaxWindSpeedMps * 0.85 || baro == "heavy" || gps == "heavy";

        return CreatePreset(
            scenarioKey: basePreset.ScenarioKey,
            label: basePreset.Label + " (Custom)",
            conditionSummary: isAdverse ? "Adverse" : "Favorable",
            weatherProvider: basePreset.WeatherProvider,
            fetchedAt: basePreset.ForecastFetchedAt,
            forecastAvailable: basePreset.ForecastAvailable,
            windSpeedMps: wind,
            windDirectionDeg: dir,
            windGustMps: gust,
            rainMmPerHour: basePreset.RainMmPerHour,
            thunderstorm: basePreset.ThunderstormForecast,
            baroNoise: baro,
            gpsNoise: gps,
            initialBatteryPercent: battery,
            speedup: speedup);
    }

    public static SimulationScenarioResult RunKinematicSimulation(
        IReadOnlyList<Waypoint> planningWaypoints,
        SimulationUavSnapshot uav,
        SimulationWeatherPreset weather,
        IReadOnlyList<Geofence> geofences,
        double? plannedWindowSeconds)
    {
        var result = new SimulationScenarioResult
        {
            ScenarioKey = weather.ScenarioKey,
            Label = weather.Label,
            AppliedWeather = weather,
            PlannedWindowSeconds = plannedWindowSeconds,
            MinBatteryPercent = weather.InitialBatteryPercent,
            RemainingBatteryPercent = weather.InitialBatteryPercent,
            MinGroundSpeedMps = uav.CruiseSpeedMps,
        };

        if (planningWaypoints.Count < 2)
        {
            result.Outcome = "Failed";
            result.Incidents.Add(new SimulationIncident
            {
                TimeSeconds = 0,
                SegmentLabel = "Pre-flight",
                Type = "InvalidRoute",
                Severity = "Critical",
                Message = "Mission requires at least 2 waypoints to simulate.",
            });
            result.CriticalIncidentCount = 1;
            return result;
        }

        // Pre-parse geofence polygons once
        var parsedZones = ParseGeofences(geofences);

        // Compute total planned distance
        double plannedDistance = 0;
        for (var i = 1; i < planningWaypoints.Count; i++)
        {
            plannedDistance += MissionRouteGeometry.DistanceMeters(
                planningWaypoints[i - 1].Latitude,
                planningWaypoints[i - 1].Longitude,
                planningWaypoints[i].Latitude,
                planningWaypoints[i].Longitude);
        }
        result.PlannedDistanceMeters = Math.Round(plannedDistance, 1);

        var homeLat = (double)planningWaypoints[0].Latitude;
        var homeLon = (double)planningWaypoints[0].Longitude;
        var homeAlt = (double)(planningWaypoints[0].Altitude ?? 20m);

        var curLat = homeLat;
        var curLon = homeLon;
        var curAlt = 0.0;
        var battery = weather.InitialBatteryPercent;
        var timeSec = 0.0;
        var simulatedDist = 0.0;
        var maxDeviation = 0.0;
        var peakWind = weather.WindSpeedMps;
        var maxTilt = 0.0;
        var minGroundSpeed = double.PositiveInfinity;
        double? minFenceClearance = null;

        var mode = "AUTO";
        var rtlTriggered = false;
        var batteryDepleted = false;
        var geofenceBreached = false;

        // Deduplicate incident types so we record clear distinct episodes
        var recordedIncidentKeys = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        void RecordIncident(string key, SimulationIncident incident)
        {
            if (!recordedIncidentKeys.Add(key)) return;
            result.Incidents.Add(incident);
        }

        // Pre-flight weather hazard check (thunderstorm / heavy rain)
        if (weather.ThunderstormForecast)
        {
            RecordIncident("hazard:thunderstorm", new SimulationIncident
            {
                TimeSeconds = 0,
                SegmentLabel = "WP1 (Takeoff)",
                Type = "WeatherHazard",
                Severity = "Critical",
                Message = "Thunderstorm forecast along mission route. Flight is unsafe due to lightning and severe downdrafts.",
                Latitude = homeLat,
                Longitude = homeLon,
                AltitudeMeters = homeAlt,
            });
        }
        else if ((weather.RainMmPerHour ?? 0) >= 4.0)
        {
            RecordIncident("hazard:rain", new SimulationIncident
            {
                TimeSeconds = 0,
                SegmentLabel = "WP1 (Takeoff)",
                Type = "WeatherHazard",
                Severity = "Warning",
                Message = $"Heavy precipitation ({weather.RainMmPerHour:0.1} mm/h) risks moisture ingress and optical sensor degradation.",
                MeasuredValue = weather.RainMmPerHour,
                ThresholdValue = 4.0,
                Unit = "mm/h",
                Latitude = homeLat,
                Longitude = homeLon,
                AltitudeMeters = homeAlt,
            });
        }

        // Wind blows FROM WindDirectionDeg -> vector pointing TO (dir + 180)
        var windToRad = ((weather.WindDirectionDeg + 180.0) % 360.0) * Math.PI / 180.0;
        var baseHoverDrainPerSec = 100.0 / Math.Max(300.0, uav.MaxFlightTimeMinutes * 60.0);
        var baroNoiseAmp = weather.BaroNoiseLevel switch { "heavy" => 4.5, "light" => 1.8, _ => 0.2 };
        var gpsNoiseAmp = weather.GpsNoiseLevel switch { "heavy" => 6.0, "light" => 2.5, _ => 0.4 };

        // Record takeoff point
        result.Track.Add(new SimulationTrackPoint
        {
            TimeSeconds = 0,
            Latitude = Math.Round(curLat, 7),
            Longitude = Math.Round(curLon, 7),
            AltitudeMeters = 0,
            BatteryPercent = Math.Round(battery, 1),
            GroundSpeedMps = 0,
            TiltDegrees = 0,
            DeviationMeters = 0,
            Mode = "TAKEOFF",
        });

        // Step 1: Takeoff climb to WP1 altitude (~2.5 m/s vertical)
        var climbRate = 2.5;
        var climbSec = Math.Max(4, (int)Math.Ceiling(Math.Max(5.0, homeAlt) / climbRate));
        for (var s = 1; s <= climbSec && battery > 0; s++)
        {
            timeSec += 1.0;
            curAlt = Math.Min(homeAlt, s * climbRate);
            var gust = InstantWindSpeed(weather, timeSec);
            peakWind = Math.Max(peakWind, gust);
            var tilt = EstimateTiltDegrees(gust, uav.MaxWindSpeedMps, uav.WeightKg);
            maxTilt = Math.Max(maxTilt, tilt);
            battery = Math.Max(0, battery - baseHoverDrainPerSec * 1.25 * WindPowerFactor(gust, uav.MaxWindSpeedMps, tilt));
        }

        // Helper to fly toward a target point
        bool FlyLeg(double targetLat, double targetLon, double targetAlt, string segmentLabel, bool isRtlLeg)
        {
            const double dt = 1.0;
            var maxLegSteps = 1800; // hard safety cap per leg (30 min simulated)

            for (var step = 0; step < maxLegSteps; step++)
            {
                var remainingDist = MissionRouteGeometry.DistanceMeters(
                    (decimal)curLat, (decimal)curLon, (decimal)targetLat, (decimal)targetLon);
                if (remainingDist <= 2.0)
                {
                    curLat = targetLat;
                    curLon = targetLon;
                    curAlt = targetAlt;
                    return true;
                }

                timeSec += dt;
                var legBearingRad = BearingRadians(curLat, curLon, targetLat, targetLon);

                var instWind = InstantWindSpeed(weather, timeSec);
                peakWind = Math.Max(peakWind, instWind);

                // Decompose wind onto leg axis
                var windNorth = instWind * Math.Cos(windToRad);
                var windEast = instWind * Math.Sin(windToRad);
                var legNorth = Math.Cos(legBearingRad);
                var legEast = Math.Sin(legBearingRad);

                var tailwindComp = windNorth * legNorth + windEast * legEast;
                var crosswindComp = Math.Abs(-windNorth * legEast + windEast * legNorth);

                // Aircraft attempts to hold cruise airspeed while compensating crosswind
                var airspeedCap = Math.Max(uav.MaxSpeedMps, uav.CruiseSpeedMps);
                var effectiveCruise = isRtlLeg ? Math.Min(uav.CruiseSpeedMps * 1.15, airspeedCap) : uav.CruiseSpeedMps;

                // Crabbing reduces forward airspeed component
                var crosswindCompRatio = Math.Clamp(crosswindComp / Math.Max(1.0, airspeedCap), 0.0, 0.92);
                var forwardAirspeed = effectiveCruise * Math.Sqrt(1.0 - crosswindCompRatio * crosswindCompRatio);
                var groundSpeed = Math.Max(0.4, Math.Min(airspeedCap, forwardAirspeed + tailwindComp * 0.65));
                minGroundSpeed = Math.Min(minGroundSpeed, groundSpeed);

                // Compute tilt angle required to resist wind + forward flight
                var relativeAirspeed = Math.Sqrt(Math.Pow(Math.Max(0, groundSpeed - tailwindComp), 2) + crosswindComp * crosswindComp);
                var tilt = EstimateTiltDegrees(relativeAirspeed, uav.MaxWindSpeedMps, uav.WeightKg);
                maxTilt = Math.Max(maxTilt, tilt);

                // Advance position along leg + lateral wind gust drift + GPS jitter
                var stepDist = Math.Min(remainingDist, groundSpeed * dt);
                var gustExcess = Math.Max(0.0, instWind - uav.MaxWindSpeedMps * 0.65);
                var lateralDriftMeters = (crosswindComp * 0.35 + gustExcess * 1.35) * Math.Sin(timeSec * 0.45)
                                         + gpsNoiseAmp * Math.Cos(timeSec * 0.7);
                var altNoise = baroNoiseAmp * Math.Sin(timeSec * 0.35);

                var perpBearingRad = legBearingRad + Math.PI / 2.0;
                var dNorth = stepDist * legNorth + lateralDriftMeters * 0.25 * Math.Cos(perpBearingRad);
                var dEast = stepDist * legEast + lateralDriftMeters * 0.25 * Math.Sin(perpBearingRad);

                curLat += dNorth / 111_320.0;
                curLon += dEast / (111_320.0 * Math.Max(0.05, Math.Cos(curLat * Math.PI / 180.0)));
                curAlt += Math.Clamp(targetAlt - curAlt, -2.5, 2.5) + altNoise * 0.12;
                simulatedDist += Math.Sqrt(dNorth * dNorth + dEast * dEast);

                // Distance to planned route
                var (deviation, _, _) = MissionRouteGeometry.DistanceToRouteMeters((decimal)curLat, (decimal)curLon, planningWaypoints);
                // Add instantaneous gust excursion to reflect crosstrack displacement
                var effectiveDeviation = Math.Max(deviation, Math.Abs(lateralDriftMeters));
                maxDeviation = Math.Max(maxDeviation, effectiveDeviation);

                // Battery drain model: base hover + cruise + wind/tilt penalty
                var powerFactor = WindPowerFactor(instWind, uav.MaxWindSpeedMps, tilt) * (1.0 + 0.18 * (groundSpeed / Math.Max(1.0, uav.CruiseSpeedMps)));
                battery = Math.Max(0.0, battery - baseHoverDrainPerSec * powerFactor * dt);
                result.MinBatteryPercent = Math.Min(result.MinBatteryPercent, battery);

                // Incident checks
                if (instWind > uav.MaxWindSpeedMps)
                {
                    RecordIncident("wind:exceeded", new SimulationIncident
                    {
                        TimeSeconds = Math.Round(timeSec, 1),
                        SegmentLabel = segmentLabel,
                        Type = "WindLimitExceeded",
                        Severity = instWind > uav.MaxWindSpeedMps * 1.25 ? "Critical" : "Warning",
                        Message = $"Peak gust ({instWind:0.1} m/s) exceeded UAV max wind resistance ({uav.MaxWindSpeedMps:0.1} m/s).",
                        MeasuredValue = Math.Round(instWind, 2),
                        ThresholdValue = Math.Round(uav.MaxWindSpeedMps, 2),
                        Unit = "m/s",
                        Latitude = curLat,
                        Longitude = curLon,
                        AltitudeMeters = Math.Round(curAlt, 1),
                    });
                }

                if (tilt >= AttitudeCriticalDegrees)
                {
                    RecordIncident("attitude:critical", new SimulationIncident
                    {
                        TimeSeconds = Math.Round(timeSec, 1),
                        SegmentLabel = segmentLabel,
                        Type = "AttitudeInstability",
                        Severity = "Critical",
                        Message = $"Sustained tilt angle reached {tilt:0.1}° fighting wind gusts (threshold {AttitudeCriticalDegrees:0}°).",
                        MeasuredValue = Math.Round(tilt, 1),
                        ThresholdValue = AttitudeCriticalDegrees,
                        Unit = "deg",
                        Latitude = curLat,
                        Longitude = curLon,
                        AltitudeMeters = Math.Round(curAlt, 1),
                    });
                }
                else if (tilt >= AttitudeWarningDegrees)
                {
                    RecordIncident("attitude:warning", new SimulationIncident
                    {
                        TimeSeconds = Math.Round(timeSec, 1),
                        SegmentLabel = segmentLabel,
                        Type = "AttitudeInstability",
                        Severity = "Warning",
                        Message = $"High attitude tilt ({tilt:0.1}°) required to hold track in crosswind/gusts.",
                        MeasuredValue = Math.Round(tilt, 1),
                        ThresholdValue = AttitudeWarningDegrees,
                        Unit = "deg",
                        Latitude = curLat,
                        Longitude = curLon,
                        AltitudeMeters = Math.Round(curAlt, 1),
                    });
                }

                if (effectiveDeviation >= RouteDeviationCriticalMeters)
                {
                    RecordIncident($"deviation:critical:{segmentLabel}", new SimulationIncident
                    {
                        TimeSeconds = Math.Round(timeSec, 1),
                        SegmentLabel = segmentLabel,
                        Type = "RouteDeviation",
                        Severity = "Critical",
                        Message = $"Crosswind pushed aircraft {effectiveDeviation:0.1} m off planned corridor (critical limit {RouteDeviationCriticalMeters:0} m).",
                        MeasuredValue = Math.Round(effectiveDeviation, 1),
                        ThresholdValue = RouteDeviationCriticalMeters,
                        Unit = "m",
                        Latitude = curLat,
                        Longitude = curLon,
                        AltitudeMeters = Math.Round(curAlt, 1),
                    });
                }
                else if (effectiveDeviation >= RouteDeviationWarningMeters)
                {
                    RecordIncident($"deviation:warn:{segmentLabel}", new SimulationIncident
                    {
                        TimeSeconds = Math.Round(timeSec, 1),
                        SegmentLabel = segmentLabel,
                        Type = "RouteDeviation",
                        Severity = "Warning",
                        Message = $"Wind drift caused {effectiveDeviation:0.1} m crosstrack deviation on {segmentLabel}.",
                        MeasuredValue = Math.Round(effectiveDeviation, 1),
                        ThresholdValue = RouteDeviationWarningMeters,
                        Unit = "m",
                        Latitude = curLat,
                        Longitude = curLon,
                        AltitudeMeters = Math.Round(curAlt, 1),
                    });
                }

                // Geofence checks along wind-drifted track
                if (parsedZones.Count > 0 && ((int)timeSec % 2 == 0))
                {
                    foreach (var zone in parsedZones)
                    {
                        var inside = PointInPolygon(curLat, curLon, zone.Polygon);
                        if (inside)
                        {
                            geofenceBreached = true;
                            minFenceClearance = 0;
                            RecordIncident($"geofence:breach:{zone.Name}", new SimulationIncident
                            {
                                TimeSeconds = Math.Round(timeSec, 1),
                                SegmentLabel = segmentLabel,
                                Type = "GeofenceBreach",
                                Severity = "Critical",
                                Message = $"Wind drift pushed trajectory inside restricted zone '{zone.Name}'.",
                                MeasuredValue = 0,
                                ThresholdValue = 0,
                                Unit = "m",
                                Latitude = curLat,
                                Longitude = curLon,
                                AltitudeMeters = Math.Round(curAlt, 1),
                            });
                        }
                        else
                        {
                            var distToZone = DistanceToPolygonEdgesMeters(curLat, curLon, zone.Polygon);
                            minFenceClearance = minFenceClearance.HasValue
                                ? Math.Min(minFenceClearance.Value, distToZone)
                                : distToZone;

                            if (distToZone < GeofenceProximityWarningMeters)
                            {
                                RecordIncident($"geofence:prox:{zone.Name}", new SimulationIncident
                                {
                                    TimeSeconds = Math.Round(timeSec, 1),
                                    SegmentLabel = segmentLabel,
                                    Type = "GeofenceProximity",
                                    Severity = "Warning",
                                    Message = $"Trajectory drifted within {distToZone:0.1} m of restricted zone '{zone.Name}'.",
                                    MeasuredValue = Math.Round(distToZone, 1),
                                    ThresholdValue = GeofenceProximityWarningMeters,
                                    Unit = "m",
                                    Latitude = curLat,
                                    Longitude = curLon,
                                    AltitudeMeters = Math.Round(curAlt, 1),
                                });
                            }
                        }
                    }
                }

                // Sample track point every 3 seconds
                if ((int)timeSec % 3 == 0)
                {
                    result.Track.Add(new SimulationTrackPoint
                    {
                        TimeSeconds = Math.Round(timeSec, 1),
                        Latitude = Math.Round(curLat, 7),
                        Longitude = Math.Round(curLon, 7),
                        AltitudeMeters = Math.Round(Math.Max(0, curAlt), 1),
                        BatteryPercent = Math.Round(battery, 1),
                        GroundSpeedMps = Math.Round(groundSpeed, 2),
                        TiltDegrees = Math.Round(tilt, 1),
                        DeviationMeters = Math.Round(effectiveDeviation, 1),
                        Mode = mode,
                    });
                }

                // Battery reserve warning
                if (battery <= BatteryWarningPercent && battery > BatteryFailsafeRtlPercent)
                {
                    RecordIncident("battery:reserve", new SimulationIncident
                    {
                        TimeSeconds = Math.Round(timeSec, 1),
                        SegmentLabel = segmentLabel,
                        Type = "BatteryReserveWarning",
                        Severity = "Warning",
                        Message = $"Battery fell below {BatteryWarningPercent:0}% reserve ({battery:0.1}%) under wind load.",
                        MeasuredValue = Math.Round(battery, 1),
                        ThresholdValue = BatteryWarningPercent,
                        Unit = "%",
                        Latitude = curLat,
                        Longitude = curLon,
                        AltitudeMeters = Math.Round(curAlt, 1),
                    });
                }

                // Battery failsafe RTL trigger
                if (!isRtlLeg && battery <= BatteryFailsafeRtlPercent)
                {
                    rtlTriggered = true;
                    mode = "RTL";
                    RecordIncident("battery:rtl", new SimulationIncident
                    {
                        TimeSeconds = Math.Round(timeSec, 1),
                        SegmentLabel = segmentLabel,
                        Type = "LowBatteryFailsafe",
                        Severity = "Critical",
                        Message = $"Battery reached failsafe threshold ({battery:0.1}% <= {BatteryFailsafeRtlPercent:0}%) on {segmentLabel}. Triggered automatic RTL.",
                        MeasuredValue = Math.Round(battery, 1),
                        ThresholdValue = BatteryFailsafeRtlPercent,
                        Unit = "%",
                        Latitude = curLat,
                        Longitude = curLon,
                        AltitudeMeters = Math.Round(curAlt, 1),
                    });
                    return false;
                }

                if (battery <= 0.1)
                {
                    batteryDepleted = true;
                    RecordIncident("battery:depleted", new SimulationIncident
                    {
                        TimeSeconds = Math.Round(timeSec, 1),
                        SegmentLabel = segmentLabel,
                        Type = "RtlIncomplete",
                        Severity = "Critical",
                        Message = $"Battery depleted to 0% before completing {(isRtlLeg ? "RTL return to Home" : segmentLabel)}.",
                        MeasuredValue = 0,
                        ThresholdValue = BatteryFailsafeRtlPercent,
                        Unit = "%",
                        Latitude = curLat,
                        Longitude = curLon,
                        AltitudeMeters = Math.Round(curAlt, 1),
                    });
                    return false;
                }
            }

            return false;
        }

        // Execute mission legs
        for (var i = 1; i < planningWaypoints.Count; i++)
        {
            var prev = planningWaypoints[i - 1];
            var next = planningWaypoints[i];
            var isReturnLeg = i == planningWaypoints.Count - 1 &&
                              string.Equals(prev.ActionType, "Return", StringComparison.OrdinalIgnoreCase);
            var segLabel = isReturnLeg
                ? $"Return WP{prev.SequenceOrder}→WP1 (RTL)"
                : $"WP{prev.SequenceOrder}→WP{next.SequenceOrder}";
            var targetAlt = (double)(next.Altitude ?? prev.Altitude ?? 20m);

            var legCompleted = FlyLeg((double)next.Latitude, (double)next.Longitude, targetAlt, segLabel, isRtlLeg: false);
            if (!legCompleted)
            {
                if (rtlTriggered && !batteryDepleted)
                {
                    // Attempt RTL back to Home (WP1)
                    FlyLeg(homeLat, homeLon, Math.Max(curAlt, homeAlt), "Failsafe RTL→WP1", isRtlLeg: true);
                }
                break;
            }

            // Hover dwell if waypoint action is Hover
            if (string.Equals(next.ActionType, "Hover", StringComparison.OrdinalIgnoreCase) && battery > BatteryFailsafeRtlPercent)
            {
                for (var h = 0; h < 10; h++)
                {
                    timeSec += 1.0;
                    var gust = InstantWindSpeed(weather, timeSec);
                    var tilt = EstimateTiltDegrees(gust, uav.MaxWindSpeedMps, uav.WeightKg);
                    battery = Math.Max(0, battery - baseHoverDrainPerSec * WindPowerFactor(gust, uav.MaxWindSpeedMps, tilt));
                }
            }
        }

        // Landing descent
        if (!batteryDepleted)
        {
            var descentSec = Math.Max(4, (int)Math.Ceiling(Math.Max(5.0, curAlt) / 2.0));
            timeSec += descentSec;
            battery = Math.Max(0, battery - baseHoverDrainPerSec * descentSec * 0.9);
            curAlt = 0;
        }

        // Final track point
        result.Track.Add(new SimulationTrackPoint
        {
            TimeSeconds = Math.Round(timeSec, 1),
            Latitude = Math.Round(curLat, 7),
            Longitude = Math.Round(curLon, 7),
            AltitudeMeters = Math.Round(curAlt, 1),
            BatteryPercent = Math.Round(battery, 1),
            GroundSpeedMps = 0,
            TiltDegrees = 0,
            DeviationMeters = Math.Round(maxDeviation, 1),
            Mode = batteryDepleted ? "FAILSAFE_LAND" : "LAND",
        });

        // Schedule overrun check
        var scheduleOverrun = plannedWindowSeconds.HasValue && plannedWindowSeconds.Value > 0 && timeSec > plannedWindowSeconds.Value;
        if (scheduleOverrun)
        {
            RecordIncident("schedule:overrun", new SimulationIncident
            {
                TimeSeconds = Math.Round(timeSec, 1),
                SegmentLabel = "Mission Window",
                Type = "ScheduleOverrun",
                Severity = "Warning",
                Message = $"Simulated duration ({timeSec / 60.0:0.1} min) exceeded booked flight window ({plannedWindowSeconds!.Value / 60.0:0.1} min) due to headwind drag.",
                MeasuredValue = Math.Round(timeSec / 60.0, 1),
                ThresholdValue = Math.Round(plannedWindowSeconds.Value / 60.0, 1),
                Unit = "min",
                Latitude = curLat,
                Longitude = curLon,
                AltitudeMeters = 0,
            });
        }

        result.RemainingBatteryPercent = Math.Round(battery, 1);
        result.MinBatteryPercent = Math.Round(Math.Min(result.MinBatteryPercent, battery), 1);
        result.SimulatedDurationSeconds = Math.Round(timeSec, 1);
        result.ScheduleOverrun = scheduleOverrun;
        result.SimulatedDistanceMeters = Math.Round(simulatedDist, 1);
        result.MaxPathDeviationMeters = Math.Round(maxDeviation, 1);
        result.MinGeofenceClearanceMeters = minFenceClearance.HasValue ? Math.Round(minFenceClearance.Value, 1) : null;
        result.PeakWindMps = Math.Round(peakWind, 2);
        result.MaxTiltDegrees = Math.Round(maxTilt, 1);
        result.MinGroundSpeedMps = double.IsInfinity(minGroundSpeed) ? 0 : Math.Round(minGroundSpeed, 2);

        result.CriticalIncidentCount = result.Incidents.Count(i => string.Equals(i.Severity, "Critical", StringComparison.OrdinalIgnoreCase));
        result.WarningIncidentCount = result.Incidents.Count(i => !string.Equals(i.Severity, "Critical", StringComparison.OrdinalIgnoreCase));

        result.Outcome = batteryDepleted ? "BatteryDepleted"
            : geofenceBreached ? "GeofenceBreach"
            : rtlTriggered ? "EarlyRtl"
            : scheduleOverrun ? "ScheduleOverrun"
            : "Completed";

        return result;
    }

    public static (string Recommendation, string Summary) BuildRecommendation(IReadOnlyList<SimulationScenarioResult> scenarios)
    {
        if (scenarios.Count == 0)
            return ("Pending", "Run simulation to evaluate weather resilience and predicted incidents.");

        var forecast = scenarios.FirstOrDefault(s => s.ScenarioKey == "forecast") ?? scenarios[0];
        var counterfactual = scenarios.FirstOrDefault(s => s.ScenarioKey == "counterfactual");

        if (forecast.CriticalIncidentCount > 0 || forecast.Outcome is "BatteryDepleted" or "GeofenceBreach" or "EarlyRtl" or "Failed")
        {
            if (counterfactual is not null && counterfactual.CriticalIncidentCount == 0 && counterfactual.Outcome == "Completed")
            {
                return ("NoGo",
                    $"Forecast weather triggered {forecast.CriticalIncidentCount} critical incident(s) ({forecast.Outcome}, {forecast.RemainingBatteryPercent:0.0}% battery left), " +
                    $"whereas the calm counterfactual completed safely ({counterfactual.RemainingBatteryPercent:0.0}% left). Recommendation: Do not fly in this weather window — reschedule for calmer conditions.");
            }

            if (counterfactual is not null && counterfactual.CriticalIncidentCount > 0)
            {
                return ("NoGo",
                    $"Both forecast ({forecast.Outcome}) and counterfactual ({counterfactual.Outcome}) scenarios encountered critical incidents. " +
                    "This indicates a route, battery, or airspace design limitation beyond weather alone. Revise the mission plan or assign a higher-endurance UAV.");
            }

            return ("NoGo",
                $"Simulated flight under forecast conditions triggered {forecast.CriticalIncidentCount} critical incident(s) ({forecast.Outcome}, {forecast.RemainingBatteryPercent:0.0}% battery remaining). Flight is not recommended.");
        }

        if (forecast.WarningIncidentCount > 0 ||
            (counterfactual is not null && (counterfactual.CriticalIncidentCount > 0 || counterfactual.WarningIncidentCount > 0)))
        {
            var cfNote = counterfactual is not null && counterfactual.CriticalIncidentCount > 0
                ? $" Under adverse stress-test ({counterfactual.AppliedWeather.WindSpeedMps:0.1} m/s wind), {counterfactual.CriticalIncidentCount} critical incident(s) occurred ({counterfactual.Outcome})."
                : counterfactual is not null && counterfactual.WarningIncidentCount > 0
                    ? $" Counterfactual scenario flagged {counterfactual.WarningIncidentCount} warning(s)."
                    : "";

            return ("ConditionalGo",
                $"Forecast scenario completed with {forecast.RemainingBatteryPercent:0.0}% battery remaining ({forecast.WarningIncidentCount} warning(s)).{cfNote} " +
                "Recommendation: Conditional Go — monitor live wind gusts closely before takeoff and keep RTL reserve margin.");
        }

        var dualSuffix = counterfactual is not null
            ? $" Both forecast ({forecast.RemainingBatteryPercent:0.0}% battery left) and counterfactual ({counterfactual.RemainingBatteryPercent:0.0}% battery left) completed without incidents."
            : $" Completed with {forecast.RemainingBatteryPercent:0.0}% battery remaining and {forecast.MaxPathDeviationMeters:0.1} m max deviation.";

        return ("Go", $"Simulation passed with no predicted incidents.{dualSuffix}");
    }

    public static string SerializeSitlParams(Dictionary<string, double> parameters, string label)
    {
        var sb = new StringBuilder();
        sb.AppendLine($"# DroneOps Weather Simulation Parameters — {label}");
        sb.AppendLine("# Load in Mission Planner: Config -> Full Parameter List -> Load from file -> Write Params");
        foreach (var (key, value) in parameters.OrderBy(kv => kv.Key, StringComparer.Ordinal))
        {
            sb.AppendLine(string.Create(CultureInfo.InvariantCulture, $"{key},{value:0.###}"));
        }
        return sb.ToString();
    }

    private static SimulationWeatherPreset CreatePreset(
        string scenarioKey,
        string label,
        string conditionSummary,
        string weatherProvider,
        DateTimeOffset? fetchedAt,
        bool forecastAvailable,
        double windSpeedMps,
        double windDirectionDeg,
        double windGustMps,
        double? rainMmPerHour,
        bool thunderstorm,
        string baroNoise,
        string gpsNoise,
        double initialBatteryPercent,
        int speedup)
    {
        var cleanWind = Math.Round(Math.Clamp(windSpeedMps, 0, 30), 2);
        var cleanGust = Math.Round(Math.Clamp(Math.Max(cleanWind, windGustMps), 0, 40), 2);
        var cleanDir = Math.Round(((windDirectionDeg % 360.0) + 360.0) % 360.0, 1);
        var turbulence = Math.Round(Math.Clamp((cleanGust - cleanWind) * 0.45, 0.0, 10.0), 2);

        var baroVal = baroNoise switch { "heavy" => 1.5, "light" => 0.5, _ => 0.0 };
        var gpsVal = gpsNoise switch { "heavy" => 2.5, "light" => 0.8, _ => 0.0 };

        var sitlParams = new Dictionary<string, double>(StringComparer.Ordinal)
        {
            ["SIM_WIND_SPD"] = cleanWind,
            ["SIM_WIND_DIR"] = cleanDir,
            ["SIM_WIND_TURB"] = turbulence,
            ["SIM_BARO_NOISE"] = baroVal,
            ["SIM_GPS_NOISE"] = gpsVal,
            ["SIM_SPEEDUP"] = speedup,
        };

        return new SimulationWeatherPreset
        {
            ScenarioKey = scenarioKey,
            Label = label,
            ConditionSummary = conditionSummary,
            WeatherProvider = weatherProvider,
            ForecastFetchedAt = fetchedAt,
            ForecastAvailable = forecastAvailable,
            WindSpeedMps = cleanWind,
            WindDirectionDeg = cleanDir,
            WindGustMps = cleanGust,
            TurbulenceIndex = turbulence,
            RainMmPerHour = rainMmPerHour.HasValue ? Math.Round(rainMmPerHour.Value, 2) : null,
            ThunderstormForecast = thunderstorm,
            BaroNoiseLevel = baroNoise,
            GpsNoiseLevel = gpsNoise,
            InitialBatteryPercent = Math.Round(Math.Clamp(initialBatteryPercent, 20, 100), 1),
            Speedup = speedup,
            SitlParameters = sitlParams,
            SitlParamText = SerializeSitlParams(sitlParams, label),
        };
    }

    private static string? NormalizeNoise(string? value)
    {
        if (string.IsNullOrWhiteSpace(value)) return null;
        return value.Trim().ToLowerInvariant() switch
        {
            "none" => "none",
            "light" => "light",
            "heavy" => "heavy",
            _ => null
        };
    }

    private static double InstantWindSpeed(SimulationWeatherPreset weather, double timeSec)
    {
        var gustDelta = Math.Max(0.0, weather.WindGustMps - weather.WindSpeedMps);
        // Deterministic multi-frequency gust wave
        var wave = 0.5 + 0.35 * Math.Sin(timeSec * 0.19) + 0.15 * Math.Cos(timeSec * 0.53);
        return Math.Max(0.0, weather.WindSpeedMps + gustDelta * Math.Clamp(wave, 0.0, 1.0));
    }

    private static double EstimateTiltDegrees(double relativeAirspeedMps, double uavMaxWindMps, double weightKg)
    {
        var weightStabilityFactor = Math.Clamp(1.5 / Math.Max(0.4, weightKg), 0.75, 1.35);
        var ratio = (relativeAirspeedMps / Math.Max(4.0, uavMaxWindMps)) * weightStabilityFactor;
        var tilt = Math.Atan(ratio * 0.52) * (180.0 / Math.PI);
        return Math.Clamp(tilt, 0.0, 48.0);
    }

    private static double WindPowerFactor(double windMps, double uavMaxWindMps, double tiltDegrees)
    {
        var tiltRad = Math.Clamp(tiltDegrees, 0.0, 50.0) * Math.PI / 180.0;
        var thrustPenalty = 1.0 / Math.Max(0.55, Math.Cos(tiltRad));
        var dragRatio = windMps / Math.Max(4.0, uavMaxWindMps);
        return thrustPenalty * (1.0 + 0.32 * dragRatio * dragRatio);
    }

    private static double ComputePrimaryLegBearing(IReadOnlyList<Waypoint> waypoints)
    {
        if (waypoints.Count < 2) return 0.0;
        var rad = BearingRadians((double)waypoints[0].Latitude, (double)waypoints[0].Longitude,
            (double)waypoints[1].Latitude, (double)waypoints[1].Longitude);
        return ((rad * 180.0 / Math.PI) + 360.0) % 360.0;
    }

    private static double BearingRadians(double lat1, double lon1, double lat2, double lon2)
    {
        var phi1 = lat1 * Math.PI / 180.0;
        var phi2 = lat2 * Math.PI / 180.0;
        var dLon = (lon2 - lon1) * Math.PI / 180.0;
        var y = Math.Sin(dLon) * Math.Cos(phi2);
        var x = Math.Cos(phi1) * Math.Sin(phi2) - Math.Sin(phi1) * Math.Cos(phi2) * Math.Cos(dLon);
        return Math.Atan2(y, x);
    }

    private static double ExtractWindDirection(WeatherAdvisory? weather, double fallbackDeg)
    {
        if (weather?.Waypoints is { Count: > 0 })
        {
            var firstWithDir = weather.Waypoints.FirstOrDefault(w => w.WindDirectionDegrees.HasValue);
            if (firstWithDir?.WindDirectionDegrees is { } deg)
                return ((double)deg % 360.0 + 360.0) % 360.0;
        }
        return ((fallbackDeg % 360.0) + 360.0) % 360.0;
    }

    private sealed record ParsedGeofence(string Name, List<(double Lat, double Lon)> Polygon);

    private static List<ParsedGeofence> ParseGeofences(IReadOnlyList<Geofence> geofences)
    {
        var list = new List<ParsedGeofence>();
        foreach (var fence in geofences)
        {
            if (string.IsNullOrWhiteSpace(fence.Coordinates)) continue;
            try
            {
                using var doc = JsonDocument.Parse(fence.Coordinates);
                if (doc.RootElement.ValueKind != JsonValueKind.Array) continue;
                var pts = new List<(double Lat, double Lon)>();
                foreach (var el in doc.RootElement.EnumerateArray())
                {
                    if (el.ValueKind == JsonValueKind.Object)
                    {
                        if (TryReadCoord(el, "lat", "latitude", out var lat) && TryReadCoord(el, "lng", "lon", "longitude", out var lon))
                            pts.Add((lat, lon));
                    }
                    else if (el.ValueKind == JsonValueKind.Array && el.GetArrayLength() >= 2)
                    {
                        var a = el[0].GetDouble();
                        var b = el[1].GetDouble();
                        // GeoJSON uses [lon, lat] while some polygons use [lat, lon]
                        pts.Add(Math.Abs(a) <= 90 && Math.Abs(b) > 90 ? (a, b) : (b, a));
                    }
                }
                if (pts.Count >= 3)
                    list.Add(new ParsedGeofence(string.IsNullOrWhiteSpace(fence.Name) ? "Restricted Zone" : fence.Name, pts));
            }
            catch
            {
                // Ignore malformed geofence JSON during simulation
            }
        }
        return list;
    }

    private static bool TryReadCoord(JsonElement el, string k1, string k2, out double value)
    {
        foreach (var prop in el.EnumerateObject())
        {
            if (prop.Name.Equals(k1, StringComparison.OrdinalIgnoreCase) || prop.Name.Equals(k2, StringComparison.OrdinalIgnoreCase))
            {
                if (prop.Value.ValueKind == JsonValueKind.Number && prop.Value.TryGetDouble(out value))
                    return true;
            }
        }
        value = 0;
        return false;
    }

    private static bool TryReadCoord(JsonElement el, string k1, string k2, string k3, out double value)
    {
        if (TryReadCoord(el, k1, k2, out value)) return true;
        return TryReadCoord(el, k3, k3, out value);
    }

    private static bool PointInPolygon(double lat, double lon, IReadOnlyList<(double Lat, double Lon)> poly)
    {
        var inside = false;
        for (int i = 0, j = poly.Count - 1; i < poly.Count; j = i++)
        {
            var yi = poly[i].Lat;
            var xi = poly[i].Lon;
            var yj = poly[j].Lat;
            var xj = poly[j].Lon;
            var intersect = ((yi > lat) != (yj > lat)) &&
                            (lon < (xj - xi) * (lat - yi) / ((yj - yi) == 0 ? 1e-12 : (yj - yi)) + xi);
            if (intersect) inside = !inside;
        }
        return inside;
    }

    private static double DistanceToPolygonEdgesMeters(double lat, double lon, IReadOnlyList<(double Lat, double Lon)> poly)
    {
        var best = double.PositiveInfinity;
        var cosLat = Math.Cos(lat * Math.PI / 180.0);
        const double mPerLat = 111_320.0;
        var mPerLon = mPerLat * Math.Max(0.01, Math.Abs(cosLat));

        for (int i = 0, j = poly.Count - 1; i < poly.Count; j = i++)
        {
            var ax = (poly[j].Lon - lon) * mPerLon;
            var ay = (poly[j].Lat - lat) * mPerLat;
            var bx = (poly[i].Lon - lon) * mPerLon;
            var by = (poly[i].Lat - lat) * mPerLat;
            var dx = bx - ax;
            var dy = by - ay;
            var lenSq = dx * dx + dy * dy;
            var t = lenSq > 1e-12 ? Math.Clamp(-(ax * dx + ay * dy) / lenSq, 0.0, 1.0) : 0.0;
            var px = ax + t * dx;
            var py = ay + t * dy;
            best = Math.Min(best, Math.Sqrt(px * px + py * py));
        }

        return best;
    }
}
