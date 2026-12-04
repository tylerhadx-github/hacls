using Microsoft.AspNetCore.Mvc;
using Microsoft.Net.Http.Headers;
using PlaylistPlayer.Api.Services;

namespace PlaylistPlayer.Api.Controllers;

[ApiController]
[Route("api/[controller]")]
public class StreamController : ControllerBase
{
    private readonly NowPlayingService _nowPlayingService;
    private readonly ILogger<StreamController> _logger;

    public StreamController(NowPlayingService nowPlayingService, ILogger<StreamController> logger)
    {
        _nowPlayingService = nowPlayingService;
        _logger = logger;
    }

    [HttpGet("current")]
    [HttpHead("current")]
    public IActionResult StreamCurrent()
    {
        var state = _nowPlayingService.GetCurrentState();
        if (string.IsNullOrEmpty(state.SongFilename))
        {
            return NotFound("No song currently playing");
        }

        var filePath = _nowPlayingService.GetSongFilePath(state.SongFilename);
        if (filePath == null)
        {
            return NotFound($"Song file not found: {state.SongFilename}");
        }

        // The current song changes over time, so never cache this URL
        Response.Headers.CacheControl = "no-store";
        return StreamFile(filePath);
    }

    [HttpGet("{filename}")]
    [HttpHead("{filename}")]
    public IActionResult Stream(string filename)
    {
        // Decode URL-encoded filename
        var decodedFilename = Uri.UnescapeDataString(filename);

        // Security: prevent path traversal
        if (!NowPlayingService.IsBareFilename(decodedFilename))
        {
            return BadRequest("Invalid filename");
        }

        var filePath = _nowPlayingService.GetSongFilePath(decodedFilename);
        if (filePath == null)
        {
            _logger.LogWarning("Song file not found: {Filename} (decoded from: {Original})", decodedFilename, filename);
            return NotFound();
        }

        Response.Headers.CacheControl = "public, max-age=3600";
        return StreamFile(filePath);
    }

    private IActionResult StreamFile(string filePath)
    {
        var fileInfo = new FileInfo(filePath);
        var lastWriteUtc = fileInfo.LastWriteTimeUtc;
        var etag = new EntityTagHeaderValue($"\"{fileInfo.Length:x}-{lastWriteUtc.Ticks:x}\"");

        return PhysicalFile(
            filePath,
            GetContentType(filePath),
            lastModified: new DateTimeOffset(lastWriteUtc),
            entityTag: etag,
            enableRangeProcessing: true);
    }

    private string GetContentType(string filePath)
    {
        var extension = Path.GetExtension(filePath).ToLowerInvariant();
        return extension switch
        {
            ".mp3" => "audio/mpeg",
            ".wav" => "audio/wav",
            ".m4a" => "audio/mp4",
            ".flac" => "audio/flac",
            _ => "application/octet-stream"
        };
    }
}
