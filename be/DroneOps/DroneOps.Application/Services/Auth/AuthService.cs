using DroneOps.Domain;
using Google.Apis.Auth;
using System.IdentityModel.Tokens.Jwt;
using System.Security.Claims;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using DroneOps.Application.DTOs.Request.Auth;
using DroneOps.Application.DTOs.Response.Auth;
using DroneOps.Application.Interfaces.Auth;
using DroneOps.Application.Settings;
using DroneOps.Domain.Entities;
using DroneOps.Persistence.Data;
using DroneOps.Persistence.Interfaces;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Caching.Memory;
using Microsoft.Extensions.Options;
using Microsoft.IdentityModel.Tokens;
using Npgsql;
using BC = BCrypt.Net.BCrypt;

namespace DroneOps.Application.Services.Auth;

public class AuthService : IAuthService
{
    // Biểu thức Regex kiểm tra định dạng email chuẩn và chặn đuôi lặp rác (ví dụ: .com.com)
    private static readonly Regex EmailFormatRegex = new(
        @"^[a-zA-Z0-9._%+-]+@(?!.*(\.[a-zA-Z]{2,})\1$)[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$",
        RegexOptions.Compiled | RegexOptions.IgnoreCase);

    // Biểu thức Regex kiểm tra mật khẩu mạnh chuẩn OWASP/NIST (>=8 ký tự, đủ chữ hoa, thường, số, ký tự đặc biệt)
    private static readonly Regex StrongPasswordRegex = new(
        @"^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^a-zA-Z0-9]).{8,128}$",
        RegexOptions.Compiled);

    private readonly IUserRepository _userRepository;
    private readonly AppDbContext _context;
    private readonly IEmailService _emailService;
    private readonly IMemoryCache _cache;
    private readonly JwtSettings _jwtSettings;
    private readonly GoogleAuthSettings _googleAuthSettings;
    private readonly Func<string, GoogleJsonWebSignature.ValidationSettings, Task<GoogleJsonWebSignature.Payload>> _googleTokenValidator;

    public AuthService(
        IUserRepository userRepository,
        AppDbContext context,
        IEmailService emailService,
        IMemoryCache cache,
        IOptions<JwtSettings> jwtSettings,
        IOptions<GoogleAuthSettings>? googleAuthSettings = null,
        Func<string, GoogleJsonWebSignature.ValidationSettings, Task<GoogleJsonWebSignature.Payload>>? googleTokenValidator = null)
    {
        _userRepository = userRepository;
        _context = context;
        _emailService = emailService;
        _cache = cache;
        _jwtSettings = jwtSettings.Value;
        _googleAuthSettings = googleAuthSettings?.Value ?? new GoogleAuthSettings();
        _googleTokenValidator = googleTokenValidator ?? ((token, settings) => GoogleJsonWebSignature.ValidateAsync(token, settings));
    }

    // 1. Đăng nhập và sinh Token JWT (CODE GỐC - GIỮ NGUYÊN 100%)
    public async Task<LoginResponse?> LoginAsync(
        LoginRequest request,
        CancellationToken cancellationToken = default)
    {
        var cleanEmail = request.Email?.Trim().ToLowerInvariant() ?? string.Empty;

        var user = await _userRepository.GetByEmailWithRoleAsync(cleanEmail, cancellationToken);
        if (user is null)
        {
            return null;
        }

        // So khớp mật khẩu gốc với chuỗi Hash bằng BCrypt
        var validPassword = BC.Verify(request.Password, user.PasswordHash);
        if (!validPassword)
        {
            return null;
        }

        if (user.RequiresFirstLogin)
        {
            await IssueFirstLoginOtpOnSignInAsync(cleanEmail, user.FullName, cancellationToken);
            return new LoginResponse { RequiresFirstLogin = true };
        }

        var expiresAt = DateTime.UtcNow.AddMinutes(_jwtSettings.ExpirationMinutes);
        var token = GenerateToken(user, expiresAt);

        return new LoginResponse
        {
            AccessToken = token,
            ExpiresAt = expiresAt,
            User = new LoginUserResponse
            {
                Id = user.Id,
                FullName = user.FullName,
                Email = user.Email,
                Role = CanonicalRoles.Normalize(user.Role?.Name ?? "User")
            }
        };
    }

    // Đăng nhập hệ thống bằng Google ID Token (Login-only)
    public async Task<LoginResponse?> GoogleLoginAsync(
        GoogleLoginRequest request,
        CancellationToken cancellationToken = default)
    {
        if (string.IsNullOrWhiteSpace(request?.IdToken))
        {
            throw new ArgumentException("IdToken is required.", nameof(request));
        }

        if (string.IsNullOrWhiteSpace(_googleAuthSettings.ClientId))
        {
            throw new InvalidOperationException("Google authentication is not configured.");
        }

        GoogleJsonWebSignature.Payload payload;
        try
        {
            var validationSettings = new GoogleJsonWebSignature.ValidationSettings
            {
                Audience = new[] { _googleAuthSettings.ClientId }
            };
            payload = await _googleTokenValidator(request.IdToken, validationSettings);
        }
        catch (InvalidJwtException ex)
        {
            throw new UnauthorizedAccessException("Invalid or expired Google token.", ex);
        }
        catch (Exception ex) when (ex is not UnauthorizedAccessException && ex is not InvalidOperationException)
        {
            throw new UnauthorizedAccessException("Failed to validate Google token.", ex);
        }

        if (!payload.EmailVerified)
        {
            throw new UnauthorizedAccessException("Google account email is not verified.");
        }

        if (string.IsNullOrWhiteSpace(payload.Email))
        {
            throw new UnauthorizedAccessException("Google token did not contain a valid email.");
        }

        var cleanEmail = payload.Email.Trim().ToLowerInvariant();

        var user = await _userRepository.GetByEmailWithRoleAsync(cleanEmail, cancellationToken);
        if (user is null)
        {
            return null;
        }

        if (!user.IsActive)
        {
            throw new UnauthorizedAccessException("Your account has been deactivated.");
        }

        if (user.RequiresFirstLogin)
        {
            return new LoginResponse { RequiresFirstLogin = true };
        }

        var expiresAt = DateTime.UtcNow.AddMinutes(_jwtSettings.ExpirationMinutes);
        var token = GenerateToken(user, expiresAt);

        return new LoginResponse
        {
            AccessToken = token,
            ExpiresAt = expiresAt,
            User = new LoginUserResponse
            {
                Id = user.Id,
                FullName = user.FullName,
                Email = user.Email,
                Role = CanonicalRoles.Normalize(user.Role?.Name ?? "User")
            }
        };
    }

    // Hàm tạo chuỗi JWT AccessToken kèm thông tin Claims (CODE GỐC - GIỮ NGUYÊN 100%)
    private string GenerateToken(User user, DateTime expiresAt)
    {
        var claims = new List<Claim>
        {
            new(ClaimTypes.NameIdentifier, user.Id.ToString()),
            new(ClaimTypes.Name, user.FullName),
            new(ClaimTypes.Email, user.Email),
            new(ClaimTypes.Role, CanonicalRoles.Normalize(user.Role?.Name ?? "User")),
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

    // Hàm sinh mã ngẫu nhiên 5 ký tự bảo mật cao (CODE GỐC - GIỮ NGUYÊN 100%)
    private string Generate5CharacterCode()
    {
        const string chars = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
        var result = new char[5];
        using var rng = RandomNumberGenerator.Create();
        var bytes = new byte[5];
        rng.GetBytes(bytes);

        for (int i = 0; i < 5; i++)
        {
            result[i] = chars[bytes[i] % chars.Length];
        }

        return new string(result);
    }

    // 2. Luồng đăng ký tài khoản ADMIN (CODE GỐC - GIỮ NGUYÊN 100%)
    public async Task<string> RegisterAsync(
        RegisterRequest request,
        CancellationToken cancellationToken = default)
    {
        return await ProcessRegistrationAsync(request, "uav_operator", cancellationToken);
    }

    // 3. Luồng đăng ký tài khoản PILOT (USER) (CODE GỐC - GIỮ NGUYÊN 100%)
    public async Task<string> RegisterPilotAsync(
        RegisterRequest request,
        CancellationToken cancellationToken = default)
    {
        return await ProcessRegistrationAsync(request, "uav_operator", cancellationToken);
    }

    // Hàm xử lý chung: Kiểm tra dữ liệu, rate limit, lưu Cache và gửi Mail (CODE GỐC - GIỮ NGUYÊN 100%)
    private async Task<string> ProcessRegistrationAsync(
        RegisterRequest request,
        string roleName,
        CancellationToken cancellationToken)
    {
        var cleanEmail = request.Email?.Trim().ToLowerInvariant() ?? string.Empty;
        var cleanFullName = request.FullName?.Trim() ?? string.Empty;

        // Ràng buộc họ tên
        if (cleanFullName.Length < 2 || cleanFullName.Length > 100)
        {
            throw new Exception("Full name must be between 2 and 100 characters.");
        }

        // Ràng buộc định dạng email
        if (string.IsNullOrWhiteSpace(cleanEmail) || !EmailFormatRegex.IsMatch(cleanEmail) || cleanEmail.Contains(".."))
        {
            throw new Exception("Invalid email address format.");
        }

        // Ràng buộc độ phức tạp mật khẩu
        if (string.IsNullOrWhiteSpace(request.Password) || !StrongPasswordRegex.IsMatch(request.Password))
        {
            throw new Exception("Password must be at least 8 characters long and contain at least one uppercase letter, one lowercase letter, one number, and one special character.");
        }

        // Chặn tức thì nếu email đã có người đăng ký trong Database
        var emailExists = await _context.Users
            .AsNoTracking()
            .AnyAsync(u => u.Email.ToLower() == cleanEmail, cancellationToken);

        if (emailExists)
        {
            throw new Exception("This email is already registered.");
        }

        // Chống spam: Mỗi email phải đợi tối thiểu 60 giây giữa các lần yêu cầu
        var rateLimitKey = $"RATE_LIMIT_{cleanEmail}";
        if (_cache.TryGetValue(rateLimitKey, out _))
        {
            throw new Exception("Please wait 60 seconds before requesting a new code.");
        }

        var verificationCode = Generate5CharacterCode();

        Console.WriteLine($"\n==========================================");
        Console.WriteLine($"[OTP CODE ({roleName})]: {verificationCode} for {cleanEmail}");
        Console.WriteLine($"==========================================\n");

        var cacheKey = $"REG_OTP_{cleanEmail}";
        var cacheEntry = new PendingRegistration
        {
            Email = cleanEmail,
            Password = request.Password,
            FullName = cleanFullName,
            RoleName = roleName, // Lưu lại Role tương ứng vào Cache để verify gán đúng
            Code = verificationCode,
            FailedAttempts = 0
        };

        // Lưu thông tin tạm thời trong 10 phút
        _cache.Set(cacheKey, cacheEntry, TimeSpan.FromMinutes(10));
        _cache.Set(rateLimitKey, true, TimeSpan.FromSeconds(60));

        var roleDisplayName = roleName == "uav_operator" ? "Pilot / User" : "Admin";
        var emailBody = $@"
            <div style='font-family: Arial, sans-serif; padding: 20px; line-height: 1.6;'>
                <h2 style='color: #1a73e8;'>DroneOps {roleDisplayName} Verification Code</h2>
                <p>Hello <b>{cacheEntry.FullName}</b>,</p>
                <p>Your 5-character verification code is:</p>
                <div style='background-color: #f1f3f4; padding: 12px 20px; border-radius: 8px; width: fit-content; margin: 16px 0;'>
                    <span style='font-size: 28px; font-weight: bold; letter-spacing: 6px; color: #1a73e8;'>{verificationCode}</span>
                </div>
                <p style='color: #5f6368; font-size: 13px;'>This code will expire in 10 minutes. Please do not share it with anyone.</p>
            </div>";

        await _emailService.SendEmailAsync(
            cleanEmail,
            $"DroneOps - {roleDisplayName} Verification Code",
            emailBody,
            "RegistrationOtp");

        return $"Verification code has been sent to your email for {roleDisplayName} registration.";
    }

    // 4. Luồng xác thực OTP và lưu tài khoản vào Database với đúng Role (CODE GỐC - GIỮ NGUYÊN 100%)
    public async Task<bool> VerifyRegisterAsync(
        VerifyRegisterRequest request,
        CancellationToken cancellationToken = default)
    {
        var cleanEmail = request.Email?.Trim().ToLowerInvariant() ?? string.Empty;
        var cleanCode = request.Code?.Trim() ?? string.Empty;

        var cacheKey = $"REG_OTP_{cleanEmail}";

        if (!_cache.TryGetValue(cacheKey, out PendingRegistration? pending) || pending == null)
        {
            throw new Exception("Verification code has expired or does not exist. Please register again.");
        }

        // Cơ chế chống dò mã (Brute-force): Sai quá 5 lần sẽ hủy mã ngay lập tức
        if (!string.Equals(pending.Code, cleanCode, StringComparison.OrdinalIgnoreCase))
        {
            pending.FailedAttempts++;
            if (pending.FailedAttempts >= 5)
            {
                _cache.Remove(cacheKey);
                throw new Exception("Too many incorrect attempts. Your code has been invalidated. Please register again.");
            }

            _cache.Set(cacheKey, pending, TimeSpan.FromMinutes(10));
            throw new Exception($"Invalid verification code. You have {5 - pending.FailedAttempts} attempt(s) remaining.");
        }

        // Lấy đúng Role từ Database theo RoleName được lưu trong Cache ("Admin" hoặc "uav_operator")
        var targetRole = await _context.Roles
            .FirstOrDefaultAsync(r => r.Name.ToLower() == pending.RoleName.ToLower(), cancellationToken);

        Guid roleId;
        if (targetRole != null)
        {
            roleId = targetRole.Id;
        }
        else
        {
            // Tự động khởi tạo Role dự phòng nếu DB chưa seed dữ liệu ban đầu
            var newRole = new Role
            {
                Id = Guid.NewGuid(),
                Name = pending.RoleName,
                CreatedAt = DateTimeOffset.UtcNow
            };
            await _context.Roles.AddAsync(newRole, cancellationToken);
            await _context.SaveChangesAsync(cancellationToken);
            roleId = newRole.Id;
        }

        // Băm mật khẩu bằng thuật toán BCrypt trước khi insert DB
        var newUser = new User
        {
            Id = Guid.NewGuid(),
            Email = pending.Email,
            PasswordHash = BC.HashPassword(pending.Password),
            FullName = pending.FullName,
            RoleId = roleId,
            CreatedAt = DateTimeOffset.UtcNow
        };

        try
        {
            await _context.Users.AddAsync(newUser, cancellationToken);
            await _context.SaveChangesAsync(cancellationToken);
        }
        catch (DbUpdateException ex)
        {
            _cache.Remove(cacheKey);
            if (ex.InnerException is PostgresException pgEx && pgEx.SqlState == "23505")
            {
                throw new Exception("This email is already registered.");
            }
            throw new Exception($"Database error: {ex.InnerException?.Message ?? ex.Message}");
        }

        // Kích hoạt thành công thì dọn sạch Cache
        _cache.Remove(cacheKey);
        return true;
    }

    // =========================================================================
    // 5. CHỨC NĂNG MỚI: QUÊN MẬT KHẨU (GỬI MÃ OTP VỀ EMAIL DÙNG CHUNG CHO TẤT CẢ USER/PILOT/ADMIN)
    // =========================================================================
    public async Task<bool> ForgotPasswordAsync(
        ForgotPasswordRequest request,
        CancellationToken cancellationToken = default)
    {
        var cleanEmail = request.Email?.Trim().ToLowerInvariant() ?? string.Empty;

        // Ràng buộc định dạng email
        if (string.IsNullOrWhiteSpace(cleanEmail) || !EmailFormatRegex.IsMatch(cleanEmail) || cleanEmail.Contains(".."))
        {
            throw new Exception("Invalid email address format.");
        }

        // Kiểm tra xem tài khoản có tồn tại trong hệ thống hay không
        var user = await _context.Users
            .AsNoTracking()
            .FirstOrDefaultAsync(u => u.Email.ToLower() == cleanEmail, cancellationToken);

        if (user == null)
        {
            throw new Exception("This email address is not registered in our system.");
        }

        // Chống spam: Mỗi email phải đợi tối thiểu 60 giây giữa các lần yêu cầu
        var rateLimitKey = $"FORGOT_RATE_LIMIT_{cleanEmail}";
        if (_cache.TryGetValue(rateLimitKey, out _))
        {
            throw new Exception("Please wait 60 seconds before requesting a new password reset code.");
        }

        // Tận dụng hàm sinh mã 5 ký tự bảo mật có sẵn trong hệ thống
        var verificationCode = Generate5CharacterCode();

        Console.WriteLine($"\n==========================================");
        Console.WriteLine($"[FORGOT PASSWORD OTP]: {verificationCode} for {cleanEmail}");
        Console.WriteLine($"==========================================\n");

        var cacheKey = $"FORGOT_OTP_{cleanEmail}";
        var cacheEntry = new PendingForgotPassword
        {
            Email = cleanEmail,
            Code = verificationCode,
            FailedAttempts = 0
        };

        // Lưu mã xác thực trong 10 phút, khóa gửi lại trong 60 giây
        _cache.Set(cacheKey, cacheEntry, TimeSpan.FromMinutes(10));
        _cache.Set(rateLimitKey, true, TimeSpan.FromSeconds(60));

        // Soạn email gửi mã xác thực đặt lại mật khẩu
        var emailBody = $@"
            <div style='font-family: Arial, sans-serif; padding: 20px; line-height: 1.6; color: #333;'>
                <h2 style='color: #1a73e8;'>DroneOps Password Reset Code</h2>
                <p>Hello <b>{user.FullName}</b>,</p>
                <p>We received a request to reset your account password. Your verification code is:</p>
                <div style='background-color: #f1f3f4; padding: 12px 20px; border-radius: 8px; width: fit-content; margin: 16px 0;'>
                    <span style='font-size: 28px; font-weight: bold; letter-spacing: 6px; color: #d93025;'>{verificationCode}</span>
                </div>
                <p style='color: #5f6368; font-size: 13px;'>This code will expire in 10 minutes. If you did not make this request, please ignore this email.</p>
                <br/>
                <p style='margin: 0; color: #70757a; font-size: 13px;'>Best regards,<br/><strong>DroneOps Intelligence Team</strong></p>
            </div>";

        await _emailService.SendEmailAsync(
            cleanEmail,
            "DroneOps - Password Reset Code",
            emailBody,
            "PasswordReset");

        return true;
    }

    // =========================================================================
    // 6. CHỨC NĂNG MỚI: XÁC THỰC MÃ OTP VÀ THIẾT LẬP MẬT KHẨU MỚI
    // =========================================================================
    public async Task<bool> ResetPasswordAsync(
        ResetPasswordRequest request,
        CancellationToken cancellationToken = default)
    {
        var cleanEmail = request.Email?.Trim().ToLowerInvariant() ?? string.Empty;
        var cleanCode = request.Otp?.Trim() ?? string.Empty;

        // Ràng buộc định dạng email
        if (string.IsNullOrWhiteSpace(cleanEmail) || !EmailFormatRegex.IsMatch(cleanEmail))
        {
            throw new Exception("Invalid email address format.");
        }

        if (string.IsNullOrWhiteSpace(cleanCode))
        {
            throw new Exception("Verification code is required.");
        }

        // Ràng buộc mật khẩu mới theo chuẩn OWASP/NIST
        if (string.IsNullOrWhiteSpace(request.NewPassword) || !StrongPasswordRegex.IsMatch(request.NewPassword))
        {
            throw new Exception("New password must be at least 8 characters long and contain at least one uppercase letter, one lowercase letter, one number, and one special character.");
        }

        if (!string.Equals(request.NewPassword, request.ConfirmPassword))
        {
            throw new Exception("Password confirmation does not match the new password.");
        }

        var cacheKey = $"FORGOT_OTP_{cleanEmail}";
        if (!_cache.TryGetValue(cacheKey, out PendingForgotPassword? pending) || pending == null)
        {
            throw new Exception("Verification code has expired or does not exist. Please request a new code.");
        }

        // Chống dò mã (Brute-force): Sai quá 5 lần sẽ vô hiệu hóa mã ngay lập tức
        if (!string.Equals(pending.Code, cleanCode, StringComparison.OrdinalIgnoreCase))
        {
            pending.FailedAttempts++;
            if (pending.FailedAttempts >= 5)
            {
                _cache.Remove(cacheKey);
                throw new Exception("Too many incorrect attempts. Your code has been invalidated. Please request a new code.");
            }

            _cache.Set(cacheKey, pending, TimeSpan.FromMinutes(10));
            throw new Exception($"Invalid verification code. You have {5 - pending.FailedAttempts} attempt(s) remaining.");
        }

        // Lấy User từ DB và tiến hành cập nhật mật khẩu mới
        var user = await _context.Users.FirstOrDefaultAsync(u => u.Email.ToLower() == cleanEmail, cancellationToken);
        if (user == null)
        {
            throw new Exception("User not found.");
        }

        // Băm mật khẩu mới bằng BCrypt và cập nhật Database
        user.PasswordHash = BC.HashPassword(request.NewPassword);
        _context.Users.Update(user);
        await _context.SaveChangesAsync(cancellationToken);

        // Đổi mật khẩu thành công -> xóa mã trong Cache
        _cache.Remove(cacheKey);
        return true;
    }

    private static readonly SemaphoreSlim FirstLoginOtpLock = new(1, 1);

    private async Task IssueFirstLoginOtpOnSignInAsync(
        string cleanEmail,
        string fullName,
        CancellationToken cancellationToken)
    {
        var otpKey = $"PILOT_FIRST_LOGIN_OTP_{cleanEmail}";
        var cooldownKey = $"PILOT_FIRST_LOGIN_RESEND_{cleanEmail}";

        await FirstLoginOtpLock.WaitAsync(cancellationToken);
        try
        {
            if (_cache.TryGetValue(cooldownKey, out _) && _cache.TryGetValue(otpKey, out string? activeOtp) && !string.IsNullOrEmpty(activeOtp))
            {
                return;
            }

            _cache.TryGetValue(otpKey, out string? previousOtp);
            _cache.Remove(otpKey);

            string code;
            do
            {
                code = RandomNumberGenerator.GetInt32(100000, 1000000).ToString();
            }
            while (string.Equals(code, previousOtp, StringComparison.Ordinal));

            var emailBody = $@"
                <div style='font-family: Arial, sans-serif; line-height: 1.6; color: #333; max-width: 600px; margin: 0 auto; border: 1px solid #e0e0e0; border-radius: 8px; padding: 20px;'>
                    <h2 style='color: #1a73e8; border-bottom: 2px solid #1a73e8; padding-bottom: 10px;'>First-Time Login Verification</h2>
                    <p>Hello <strong>{fullName}</strong>,</p>
                    <p>We detected your first sign-in attempt on <strong>DroneOps Intelligence</strong>. Enter the 6-digit OTP below to activate your account:</p>
                    <div style='background-color: #f1f3f4; padding: 15px; border-left: 4px solid #1a73e8; border-radius: 4px; margin: 15px 0;'>
                        <span style='font-size: 28px; font-weight: bold; color: #d93025; letter-spacing: 6px;'>{code}</span>
                    </div>
                    <p style='color: #5f6368; font-size: 13px;'>This OTP expires in 10 minutes. Any previous code is no longer valid. You can request a new OTP every 60 seconds on the activation screen.</p>
                    <br/>
                    <p style='margin: 0; color: #70757a; font-size: 13px;'>Best regards,<br/><strong>DroneOps Intelligence Team</strong></p>
                </div>";

            await _emailService.SendEmailAsync(cleanEmail, "DroneOps - First-Time Login OTP", emailBody, "FirstLoginOtp");
            _cache.Set(otpKey, code, TimeSpan.FromMinutes(10));
            _cache.Set(cooldownKey, true, TimeSpan.FromSeconds(60));
        }
        finally
        {
            FirstLoginOtpLock.Release();
        }
    }

    // Lớp đối tượng lưu trữ tạm trong MemoryCache (CODE GỐC - GIỮ NGUYÊN 100%)
    private class PendingRegistration
    {
        public string Email { get; set; } = string.Empty;
        public string Password { get; set; } = string.Empty;
        public string FullName { get; set; } = string.Empty;
        public string RoleName { get; set; } = "uav_operator"; // Lưu trữ role: Admin hoặc Pilot
        public string Code { get; set; } = string.Empty;
        public int FailedAttempts { get; set; }
    }

    // Lớp đối tượng lưu trữ tạm OTP Quên mật khẩu trong MemoryCache (MỚI)
    private class PendingForgotPassword
    {
        public string Email { get; set; } = string.Empty;
        public string Code { get; set; } = string.Empty;
        public int FailedAttempts { get; set; }
    }
}