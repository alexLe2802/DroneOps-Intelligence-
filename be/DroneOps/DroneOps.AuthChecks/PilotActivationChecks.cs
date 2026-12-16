using System.IdentityModel.Tokens.Jwt;
using System.Text;
using System.Text.RegularExpressions;
using DroneOps.Application.DTOs.Request.Auth;
using DroneOps.Application.DTOs.Request.Users;
using DroneOps.Application.Interfaces.Auth;
using DroneOps.Application.Services.Auth;
using DroneOps.Application.Services.Users;
using DroneOps.Application.Settings;
using DroneOps.Application.Validators.Users;
using DroneOps.Domain.Entities;
using DroneOps.Persistence.Data;
using DroneOps.Persistence.Repositories;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Caching.Memory;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using Microsoft.IdentityModel.Tokens;

namespace DroneOps.AuthChecks;

internal static class PilotActivationChecks
{
    public static async Task<int> RunAsync()
    {
        const string email = "pilot-activation@example.test";
        const string password = "local-test-password";
        var options = new DbContextOptionsBuilder<AppDbContext>()
            .UseInMemoryDatabase("pilot-activation-" + Guid.NewGuid()).Options;
        await using var db = new AppDbContext(options);
        var role = new Role { Id = Guid.NewGuid(), Name = "uav_operator" };
        var user = new User
        {
            Id = Guid.NewGuid(), RoleId = role.Id, Email = email, FullName = "Activation Fixture",
            PasswordHash = BCrypt.Net.BCrypt.HashPassword(password, workFactor: 4), RequiresFirstLogin = true,
        };
        db.AddRange(role, user);
        await db.SaveChangesAsync();
        var jwt = Options.Create(new JwtSettings
        {
            Key = "local-activation-check-signing-key-only", Issuer = "activation-fixture", Audience = "activation-test-access"
        });
        using var cache = new MemoryCache(new MemoryCacheOptions());
        var mail = new TestEmailService();
        var auth = new AuthService(new UserRepository(db), db, mail, cache, jwt);
        var loginRequest = new LoginRequest { Email = email, Password = password };
        var result = await auth.LoginAsync(loginRequest);
        var ticket = result?.ActivationToken ?? "";

        var passed = 0;
        void Check(bool condition, string name)
        {
            if (!condition) throw new InvalidOperationException("FAIL: " + name);
            Console.WriteLine("PASS: " + name);
            passed++;
        }

        Check(result is { RequiresFirstLogin: true, AccessToken.Length: 0 } && ticket.Length > 0,
            "password sign-in issues a pending activation ticket without an access JWT");
        Check(mail.Count == 1 && Regex.IsMatch(mail.LastHtml, @">(\d{6})</span>"),
            "first password sign-in sends a 6-digit OTP email");
        var initialOtp = Regex.Match(mail.LastHtml, @">(\d{6})</span>").Groups[1].Value;
        Check(cache.TryGetValue($"PILOT_FIRST_LOGIN_OTP_{email}", out string? cachedInitial) && cachedInitial == initialOtp,
            "first password sign-in stores the 6-digit OTP in cache");
        await auth.LoginAsync(loginRequest);
        Check(mail.Count == 1, "re-submitting login within 60s cooldown reuses the active OTP without spamming email");
        Check(result!.ExpiresAt > DateTime.UtcNow.AddMinutes(29) && result.ExpiresAt <= DateTime.UtcNow.AddMinutes(30),
            "activation ticket expires after 30 minutes");
        var claims = new JwtSecurityTokenHandler().ReadJwtToken(ticket).Claims;
        Check(!claims.Any(claim => claim.Value == email || claim.Value == user.PasswordHash || claim.Value == password),
            "activation ticket contains no email, password or password hash");
        try
        {
            new JwtSecurityTokenHandler().ValidateToken(ticket, new TokenValidationParameters
            {
                IssuerSigningKey = new SymmetricSecurityKey(Encoding.UTF8.GetBytes(jwt.Value.Key)),
                ValidIssuer = jwt.Value.Issuer, ValidAudience = jwt.Value.Audience, ValidateIssuerSigningKey = true
            }, out _);
            throw new InvalidOperationException("FAIL: activation ticket authenticated as an access JWT");
        }
        catch (SecurityTokenException) { Check(true, "activation ticket cannot authenticate as an access JWT"); }

        await using var newScope = new AppDbContext(options);
        var config = new ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?> { ["Auth:PublicOrigin"] = "https://droneops.click" })
            .Build();
        var activation = new PilotRegistrationService(new PilotRegistrationRepository(newScope), mail, cache, jwt,
            newScope, null!, new CreatePilotRegistrationValidator(), NullLogger<PilotRegistrationService>.Instance, null!, config);

        // Manager approval sends a welcome email with login link and NO OTP.
        const string approvedEmail = "approved-welcome@example.test";
        var registration = new PilotRegistration
        {
            Id = Guid.NewGuid(),
            FullName = "Approved Pilot",
            Email = approvedEmail,
            PasswordHash = BCrypt.Net.BCrypt.HashPassword(password, workFactor: 4),
            PhoneNumber = "+84901234567",
            DateOfBirth = new DateOnly(1998, 1, 1),
            PilotLicenseNo = "LIC-WELCOME-01",
            LicenseIssuedDate = new DateOnly(2025, 1, 1),
            LicenseExpiredDate = new DateOnly(2028, 1, 1),
            ExperienceYears = 2,
            Status = "Pending",
            CreatedAt = DateTime.UtcNow
        };
        newScope.PilotRegistrations.Add(registration);
        await newScope.SaveChangesAsync();
        var countBeforeApprove = mail.Count;
        await activation.ApprovePilotRegistrationAsync(registration.Id);
        Check(mail.Count == countBeforeApprove + 1
            && mail.LastHtml.Contains("https://droneops.click/login", StringComparison.Ordinal)
            && !Regex.IsMatch(mail.LastHtml, @">(\d{6})</span>")
            && !cache.TryGetValue($"PILOT_FIRST_LOGIN_OTP_{approvedEmail}", out _),
            "manager approval sends a welcome email with login link and defers OTP until first login");

        var request = new PilotActivationRequest { ActivationToken = ticket };
        cache.Remove($"PILOT_FIRST_LOGIN_RESEND_{email}");
        var countBeforeResend = mail.Count;
        await activation.ResendFirstLoginOtpAsync(request);
        Check(mail.Count == countBeforeResend + 1 && Regex.IsMatch(mail.LastHtml, @">(\d{6})</span>"),
            "a separate API scope accepts the backend ticket without email or password and sends a 6-digit OTP");
        var resentOtp = Regex.Match(mail.LastHtml, @">(\d{6})</span>").Groups[1].Value;
        var wrongOtp = resentOtp == "000000" ? "111111" : "000000";
        try
        {
            await activation.FirstTimeLoginAsync(new PilotFirstTimeLoginRequest
            {
                ActivationToken = ticket, Otp = wrongOtp,
            });
            throw new InvalidOperationException("FAIL: wrong OTP activated an account");
        }
        catch (InvalidOperationException ex) when (ex.Message.StartsWith("Invalid OTP", StringComparison.Ordinal))
        {
            Check(true, "wrong OTP is distinct from an expired activation session");
        }
        var tampered = new PilotActivationRequest
        {
            ActivationToken = ticket[..(ticket.LastIndexOf('.') + 1)] + "invalid-signature",
            Email = email, Password = password,
        };
        var countBeforeTampered = mail.Count;
        try
        {
            await activation.ResendFirstLoginOtpAsync(tampered);
            throw new InvalidOperationException("FAIL: invalid ticket accepted");
        }
        catch (UnauthorizedAccessException) { Check(mail.Count == countBeforeTampered, "invalid ticket cannot trigger resend or fall back to credentials"); }

        user.PasswordHash = BCrypt.Net.BCrypt.HashPassword("changed-fixture-password", workFactor: 4);
        await db.SaveChangesAsync();
        try
        {
            await activation.ResendFirstLoginOtpAsync(request);
            throw new InvalidOperationException("FAIL: stale password ticket accepted");
        }
        catch (UnauthorizedAccessException) { Check(mail.Count == countBeforeTampered, "password change invalidates an outstanding activation ticket"); }

        cache.Remove($"PILOT_FIRST_LOGIN_RESEND_{email}");
        await activation.ResendFirstLoginOtpAsync(new PilotActivationRequest { Email = email, Password = "changed-fixture-password" });
        Check(mail.Count == countBeforeTampered + 1, "legacy direct API password resend remains valid");

        user.IsActive = false;
        await db.SaveChangesAsync();
        var inactive = await auth.LoginAsync(new LoginRequest { Email = email, Password = "changed-fixture-password" });
        Check(inactive is null, "inactive pilot cannot start activation");
        return passed;
    }

    private sealed class TestEmailService : IEmailService
    {
        public int Count { get; private set; }
        public string LastHtml { get; private set; } = string.Empty;
        public Task SendEmailAsync(string toEmail, string subject, string htmlMessage)
        {
            Count++;
            LastHtml = htmlMessage;
            return Task.CompletedTask;
        }
    }
}
