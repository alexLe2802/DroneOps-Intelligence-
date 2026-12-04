namespace DroneOps.Application.Interfaces.Auth;

public interface IEmailService
{
    Task SendEmailAsync(string toEmail, string subject, string htmlMessage);

    Task SendEmailAsync(string toEmail, string subject, string htmlMessage, string? category)
        => SendEmailAsync(toEmail, subject, htmlMessage);
}
