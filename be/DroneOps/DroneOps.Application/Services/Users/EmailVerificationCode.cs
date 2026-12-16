using System.Security.Cryptography;

namespace DroneOps.Application.Services.Users;

public static class EmailVerificationCode
{
    public const int Length = 6;

    public static string Generate() => RandomNumberGenerator.GetInt32(0, 1_000_000).ToString("D6");

    public static string Normalize(string? code) => (code ?? string.Empty).Trim();

    public static bool IsValid(string? code)
    {
        var normalized = Normalize(code);
        return normalized.Length == Length && normalized.All(char.IsAsciiDigit);
    }
}
