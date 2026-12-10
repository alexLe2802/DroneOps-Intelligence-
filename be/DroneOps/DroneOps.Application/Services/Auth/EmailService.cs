using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json.Serialization;
using DroneOps.Application.Interfaces.Auth;
using Microsoft.Extensions.Configuration;

namespace DroneOps.Application.Services.Auth;

public class EmailService : IEmailService
{
    private const string DefaultResendBaseUrl = "https://api.resend.com";
    private const string DefaultSenderName = "DroneOps Intelligence";

    private readonly IConfiguration _config;
    private readonly HttpClient _httpClient;

    public EmailService(IConfiguration config, HttpClient httpClient)
    {
        _config = config;
        _httpClient = httpClient;
    }

    public Task SendEmailAsync(string toEmail, string subject, string htmlMessage)
        => SendEmailAsync(toEmail, subject, htmlMessage, null);

    public async Task SendEmailAsync(string toEmail, string subject, string htmlMessage, string? category)
    {
        if (string.IsNullOrWhiteSpace(toEmail))
        {
            throw new ArgumentException("Recipient email address is required.", nameof(toEmail));
        }

        var apiKey = FirstNonEmpty(_config["EmailSettings:Resend:ApiKey"]);
        if (string.IsNullOrWhiteSpace(apiKey))
        {
            throw new InvalidOperationException(
                "EmailSettings:Resend:ApiKey is required for Resend email delivery.");
        }

        var senderEmail = ResolveSenderEmail(category);
        var senderName = FirstNonEmpty(_config["EmailSettings:SenderName"]) ?? DefaultSenderName;
        var replyTo = FirstNonEmpty(_config["EmailSettings:ReplyTo"]);
        var baseUrl = (FirstNonEmpty(_config["EmailSettings:Resend:BaseUrl"]) ?? DefaultResendBaseUrl).TrimEnd('/');

        var fromHeader = string.IsNullOrWhiteSpace(senderName)
            ? senderEmail
            : $"{senderName} <{senderEmail}>";

        var payload = new ResendEmailRequest
        {
            From = fromHeader,
            To = [toEmail.Trim()],
            Subject = subject,
            Html = htmlMessage,
            ReplyTo = replyTo
        };

        using var request = new HttpRequestMessage(HttpMethod.Post, $"{baseUrl}/emails")
        {
            Content = JsonContent.Create(payload)
        };
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", apiKey);

        using var response = await _httpClient.SendAsync(request);
        if (!response.IsSuccessStatusCode)
        {
            var body = await response.Content.ReadAsStringAsync();
            if (body.Length > 500)
            {
                body = body[..500];
            }

            throw new InvalidOperationException(
                $"Resend email delivery failed with HTTP {(int)response.StatusCode}: {body}");
        }
    }

    public string ResolveSenderEmail(string? category = null)
    {
        var categorySender = string.IsNullOrWhiteSpace(category)
            ? null
            : _config[$"EmailSettings:Senders:{category.Trim()}"];

        return FirstNonEmpty(categorySender, _config["EmailSettings:SenderEmail"])
               ?? throw new InvalidOperationException(
                   "EmailSettings:SenderEmail is required for Resend email delivery.");
    }

    private static string? FirstNonEmpty(params string?[] values)
    {
        foreach (var value in values)
        {
            if (!string.IsNullOrWhiteSpace(value))
            {
                return value.Trim();
            }
        }

        return null;
    }

    private sealed class ResendEmailRequest
    {
        [JsonPropertyName("from")]
        public string From { get; set; } = string.Empty;

        [JsonPropertyName("to")]
        public string[] To { get; set; } = [];

        [JsonPropertyName("subject")]
        public string Subject { get; set; } = string.Empty;

        [JsonPropertyName("html")]
        public string Html { get; set; } = string.Empty;

        [JsonPropertyName("reply_to")]
        [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
        public string? ReplyTo { get; set; }
    }
}
