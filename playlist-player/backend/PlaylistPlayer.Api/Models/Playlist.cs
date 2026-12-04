namespace PlaylistPlayer.Api.Models;

public class Playlist
{
    public string Name { get; set; } = string.Empty;
    public List<Song> Songs { get; set; } = new();
}

