using DroneOps.Application.DTOs.Response.Missions;
using DroneOps.Application.Interfaces.Missions;
using DroneOps.Application.Services.Missions;
using DroneOps.Application.Validators.Missions;
using DroneOps.Domain.Entities;
using DroneOps.Persistence.Data;
using DroneOps.Persistence.Repositories;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Caching.Memory;

internal static class MissionFenceChecks
{
    private sealed class ClearWeather : IMissionWeatherService
    {
        public Task<WeatherAdvisory> GetAsync(Mission mission, CancellationToken ct = default) =>
            Task.FromResult(new WeatherAdvisory
            {
                Status = "Available", Provider = "Test", FetchedAt = DateTimeOffset.UtcNow,
                ExpiresAt = DateTimeOffset.UtcNow.AddHours(1), MaxWindMetersPerSecond = 2, MaxGustMetersPerSecond = 3
            });
    }

    public static void Run()
    {
        var polygon=new MissionFence("polygon","Polygon",[new(10,106),new(10,107),new(11,107),new(11,106)]);
        var circle=new MissionFence("circle","Circle",Center:new(12,108),RadiusMeters:100);
        Check(MissionFenceGeometry.Valid(polygon)&&MissionFenceGeometry.Valid(circle),"both mission-fence shapes validate");
        Check(MissionFenceGeometry.Contains(polygon,10.5m,106.5m),"polygon interior is permitted");
        Check(MissionFenceGeometry.Contains(polygon,10m,106.5m),"polygon boundary is inside");
        Check(!MissionFenceGeometry.Contains(polygon,9m,106.5m),"polygon exterior is outside");
        Check(MissionFenceGeometry.Contains(circle,12,108)&&!MissionFenceGeometry.Contains(circle,12.01m,108),"circle uses radius in metres");
        Check(MissionFenceGeometry.InsideAny([polygon,circle],12,108),"multiple permitted fences form a union");
        Check(!MissionFenceGeometry.Valid(polygon with {Vertices=[new(10,106),new(11,107),new(10,107),new(11,106)]}),"self-intersecting polygon is rejected");
        Check(!MissionFenceGeometry.Valid(circle with {RadiusMeters=0}),"zero-radius circle is rejected");
        var mission=new Mission {Waypoints=[new Waypoint{SequenceOrder=1,Latitude=10,Longitude=106}]};
        var before=MissionValidationService.Hash(mission);
        mission.Waypoints.First().Navigation=new(MissionFences:[circle]);
        Check(before!=MissionValidationService.Hash(mission),"manual mission fence changes invalidate approval hash too");

        // Route deviation geometry & severity classification checks
        var route = new List<Waypoint>
        {
            new() { SequenceOrder = 1, Latitude = 10.840000m, Longitude = 106.770000m, ActionType = "TakeOff" },
            new() { SequenceOrder = 2, Latitude = 10.842000m, Longitude = 106.770000m, ActionType = "Land" }
        };
        var onSegment = MissionRouteGeometry.DistanceToRouteMeters(10.841000m, 106.770000m, route);
        Check(onSegment.DistanceMeters < 0.5 && MissionRouteGeometry.ClassifyRouteDeviationSeverity(onSegment.DistanceMeters) == null, "point on segment has ~0m deviation and no incident");
        // ~0.00005 deg lon at lat 10.84 is ~5.5m (< 10m)
        var nearSegment = MissionRouteGeometry.DistanceToRouteMeters(10.841000m, 106.770050m, route);
        Check(nearSegment.DistanceMeters is > 4 and < 9 && MissionRouteGeometry.ClassifyRouteDeviationSeverity(nearSegment.DistanceMeters) == null, "deviation < 10m does not trigger incident");
        // ~0.00015 deg lon at lat 10.84 is ~16.4m (Low)
        var lowDev = MissionRouteGeometry.DistanceToRouteMeters(10.841000m, 106.770150m, route);
        Check(MissionRouteGeometry.ClassifyRouteDeviationSeverity(lowDev.DistanceMeters) == "Low", "deviation 10-25m classifies as Low");
        // ~0.00035 deg lon is ~38m (Medium)
        var medDev = MissionRouteGeometry.DistanceToRouteMeters(10.841000m, 106.770350m, route);
        Check(MissionRouteGeometry.ClassifyRouteDeviationSeverity(medDev.DistanceMeters) == "Medium", "deviation 25-50m classifies as Medium");
        // ~0.00065 deg lon is ~71m (High)
        var highDev = MissionRouteGeometry.DistanceToRouteMeters(10.841000m, 106.770650m, route);
        Check(MissionRouteGeometry.ClassifyRouteDeviationSeverity(highDev.DistanceMeters) == "High", "deviation 50-100m classifies as High");
        // ~0.00140 deg lon is ~153m (Critical / urgent)
        var critDev = MissionRouteGeometry.DistanceToRouteMeters(10.841000m, 106.771400m, route);
        Check(MissionRouteGeometry.ClassifyRouteDeviationSeverity(critDev.DistanceMeters) == "Critical", "deviation >= 100m classifies as Critical (urgent)");

        // MissionValidationService rejects waypoints outside pilot-defined geofences (manual & automatic)
        ValidateMissionFenceWaypointsAsync().GetAwaiter().GetResult();
    }

    private static async Task ValidateMissionFenceWaypointsAsync()
    {
        await using var db = new AppDbContext(new DbContextOptionsBuilder<AppDbContext>().UseInMemoryDatabase(Guid.NewGuid().ToString()).Options);
        using var cache = new MemoryCache(new MemoryCacheOptions());
        var uavId = Guid.NewGuid();
        var pilotId = Guid.NewGuid();
        db.Geofences.Add(new Geofence
        {
            Id = Guid.NewGuid(), Name = "Far Restricted Zone", RestrictionType = "Restricted",
            Coordinates = "[{\"latitude\":21.0,\"longitude\":105.0},{\"latitude\":21.0,\"longitude\":105.1},{\"latitude\":21.1,\"longitude\":105.1}]"
        });
        db.UAVs.Add(new UAV
        {
            Id = uavId, Code = "UAV-FENCE", Name = "Fence Test", Status = "Active", MaxSpeedKmh = 72,
            Pilot = new Pilot
            {
                Id = Guid.NewGuid(), UserId = pilotId, PilotLicenseNo = "LIC-1",
                LicenseIssuedDate = DateOnly.FromDateTime(DateTime.UtcNow.AddYears(-1)),
                LicenseExpiredDate = DateOnly.FromDateTime(DateTime.UtcNow.AddYears(1)),
                LicenseStatus = PilotLicenseStatus.Active,
                User = new User { Id = pilotId, Email = "pilot@test.local", FullName = "Pilot", IsActive = true }
            }
        });
        await db.SaveChangesAsync();

        var validator = new MissionValidationService(new MissionValidationRepository(db, cache), new ClearWeather());
        var fence = new MissionFence("pilot-circle", "Circle", Center: new(10.840000m, 106.770000m), RadiusMeters: 150);

        // 1) Waypoint outside pilot-defined fence -> validation MUST fail
        var outsideMission = new Mission
        {
            Id = Guid.NewGuid(), CreatedBy = pilotId, UAVId = uavId, Name = "WP outside fence", Status = "Draft",
            StartTime = DateTime.UtcNow.AddHours(1), EndTime = DateTime.UtcNow.AddHours(2),
            AverageSpeedMetersPerSecond = 5, MaxSpeedMetersPerSecond = 8,
            Waypoints =
            [
                new Waypoint { Id = Guid.NewGuid(), SequenceOrder = 1, Latitude = 10.840000m, Longitude = 106.770000m, Altitude = 20, ActionType = "TakeOff", Navigation = new(MissionFences: [fence]) },
                new Waypoint { Id = Guid.NewGuid(), SequenceOrder = 2, Latitude = 10.845000m, Longitude = 106.770000m, Altitude = 20, ActionType = "Land" }
            ]
        };
        var outsideResult = await validator.EvaluateAsync(outsideMission, "Creation");
        Check(!outsideResult.IsValid && outsideResult.Issues.Any(i => i.Contains("outside the permitted mission geofence")),
            "validation fails when a waypoint is outside the pilot-defined mission geofence");

        // 2) All waypoints inside pilot-defined fence -> validation passes
        var insideMission = new Mission
        {
            Id = Guid.NewGuid(), CreatedBy = pilotId, UAVId = uavId, Name = "WP inside fence", Status = "Draft",
            StartTime = DateTime.UtcNow.AddHours(1), EndTime = DateTime.UtcNow.AddHours(2),
            AverageSpeedMetersPerSecond = 5, MaxSpeedMetersPerSecond = 8,
            Waypoints =
            [
                new Waypoint { Id = Guid.NewGuid(), SequenceOrder = 1, Latitude = 10.840000m, Longitude = 106.770000m, Altitude = 20, ActionType = "TakeOff", Navigation = new(MissionFences: [fence]) },
                new Waypoint { Id = Guid.NewGuid(), SequenceOrder = 2, Latitude = 10.840500m, Longitude = 106.770000m, Altitude = 20, ActionType = "Land" }
            ]
        };
        var insideResult = await validator.EvaluateAsync(insideMission, "Creation");
        Check(insideResult.IsValid, "validation passes when all waypoints are inside the pilot-defined mission geofence");
    }
    static void Check(bool value,string message) {if(!value)throw new InvalidOperationException("FAIL: "+message);Console.WriteLine("PASS: "+message);}
}
