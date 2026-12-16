using DroneOps.Application.DTOs.Request.Missions;
using DroneOps.Application.DTOs.Response.Missions;

namespace DroneOps.Application.Interfaces.Missions;

public interface IMissionSimulationService
{
    Task<MissionSimulationResponse> GetPresetsAsync(
        Guid missionId,
        Guid actorId,
        bool isManager,
        Guid? updateRequestId,
        CancellationToken cancellationToken = default);

    Task<MissionSimulationResponse> RunAsync(
        Guid missionId,
        Guid actorId,
        bool isManager,
        MissionSimulationRequest request,
        CancellationToken cancellationToken = default);
}
