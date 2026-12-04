using Microsoft.AspNetCore.Mvc;
using AudioAnalyzer.Api.Services;
using AudioAnalyzer.Api.Models;

namespace AudioAnalyzer.Api.Controllers;

[ApiController]
[Route("api/[controller]")]
public class AudioController : ControllerBase
{
    private readonly AudioAnalysisService _analysisService;
    private readonly ILogger<AudioController> _logger;
    private readonly string _uploadPath;
    private const long MaxFileSize = 10 * 1024 * 1024; // 10MB

    public AudioController(
        AudioAnalysisService analysisService,
        ILogger<AudioController> logger,
        IWebHostEnvironment environment)
    {
        _analysisService = analysisService;
        _logger = logger;
        _uploadPath = Path.Combine(environment.ContentRootPath, "uploads");
        
        if (!Directory.Exists(_uploadPath))
        {
            Directory.CreateDirectory(_uploadPath);
        }
    }

    [HttpPost("analyze")]
    [RequestSizeLimit(MaxFileSize)]
    public async Task<ActionResult<AudioAnalysisResult>> AnalyzeAudio(IFormFile file)
    {
        if (file == null || file.Length == 0)
        {
            return BadRequest(new { error = "No file uploaded" });
        }

        if (file.Length > MaxFileSize)
        {
            return BadRequest(new { error = $"File size exceeds maximum of {MaxFileSize / 1024 / 1024}MB" });
        }

        var allowedExtensions = new[] { ".mp3", ".wav", ".m4a", ".flac" };
        var extension = Path.GetExtension(file.FileName).ToLowerInvariant();
        
        if (!allowedExtensions.Contains(extension))
        {
            return BadRequest(new { error = "Invalid file format. Supported formats: MP3, WAV, M4A, FLAC" });
        }

        var fileName = $"{Guid.NewGuid()}{extension}";
        var filePath = Path.Combine(_uploadPath, fileName);

        try
        {
            // Save uploaded file
            using (var stream = new FileStream(filePath, FileMode.Create))
            {
                await file.CopyToAsync(stream);
            }

            _logger.LogInformation("Analyzing audio file: {FileName}", file.FileName);

            // Analyze audio
            var result = await _analysisService.AnalyzeAudioAsync(filePath);

            _logger.LogInformation("Analysis complete. Duration: {Duration}s, BPM: {Bpm}, Timeline points: {Count}",
                result.Duration, result.Bpm, result.Timeline.Count);

            return Ok(result);
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Error analyzing audio file");
            return StatusCode(500, new { error = "Error analyzing audio file", details = ex.Message });
        }
        finally
        {
            // Clean up uploaded file
            if (System.IO.File.Exists(filePath))
            {
                try
                {
                    System.IO.File.Delete(filePath);
                }
                catch (Exception ex)
                {
                    _logger.LogWarning(ex, "Failed to delete temporary file: {FilePath}", filePath);
                }
            }
        }
    }

    [HttpGet("health")]
    public IActionResult Health()
    {
        return Ok(new { status = "healthy", timestamp = DateTime.UtcNow });
    }
}

