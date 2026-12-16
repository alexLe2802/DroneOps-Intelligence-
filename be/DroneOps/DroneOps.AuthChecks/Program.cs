using System.Reflection;
using DroneOps.AuthChecks;
using DroneOps.API.Controllers;
using DroneOps.API.Controllers.Users;
using DroneOps.API.Controllers.Integrations;
using DroneOps.API.Controllers.PostFlight;
using DroneOps.API.Controllers.UAVs;
using DroneOps.API.Filters;
using DroneOps.Application.DTOs.Request.Users;
using DroneOps.Application.Validators.Users;
using DroneOps.Domain;
using Microsoft.AspNetCore.Authorization;

if (args.Length == 1 && args[0] == "--email-service")
{
    await EmailServiceChecks.RunAsync();
    return;
}

if (args.Length == 1 && args[0] == "--gemini-fallback")
{
    await GeminiFallbackChecks.RunAsync();
    await DraftAnalysisChecks.RunAsync();
    return;
}

if (args.Length == 1 && args[0] == "--uav-review-postgres")
{
    Console.WriteLine($"{await UavReviewChecks.RunAsync(true)} isolated PostgreSQL UAV review checks passed.");
    return;
}

if (args.Length == 2 && args[0] == "--ci-migrations")
{
    await CiDatabaseChecks.RunAsync(Path.GetFullPath(args[1]));
    return;
}

if (args.Length == 1 && args[0] is "--mission-workflow-integrity" or "--mission-workflow-postgres")
{
    await MissionWorkflowIntegrityChecks.RunAsync(args[0] == "--mission-workflow-postgres");
    return;
}

if (args.Length == 1 && args[0] == "--mission-fences")
{
    MissionFenceChecks.Run();
    return;
}

if (args.Length == 1 && args[0] == "--mission-history")
{
    await MissionHistoryChecks.RunAsync();
    await WeatherRefreshChecks.RunAsync();
    return;
}

if (args.Length == 1 && args[0] == "--mission-schedule")
{
    await MissionScheduleChecks.RunAsync();
    return;
}

if (args.Length == 1 && args[0] == "--mission-simulation")
{
    await MissionSimulationChecks.RunAsync();
    return;
}

if (args.Length == 1 && args[0] == "--recovery-energy")
{
    RecoveryEnergyChecks.Run();
    return;
}

if (args.Length == 1 && args[0] == "--automatic-failsafe")
{
    AutomaticFailsafeChecks.Run();
    return;
}

if (args.Length == 1 && args[0] == "--automatic-flight-policy")
{
    AutomaticFlightPolicyChecks.Run();
    return;
}

if (args.Length == 1 && args[0] == "--flight-control")
{
    FlightControlChecks.Run();
    return;
}

if (args.Length == 1 && args[0] == "--mission-compiler")
{
    MissionCommandCompilerChecks.Run();
    return;
}

if (args.Length == 1 && args[0] == "--battery-assessment")
{
    BatteryAssessmentChecks.Run();
    await AiAssessmentChecks.RunAsync();
    return;
}

if (args.Length == 2 && args[0] == "--flight-preparation")
{
    await FlightPreparationChecks.RunAsync(Path.GetFullPath(args[1]));
    return;
}

if (args.Length == 2 && args[0] == "--drone-connections")
{
    await DroneConnectionChecks.RunAsync(Path.GetFullPath(args[1]));
    return;
}

if (args.Length == 1 && args[0] == "--license-documents")
{
    await LicenseDocumentChecks.RunAsync();
    return;
}

if(args.Length==1&&args[0]=="--media-access")
{
    await UserMediaAccessChecks.RunAsync();return;
}

if (args.Length == 2 && args[0] == "--license-workflow")
{
    await LicenseWorkflowChecks.RunAsync(Path.GetFullPath(args[1]));
    return;
}

//if (args.Length == 2 && args[0] == "--mission-approval")
//{
//    await MissionApprovalChecks.RunAsync(Path.GetFullPath(args[1]));
//    return;
//}

//if (args.Length == 1 && args[0] == "--mission-weather")
//{
//    await MissionWeatherChecks.RunAsync();
//    return;
//}

if (args.Length >= 1 && args[0] == "--mission-geometry")
{
    MissionGeometryChecks.Run(args.Length > 1 ? args[1] : null);
    return;
}

// Offline checks for the current JWT API. No database or external identity provider is used.
var passed = 0;
void Check(bool condition, string name)
{
    if (!condition) throw new InvalidOperationException("FAIL: " + name);
    Console.WriteLine("PASS: " + name);
    passed++;
}
foreach (var role in new[] { "Admin", "SystemAdmin", "OperationsManager", "operations_manager", "operation_manager" })
    Check(CanonicalRoles.Normalize(role) == "operation_manager", "Manager normalization: " + role);
Check(CanonicalRoles.Normalize("Pilot") == "uav_operator", "Legacy pilot normalization");
foreach (var action in new[] { "GetAll", "GetDetail", "Approve", "Reject" })
{
    var method = typeof(PilotRegistrationController).GetMethod(action)!;
    Check(method.GetCustomAttribute<AuthorizeAttribute>()?.Roles == "operation_manager"
        && method.GetCustomAttribute<AllowAnonymousAttribute>() is null,
        "Registration review requires manager: " + action);
}
Check(typeof(AvatarController).GetCustomAttribute<AuthorizeAttribute>() is not null,
    "Avatar controller requires authentication");
Check(!typeof(AvatarController).GetMethods().Any(m => m.GetCustomAttribute<AllowAnonymousAttribute>() is not null),
    "No anonymous avatar actions");
Check(typeof(PilotUpdateRequestsController).GetCustomAttribute<AuthorizeAttribute>() is not null,
    "License history and evidence require authentication");
Check(typeof(PilotUpdateRequestsController).GetMethod("Submit")!.GetCustomAttribute<AuthorizeAttribute>()?.Roles == "uav_operator",
    "Only operators can submit license changes");
Check(typeof(PilotUpdateRequestsController).GetMethod("Approve")!.GetCustomAttribute<AuthorizeAttribute>()?.Roles == "operation_manager",
    "Only managers can review license changes");
Check(typeof(PilotUpdateRequestsController).GetMethod("Reject")!.GetCustomAttribute<AuthorizeAttribute>()?.Roles == "operation_manager",
    "Only managers can reject license changes");
Check(typeof(PilotUpdateRequestsController).GetCustomAttribute<Microsoft.AspNetCore.Mvc.RouteAttribute>()?.Template == "api/users/pilot-update-requests",
    "License requests use the canonical users route");
Check(!typeof(PilotUpdateRequestsController).Assembly.GetTypes().Any(t => t.GetCustomAttribute<Microsoft.AspNetCore.Mvc.RouteAttribute>()?.Template == "api/license-changes"),
    "Duplicate license-changes API has been removed");
Check(typeof(OperatorCredentialsController).GetCustomAttribute<AuthorizeAttribute>()?.Roles == "operation_manager",
    "Other operators' credentials and avatars require manager authorization");
Check(typeof(FlightCompletionIntegrationController).GetCustomAttribute<IntegrationAuthorizeAttribute>() is not null,
    "Flight completion events require trusted integration credentials");
Check(typeof(PostFlightController).GetMethod("FinalizeFlight")!.GetCustomAttribute<AuthorizeAttribute>()?.Roles?.Contains("operation_manager") == true &&
      typeof(PostFlightController).GetMethod("RegenerateReport")!.GetCustomAttribute<AuthorizeAttribute>()?.Roles?.Contains("operation_manager") == true,
    "Only managers can manually process or regenerate post-flight reports");
Check(typeof(UavController).GetMethod("Delete")!.GetCustomAttribute<AuthorizeAttribute>()?.Roles?.Contains("uav_operator") == true,
    "Pilots can call the UAV deletion endpoint for ownership-checked deletion");
var uavImageUpload = typeof(UavController).GetMethod("UploadOrReplaceImage")!;
Check(uavImageUpload.GetCustomAttributes<Microsoft.AspNetCore.Mvc.HttpPostAttribute>().Any(x => x.Template == "{id:guid}/image") &&
      uavImageUpload.GetCustomAttributes<Microsoft.AspNetCore.Mvc.HttpPutAttribute>().Any(x => x.Template == "{id:guid}/image"),
    "UAV image upload and replacement share the documented image route");
Check(typeof(UavController).GetMethod("GetImage")!.GetCustomAttribute<AllowAnonymousAttribute>() is not null,
    "UAV image display endpoint can be used directly by an image element");
var validator = new CreatePilotRegistrationValidator();
var today = DateOnly.FromDateTime(DateTime.UtcNow);
CreatePilotRegistrationRequest Valid() => new()
{
    FullName = "Test Pilot", Email = "pilot@example.com", Password = "Test-password-123!",
    DroneType = "Multirotor", PilotLicenseNo = "LICENSE-123", UsagePurpose = "Survey",
    DateOfBirth = today.AddYears(-25), LicenseIssuedDate = today.AddDays(-30),
    LicenseExpiredDate = today.AddYears(1), ExperienceYears = 1
};
Check(validator.Validate(Valid()).IsValid, "Valid adult pilot application accepted");
var request = Valid(); request.DateOfBirth = today.AddYears(-17);
Check(!validator.Validate(request).IsValid, "Underage applicant rejected");
request = Valid(); request.LicenseExpiredDate = today.AddDays(-1);
Check(!validator.Validate(request).IsValid, "Expired license rejected");
request = Valid(); request.LicenseIssuedDate = today.AddYears(2);
Check(!validator.Validate(request).IsValid, "Reversed license dates rejected");
request = Valid(); request.Password = "short";
Check(!validator.Validate(request).IsValid, "Short password rejected");
passed += await UavReviewChecks.RunAsync();
passed += await UavImageChecks.RunAsync();
passed += await GeofenceServiceChecks.RunAsync();
passed += await GoogleLoginChecks.RunAsync();
passed += await PilotActivationChecks.RunAsync();
Console.WriteLine($"{passed} current auth contract checks passed. Legacy Firebase session checks are archived and were not executed.");
