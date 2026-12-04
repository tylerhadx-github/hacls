namespace PlaylistPlayer.Api.Models;

public class Song
{
    public string Filename { get; set; } = string.Empty;
    public string Title { get; set; } = string.Empty;
    public string? LightShowScript { get; set; }
}

