using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.Filters;

namespace PlaylistPlayer.Api.Services;

// Runs before model binding so unauthorized callers get 403 regardless of the request body.
[AttributeUsage(AttributeTargets.Method | AttributeTargets.Class)]
public sealed class RequireAdminOrLanAttribute : Attribute, IAuthorizationFilter
{
    public void OnAuthorization(AuthorizationFilterContext context)
    {
        var httpContext = context.HttpContext;
        var configuration = httpContext.RequestServices.GetRequiredService<IConfiguration>();
        if (AdminRequestAuthorizer.IsAuthorized(httpContext, configuration))
            return;

        var logger = httpContext.RequestServices.GetRequiredService<ILogger<RequireAdminOrLanAttribute>>();
        logger.LogWarning("Rejected {Method} {Path} from {ClientIp}",
            httpContext.Request.Method,
            httpContext.Request.Path,
            AdminRequestAuthorizer.GetClientIp(httpContext)?.ToString() ?? "unknown");
        context.Result = new StatusCodeResult(StatusCodes.Status403Forbidden);
    }
}
