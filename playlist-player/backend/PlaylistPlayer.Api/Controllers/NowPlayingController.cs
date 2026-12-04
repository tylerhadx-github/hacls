using System.Text.Json;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.Mvc;
using PlaylistPlayer.Api.Models;
using PlaylistPlayer.Api.Services;

namespace PlaylistPlayer.Api.Controllers;

[ApiController]
[Route("api/[controller]")]
public class NowPlayingController : ControllerBase
{
    private static readonly TimeSpan HeartbeatInterval = TimeSpan.FromSeconds(5);
    private static readonly JsonSerializerOptions SseJsonOptions = new(JsonSerializerDefaults.Web);

    private readonly NowPlayingService _nowPlayingService;
    private readonly ILogger<NowPlayingController> _logger;

    private readonly IHostApplicationLifetime _applicationLifetime;

    public NowPlayingController(
        NowPlayingService nowPlayingService,
        ILogger<NowPlayingController> logger,
        IHostApplicationLifetime applicationLifetime)
    {
        _nowPlayingService = nowPlayingService;
        _logger = logger;
        _applicationLifetime = applicationLifetime;
    }

    [HttpGet("state")]
    public ActionResult<NowPlayingState> GetState()
    {
        return Ok(_nowPlayingService.GetCurrentState());
    }

    [HttpGet("events")]
    public async Task<IActionResult> GetEvents()
    {
        var clientKey = AdminRequestAuthorizer.GetClientIp(HttpContext)?.ToString() ?? "unknown";
        var result = _nowPlayingService.TrySubscribe(clientKey, out var subscription);
        if (result == SubscribeResult.ClientLimit)
        {
            _logger.LogWarning("Rejected SSE client {Client}: per-client limit of {Max} reached", clientKey, NowPlayingService.MaxSubscribersPerClient);
            return StatusCode(StatusCodes.Status429TooManyRequests);
        }
        if (result != SubscribeResult.Subscribed || subscription == null)
        {
            _logger.LogWarning("Rejected SSE client: subscriber limit of {Max} reached", NowPlayingService.MaxSubscribers);
            return StatusCode(StatusCodes.Status503ServiceUnavailable);
        }

        using var _ = subscription;
        // Also end the stream on application shutdown so a container restart is not held up by open SSE connections.
        using var linkedCts = CancellationTokenSource.CreateLinkedTokenSource(
            HttpContext.RequestAborted, _applicationLifetime.ApplicationStopping);
        var cancellationToken = linkedCts.Token;
        Response.ContentType = "text/event-stream";
        Response.Headers.CacheControl = "no-cache";
        Response.Headers["X-Accel-Buffering"] = "no";
        HttpContext.Features.Get<IHttpResponseBodyFeature>()?.DisableBuffering();

        try
        {
            await WriteStateEventAsync(_nowPlayingService.GetCurrentState(), cancellationToken);

            while (!cancellationToken.IsCancellationRequested)
            {
                NowPlayingState? latest = null;
                using (var heartbeatCts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken))
                {
                    heartbeatCts.CancelAfter(HeartbeatInterval);
                    try
                    {
                        if (!await subscription.Reader.WaitToReadAsync(heartbeatCts.Token))
                            break;

                        while (subscription.Reader.TryRead(out var state))
                        {
                            latest = state;
                        }
                    }
                    catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
                    {
                        // Heartbeat interval elapsed with no state change
                    }
                }

                await WriteStateEventAsync(latest ?? _nowPlayingService.GetCurrentState(), cancellationToken);
            }
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            // Client disconnected
        }

        return new EmptyResult();
    }

    private async Task WriteStateEventAsync(NowPlayingState state, CancellationToken cancellationToken)
    {
        var json = JsonSerializer.Serialize(state, SseJsonOptions);
        await Response.WriteAsync($"event: state\ndata: {json}\n\n", cancellationToken);
        await Response.Body.FlushAsync(cancellationToken);
    }

    [HttpGet("mappings")]
    public ActionResult<List<SongMapping>> GetMappings()
    {
        return Ok(_nowPlayingService.GetMappings());
    }

    [HttpPost("mappings")]
    [RequireAdminOrLan]
    public ActionResult UpdateMappings([FromBody] List<SongMapping> mappings)
    {
        var validationError = NowPlayingService.ValidateMappings(mappings);
        if (validationError != null)
        {
            return BadRequest(validationError);
        }

        _nowPlayingService.UpdateMappings(mappings);
        return Ok();
    }
}
