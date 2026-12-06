using System.Security.Cryptography;

namespace DroneOps.Application.Services.Users;

public static class EmailVerificationCode
{
    public const int Length = 6;
    private const string Digits = "23456789";
    private const string Letters = "ABCDEFGHJKLMNPQRSTUVWXYZ";
    private const string Alphabet = Digits + Letters;

    public static string Generate()
    {
        Span<char> chars = stackalloc char[Length];
        chars[0] = Digits[RandomNumberGenerator.GetInt32(Digits.Length)];
        chars[1] = Letters[RandomNumberGenerator.GetInt32(Letters.Length)];
        for (var i = 2; i < Length; i++)
            chars[i] = Alphabet[RandomNumberGenerator.GetInt32(Alphabet.Length)];

        for (var i = Length - 1; i > 0; i--)
        {
            var j = RandomNumberGenerator.GetInt32(i + 1);
            (chars[i], chars[j]) = (chars[j], chars[i]);
        }

        return new string(chars);
    }

    public static string Normalize(string? code) => (code ?? string.Empty).Trim().ToUpperInvariant();

    public static bool IsValid(string? code)
    {
        var normalized = Normalize(code);
        return normalized.Length == Length &&
               normalized.All(character => character is (>= '0' and <= '9') or (>= 'A' and <= 'Z'));
    }
}
