using DroneOps.Persistence.Data;
using DroneOps.Persistence.Interfaces;
using Microsoft.EntityFrameworkCore;

namespace DroneOps.Persistence.Repositories;

public sealed class MissionPreflightRepository(
    AppDbContext db)
    : IMissionPreflightRepository
{
    public async Task<List<(Guid Id, Guid CreatedBy)>>
        GetDueMissionsAsync(
            DateTime now,
            int limit,
            CancellationToken cancellationToken = default)
    {
        var nowUtc =
            new DateTimeOffset(
                DateTime.SpecifyKind(
                    now,
                    DateTimeKind.Utc));

        var horizon =
            now.AddMinutes(15);

        var stale =
            nowUtc.AddMinutes(-1);

        var gatewayFresh =
            nowUtc.AddSeconds(-30);

        var rows = await db.Missions
            .AsNoTracking()
            .Where(m =>
                m.Status == "Approved" &&
                m.EndTime > now &&
                (m.StartTime <= horizon ||
                    db.DroneConnections.Any(c =>
                        c.MissionId == m.Id &&
                        c.UavId == m.UAVId &&
                        c.OwnerId == m.CreatedBy &&
                        c.RevokedAt == null &&
                        c.ExpiresAt > nowUtc &&
                        c.PairedAt != null &&
                        c.LastGatewayAt >= gatewayFresh)) &&
                !db.MissionValidationRuns.Any(r =>
                    r.MissionId == m.Id &&
                    r.Stage == "Preflight" &&
                    r.CheckedAt > stale))
            .OrderBy(m =>
                db.MissionValidationRuns
                    .Where(r =>
                        r.MissionId == m.Id &&
                        r.Stage == "Preflight")
                    .Max(r =>
                        (DateTimeOffset?)r.CheckedAt)
                ?? DateTimeOffset.MinValue)
            .ThenBy(m => m.StartTime)
            .Select(m => new
            {
                m.Id,
                m.CreatedBy
            })
            .Take(limit)
            .ToListAsync(cancellationToken);

        return rows
            .Select(x => (x.Id, x.CreatedBy))
            .ToList();
    }
}