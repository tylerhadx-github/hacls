namespace PlaylistPlayer.Api.Models;

public class SongMapping
{
    public string Payload { get; set; } = string.Empty;
    public string Filename { get; set; } = string.Empty;
    public string Title { get; set; } = string.Empty;
    public double Duration { get; set; } = 0;
}

