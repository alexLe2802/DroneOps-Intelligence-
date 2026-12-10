using DroneOps.Application.DTOs.Request.Users;
using DroneOps.Application.Interfaces.Storage;
using DroneOps.Application.Interfaces.Users;
using DroneOps.Application.Services.Storage;
using FluentValidation;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.RateLimiting;
using System.Text.Json;

namespace DroneOps.API.Controllers;

[ApiController]
[Route("api/pilot-registrations")]
public class PilotRegistrationController : ControllerBase
{
    private readonly IPilotRegistrationService _service;
    private readonly ILogger<PilotRegistrationController> _logger;

    public PilotRegistrationController(
        IPilotRegistrationService service,
        ILogger<PilotRegistrationController> logger)
    {
        _service = service;
        _logger = logger;
    }

    [AllowAnonymous]
    [HttpPost("with-files")]
    [RequestSizeLimit(12 * 1024 * 1024)]
    public async Task<IActionResult> RegisterWithFiles(
    [FromForm] string data,
    [FromForm] List<IFormFile> files,
    CancellationToken ct)
    {
        CreatePilotRegistrationRequest? request;

        try
        {
            request =
                JsonSerializer.Deserialize<CreatePilotRegistrationRequest>(
                    data,
                    new JsonSerializerOptions(
                        JsonSerializerDefaults.Web));
        }
        catch (JsonException)
        {
            return BadRequest(new
            {
                message = "Invalid registration data."
            });
        }

        if (request is null || !TryValidateModel(request))
        {
            return ValidationProblem(ModelState);
        }

        try
        {
            await _service.RegisterWithFilesAsync(
                request,
                files,
                ct);

            return Ok(new
            {
                message =
                    "Registration submitted successfully."
            });
        }
        catch (Exception e)
        {
            if (e is not ArgumentException && e is not InvalidOperationException)
            {
                _logger.LogError(e, "Pilot registration with files failed.");
            }

            string message =
                e is ArgumentException ||
                e is InvalidOperationException
                    ? e.Message
                    : e is HttpRequestException httpEx
                        ? $"License document upload failed (storage HTTP {(int?)httpEx.StatusCode ?? 502}). Please verify storage credentials and try again."
                        : "Unable to submit registration. " +
                          "Check your details or try again.";

            return BadRequest(new
            {
                message
            });
        }
    }

    /// <summary>
    /// Nộp đơn đăng ký Pilot (kèm mật khẩu tự đặt)
    /// </summary>
    [AllowAnonymous]
    [HttpPost]
    public async Task<IActionResult> Register(CreatePilotRegistrationRequest request)
    {
        try
        {
            await _service.RegisterAsync(request);
            return Ok(new
            {
                Message = "Registration submitted successfully."
            });
        }
        catch (Exception ex)
        {
            return BadRequest(new
            {
                message = ex.InnerException?.Message ?? ex.Message,
                detail = ex.InnerException?.ToString()
            });
        }
    }

    /// <summary>
   
    /// </summary>
    [Authorize(Roles = "operation_manager")]
    [HttpGet]
    public async Task<IActionResult> GetAll([FromQuery] GetPilotRegistrationsRequest request)
    {
        var result = await _service.GetAllAsync(request);
        return Ok(result);
    }

    /// <summary>

    /// </summary>
    [Authorize(Roles = "operation_manager")]
    [HttpGet("{id:guid}")]
    public async Task<IActionResult> GetDetail(
     Guid id,
     CancellationToken cancellationToken)
    {
        var result = await _service.GetDetailAsync(
            id,
            cancellationToken);

        if (result == null)
        {
            return NotFound(new
            {
                Message = "Pilot registration not found."
            });
        }

        return Ok(result);
    }


    /// <summary>
    /// Duyệt đơn Pilot: Dùng mật khẩu gốc tạo User + gửi mã OTP xác thực đăng nhập lần đầu qua Email (Operation Manager)
    /// </summary>
    [Authorize(Roles = "operation_manager")]
    [HttpPost("{id:guid}/approve")]
    public async Task<IActionResult> Approve(Guid id, [FromBody] ApprovePilotRegistrationRequest? request)
    {
        try
        {
            var result = await _service.ApprovePilotRegistrationAsync(id, request);
            return Ok(new
            {
                Success = result,
                Message = "Registration approved. OTP has been sent to the pilot's email."
            });
        }
        catch (Exception ex)
        {
            return BadRequest(new { Message = ex.Message });
        }
    }

    /// <summary>
    /// Từ chối đơn Pilot kèm lý do -> Gửi email thông báo (Operation Manager)
    /// </summary>
    [Authorize(Roles = "operation_manager")]
    [HttpPost("{id:guid}/reject")]
    public async Task<IActionResult> Reject(Guid id, [FromBody] RejectPilotRegistrationRequest request)
    {
        try
        {
            var result = await _service.RejectPilotRegistrationAsync(id, request);
            return Ok(new
            {
                Success = result,
                Message = "Registration rejected and notification email has been sent."
            });
        }
        catch (Exception ex)
        {
            return BadRequest(new { Message = ex.Message });
        }
    }

    /// <summary>
    /// Đăng nhập lần đầu cho Pilot: Nhập Email + Mật khẩu đã đăng ký + Mã OTP gửi về email
    /// </summary>
    [AllowAnonymous]
    [HttpPost("first-time-login/resend-otp")]
    [EnableRateLimiting("login")]
    public async Task<IActionResult> ResendFirstLoginOtp([FromBody] PilotActivationRequest request, CancellationToken cancellationToken)
    {
        if (request.ActivationToken is null && (string.IsNullOrWhiteSpace(request.Email) || string.IsNullOrWhiteSpace(request.Password)))
            return BadRequest(new { message = "Email and password are required." });
        try
        {
            await _service.ResendFirstLoginOtpAsync(request, cancellationToken);
            return Ok(new { message = "A new OTP has been emailed. It expires in 10 minutes.", expiresInSeconds = 600, retryAfterSeconds = 60 });
        }
        catch (UnauthorizedAccessException e) { return Conflict(new { code = "activation_session_expired", message = e.Message }); }
        catch (Exception e) { return BadRequest(new { message = e.Message }); }
    }

    [AllowAnonymous]
    [HttpPost("first-time-login")]
    [EnableRateLimiting("login")]
    public async Task<IActionResult> FirstTimeLogin([FromBody] PilotFirstTimeLoginRequest request, CancellationToken cancellationToken)
    {
        try
        {
            var result = await _service.FirstTimeLoginAsync(request, cancellationToken);
            return Ok(result);
        }
        catch (UnauthorizedAccessException ex)
        {
            return Conflict(new { code = "activation_session_expired", message = ex.Message });
        }
        catch (Exception ex)
        {
            return BadRequest(new { Message = ex.Message });
        }
    }
}
