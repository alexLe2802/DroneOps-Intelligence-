namespace DroneOps.Application.DTOs.Request.Users;

public class PilotActivationRequest
{
    public string? ActivationToken { get; set; }
    public string Email { get; set; } = string.Empty;
    public string Password { get; set; } = string.Empty;
}
