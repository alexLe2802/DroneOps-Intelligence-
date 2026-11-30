namespace DroneOps.Application.DTOs.Request.Missions;

public sealed class GenerateMissionSuggestionRequest
{
    public Guid? UavId { get; set; }
    public string Prompt { get; set; } = string.Empty;
}