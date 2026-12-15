using System;
using System.Collections.Generic;
using System.Linq;
using System.Text;
using System.Threading.Tasks;

namespace DroneOps.Application.DTOs.Response.Telemetry;

public class MissionLatestTelemetryResponse
{
    public Guid MissionId { get; set; }
    public string? MissionStatus { get; set; }
    public int StaleAfterSeconds { get; set; } = 10;
    public int OfflineAfterSeconds { get; set; } = 30;
    public Guid? UavId { get; set; }
    public string? UavCode { get; set; }
    public string? UavName { get; set; }
    public string? SourceId { get; set; }

    public decimal? Latitude { get; set; }
    public decimal? Longitude { get; set; }
    public decimal? AltitudeMeters { get; set; }
    public DateTimeOffset? AltitudeObservedAt { get; set; }
    public decimal? DownwardDistanceMeters { get; set; }
    public DateTimeOffset? DownwardDistanceObservedAt { get; set; }
    public decimal? AltitudeAglMeters { get; set; }
    public DateTimeOffset? AltitudeAglObservedAt { get; set; }
    public decimal? AltitudeMslMeters { get; set; }
    public string? AltitudeReference { get; set; } = "Relative";
    public decimal? GroundSpeedMetersPerSecond { get; set; }
    public decimal? HeadingDegrees { get; set; }
    public int? BatteryPercent { get; set; }
    public DateTimeOffset? BatteryObservedAt { get; set; }
    public decimal? BatteryVoltageVolts { get; set; }
    public decimal? BatteryCurrentAmps { get; set; }
    public decimal? BatteryTemperatureCelsius { get; set; }
    public int? BatteryConsumedMah { get; set; }
    public decimal[]? BatteryCellVoltagesVolts { get; set; }
    public decimal? BoardTemperatureCelsius { get; set; }
    public decimal? EnvironmentalTemperatureCelsius { get; set; }
    public decimal? RelativeHumidityPercent { get; set; }
    public string EnvironmentalSensorStatus { get; set; } = "Unavailable";
    public string? FlightMode { get; set; }
    public bool? Armed { get; set; }
    public int? MissionSequence { get; set; }

    public DateTimeOffset? SourceTimestamp { get; set; }
    public DateTimeOffset? ReceivedAt { get; set; }

    // Tình trạng kết nối và độ tươi mới của dữ liệu
    public string ConnectivityStatus { get; set; } = "Offline"; // Online, Stale, Offline
    public double? DataAgeSeconds { get; set; }
    public bool IsStale { get; set; } = true;
    public bool IsValid { get; set; }

    /// <summary>
    /// Missing | Latest | Stale | Offline — phân biệt snapshot rỗng với dữ liệu cũ, không dùng playback.
    /// </summary>
    public string SnapshotKind { get; set; } = "Missing";

    public int WaypointTotal { get; set; }
    public List<string> DetectionDiagnostics { get; set; } = [];

    /// <summary>
    /// Unavailable until confirmed reached waypoints can be mapped to the immutable execution snapshot.
    /// </summary>
    public double? ProgressPercent { get; set; }
    public DateTimeOffset? ExecutionStartedAt { get; set; }
}
