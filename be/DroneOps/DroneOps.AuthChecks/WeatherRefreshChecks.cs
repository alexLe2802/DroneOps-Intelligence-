using System.IO.Compression;
using System.Net;
using System.Text;
using System.Text.Json;
using DroneOps.Application.DTOs.Options;
using DroneOps.Application.DTOs.Response.Missions;
using DroneOps.Application.Interfaces.Missions;
using DroneOps.Application.Services.Missions;
using DroneOps.Domain.Entities;
using DroneOps.Persistence.Interfaces;
using Microsoft.Extensions.Caching.Memory;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;

internal static class WeatherRefreshChecks
{
    public static async Task RunAsync()
    {
        var store = new Store();
        var provider = new Provider();
        var service = new MissionWeatherQueryService(store, provider, Options.Create(new MissionWeatherOptions()));
        Task<WeatherAdvisory> Read(bool refresh) =>
            service.ReadAsync(store.Mission.Id, store.Mission.CreatedBy, false, refresh, default);

        var burst = await Task.WhenAll(Enumerable.Range(0, 12).Select(i => Read(i % 2 == 0)));
        Check(provider.Calls == 1 && burst.All(w => w.Status == "Unavailable"), "parallel GET and refresh share one failed attempt");
        Check(store.Cache!.ExpiresAt > DateTimeOffset.UtcNow.AddSeconds(59), "unavailable retries wait 60 seconds");
        store.Cache.ExpiresAt = DateTimeOffset.UtcNow;
        provider.Status = "Available";
        var available = await Read(true);
        await Read(true);
        Check(provider.Calls == 2 && available.NextRefreshAt == available.ExpiresAt, "retry succeeds and fresh forecast is reused");

        store.Cache!.ExpiresAt = DateTimeOffset.UtcNow;
        provider.Status = "Unavailable";
        var stale = await Read(true);
        var repeated = await Read(false);
        Check(provider.Calls == 3 && repeated.Status == "Stale" && !repeated.Available &&
            stale.FetchedAt == available.FetchedAt && stale.ExpiresAt == available.ExpiresAt &&
            repeated.NextRefreshAt == stale.NextRefreshAt, "stale evidence preserves its timestamps during cooldown");

        await CheckReturnLegWeatherLabelingAsync();
        await CheckFallbackProvidersAsync();
    }

    private static async Task CheckFallbackProvidersAsync()
    {
        var startUtc = new DateTime(2026, 12, 1, 11, 30, 0, DateTimeKind.Utc);
        var mission = new Mission
        {
            Id = Guid.NewGuid(),
            StartTime = startUtc,
            EndTime = startUtc.AddHours(2),
            Waypoints =
            [
                new Waypoint { SequenceOrder = 1, Latitude = 10.84m, Longitude = 106.81m, Altitude = 25m, ActionType = "TakeOff" },
                new Waypoint { SequenceOrder = 2, Latitude = 10.841m, Longitude = 106.811m, Altitude = 25m, ActionType = "Land" },
            ]
        };

        var vcJson = JsonSerializer.Serialize(new
        {
            tzoffset = 7.0,
            days = new[]
            {
                new
                {
                    datetime = "2026-12-01",
                    hours = Enumerable.Range(0, 24).Select(h => new
                    {
                        datetime = $"{h:00}:00:00",
                        temp = 28.0,
                        humidity = 75.0,
                        windspeed = 7.2,
                        windgust = 14.4,
                        winddir = 180.0,
                        precip = 0.0,
                        precipprob = 20.0,
                        visibility = 10.0,
                        cloudcover = 30.0,
                        icon = "partly-cloudy-day",
                        conditions = "Partially cloudy"
                    }).ToArray()
                }
            }
        });

        using (var http = new HttpClient(new FallbackFixtureHandler(vcJson, visualCrossingFails: false)))
        using (var cache = new MemoryCache(new MemoryCacheOptions()))
        {
            var weather = new MissionWeatherService(
                http,
                Options.Create(new MissionWeatherOptions { CacheMinutes = 10 }),
                cache,
                NullLogger<MissionWeatherService>.Instance);

            var advisory = await weather.GetAsync(mission);
            Check(advisory.Provider == "Visual Crossing (fallback)"
                && advisory.Status == "Available"
                && advisory.MaxWindMetersPerSecond == 2.0m
                && advisory.MaxGustMetersPerSecond == 4.0m
                && advisory.Waypoints.All(w => w.VisibilityMeters == 10000m && w.WindGustMetersPerSecond == 4.0m),
                "Open-Meteo 429 falls back to Visual Crossing (gzip) with full Available status and real m/s wind+gust");
            Check(advisory.ExpiresAt > advisory.FetchedAt.AddMinutes(5),
                "Visual Crossing fallback with gust retains full cache TTL");
        }

        var metJson = JsonSerializer.Serialize(new
        {
            properties = new
            {
                timeseries = new[]
                {
                    new
                    {
                        time = "2026-12-01T11:00:00Z",
                        data = new
                        {
                            instant = new
                            {
                                details = new
                                {
                                    air_temperature = 25.3,
                                    relative_humidity = 95.8,
                                    wind_speed = 1.2,
                                    wind_from_direction = 21.9,
                                    cloud_area_fraction = 35.2
                                }
                            },
                            next_1_hours = new
                            {
                                summary = new { symbol_code = "fair_night" },
                                details = new { precipitation_amount = 0.0 }
                            }
                        }
                    }
                }
            }
        });

        var metHandler = new FallbackFixtureHandler(vcJson, visualCrossingFails: true, metNorwayJson: metJson);
        using (var http = new HttpClient(metHandler))
        using (var cache = new MemoryCache(new MemoryCacheOptions()))
        {
            var weather = new MissionWeatherService(
                http,
                Options.Create(new MissionWeatherOptions { CacheMinutes = 10 }),
                cache,
                NullLogger<MissionWeatherService>.Instance);

            var advisory = await weather.GetAsync(mission);
            Check(metHandler.HitMetNorwayComplete,
                "MET Norway fallback queries locationforecast/2.0/complete");
            Check(advisory.Provider == "MET Norway (fallback)"
                && advisory.Status == "Partial"
                && advisory.MaxGustMetersPerSecond == null,
                "MET Norway fallback without gust preserves null gust and Partial status without fabricating values");
            Check(advisory.ExpiresAt <= advisory.FetchedAt.AddMinutes(1).AddSeconds(1),
                "gust-less MET Norway fallback caps freshness at 1 minute instead of locking 10 minutes");
        }
    }

    private sealed class FallbackFixtureHandler(string vcJson, bool visualCrossingFails, string? metNorwayJson = null) : HttpMessageHandler
    {
        public bool HitMetNorwayComplete;
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var uri = request.RequestUri?.ToString() ?? "";
            if (uri.Contains("api.open-meteo.com", StringComparison.OrdinalIgnoreCase))
            {
                return Task.FromResult(new HttpResponseMessage(HttpStatusCode.TooManyRequests));
            }
            if (uri.Contains("weather.visualcrossing.com", StringComparison.OrdinalIgnoreCase))
            {
                if (visualCrossingFails)
                {
                    return Task.FromResult(new HttpResponseMessage(HttpStatusCode.ServiceUnavailable));
                }
                using var ms = new MemoryStream();
                using (var gz = new GZipStream(ms, CompressionLevel.Fastest, leaveOpen: true))
                {
                    var bytes = Encoding.UTF8.GetBytes(vcJson);
                    gz.Write(bytes, 0, bytes.Length);
                }
                var content = new ByteArrayContent(ms.ToArray());
                content.Headers.ContentType = new System.Net.Http.Headers.MediaTypeHeaderValue("application/json");
                content.Headers.ContentEncoding.Add("gzip");
                return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK) { Content = content });
            }
            if (uri.Contains("api.met.no/weatherapi/locationforecast/2.0/complete", StringComparison.OrdinalIgnoreCase))
            {
                HitMetNorwayComplete = true;
                return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent(metNorwayJson ?? "{}", Encoding.UTF8, "application/json")
                });
            }
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.NotFound));
        }
    }

    private static async Task CheckReturnLegWeatherLabelingAsync()
    {
        using var http = new HttpClient(new UnavailableHandler());
        using var cache = new MemoryCache(new MemoryCacheOptions());
        var weather = new MissionWeatherService(
            http,
            Options.Create(new MissionWeatherOptions { RouteSampleDistanceMeters = 1000 }),
            cache,
            NullLogger<MissionWeatherService>.Instance);

        var start = DateTime.UtcNow.AddHours(2);
        var mission = new Mission
        {
            Id = Guid.NewGuid(),
            StartTime = start,
            EndTime = start.AddMinutes(30),
            Waypoints =
            [
                new Waypoint { SequenceOrder = 1, Latitude = 10.80m, Longitude = 106.60m, Altitude = 30m, ActionType = "TakeOff" },
                new Waypoint { SequenceOrder = 2, Latitude = 10.81m, Longitude = 106.60m, Altitude = 30m, ActionType = "Waypoint" },
                new Waypoint { SequenceOrder = 3, Latitude = 10.82m, Longitude = 106.60m, Altitude = 30m, ActionType = "Return" },
            ]
        };

        var advisory = await weather.GetAsync(mission);
        var returnEndpoint = advisory.Waypoints.Last();
        var returnSamples = advisory.Waypoints.Where(w => w.IsReturnLeg && w.IsRouteSample).ToList();

        Check(returnEndpoint.IsReturnLeg && !returnEndpoint.IsRouteSample && returnEndpoint.SegmentFrom == 3 && returnEndpoint.SegmentTo == 1,
            "RTL projected endpoint is flagged as IsReturnLeg targeting WP1 instead of an extra waypoint");
        Check(returnSamples.Count > 0 && returnSamples.All(w => w.SegmentFrom == 3 && w.SegmentTo == 1),
            "route samples on the RTL return leg are flagged as IsReturnLeg from WP3 to WP1");
        Check(advisory.Warnings.Any(w => w.Contains("Return to WP1", StringComparison.Ordinal))
            && advisory.Warnings.Any(w => w.Contains("return leg WP3-WP1", StringComparison.Ordinal))
            && advisory.Warnings.All(w => !w.Contains("WP4", StringComparison.Ordinal)),
            "weather warnings label the RTL return leg clearly without inventing WP4");
    }

    private sealed class UnavailableHandler : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken) =>
            Task.FromResult(new HttpResponseMessage(HttpStatusCode.ServiceUnavailable));
    }

    private static void Check(bool ok, string message)
    {
        if (!ok) throw new InvalidOperationException(message);
        Console.WriteLine("PASS: " + message);
    }

    private sealed class Provider : IMissionWeatherService
    {
        public int Calls;
        public string Status = "Unavailable";
        public async Task<WeatherAdvisory> GetAsync(Mission mission, CancellationToken ct = default)
        {
            Interlocked.Increment(ref Calls);
            await Task.Yield();
            return new WeatherAdvisory { Status = Status, Available = Status == "Available" };
        }
    }

    private sealed class Store : IMissionWeatherQueryRepository
    {
        private readonly SemaphoreSlim gate = new(1);
        public Mission Mission { get; } = new() { Id = Guid.NewGuid(), CreatedBy = Guid.NewGuid() };
        public MissionWeatherCache? Cache;
        public Task<Mission?> GetMissionWithWaypointsAsync(Guid id, CancellationToken ct = default) => Task.FromResult<Mission?>(Mission);
        public Task<MissionUpdateRequest?> GetReviewRequestAsync(Guid id, Guid requestId, CancellationToken ct) => throw new NotSupportedException();
        public Task<MissionWeatherCache?> GetCacheAsync(string key, CancellationToken ct = default) => Task.FromResult(Cache);
        public async Task<T> WithRefreshLockAsync<T>(string key, Func<Task<T>> action, CancellationToken ct)
        {
            await gate.WaitAsync(ct);
            try { return await action(); }
            finally { gate.Release(); }
        }
        public Task UpsertCacheAsync(string key, string json, DateTimeOffset fetched, DateTimeOffset expires, CancellationToken ct = default)
        {
            Cache = new MissionWeatherCache { Key = key, ForecastJson = json, FetchedAt = fetched, ExpiresAt = expires };
            return Task.CompletedTask;
        }
    }
}
