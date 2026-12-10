using System.Text;
using DroneOps.Application;
using DroneOps.Application.Settings;
using DroneOps.API;
using DroneOps.API.Filters;
using DroneOps.Persistence;
using Microsoft.AspNetCore.Authentication.JwtBearer;
using Microsoft.AspNetCore.RateLimiting;
using Microsoft.IdentityModel.Tokens;
using Microsoft.OpenApi.Models;
using DroneOps.Application.DTOs.Options;
using DroneOps.Persistence.Data;
using Microsoft.EntityFrameworkCore;

var infrastructureCommands = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
{
    "--migrate-auth", "--bootstrap-manager", "--monitor-only",
    "--migrate-telemetry", "--check-telemetry-schema",
    "--migrate-postflight", "--check-postflight-schema",
    "--migrate-mission-workflow", "--check-mission-workflow-schema", "--migrate-drone-connections",
    "--migrate-account-workflows", "--check-account-workflow-schema",
    "--migrate-pilot-licenses", "--check-pilot-license-schema",
    "--migrate-uav-images", "--migrate-uav-reviews", "--check-uav-review-schema",
    "--migrate-notifications", "--check-database-schema"
};
var configurationArgs = args.Where(argument => !infrastructureCommands.Contains(argument)).ToArray();
var builder = WebApplication.CreateBuilder(configurationArgs);

#region Services

// Các thiết lập cấu hình cục bộ được nạp ưu tiên nếu tồn tại
foreach (var localName in new[] { "appsettings.local.json", "appsettings.Local.json" })
{
    builder.Configuration.AddJsonFile(localName, optional: true, reloadOnChange: false);
    builder.Configuration.AddJsonFile(Path.Combine(AppContext.BaseDirectory, localName), optional: true, reloadOnChange: false);
    builder.Configuration.AddJsonFile(Path.Combine(builder.Environment.ContentRootPath, localName), optional: true, reloadOnChange: false);
}
builder.Configuration.AddEnvironmentVariables();
builder.Configuration.AddCommandLine(configurationArgs);
var isMonitorProcess = args.Contains("--monitor-only");
var dedicatedMonitorRequired = builder.Configuration.GetValue("Monitoring:DedicatedProcessRequired", false) ||
    !string.IsNullOrEmpty(Environment.GetEnvironmentVariable("VERCEL"));
// On Vercel, replicas never run workers, even if a dashboard override enables monitoring.
var monitoringEnabled = isMonitorProcess ||
    (!dedicatedMonitorRequired && builder.Configuration.GetValue("Monitoring:Enabled", true));

var connectionString = builder.Configuration.GetConnectionString("DefaultConnection");
if (string.IsNullOrWhiteSpace(connectionString))
{
    throw new InvalidOperationException(
        "Configure ConnectionStrings__DefaultConnection or development appsettings.Local.json.");
}

if (args.Contains("--migrate-drone-connections"))
{
    await using var source = PostgresDataSourceFactory.Create(connectionString);
    await DroneConnectionSchema.ApplyAsync(source);
    Console.WriteLine("Drone connection schema verified.");
    return;
}

if (args.Contains("--migrate-account-workflows") || args.Contains("--check-account-workflow-schema"))
{
    await using var source = PostgresDataSourceFactory.Create(connectionString);
    if (args.Contains("--migrate-account-workflows"))
    {
        await AccountWorkflowSchema.ApplyAsync(source);
    }
    else
    {
        await AccountWorkflowSchema.CheckAsync(source);
    }

    Console.WriteLine("Account workflow schema verified.");
    return;
}

if (args.Contains("--migrate-pilot-licenses") || args.Contains("--check-pilot-license-schema"))
{
    await using var source = PostgresDataSourceFactory.Create(connectionString);
    if (args.Contains("--migrate-pilot-licenses"))
    {
        await PilotLicenseSchema.ApplyAsync(source);
    }
    else
    {
        await PilotLicenseSchema.CheckAsync(source);
    }

    Console.WriteLine("Pilot license schema verified.");
    return;
}

if (args.Contains("--migrate-uav-images"))
{
    await using var source = PostgresDataSourceFactory.Create(connectionString);
    await UavImageSchema.ApplyAsync(source);
    Console.WriteLine("UAV image moderation schema verified.");
    return;
}

if (args.Contains("--migrate-uav-reviews") || args.Contains("--check-uav-review-schema"))
{
    await using var source = PostgresDataSourceFactory.Create(connectionString);
    if (args.Contains("--migrate-uav-reviews"))
    {
        await UavReviewSchema.ApplyAsync(source);
    }
    else
    {
        await UavReviewSchema.CheckAsync(source);
    }

    Console.WriteLine("UAV review schema verified.");
    return;
}

if (args.Contains("--migrate-mission-workflow") || args.Contains("--check-mission-workflow-schema"))
{
    await using var source = PostgresDataSourceFactory.Create(connectionString);
    if (args.Contains("--migrate-mission-workflow"))
    {
        await MissionWorkflowSchema.ApplyAsync(source);
    }
    else
    {
        await MissionWorkflowSchema.CheckAsync(source);
    }

    Console.WriteLine("Mission workflow schema verified.");
    return;
}

if (args.Contains("--migrate-telemetry") || args.Contains("--check-telemetry-schema"))
{
    await using var source = PostgresDataSourceFactory.Create(connectionString);
    if (args.Contains("--migrate-telemetry")) await TelemetrySchema.MigrateAsync(source);
    else await TelemetrySchema.CheckAsync(source);
    Console.WriteLine("Telemetry schema verified.");
    return;
}

if (args.Contains("--migrate-postflight") || args.Contains("--check-postflight-schema"))
{
    await using var source = PostgresDataSourceFactory.Create(connectionString);
    if (args.Contains("--migrate-postflight")) await PostFlightSchema.MigrateAsync(source);
    else await PostFlightSchema.CheckAsync(source);
    Console.WriteLine("Post-flight schema verified.");
    return;
}

if (args.Contains("--migrate-notifications"))
{
    await using var source = PostgresDataSourceFactory.Create(connectionString);
    await NotificationSchema.ApplyAsync(source);
    Console.WriteLine("Notification schema migrated and verified.");
    return;
}

if (args.Contains("--check-database-schema"))
{
    await using var source = PostgresDataSourceFactory.Create(connectionString);
    await using var db = new AppDbContext(
        new DbContextOptionsBuilder<AppDbContext>().UseNpgsql(source).Options);
    await DatabaseSchemaVerifier.VerifyAsync(source, db);
    Console.WriteLine("Complete database schema verification passed.");
    return;
}

// Khởi tạo nguồn dữ liệu PostgreSQL dùng chung duy nhất cho toàn ứng dụng
//builder.Services.AddSingleton(_ => PostgresDataSourceFactory.Create(connectionString));
builder.Services.AddSingleton<MissionStreamSnapshots>();
builder.Services.AddControllers(options => options.Filters.Add<MissionValidationExceptionFilter>());
builder.Services.Configure<MissionWeatherOptions>(
    builder.Configuration.GetSection("MissionWeather"));
if (monitoringEnabled) builder.Services.AddHostedService<MissionPreflightMonitor>();
builder.Services.Configure<Microsoft.AspNetCore.Http.Features.FormOptions>(o => o.MultipartBodyLengthLimit = 106 * 1024 * 1024);
builder.WebHost.ConfigureKestrel(o => o.Limits.MaxRequestBodySize = 106 * 1024 * 1024);
builder.Services.AddEndpointsApiExplorer();

// 1. Cấu hình "Cái Khóa" (Authorize button) trên giao diện Swagger UI
builder.Services.AddSwaggerGen(options =>
{
    options.SwaggerDoc("v1", new OpenApiInfo
    {
        Title = "DroneOps.API",
        Version = "v1"
    });

    // Dùng Full Name (kèm Namespace) làm SchemaId để tránh xung đột tên giữa các lớp Request DTO
    options.CustomSchemaIds(type => type.FullName?.Replace("+", "."));

    // Định nghĩa chuẩn xác thực JWT Bearer cho Swagger
    options.AddSecurityDefinition("Bearer", new OpenApiSecurityScheme
    {
        Name = "Authorization",
        Type = SecuritySchemeType.Http,
        Scheme = "Bearer",
        BearerFormat = "JWT",
        In = ParameterLocation.Header,
        Description = "Paste your JWT accessToken received after login here (Swagger will automatically prefix with Bearer)."
    });

    // Tự động đính kèm Token vào Header khi gọi API trên Swagger
    options.AddSecurityRequirement(new OpenApiSecurityRequirement
    {
        {
            new OpenApiSecurityScheme
            {
                Reference = new OpenApiReference
                {
                    Type = ReferenceType.SecurityScheme,
                    Id = "Bearer"
                }
            },
            Array.Empty<string>()
        }
    });
});

builder.Services.AddApplicationServices(builder.Configuration);
builder.Services.AddPersistenceServices(builder.Configuration);
if (monitoringEnabled)
{
    // The dedicated monitor owns background work; API replicas must not poll for it.
    builder.Services.AddHostedService<CommunicationLossMonitor>();
    builder.Services.AddHostedService<ScheduledFlightMonitor>();
    builder.Services.AddHostedService<PostFlightCompletionMonitor>();
}

// 2. Kích hoạt dịch vụ giải mã và kiểm tra JWT Token (Chuẩn bảo mật Production)
// Đọc cấu hình Jwt từ appsettings.json và đăng ký vào DI Container
var jwtSection = builder.Configuration.GetSection(JwtSettings.SectionName);
builder.Services.Configure<JwtSettings>(jwtSection);
var jwtSettings = jwtSection.Get<JwtSettings>()
    ?? throw new InvalidOperationException("Jwt configuration is missing.");

builder.Services.AddAuthentication(options =>
{
    options.DefaultAuthenticateScheme = JwtBearerDefaults.AuthenticationScheme;
    options.DefaultChallengeScheme = JwtBearerDefaults.AuthenticationScheme;
})
.AddJwtBearer(options =>
{
    options.RequireHttpsMetadata = false;
    options.SaveToken = true;
    options.IncludeErrorDetails = true; // Bật thông báo chi tiết nếu xác thực không thành công

    options.TokenValidationParameters = new TokenValidationParameters
    {
        // Kiểm tra chữ ký bảo mật hợp lệ
        ValidateIssuerSigningKey = true,
        IssuerSigningKey = new SymmetricSecurityKey(Encoding.UTF8.GetBytes(jwtSettings.Key)),

        // Kiểm tra đúng nguồn cấp (Issuer) và đối tượng nhận (Audience)
        ValidateIssuer = true,
        ValidIssuer = jwtSettings.Issuer,
        ValidateAudience = true,
        ValidAudience = jwtSettings.Audience,

        // Kiểm tra hạn sử dụng của Token
        ValidateLifetime = true,
        ClockSkew = TimeSpan.FromMinutes(1) // Cho phép độ trễ đồng hồ tối đa 1 phút
    };

    // Bắt sự kiện lỗi xác thực và in ra Console để dễ theo dõi
    options.Events = new JwtBearerEvents
    {
        OnMessageReceived = context =>
        {
            return Task.CompletedTask;
        },
        OnAuthenticationFailed = context =>
        {
            Console.WriteLine($"\n>>> [JWT AUTHENTICATION ERROR]: {context.Exception.Message}\n");
            return Task.CompletedTask;
        }
    };
});

builder.Services.AddAuthorization();
builder.Services.AddScoped<TrustedGatewayStore>();
builder.Services.AddScoped<MissionAutomationService>();
builder.Services.AddScoped<FlightControlService>();
builder.Services.AddScoped<FlightPreparationReminders>();
builder.Services.AddRateLimiter(options =>
{
    options.RejectionStatusCode = 429;
    options.AddPolicy("login", context => System.Threading.RateLimiting.RateLimitPartition.GetFixedWindowLimiter(
        context.Connection.RemoteIpAddress?.ToString() ?? "unknown", _ => new System.Threading.RateLimiting.FixedWindowRateLimiterOptions
        { PermitLimit = 30, Window = TimeSpan.FromMinutes(1), QueueLimit = 0 }));
    options.AddPolicy("gateway-pairing", context => System.Threading.RateLimiting.RateLimitPartition.GetFixedWindowLimiter(
        context.Connection.RemoteIpAddress?.ToString() ?? "unknown", _ => new System.Threading.RateLimiting.FixedWindowRateLimiterOptions
        { PermitLimit = 10, Window = TimeSpan.FromMinutes(1), QueueLimit = 0 }));
    options.AddPolicy("gateway-websocket", context => System.Threading.RateLimiting.RateLimitPartition.GetFixedWindowLimiter(
        context.Connection.RemoteIpAddress?.ToString() ?? "unknown", _ => new System.Threading.RateLimiting.FixedWindowRateLimiterOptions
        { PermitLimit = 60, Window = TimeSpan.FromMinutes(1), QueueLimit = 0 }));
});

#endregion

var app = builder.Build();
var verifySchemaOnStartup = builder.Configuration.GetValue<bool?>("Database:VerifySchemaOnStartup")
    ?? !app.Environment.IsDevelopment();
if (verifySchemaOnStartup)
{
    await using var schemaScope = app.Services.CreateAsyncScope();
    await DatabaseSchemaVerifier.VerifyAsync(
        schemaScope.ServiceProvider.GetRequiredService<Npgsql.NpgsqlDataSource>(),
        schemaScope.ServiceProvider.GetRequiredService<AppDbContext>(),
        app.Logger);
}
else
{
    app.Logger.LogInformation(
        "Full database schema verification is skipped for fast Development startup. Run with --check-database-schema after schema changes.");
}

// Configure the HTTP request pipeline.
if (app.Environment.IsDevelopment())
{
    app.UseSwagger();
    app.UseSwaggerUI();
}

app.UseRouting();
var deploymentCommit = Environment.GetEnvironmentVariable("RENDER_GIT_COMMIT") ??
    Environment.GetEnvironmentVariable("VERCEL_GIT_COMMIT_SHA");
app.Logger.LogInformation("Runtime role {Role}; monitoring enabled: {MonitoringEnabled}; commit: {Commit}",
    isMonitorProcess ? "monitor" : "api", monitoringEnabled,
    deploymentCommit ?? "unknown");
app.MapGet("/health", () => Results.Ok(new
{
    status = "ok",
    role = isMonitorProcess ? "monitor" : "api",
    monitoringEnabled,
    commit = deploymentCommit
}));
app.UseWebSockets(new WebSocketOptions
{
    KeepAliveInterval = TimeSpan.FromSeconds(20)
});
app.UseAuthentication();
app.UseAuthorization();
app.UseRateLimiter();

app.MapControllers();
app.Map("/ws/drone-gateway", DroneGatewayWebSocket.HandleAsync)
    .RequireRateLimiting("gateway-websocket");

app.Run();
