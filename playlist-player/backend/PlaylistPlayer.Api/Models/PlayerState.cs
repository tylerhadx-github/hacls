namespace PlaylistPlayer.Api.Models;

public class PlayerState
{
    public bool Playing { get; set; }
    public string? CurrentSong { get; set; }
    public double Position { get; set; }
    public double Duration { get; set; }
    public string? Playlist { get; set; }
    public int Volume { get; set; } = 80;
}

