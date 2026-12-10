using System.Numerics;
using Point = DroneOps.Application.Services.Missions.MissionRouteGeometry.Point;

namespace DroneOps.Application.Services.AI;

internal static class AssessmentRouteComparison
{
    private const double EarthRadiusMeters = 6_371_000;
    private const double RadiusMeters = 10_000;
    private const int SampleCount = 32;

    private static Vector3 UnitPoint(Point p)
    {
        var lat = p.Latitude * Math.PI / 180;
        var lon = p.Longitude * Math.PI / 180;
        return new((float)(Math.Cos(lat) * Math.Cos(lon)), (float)(Math.Cos(lat) * Math.Sin(lon)), (float)Math.Sin(lat));
    }

    private static double Distance(Vector3 a, Vector3 b) =>
        2 * EarthRadiusMeters * Math.Asin(Math.Min(1, Vector3.Distance(a, b) / 2d));

    // Interpolate only between consecutive recorded fixes, along the short great-circle arc.
    internal static bool WithinRadius(Vector3 center, Vector3[] track)
    {
        if (track.Any(p => Distance(center, p) <= RadiusMeters)) return true;
        for (var i = 1; i < track.Length; i++)
        {
            var a = track[i - 1];
            var b = track[i];
            var normal = Vector3.Cross(a, b);
            if (normal.LengthSquared() < 1e-14f) continue;
            normal = Vector3.Normalize(normal);
            var projection = center - Vector3.Dot(center, normal) * normal;
            if (projection.LengthSquared() < 1e-14f) continue;
            var nearest = Vector3.Normalize(projection);
            if (Vector3.Dot(Vector3.Cross(a, nearest), normal) >= 0 &&
                Vector3.Dot(Vector3.Cross(nearest, b), normal) >= 0 &&
                Distance(center, nearest) <= RadiusMeters) return true;
        }
        return false;
    }

    internal static Vector3[] Track(IReadOnlyList<Point> points) => points.Select(UnitPoint).ToArray();

    // Equal fractions of distance travelled keep telemetry sampling rate out of the score.
    internal static Vector3[] Sample(Vector3[] track)
    {
        var lengths = new double[track.Length];
        for (var i = 1; i < track.Length; i++)
            lengths[i] = lengths[i - 1] + Distance(track[i - 1], track[i]);
        var samples = new Vector3[SampleCount];
        var end = 1;
        for (var i = 0; i < samples.Length; i++)
        {
            var offset = lengths[^1] * i / (samples.Length - 1);
            while (end < lengths.Length - 1 && lengths[end] < offset) end++;
            var length = lengths[end] - lengths[end - 1];
            var fraction = length == 0 ? 0f : (float)((offset - lengths[end - 1]) / length);
            samples[i] = Vector3.Normalize(Vector3.Lerp(track[end - 1], track[end], fraction));
        }
        return samples;
    }

    internal static double Score(Vector3[] plannedSamples, Vector3[] recorded) =>
        1 / (1 + plannedSamples.Zip(Sample(recorded), Distance).Average() / RadiusMeters);
}
