using Point = DroneOps.Application.Services.Missions.MissionRouteGeometry.Point;

namespace DroneOps.Application.Services.AI;

public sealed record FlightFeature(Guid MissionId, string MissionName, double? Latitude, double? Longitude,
    double? DurationMinutes, double? AltitudeMeters, Guid? UavId, int? IncidentCount, IReadOnlyList<Guid> IncidentIds, IReadOnlyList<Point> Route);

public sealed record SimilarityMatch(FlightFeature Flight, double Score, Dictionary<string, double> ComponentScores);

public static class HistoricalSimilarity
{
    public static IReadOnlyList<SimilarityMatch> Rank(FlightFeature target, IEnumerable<FlightFeature> candidates, int maximum = 5)
    {
        if (!HasMinimumEvidence(target) || target.Route.Count < 2) return [];
        var planned = AssessmentRouteComparison.Track(target.Route);
        var samples = AssessmentRouteComparison.Sample(planned);
        var eligible = candidates.Where(x => x.MissionId != target.MissionId && HasMinimumEvidence(x) && x.Route.Count >= 2)
            .Select(flight => (Flight: flight, Track: AssessmentRouteComparison.Track(flight.Route)))
            .Where(x => AssessmentRouteComparison.WithinRadius(planned[0], x.Track)).ToList();
        var population = eligible.Select(x => x.Flight).Append(target).ToList();
        var ranges = new[]
        {
            Range(population.Select(x => x.Latitude)), Range(population.Select(x => x.Longitude)),
            Range(population.Select(x => x.DurationMinutes)), Range(population.Select(x => x.AltitudeMeters)),
            Range(population.Select(x => (double?)x.IncidentCount))
        };

        return eligible.Select(match =>
        {
            var candidate = match.Flight;
            var pairs = new[]
            {
                (target.Latitude, candidate.Latitude, ranges[0]), (target.Longitude, candidate.Longitude, ranges[1]),
                (target.DurationMinutes, candidate.DurationMinutes, ranges[2]), (target.AltitudeMeters, candidate.AltitudeMeters, ranges[3]),
                ((double?)target.IncidentCount, (double?)candidate.IncidentCount, ranges[4])
            };
            var usable = pairs.Where(x => x.Item1.HasValue && x.Item2.HasValue).ToList();
            var squared = usable.Sum(x => Math.Pow((x.Item1!.Value - x.Item2!.Value) / x.Item3, 2));
            var vectorScore = usable.Count == 0 ? 0d : 1d / (1d + Math.Sqrt(squared / usable.Count));
            var shapeScore = AssessmentRouteComparison.Score(samples, match.Track);
            var routeScore = (vectorScore + shapeScore) / 2;
            var score = target.UavId.HasValue && candidate.UavId.HasValue
                ? routeScore * 0.9d + (candidate.UavId == target.UavId ? 0.1d : 0d)
                : routeScore;
            var components = new Dictionary<string, double> { ["vector"] = vectorScore, ["route"] = shapeScore };
            var names = new[] { "centroidLatitude", "centroidLongitude", "durationMinutes", "meanAltitudeMeters", "incidentCount" };
            for (var i = 0; i < pairs.Length; i++)
                if (pairs[i].Item1.HasValue && pairs[i].Item2.HasValue)
                    components[names[i]] = 1 / (1 + Math.Abs(pairs[i].Item1!.Value - pairs[i].Item2!.Value) / pairs[i].Item3);
            if (target.UavId.HasValue && candidate.UavId.HasValue) components["uav"] = candidate.UavId == target.UavId ? 1 : 0;
            return new SimilarityMatch(candidate, Math.Round(score, 6), components);
        }).OrderByDescending(x => x.Score).ThenBy(x => x.Flight.MissionId).Take(maximum).ToList();
    }

    // All three operational dimensions must be shared before incident count or UAV can influence ranking.
    private static bool HasMinimumEvidence(FlightFeature flight) =>
        flight.Latitude is >= -90 and <= 90 && flight.Longitude is >= -180 and <= 180
        && flight.DurationMinutes is > 0 && flight.AltitudeMeters.HasValue;

    private static double Range(IEnumerable<double?> values)
    {
        var materialized = values.Where(x => x.HasValue).Select(x => x!.Value).ToList();
        return materialized.Count < 2 ? 1d : Math.Max(1e-9, materialized.Max() - materialized.Min());
    }
}
