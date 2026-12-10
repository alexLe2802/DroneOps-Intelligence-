using System.ComponentModel.DataAnnotations;

namespace DroneOps.Application.DTOs.Request.UAVs;

public sealed class UpdateUavRequest
{
    public DroneOps.Application.DTOs.Request.RegistryFile? ManufacturerDocument { get; set; }
    public Guid? ManufacturerDocumentId { get; set; }
    public long? ExpectedVersion { get; set; }

    [Required]
    [MaxLength(50)]
    public string Code { get; set; } = string.Empty;

    [Required]
    [MaxLength(100)]
    public string Name { get; set; } = string.Empty;

    [MaxLength(100)]
    public string? Manufacturer { get; set; }

    [MaxLength(100)]
    public string? Model { get; set; }

    [MaxLength(100)]
    public string? SerialNumber { get; set; }

    // Physical
    [Required]
    [Range(0.001, double.MaxValue)]
    public decimal? WeightKg { get; set; }

    // Battery
    [MaxLength(50)]
    public string? BatteryType { get; set; }

    [Range(1, int.MaxValue)]
    public int? BatteryCapacityMah { get; set; }

    [Range(0.01, double.MaxValue)]
    public decimal? BatteryVoltage { get; set; } // Legacy nominal voltage; never reinterpret as full-charge voltage.
    public decimal? BatteryMaxVoltage { get; set; }

    [Range(1, 100)]
    public int? BatteryCellCount { get; set; }

    // Flight capability
    [Range(1, int.MaxValue)]
    public int? MaxFlightTimeMinutes { get; set; }

    [Range(0.01, double.MaxValue)]
    public decimal? MaxRangeKm { get; set; }

    [Range(0.01, double.MaxValue)]
    public decimal? MaxSpeedKmh { get; set; }

    [Range(0.01, double.MaxValue)]
    public decimal? MaxWindSpeedMps { get; set; }

    [Range(0.01, double.MaxValue)]
    public decimal? MaxOperatingAltitudeMeters { get; set; }

    public DateTimeOffset? PurchaseDate { get; set; }
}