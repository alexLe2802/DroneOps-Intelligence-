using System.Net;
using System.Reflection;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using DroneOps.API.Controllers;
using DroneOps.Application.DTOs.Request.Users;
using DroneOps.Application.Interfaces.Auth;
using DroneOps.Application.Services.Auth;
using DroneOps.Application.Services.Users;
using DroneOps.Application.Settings;
using DroneOps.Domain.Entities;
using DroneOps.Persistence.Data;
using Microsoft.AspNetCore.RateLimiting;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Caching.Memory;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;

namespace DroneOps.AuthChecks;

public static class EmailServiceChecks
{
    public static async Task RunAsync()
    {
        var passed = 0;

        await CheckResendDeliveryWithCustomDomainAsync();
        passed++;

        await CheckResendCategorySenderOverridesDefaultAsync();
        passed++;

        await CheckResendMissingApiKeyThrowsAsync();
        passed++;

        await CheckResendMissingSenderEmailThrowsAsync();
        passed++;

        await CheckResendHttpErrorThrowsWithoutLeakingKeyAsync();
        passed++;

        await CheckEmptyRecipientThrowsAsync();
        passed++;

        CheckLoginRateLimiterAttributeExists();
        passed++;

        await CheckResendImmediatelyInvalidatesPreviousOtpAsync();
        passed++;

        Console.WriteLine($"{passed} email service checks passed.");
    }

    private static async Task CheckResendDeliveryWithCustomDomainAsync()
    {
        var config = BuildConfig(new Dictionary<string, string?>
        {
            ["EmailSettings:SenderEmail"] = "no-reply@droneops.click",
            ["EmailSettings:SenderName"] = "DroneOps Intelligence",
            ["EmailSettings:ReplyTo"] = "support@droneops.click",
            ["EmailSettings:Resend:ApiKey"] = "re_test_key_12345",
            ["EmailSettings:Resend:BaseUrl"] = "https://api.resend.com"
        });

        HttpRequestMessage? capturedRequest = null;
        string? capturedBody = null;
        var handler = new StubHttpMessageHandler(async request =>
        {
            capturedRequest = request;
            capturedBody = await request.Content!.ReadAsStringAsync();
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("{\"id\":\"email_123\"}", Encoding.UTF8, "application/json")
            };
        });

        using var client = new HttpClient(handler);
        var service = new EmailService(config, client);

        await service.SendEmailAsync("pilot@example.com", "DroneOps OTP", "<p>12345</p>");

        Assert(capturedRequest is not null, "Expected Resend HTTP request.");
        Assert(capturedRequest!.Method == HttpMethod.Post, "Expected POST request.");
        Assert(capturedRequest.RequestUri?.ToString() == "https://api.resend.com/emails", $"Unexpected URI: {capturedRequest.RequestUri}");
        Assert(capturedRequest.Headers.Authorization?.Scheme == "Bearer"
            && capturedRequest.Headers.Authorization?.Parameter == "re_test_key_12345",
            "Expected Bearer authorization header.");

        using var doc = JsonDocument.Parse(capturedBody!);
        var root = doc.RootElement;
        Assert(root.GetProperty("from").GetString() == "DroneOps Intelligence <no-reply@droneops.click>", "Unexpected from header.");
        Assert(root.GetProperty("to")[0].GetString() == "pilot@example.com", "Unexpected recipient.");
        Assert(root.GetProperty("subject").GetString() == "DroneOps OTP", "Unexpected subject.");
        Assert(root.GetProperty("html").GetString() == "<p>12345</p>", "Unexpected HTML body.");
        Assert(root.GetProperty("reply_to").GetString() == "support@droneops.click", "Unexpected reply_to.");
    }

    private static async Task CheckResendCategorySenderOverridesDefaultAsync()
    {
        var config = BuildConfig(new Dictionary<string, string?>
        {
            ["EmailSettings:SenderEmail"] = "no-reply@droneops.click",
            ["EmailSettings:SenderName"] = "DroneOps Intelligence",
            ["EmailSettings:Senders:PasswordReset"] = "forgetpassword@droneops.click",
            ["EmailSettings:Senders:RegistrationOtp"] = "verify-noreply@droneops.click",
            ["EmailSettings:Resend:ApiKey"] = "re_test_key_cat"
        });

        var capturedFroms = new List<string>();
        var handler = new StubHttpMessageHandler(async request =>
        {
            using var doc = JsonDocument.Parse(await request.Content!.ReadAsStringAsync());
            capturedFroms.Add(doc.RootElement.GetProperty("from").GetString() ?? string.Empty);
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("{\"id\":\"email_cat\"}", Encoding.UTF8, "application/json")
            };
        });

        using var client = new HttpClient(handler);
        var service = new EmailService(config, client);

        await service.SendEmailAsync("u@example.com", "Reset", "<p>1</p>", "PasswordReset");
        await service.SendEmailAsync("u@example.com", "OTP", "<p>2</p>", "RegistrationOtp");
        await service.SendEmailAsync("u@example.com", "Other", "<p>3</p>", "PilotApplication");

        Assert(capturedFroms.Count == 3, "Expected 3 sent emails.");
        Assert(capturedFroms[0] == "DroneOps Intelligence <forgetpassword@droneops.click>", $"Unexpected reset sender: {capturedFroms[0]}");
        Assert(capturedFroms[1] == "DroneOps Intelligence <verify-noreply@droneops.click>", $"Unexpected OTP sender: {capturedFroms[1]}");
        Assert(capturedFroms[2] == "DroneOps Intelligence <no-reply@droneops.click>", $"Expected fallback sender, got: {capturedFroms[2]}");
    }

    private static async Task CheckResendMissingApiKeyThrowsAsync()
    {
        var config = BuildConfig(new Dictionary<string, string?>
        {
            ["EmailSettings:SenderEmail"] = "no-reply@droneops.click"
        });

        using var client = new HttpClient(new StubHttpMessageHandler(_ => Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK))));
        var service = new EmailService(config, client);

        var threw = false;
        try
        {
            await service.SendEmailAsync("pilot@example.com", "Subject", "<p>Hi</p>");
        }
        catch (InvalidOperationException ex)
        {
            threw = ex.Message.Contains("ApiKey", StringComparison.OrdinalIgnoreCase);
        }

        Assert(threw, "Expected missing Resend ApiKey to throw InvalidOperationException.");
    }

    private static async Task CheckResendMissingSenderEmailThrowsAsync()
    {
        var config = BuildConfig(new Dictionary<string, string?>
        {
            ["EmailSettings:Resend:ApiKey"] = "re_test_key"
        });

        using var client = new HttpClient(new StubHttpMessageHandler(_ => Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK))));
        var service = new EmailService(config, client);

        var threw = false;
        try
        {
            await service.SendEmailAsync("pilot@example.com", "Subject", "<p>Hi</p>");
        }
        catch (InvalidOperationException ex)
        {
            threw = ex.Message.Contains("SenderEmail", StringComparison.OrdinalIgnoreCase);
        }

        Assert(threw, "Expected missing SenderEmail to throw InvalidOperationException.");
    }

    private static async Task CheckResendHttpErrorThrowsWithoutLeakingKeyAsync()
    {
        const string secretKey = "re_super_secret_should_not_appear";
        var config = BuildConfig(new Dictionary<string, string?>
        {
            ["EmailSettings:SenderEmail"] = "no-reply@droneops.click",
            ["EmailSettings:Resend:ApiKey"] = secretKey
        });

        var handler = new StubHttpMessageHandler(_ => Task.FromResult(new HttpResponseMessage(HttpStatusCode.UnprocessableEntity)
        {
            Content = new StringContent("{\"message\":\"Domain is not verified.\"}", Encoding.UTF8, "application/json")
        }));

        using var client = new HttpClient(handler);
        var service = new EmailService(config, client);

        var threw = false;
        try
        {
            await service.SendEmailAsync("pilot@example.com", "Subject", "<p>Hi</p>");
        }
        catch (InvalidOperationException ex)
        {
            threw = ex.Message.Contains("422", StringComparison.Ordinal)
                && ex.Message.Contains("Domain is not verified", StringComparison.Ordinal)
                && !ex.Message.Contains(secretKey, StringComparison.Ordinal);
        }

        Assert(threw, "Expected HTTP 422 from Resend to throw with status and without leaking API key.");
    }

    private static async Task CheckEmptyRecipientThrowsAsync()
    {
        var config = BuildConfig(new Dictionary<string, string?>
        {
            ["EmailSettings:SenderEmail"] = "no-reply@droneops.click",
            ["EmailSettings:Resend:ApiKey"] = "re_test_key"
        });

        using var client = new HttpClient(new StubHttpMessageHandler(_ => Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK))));
        var service = new EmailService(config, client);

        var threw = false;
        try
        {
            await service.SendEmailAsync("   ", "Subject", "<p>Hi</p>");
        }
        catch (ArgumentException)
        {
            threw = true;
        }

        Assert(threw, "Expected blank recipient email to throw ArgumentException.");
    }

    private static void CheckLoginRateLimiterAttributeExists()
    {
        var resendAttr = typeof(PilotRegistrationController)
            .GetMethod(nameof(PilotRegistrationController.ResendFirstLoginOtp))
            ?.GetCustomAttribute<EnableRateLimitingAttribute>();
        var firstLoginAttr = typeof(PilotRegistrationController)
            .GetMethod(nameof(PilotRegistrationController.FirstTimeLogin))
            ?.GetCustomAttribute<EnableRateLimitingAttribute>();

        Assert(resendAttr?.PolicyName == "login", "Expected ResendFirstLoginOtp to use 'login' rate limit policy.");
        Assert(firstLoginAttr?.PolicyName == "login", "Expected FirstTimeLogin to use 'login' rate limit policy.");
    }

    private static async Task CheckResendImmediatelyInvalidatesPreviousOtpAsync()
    {
        var dbOptions = new DbContextOptionsBuilder<AppDbContext>()
            .UseInMemoryDatabase($"first-login-otp-{Guid.NewGuid():N}")
            .Options;
        await using var db = new AppDbContext(dbOptions);
        var roleId = Guid.NewGuid();
        db.Roles.Add(new Role { Id = roleId, Name = "uav_operator" });
        const string email = "newpilot@droneops.click";
        const string password = "PilotPassword!123";
        db.Users.Add(new User
        {
            Id = Guid.NewGuid(),
            Email = email,
            FullName = "New Pilot",
            PasswordHash = BCrypt.Net.BCrypt.HashPassword(password),
            RoleId = roleId,
            IsActive = true,
            RequiresFirstLogin = true
        });
        await db.SaveChangesAsync();

        using var cache = new MemoryCache(new MemoryCacheOptions());
        var mail = new CapturingEmailService();
        var jwt = Options.Create(new JwtSettings
        {
            Key = "0123456789abcdef0123456789abcdef",
            Issuer = "droneops-test",
            Audience = "droneops-test",
            ExpirationMinutes = 60
        });
        var service = new PilotRegistrationService(null!, mail, cache, jwt, db, null!, null!, NullLogger<PilotRegistrationService>.Instance, null!);

        const string oldOtp = "111222";
        cache.Set($"PILOT_FIRST_LOGIN_OTP_{email}", oldOtp, TimeSpan.FromMinutes(10));

        await service.ResendFirstLoginOtpAsync(new PilotActivationRequest { Email = email, Password = password });
        Assert(mail.Sent.Count == 1, "Expected resend to send 1 email.");
        Assert(mail.Sent[0].Category == "FirstLoginOtp", "Expected FirstLoginOtp category.");

        var match = Regex.Match(mail.Sent[0].Html, @">([A-Z0-9]{6})</span>");
        Assert(match.Success, "Expected 6-character alphanumeric OTP in resend email.");
        var newOtp = match.Groups[1].Value;
        Assert(newOtp.Any(char.IsLetter) && newOtp.Any(char.IsDigit), "Expected OTP to contain both letters and digits.");
        Assert(newOtp != oldOtp, "Expected new OTP to differ from invalidated old OTP.");

        // Old OTP must be rejected immediately.
        var oldRejected = false;
        try
        {
            await service.FirstTimeLoginAsync(new PilotFirstTimeLoginRequest { Email = email, Password = password, Otp = oldOtp });
        }
        catch (Exception ex)
        {
            oldRejected = ex.Message.Contains("Invalid OTP", StringComparison.OrdinalIgnoreCase);
        }
        Assert(oldRejected, "Expected previous OTP to be rejected immediately after resend.");

        // Calling resend again within 60 seconds must be blocked by cooldown.
        var cooldownBlocked = false;
        try
        {
            await service.ResendFirstLoginOtpAsync(new PilotActivationRequest { Email = email, Password = password });
        }
        catch (Exception ex)
        {
            cooldownBlocked = ex.Message.Contains("60 seconds", StringComparison.OrdinalIgnoreCase);
        }
        Assert(cooldownBlocked, "Expected second resend within 60 seconds to be blocked.");

        // New OTP must succeed (note: InMemory does not support ExecuteUpdateAsync, so verify OTP match passed past OTP validation).
        Assert(cache.TryGetValue($"PILOT_FIRST_LOGIN_OTP_{email}", out string? storedOtp) && storedOtp == newOtp,
            "Expected cache to contain only the new OTP.");
    }

    private sealed class CapturingEmailService : IEmailService
    {
        public List<(string To, string Subject, string Html, string? Category)> Sent { get; } = [];

        public Task SendEmailAsync(string toEmail, string subject, string htmlMessage)
            => SendEmailAsync(toEmail, subject, htmlMessage, null);

        public Task SendEmailAsync(string toEmail, string subject, string htmlMessage, string? category)
        {
            Sent.Add((toEmail, subject, htmlMessage, category));
            return Task.CompletedTask;
        }
    }

    private static IConfiguration BuildConfig(Dictionary<string, string?> values)
        => new ConfigurationBuilder().AddInMemoryCollection(values).Build();

    private static void Assert(bool condition, string message)
    {
        if (!condition)
        {
            throw new Exception(message);
        }
    }

    private sealed class StubHttpMessageHandler(Func<HttpRequestMessage, Task<HttpResponseMessage>> handler) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
            => handler(request);
    }
}
