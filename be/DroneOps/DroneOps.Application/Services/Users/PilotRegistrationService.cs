using BCrypt.Net;
using DroneOps.Application.DTOs.Request.Users;
using DroneOps.Application.DTOs.Response.Auth;
using DroneOps.Application.DTOs.Response.Pages;
using DroneOps.Application.DTOs.Response.Users;
using DroneOps.Application.Interfaces.Auth;
using DroneOps.Application.Interfaces.Storage;
using DroneOps.Application.Interfaces.Users;
using DroneOps.Application.Interfaces.Notifications;
using DroneOps.Application.Services.Auth;
using DroneOps.Application.Settings;
using DroneOps.Domain;
using DroneOps.Domain.Entities;
using DroneOps.Persistence.Data;
using FluentValidation;
using Microsoft.AspNetCore.Http;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Caching.Memory;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using Microsoft.IdentityModel.Tokens;
using System.ComponentModel.DataAnnotations;
using System.IdentityModel.Tokens.Jwt;
using System.Net;
using System.Security.Claims;
using System.Security.Cryptography;
using System.Text;

namespace DroneOps.Application.Services.Users;

public class PilotRegistrationService : IPilotRegistrationService
{
    private readonly IPilotRegistrationRepository _repository;
    private readonly IEmailService _emailService;
    private readonly IMemoryCache _cache;
    private readonly JwtSettings _jwtSettings;

    private readonly IUserMediaStorage _storage;
    private readonly IValidator<CreatePilotRegistrationRequest> _validator;
    private readonly ILogger<PilotRegistrationService> _logger;
    private readonly AppDbContext _context;
    private readonly INotificationService _notificationService;
    private readonly IConfiguration? _configuration;
    public PilotRegistrationService(
        IPilotRegistrationRepository repository,
        IEmailService emailService,
        IMemoryCache cache,
        IOptions<JwtSettings> jwtSettings,
        AppDbContext context,
          IUserMediaStorage storage,
    IValidator<CreatePilotRegistrationRequest> validator,
    ILogger<PilotRegistrationService> logger,
    INotificationService notificationService,
    IConfiguration? configuration = null)
    {
        _repository = repository;
        _emailService = emailService;
        _cache = cache;
        _jwtSettings = jwtSettings.Value;
        _context = context;
        _storage = storage;
        _validator = validator;
        _logger = logger;
        _notificationService = notificationService;
        _configuration = configuration;
    }

    // =========================================================================
    // 1. NỘP ĐƠN ĐĂNG KÝ PILOT
    // Mật khẩu do chính Pilot nhập được băm và lưu trực tiếp vào phiếu đăng ký
    // =========================================================================

    public async Task RegisterWithFilesAsync(
     CreatePilotRegistrationRequest request,
     IReadOnlyCollection<IFormFile> files,
     CancellationToken cancellationToken = default)
    {
        var validation = await _validator.ValidateAsync(
            request,
            cancellationToken);

        if (!validation.IsValid)
        {
            throw new ArgumentException(
                validation.Errors[0].ErrorMessage);
        }

        if (files.Count != 1)
        {
            throw new ArgumentException(
                "Attach exactly one PDF or Word license document.");
        }

        if (await _repository.EmailExistsAsync(request.Email))
        {
            throw new InvalidOperationException("Email already registered.");
        }

        var uploaded = new List<string>();

        try
        {
            foreach (var file in files)
            {
                await _storage.ValidateAsync(
                    file,
                    false,
                    cancellationToken);
            }

            string folder =
                Guid.NewGuid().ToString("N");

            foreach (var file in files)
            {
                string extension = Path.GetExtension(file.FileName).ToLowerInvariant();

                string path =
                    $"licenses/{folder}/{Guid.NewGuid():N}{extension}";

                await _storage.UploadAsync(
                    path,
                    file,
                    cancellationToken);

                uploaded.Add(path);
            }

            request.LicenseImageUrls = uploaded;

            // Dùng nguyên flow đăng ký hiện tại
            await RegisterAsync(request);
        }
        catch
        {
            try
            {
                if (uploaded.Count > 0)
                {
                    await _storage.DeleteAsync(
                        uploaded,
                        CancellationToken.None);
                }
            }
            catch (Exception cleanupException)
            {
                _logger.LogWarning(
                    cleanupException,
                    "License upload cleanup failed.");
            }

            throw;
        }
    }

    public async Task RegisterAsync(CreatePilotRegistrationRequest request)
    {
        var existed = await _repository.EmailExistsAsync(request.Email);

        if (existed)
        {
            throw new InvalidOperationException("Email already registered.");
        }

        var registrationId = Guid.NewGuid();

        var registration = new PilotRegistration
        {
            Id = registrationId,

            FullName = request.FullName,
            Email = request.Email,

            PasswordHash = BCrypt.Net.BCrypt.HashPassword(request.Password),

            PhoneNumber = request.PhoneNumber,
            DateOfBirth = request.DateOfBirth,

            DroneType = request.DroneType,
            DroneModel = request.DroneModel,

            PilotLicenseNo = request.PilotLicenseNo,
            LicenseIssuedDate = request.LicenseIssuedDate,
            LicenseExpiredDate = request.LicenseExpiredDate,

            ExperienceYears = request.ExperienceYears,
            UsagePurpose = request.UsagePurpose,
            Description = request.Description,

            Status = "Pending",
            CreatedAt = DateTime.UtcNow
        };

        registration.LicenseImages = request.LicenseImageUrls
            .Select(url => new LicenseImage
            {
                Id = Guid.NewGuid(),
                PilotRegistrationId = registrationId,
                ImageUrl = url,
                ImageType = "PilotLicense",
                CreatedAt = DateTime.UtcNow
            })
            .ToList();

        await _repository.AddAsync(registration);
        await _repository.SaveChangesAsync();
        try
        {
            await _notificationService.PublishToManagersAsync(
                "NewPilotRegistration", "New Operator Registration",
                $"A new operator registration from '{registration.FullName}' is waiting for review.",
                null, registration.Id, "PilotRegistration",
                $"/operators?registrationId={registration.Id}");
        }
        catch (Exception exception)
        {
            _logger.LogWarning(exception,
                "Could not publish pilot registration notification for {RegistrationId}.", registration.Id);
        }
    }

    // =========================================================================
    // 2. XEM CHI TIẾT ĐƠN ĐĂNG KÝ
    // =========================================================================
    public async Task<PilotRegistrationDetailResponse?> GetDetailAsync(
     Guid id,
     CancellationToken cancellationToken = default)
    {
        var registration = await _repository.GetByIdAsync(id);

        if (registration == null)
        {
            return null;
        }

        var licenseImageUrls = new List<string>();

        foreach (var image in registration.LicenseImages)
        {
            string path = image.ImageUrl;

            if (!path.StartsWith("licenses/"))
            {
                continue;
            }

            string signedUrl = await _storage.SignAsync(
                path,
                cancellationToken);

            licenseImageUrls.Add(signedUrl);
        }

        return new PilotRegistrationDetailResponse
        {
            LicenseImageUrls = licenseImageUrls,
            Id = registration.Id,
            FullName = registration.FullName,
            Email = registration.Email,
            PhoneNumber = registration.PhoneNumber,
            DateOfBirth = registration.DateOfBirth,
            DroneType = registration.DroneType,
            DroneModel = registration.DroneModel,
            PilotLicenseNo = registration.PilotLicenseNo,
            LicenseIssuedDate = registration.LicenseIssuedDate,
            LicenseExpiredDate = registration.LicenseExpiredDate,
            ExperienceYears = registration.ExperienceYears,
            UsagePurpose = registration.UsagePurpose,
            Description = registration.Description,
            Status = registration.Status,
            RejectReason = registration.RejectReason,
            ReviewedBy = registration.ReviewedBy,
            ReviewedAt = registration.ReviewedAt,
            CreatedAt = registration.CreatedAt
        };
    }

    // =========================================================================
    // 3. LẤY DANH SÁCH ĐƠN ĐĂNG KÝ
    // =========================================================================
    public async Task<PagedPilotRegistrationResponse> GetAllAsync(GetPilotRegistrationsRequest request)
    {
        var result = await _repository.GetAllAsync(
            request.PageNumber,
            request.PageSize,
            request.Search,
            request.Status);

        return new PagedPilotRegistrationResponse
        {
            Items = result.Items.Select(x => new PilotRegistrationResponse
            {
                Id = x.Id,
                FullName = x.FullName,
                Email = x.Email,
                PhoneNumber = x.PhoneNumber,
                DroneType = x.DroneType,
                DroneModel = x.DroneModel,
                PilotLicenseNo = x.PilotLicenseNo,
                UsagePurpose = x.UsagePurpose,
                Status = x.Status,
                CreatedAt = x.CreatedAt
            }).ToList(),

            PageNumber = request.PageNumber,
            PageSize = request.PageSize,
            TotalItems = result.TotalCount,
            TotalPages = (int)Math.Ceiling(
                result.TotalCount / (double)request.PageSize)
        };
    }

    // =========================================================================
    // 4. PHÊ DUYỆT ĐƠN (APPROVE)
    // - Dùng lại đúng mật khẩu gốc của Pilot khi nộp đơn để tạo tài khoản User
    // - Gửi email chào mừng kèm đường link đăng nhập (OTP 6 số sẽ gửi khi Pilot đăng nhập lần đầu)
    // =========================================================================
    public async Task<bool> ApprovePilotRegistrationAsync(Guid registrationId, ApprovePilotRegistrationRequest? request = null)
    {
        var registration = await _repository.GetByIdAsync(registrationId);
        if (registration == null)
        {
            throw new Exception("Pilot registration not found.");
        }

        if (!string.Equals(registration.Status, "Pending", StringComparison.OrdinalIgnoreCase))
        {
            throw new Exception($"Registration is currently in '{registration.Status}' status and cannot be approved.");
        }

        var cleanEmail = registration.Email.Trim().ToLowerInvariant();

        // Tìm hoặc khởi tạo Role "uav_operator"
        var pilotRole = await _context.Roles.FirstOrDefaultAsync(r => r.Name.ToLower() == "uav_operator");
        Guid roleId;
        if (pilotRole != null)
        {
            roleId = pilotRole.Id;
        }
        else
        {
            var newRole = new Role
            {
                Id = Guid.NewGuid(),
                Name = "uav_operator",
                CreatedAt = DateTimeOffset.UtcNow
            };
            await _context.Roles.AddAsync(newRole);
            await _context.SaveChangesAsync();
            roleId = newRole.Id;
        }

        // Tạo tài khoản User VỚI ĐÚNG MẬT KHẨU GỐC (registration.PasswordHash)
        var user = await _context.Users.FirstOrDefaultAsync(u => u.Email.ToLower() == cleanEmail);
        if (user == null)
        {
            user = new User
            {
                Id = Guid.NewGuid(),
                Email = cleanEmail,
                FullName = registration.FullName,
                PasswordHash = registration.PasswordHash, // Mật khẩu lúc đăng ký
                RoleId = roleId,
                CreatedAt = DateTimeOffset.UtcNow
            };
            await _context.Users.AddAsync(user);
        }
        else
        {
            user.RoleId = roleId;
            user.PasswordHash = registration.PasswordHash;
            _context.Users.Update(user);
        }
        user.RequiresFirstLogin = true;
        await _context.SaveChangesAsync();

        // Tạo bản ghi hồ sơ Pilot liên kết với User
        var pilot = await _context.Set<Pilot>().FirstOrDefaultAsync(p => p.UserId == user.Id);
        if (pilot == null)
        {
            pilot = new Pilot
            {
                Id = Guid.NewGuid(),
                UserId = user.Id,
                PhoneNumber = registration.PhoneNumber,
                DateOfBirth = registration.DateOfBirth,
                PilotLicenseNo = registration.PilotLicenseNo,
                LicenseIssuedDate = registration.LicenseIssuedDate,
                LicenseExpiredDate = registration.LicenseExpiredDate,
                ExperienceYears = registration.ExperienceYears ?? 0,
                FlightExperienceDescription = string.IsNullOrWhiteSpace(registration.Description) ? null : registration.Description.Trim(),
                CreatedAt = DateTime.UtcNow
            };
            await _context.Set<Pilot>().AddAsync(pilot);
        }
        else
        {
            pilot.PhoneNumber = registration.PhoneNumber;
            pilot.DateOfBirth = registration.DateOfBirth;
            pilot.PilotLicenseNo = registration.PilotLicenseNo;
            pilot.LicenseIssuedDate = registration.LicenseIssuedDate;
            pilot.LicenseExpiredDate = registration.LicenseExpiredDate;
            pilot.ExperienceYears = registration.ExperienceYears ?? 0;
            pilot.FlightExperienceDescription = string.IsNullOrWhiteSpace(registration.Description) ? null : registration.Description.Trim();
            _context.Set<Pilot>().Update(pilot);
        }

        foreach (var image in registration.LicenseImages) image.PilotId = pilot.Id;

        // Cập nhật trạng thái đơn thành Approved
        registration.Status = "Approved";
        registration.ReviewedAt = DateTime.UtcNow;
        registration.RejectReason = null;
        await _repository.SaveChangesAsync();

        // Gửi email chào mừng đã được duyệt kèm link đăng nhập (OTP sẽ được gửi khi Pilot đăng nhập lần đầu)
        var publicOrigin = _configuration?["Auth:PublicOrigin"]?.Trim().TrimEnd('/');
        if (string.IsNullOrWhiteSpace(publicOrigin))
        {
            publicOrigin = "https://droneops.click";
        }
        var loginUrl = $"{publicOrigin}/login";
        var emailSubject = "[DroneOps] Pilot Registration Approved - Welcome to DroneOps Intelligence";
        var emailBody = BuildApprovalWelcomeEmail(registration.FullName, registration.Email, loginUrl);
        await _emailService.SendEmailAsync(registration.Email, emailSubject, emailBody, "PilotApplication");

        return true;
    }

    // =========================================================================
    // 5. ĐĂNG NHẬP LẦN ĐẦU CHO PILOT
    // - Khi Pilot đăng nhập lần đầu (đúng email + mật khẩu), hệ thống sinh và gửi OTP 6 chữ số
    // - Sau khi xác thực OTP thành công, hệ thống xóa OTP và trả về Token JWT
    // =========================================================================
    private static readonly SemaphoreSlim ResendLock = new(1, 1);
    private static readonly object OtpAttemptsLock = new();

    internal static async Task SendInitialFirstLoginOtpAsync(
        IMemoryCache cache,
        IEmailService emailService,
        User user,
        CancellationToken cancellationToken = default)
    {
        var cleanEmail = user.Email.Trim().ToLowerInvariant();
        await ResendLock.WaitAsync(cancellationToken);
        try
        {
            var otpKey = $"PILOT_FIRST_LOGIN_OTP_{cleanEmail}";
            var cooldownKey = $"PILOT_FIRST_LOGIN_RESEND_{cleanEmail}";
            // If an active OTP was just sent within the 60s cooldown, keep it valid and avoid spamming emails.
            if (cache.TryGetValue(cooldownKey, out _)
                && cache.TryGetValue(otpKey, out string? existingOtp)
                && !string.IsNullOrEmpty(existingOtp))
            {
                return;
            }

            cache.TryGetValue(otpKey, out string? previousOtp);
            cache.Remove(otpKey);

            string code;
            do
            {
                code = EmailVerificationCode.Generate();
            }
            while (string.Equals(code, previousOtp, StringComparison.Ordinal));

            var emailBody = BuildFirstLoginOtpEmail(user.FullName, user.Email, code, isResend: false);
            await emailService.SendEmailAsync(cleanEmail, "DroneOps - First-Time Login OTP", emailBody, "FirstLoginOtp");
            cache.Set(otpKey, code, TimeSpan.FromMinutes(10));
            cache.Set(cooldownKey, true, TimeSpan.FromSeconds(60));
        }
        finally { ResendLock.Release(); }
    }

    public async Task ResendFirstLoginOtpAsync(PilotActivationRequest request, CancellationToken cancellationToken = default)
    {
        var user = await ResolveActivationUserAsync(request, isResend: true, cancellationToken);
        var cleanEmail = user.Email.Trim().ToLowerInvariant();
        await ResendLock.WaitAsync(cancellationToken);
        try
        {
            var otpKey = $"PILOT_FIRST_LOGIN_OTP_{cleanEmail}";
            var cooldown = $"PILOT_FIRST_LOGIN_RESEND_{cleanEmail}";
            if (_cache.TryGetValue(cooldown, out _)) throw new Exception("Wait 60 seconds before requesting another OTP.");
            // Immediately invalidate the previous OTP as soon as a resend is accepted.
            _cache.TryGetValue(otpKey, out string? previousOtp);
            _cache.Remove(otpKey);

            string code;
            do
            {
                code = EmailVerificationCode.Generate();
            }
            while (string.Equals(code, previousOtp, StringComparison.Ordinal));

            var emailBody = BuildFirstLoginOtpEmail(user.FullName, user.Email, code, isResend: true);
            await _emailService.SendEmailAsync(cleanEmail, "DroneOps - First-Time Login OTP", emailBody, "FirstLoginOtp");
            _cache.Set(otpKey, code, TimeSpan.FromMinutes(10));
            _cache.Set(cooldown, true, TimeSpan.FromSeconds(60));
        }
        finally { ResendLock.Release(); }
    }

    private static string BuildApprovalWelcomeEmail(string fullName, string email, string loginUrl)
    {
        var heading = "Welcome to DroneOps Intelligence";
        if (!string.IsNullOrWhiteSpace(fullName))
            heading += $", {WebUtility.HtmlEncode(fullName)}!";

        var accountEmail = WebUtility.HtmlEncode(email);
        var safeLoginUrl = WebUtility.HtmlEncode(loginUrl);

        return $"""
            <div style='font-family: Arial, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; border: 1px solid #e0e0e0; border-radius: 8px; padding: 20px;'>
                <h2 style='color: #1a73e8; border-bottom: 2px solid #1a73e8; padding-bottom: 10px;'>{heading}</h2>
                <p>Congratulations! Your application to join the <strong>DroneOps Intelligence</strong> pilot team has been approved.</p>
                <div style='background-color: #f1f3f4; padding: 15px; border-left: 4px solid #1a73e8; border-radius: 4px; margin: 15px 0;'>
                    <p style='margin: 0 0 8px 0;'><strong>Account (Email):</strong> {accountEmail}</p>
                    <p style='margin: 0;'><strong>Password:</strong> <em>The password you created during registration</em></p>
                </div>
                <p>When you sign in for the first time, we will send a <strong>6-digit OTP</strong> to this email address to complete your account activation.</p>
                <p style='margin: 20px 0;'>
                    <a href='{safeLoginUrl}' style='display: inline-block; background-color: #1a73e8; color: #ffffff; text-decoration: none; font-weight: bold; padding: 12px 24px; border-radius: 6px;'>Sign In to DroneOps</a>
                </p>
                <p style='font-size: 13px; color: #5f6368;'>Or copy and open this link in your browser:<br/><a href='{safeLoginUrl}'>{safeLoginUrl}</a></p>
                <br/>
                <p style='margin: 0; color: #70757a; font-size: 13px;'>Best regards,<br/><strong>DroneOps Intelligence Team</strong></p>
            </div>
            """;
    }

    // First-time sign-in and resend share one email layout, with a message for each action.
    private static string BuildFirstLoginOtpEmail(string fullName, string email, string otpCode, bool isResend)
    {
        var heading = isResend ? "Your new activation code" : "First-time sign-in verification";
        if (!string.IsNullOrWhiteSpace(fullName))
            heading += $", {WebUtility.HtmlEncode(fullName)}!";

        var intro = isResend
            ? "Use the new 6-digit code below to activate your <strong>DroneOps Intelligence</strong> Operator account."
            : "Use the 6-digit verification code below to complete your first sign-in to <strong>DroneOps Intelligence</strong>.";
        var expiryNote = isResend
            ? "Any previous code is no longer valid."
            : "You can request a new code on the activation screen if it expires.";
        var accountEmail = WebUtility.HtmlEncode(email);

        return $"""
            <div style='font-family: Arial, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; border: 1px solid #e0e0e0; border-radius: 8px; padding: 20px;'>
                <h2 style='color: #1a73e8; border-bottom: 2px solid #1a73e8; padding-bottom: 10px;'>{heading}</h2>
                <p>{intro}</p>
                <p>For security purposes, first-time authentication requires two-factor verification (2FA):</p>
                <div style='background-color: #f1f3f4; padding: 15px; border-left: 4px solid #1a73e8; border-radius: 4px; margin: 15px 0;'>
                    <p style='margin: 0 0 8px 0;'><strong>Account (Email):</strong> {accountEmail}</p>
                    <p style='margin: 0;'><strong>First-Time Login OTP:</strong> <span style='font-size: 24px; font-weight: bold; color: #d93025; letter-spacing: 4px;'>{otpCode}</span></p>
                </div>
                <p>This 6-digit OTP expires in 10 minutes. {expiryNote}</p>
                <p><em>Enter this code on the activation screen to finish signing in.</em></p>
                <br/>
                <p style='margin: 0; color: #70757a; font-size: 13px;'>Best regards,<br/><strong>DroneOps Intelligence Team</strong></p>
            </div>
            """;
    }

    public async Task<LoginResponse> FirstTimeLoginAsync(PilotFirstTimeLoginRequest request, CancellationToken cancellationToken = default)
    {
        var user = await ResolveActivationUserAsync(request, isResend: false, cancellationToken);
        var cleanEmail = user.Email.Trim().ToLowerInvariant();
        var attemptsKey = $"PILOT_FIRST_LOGIN_ATTEMPTS_{cleanEmail}";
        var cacheKey = $"PILOT_FIRST_LOGIN_OTP_{cleanEmail}";
        lock (OtpAttemptsLock)
        {
            var failedAttempts = _cache.Get<int>(attemptsKey);
            if (failedAttempts >= 5)
                throw new InvalidOperationException("Too many incorrect OTP attempts. Try again in 15 minutes.");

            if (!_cache.TryGetValue(cacheKey, out string? cachedOtp) || string.IsNullOrEmpty(cachedOtp))
                throw new InvalidOperationException("OTP code has expired. Request a new one on the activation screen.");

            if (!string.Equals(cachedOtp, request.Otp.Trim(), StringComparison.Ordinal))
            {
                _cache.Set(attemptsKey, failedAttempts + 1, TimeSpan.FromMinutes(15));
                throw new InvalidOperationException("Invalid OTP code. Please check your email and try again.");
            }
        }

        // Activate once, and only while the account details still match what we checked.
        var activated = await _context.Users
            .Where(u => u.Id == user.Id && u.IsActive && u.RequiresFirstLogin && u.RoleId == user.RoleId
                && u.Email == user.Email && u.PasswordHash == user.PasswordHash)
            .ExecuteUpdateAsync(update => update.SetProperty(u => u.RequiresFirstLogin, false), cancellationToken);
        if (activated != 1) throw new InvalidOperationException("Account details changed or activation already completed. Sign in again.");
        lock (OtpAttemptsLock)
        {
            _cache.Remove(cacheKey);
            _cache.Remove(attemptsKey);
        }

        // 5. Tạo JWT Token đăng nhập trực tiếp vào hệ thống
        var expiresAt = DateTime.UtcNow.AddMinutes(_jwtSettings.ExpirationMinutes);
        var token = GenerateJwtToken(user, expiresAt);

        return new LoginResponse
        {
            AccessToken = token,
            ExpiresAt = expiresAt,
            User = new LoginUserResponse
            {
                Id = user.Id,
                FullName = user.FullName,
                Email = user.Email,
                Role = CanonicalRoles.Normalize(user.Role?.Name ?? "uav_operator")
            }
        };
    }

    private async Task<User> ResolveActivationUserAsync(PilotActivationRequest request, bool isResend, CancellationToken cancellationToken)
    {
        var users = _context.Users.AsNoTracking().Include(u => u.Role);
        User? user;
        if (request.ActivationToken is { } token)
        {
            var ticket = PilotActivationTicket.Read(token, _jwtSettings);
            user = ticket is null ? null : await users.FirstOrDefaultAsync(u => u.Id == ticket.AccountId, cancellationToken);
            if (ticket is null || user is null || !ticket.MatchesCredentials(user, _jwtSettings))
                throw new UnauthorizedAccessException("Your activation session expired. Return to sign in to continue.");
        }
        else
        {
            // Preserve email/password activation for direct API clients and during the web rollout.
            var email = request.Email.Trim().ToLowerInvariant();
            user = await users.FirstOrDefaultAsync(u => u.Email.ToLower() == email, cancellationToken);
            if (user is null)
                throw new InvalidOperationException("Invalid email or password.");
            if (!BCrypt.Net.BCrypt.Verify(request.Password, user.PasswordHash))
                throw new InvalidOperationException(isResend ? "Invalid email or password." : "Invalid password.");
        }

        if (!user.IsActive || CanonicalRoles.Normalize(user.Role?.Name ?? string.Empty) != "uav_operator")
            throw new InvalidOperationException("This activation is for active UAV Operator accounts.");
        if (!user.RequiresFirstLogin)
            throw new InvalidOperationException("This account is already activated. Sign in normally.");
        return user;
    }

    // =========================================================================
    // 6. TỪ CHỐI ĐƠN PILOT KÈM LÝ DO
    // =========================================================================
    public async Task<bool> RejectPilotRegistrationAsync(Guid registrationId, RejectPilotRegistrationRequest request)
    {
        if (string.IsNullOrWhiteSpace(request.Reason))
        {
            throw new Exception("Please provide a rejection reason.");
        }

        var registration = await _repository.GetByIdAsync(registrationId);
        if (registration == null)
        {
            throw new Exception("Pilot registration not found.");
        }

        if (!string.Equals(registration.Status, "Pending", StringComparison.OrdinalIgnoreCase))
        {
            throw new Exception($"Registration is currently in '{registration.Status}' status and cannot be rejected.");
        }

        registration.Status = "Rejected";
        registration.RejectReason = request.Reason.Trim();
        registration.ReviewedAt = DateTime.UtcNow;

        await _repository.SaveChangesAsync();

        var emailSubject = "[DroneOps] Notice of Pilot Application Result";
        var emailBody = $@"
            <div style='font-family: Arial, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; border: 1px solid #e0e0e0; border-radius: 8px; padding: 20px;'>
                <h2 style='color: #d93025; border-bottom: 2px solid #d93025; padding-bottom: 10px;'>Pilot Application Status Notice</h2>
                <p>Dear {registration.FullName},</p>
                <p>Thank you for your interest in joining the <strong>DroneOps Intelligence</strong> pilot team.</p>
                <p>After reviewing your license and application details, we regret to inform you that your registration could not be approved at this time.</p>
                <div style='background-color: #fce8e6; padding: 15px; border-left: 4px solid #d93025; border-radius: 4px; margin: 15px 0;'>
                    <p style='margin: 0 0 5px 0;'><strong>Reason for Rejection:</strong></p>
                    <p style='margin: 0; color: #c5221f; font-weight: 500;'>{request.Reason.Trim()}</p>
                </div>
                <p>If you need further assistance or wish to appeal this decision, please reply to this email.</p>
                <br/>
                <p style='margin: 0; color: #70757a; font-size: 13px;'>Best regards,<br/><strong>DroneOps Intelligence Team</strong></p>
            </div>";

        await _emailService.SendEmailAsync(registration.Email, emailSubject, emailBody, "PilotApplication");

        return true;
    }

    // Hàm phụ trợ tạo JWT Token chuẩn bảo mật
    private string GenerateJwtToken(User user, DateTime expiresAt)
    {
        var claims = new List<Claim>
        {
            new(ClaimTypes.NameIdentifier, user.Id.ToString()),
            new(ClaimTypes.Name, user.FullName),
            new(ClaimTypes.Email, user.Email),
            new(ClaimTypes.Role, CanonicalRoles.Normalize(user.Role?.Name ?? "uav_operator")),
            new(JwtRegisteredClaimNames.Jti, Guid.NewGuid().ToString())
        };

        var key = new SymmetricSecurityKey(Encoding.UTF8.GetBytes(_jwtSettings.Key));
        var credentials = new SigningCredentials(key, SecurityAlgorithms.HmacSha256);

        var token = new JwtSecurityToken(
            issuer: _jwtSettings.Issuer,
            audience: _jwtSettings.Audience,
            claims: claims,
            notBefore: DateTime.UtcNow,
            expires: expiresAt,
            signingCredentials: credentials);

        return new JwtSecurityTokenHandler().WriteToken(token);
    }
}
