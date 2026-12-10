using System.IdentityModel.Tokens.Jwt;
using System.Security.Claims;
using System.Security.Cryptography;
using System.Text;
using DroneOps.Application.Settings;
using DroneOps.Domain.Entities;
using Microsoft.IdentityModel.Tokens;

namespace DroneOps.Application.Services.Auth;

internal sealed record PilotActivationTicket(Guid AccountId, string CredentialStamp)
{
    public static readonly TimeSpan Lifetime = TimeSpan.FromMinutes(30);
    private const string Audience = "droneops-pilot-activation";
    private const string TokenType = "droneops-pilot-activation+jwt";
    private const string StampClaim = "credential_stamp";
    private const int MaxTokenBytes = 2048;

    public static string Issue(User user, JwtSettings settings, DateTime now)
    {
        var key = SigningKey(settings);
        var token = new JwtSecurityToken(settings.Issuer, Audience,
            [new Claim(JwtRegisteredClaimNames.Sub, user.Id.ToString()), new Claim(StampClaim, Stamp(user, key))],
            now, now + Lifetime, new SigningCredentials(key, SecurityAlgorithms.HmacSha256));
        token.Header["typ"] = TokenType;
        return new JwtSecurityTokenHandler().WriteToken(token);
    }

    public static PilotActivationTicket? Read(string token, JwtSettings settings)
    {
        if (token.Length is 0 or > MaxTokenBytes) return null;

        var handler = new JwtSecurityTokenHandler { MapInboundClaims = false, MaximumTokenSizeInBytes = MaxTokenBytes };
        try
        {
            var principal = handler.ValidateToken(token, new TokenValidationParameters
            {
                ValidIssuer = settings.Issuer,
                ValidAudience = Audience,
                ValidTypes = [TokenType],
                ValidAlgorithms = [SecurityAlgorithms.HmacSha256],
                IssuerSigningKey = SigningKey(settings),
                ValidateIssuerSigningKey = true,
                ValidateIssuer = true,
                ValidateAudience = true,
                ValidateLifetime = true,
                RequireExpirationTime = true,
                RequireSignedTokens = true,
                ClockSkew = TimeSpan.Zero
            }, out _);

            var stamp = principal.FindFirst(StampClaim)?.Value;
            return Guid.TryParse(principal.FindFirst(JwtRegisteredClaimNames.Sub)?.Value, out var accountId) && stamp is not null
                ? new PilotActivationTicket(accountId, stamp)
                : null;
        }
        catch (SecurityTokenException)
        {
            return null;
        }
        catch (ArgumentException)
        {
            return null;
        }
    }

    public bool MatchesCredentials(User user, JwtSettings settings) =>
        string.Equals(CredentialStamp, Stamp(user, SigningKey(settings)), StringComparison.Ordinal);

    private static SymmetricSecurityKey SigningKey(JwtSettings settings)
    {
        var key = Encoding.UTF8.GetBytes(settings.Key);
        if (key.Length < 32) throw new InvalidOperationException("JWT signing key must be configured for pilot activation.");
        // A separate key and audience prevent activation tickets from being accepted as access JWTs.
        return new SymmetricSecurityKey(HMACSHA256.HashData(key, "DroneOps pilot activation v1"u8));
    }

    private static string Stamp(User user, SymmetricSecurityKey key) =>
        Convert.ToHexString(HMACSHA256.HashData(key.Key, Encoding.UTF8.GetBytes($"{user.Id:D}\n{user.Email}\n{user.PasswordHash}")));
}
