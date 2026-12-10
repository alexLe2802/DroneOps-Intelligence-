using DroneOps.Application.Interfaces.Incidents;
using DroneOps.Domain.Entities;
using DroneOps.Persistence.Data;
using Microsoft.EntityFrameworkCore;

namespace DroneOps.Application.Services.Incidents;

/// <summary>
/// Tập trung việc đổi trạng thái incident, ghi lịch sử append-only và tạo alert bền vững.
/// Mọi detector phải đi qua service này để không bỏ sót audit/notification.
/// </summary>
public sealed class IncidentLifecycleService : IIncidentLifecycleService
{
    private static readonly string[] ManagerRoles = ["operation_manager", "operations_manager"];
    private readonly AppDbContext _context;

    public IncidentLifecycleService(AppDbContext context) => _context = context;

    public async Task<Guid?> RaiseIfOpenMissingAsync(
        Incident incident,
        CancellationToken cancellationToken = default)
    {
        // Reuse the same incident until recovery. Raise its severity if the condition gets worse.
        var existing = await _context.Incidents.FirstOrDefaultAsync(
            x => x.MissionId == incident.MissionId && x.Type == incident.Type && x.RecoveredAt == null,
            cancellationToken);
        if (existing != null)
        {
            static int Rank(string? severity) => severity switch { "Critical" => 4, "High" => 3, "Warning" => 2, "Medium" => 2, "Low" => 1, _ => 0 };
            if (Rank(incident.Severity) > Rank(existing.Severity))
            {
                var previous = existing.Severity;
                existing.Severity = incident.Severity;
                await AppendTransitionAndAlertsAsync(existing, existing.Status, existing.Status, "Escalated",
                    System.Text.Json.JsonSerializer.Serialize(new { previous, severity = incident.Severity, evidence = incident.Evidence }),
                    null, DateTimeOffset.UtcNow, cancellationToken);
            }
            return null;
        }

        incident.Status = "Open";
        incident.CreatedAt = incident.CreatedAt == default ? DateTimeOffset.UtcNow : incident.CreatedAt;
        await _context.Incidents.AddAsync(incident, cancellationToken);
        await AppendTransitionAndAlertsAsync(
            incident, string.Empty, "Open", "Raised", notes: incident.Description,
            changedBy: null, incident.CreatedAt, cancellationToken);
        return incident.Id;
    }

    public async Task<bool> ResolveOpenByRuleAsync(
        Guid missionId,
        string type,
        string notes,
        CancellationToken cancellationToken = default)
    {
        var incident = await _context.Incidents
            .Where(x => x.MissionId == missionId && x.Type == type && x.RecoveredAt == null)
            .OrderByDescending(x => x.CreatedAt)
            .FirstOrDefaultAsync(cancellationToken);
        if (incident == null)
        {
            return false;
        }

        // Record that the condition cleared while keeping the incident's review status.
        incident.RecoveredAt = DateTimeOffset.UtcNow;
        if (incident.Status == "Resolved")
        {
            await AppendTransitionAndAlertsAsync(incident, "Resolved", "Resolved", "Recovered", notes,
                null, incident.RecoveredAt.Value, cancellationToken);
            return true;
        }

        await AppendTransitionAndAlertsAsync(incident, incident.Status, incident.Status, "Recovered", notes,
            null, incident.RecoveredAt.Value, cancellationToken);
        return true;
    }

    public async Task AppendTransitionAndAlertsAsync(
        Incident incident,
        string fromStatus,
        string toStatus,
        string eventType,
        string? notes,
        Guid? changedBy,
        DateTimeOffset createdAt,
        CancellationToken cancellationToken)
    {
        // Each change adds a timeline entry and advances the version used to check later actions.
        incident.Revision++;
        var transition = new IncidentTransition
        {
            Id = Guid.NewGuid(),
            IncidentId = incident.Id,
            FromStatus = fromStatus,
            ToStatus = toStatus,
            EventType = eventType,
            Notes = string.IsNullOrWhiteSpace(notes) ? null : notes.Trim(),
            ChangedBy = changedBy,
            CreatedAt = createdAt
        };
        await _context.IncidentTransitions.AddAsync(transition, cancellationToken);

        // Send this change to the mission owner and the Operations Managers.
        var recipients = await _context.Missions
            .Where(x => x.Id == incident.MissionId)
            .Select(x => x.CreatedBy)
            .Concat(_context.Users
                .Where(x => ManagerRoles.Contains(x.Role.Name))
                .Select(x => x.Id))
            .Distinct()
            .ToListAsync(cancellationToken);

        foreach (var recipient in recipients)
        {
            await _context.IncidentAlertDeliveries.AddAsync(new IncidentAlertDelivery
            {
                Id = Guid.NewGuid(),
                IncidentId = incident.Id,
                TransitionId = transition.Id,
                RecipientUserId = recipient,
                EventType = eventType,
                CreatedAt = createdAt
            }, cancellationToken);
        }
    }
}
