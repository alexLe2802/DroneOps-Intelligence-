using System.Security.Claims;
using DroneOps.Application.DTOs.Request.Missions;
using DroneOps.Application.DTOs.Response.Missions;
using DroneOps.Application.Interfaces.Missions;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace DroneOps.API.Controllers;

[ApiController]
[Route("api/missions/{id:guid}/simulation")]
[Authorize(Roles = "operation_manager,uav_operator")]
public sealed class MissionSimulationController(IMissionSimulationService simulationService) : ControllerBase
{
    [HttpGet("presets")]
    [ProducesResponseType(typeof(MissionSimulationResponse), StatusCodes.Status200OK)]
    [ProducesResponseType(StatusCodes.Status400BadRequest)]
    [ProducesResponseType(StatusCodes.Status403Forbidden)]
    [ProducesResponseType(StatusCodes.Status404NotFound)]
    public async Task<IActionResult> GetPresetsAsync(
        Guid id,
        [FromQuery] Guid? updateRequestId,
        CancellationToken cancellationToken)
    {
        if (!TryGetUserId(out var actorId))
            return Unauthorized();

        var isManager = User.IsInRole("operation_manager");
        try
        {
            var result = await simulationService.GetPresetsAsync(id, actorId, isManager, updateRequestId, cancellationToken);
            return Ok(result);
        }
        catch (KeyNotFoundException ex)
        {
            return NotFound(new { message = ex.Message });
        }
        catch (UnauthorizedAccessException ex)
        {
            return StatusCode(StatusCodes.Status403Forbidden, new { message = ex.Message });
        }
        catch (InvalidOperationException ex)
        {
            return Conflict(new { message = ex.Message });
        }
        catch (ArgumentException ex)
        {
            return BadRequest(new { message = ex.Message });
        }
    }

    [HttpPost("run")]
    [ProducesResponseType(typeof(MissionSimulationResponse), StatusCodes.Status200OK)]
    [ProducesResponseType(StatusCodes.Status400BadRequest)]
    [ProducesResponseType(StatusCodes.Status403Forbidden)]
    [ProducesResponseType(StatusCodes.Status404NotFound)]
    [ProducesResponseType(StatusCodes.Status409Conflict)]
    public async Task<IActionResult> RunAsync(
        Guid id,
        [FromBody] MissionSimulationRequest? request,
        CancellationToken cancellationToken)
    {
        if (!TryGetUserId(out var actorId))
            return Unauthorized();

        var isManager = User.IsInRole("operation_manager");
        try
        {
            var result = await simulationService.RunAsync(
                id,
                actorId,
                isManager,
                request ?? new MissionSimulationRequest(),
                cancellationToken);
            return Ok(result);
        }
        catch (KeyNotFoundException ex)
        {
            return NotFound(new { message = ex.Message });
        }
        catch (UnauthorizedAccessException ex)
        {
            return StatusCode(StatusCodes.Status403Forbidden, new { message = ex.Message });
        }
        catch (InvalidOperationException ex)
        {
            return Conflict(new { message = ex.Message });
        }
        catch (ArgumentException ex)
        {
            return BadRequest(new { message = ex.Message });
        }
    }

    private bool TryGetUserId(out Guid userId)
    {
        userId = Guid.Empty;
        var value = User.FindFirstValue(ClaimTypes.NameIdentifier) ?? User.FindFirstValue("sub");
        return Guid.TryParse(value, out userId);
    }
}
