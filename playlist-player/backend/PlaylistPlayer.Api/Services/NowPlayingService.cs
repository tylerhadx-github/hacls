using PlaylistPlayer.Api.Models;
using System.Globalization;
using System.Text.Json;
using System.Threading.Channels;
using NAudio.Wave;

namespace PlaylistPlayer.Api.Services;

public class NowPlayingService : IDisposable
{
    public const int MaxSubscribers = 200;
    public const int MaxSubscribersPerClient = 10;
    private const double RestartDebounceSeconds = 3.0;
    private const int SubscriberQueueCapacity = 8;
    private const double DefaultDurationSeconds = 180.0;
    private const double DefaultLightStartupOffsetSeconds = 2.0;
    private const double MaxLightStartupOffsetSeconds = 15.0;
    private const int MaxMappings = 500;
    private const double MaxMappingDurationSeconds = 86400;
    private const double MaxTimerDueSeconds = 86400;
    private static readonly JsonSerializerOptions MappingJsonOptions = new() { PropertyNameCaseInsensitive = true };
    private static readonly DateTime UtcMinValue = DateTime.SpecifyKind(DateTime.MinValue, DateTimeKind.Utc);

    private readonly ILogger<NowPlayingService> _logger;
    private readonly string _mappingsPath;
    private readonly string _songsPath;
    private readonly string _fullSongsRoot;

    private readonly object _stateLock = new();
    private readonly object _saveLock = new();
    private List<SongMapping> _mappings = new();
    private string? _currentPayload;
    private string? _currentSong;
    private DateTime _lastUpdate = UtcMinValue;
    private DateTime _songStartTime = UtcMinValue;

    private readonly object _subscribersLock = new();
    private readonly Dictionary<Guid, Subscriber> _subscribers = new();
    private readonly Dictionary<string, int> _subscribersPerClient = new();
    private readonly Timer _songEndTimer;
    private bool _disposed;

    public double LightStartupOffsetSeconds { get; }

    public NowPlayingService(IConfiguration configuration, ILogger<NowPlayingService> logger)
    {
        _logger = logger;
        _mappingsPath = Path.Combine(
            configuration["PLAYLISTS_PATH"] ?? "/app/playlists",
            "song-mappings.json"
        );
        _songsPath = configuration["SONGS_PATH"] ?? "/app/songs";
        _fullSongsRoot = Path.GetFullPath(_songsPath);
        if (!_fullSongsRoot.EndsWith(Path.DirectorySeparatorChar))
        {
            _fullSongsRoot += Path.DirectorySeparatorChar;
        }

        LightStartupOffsetSeconds = ReadLightStartupOffset(configuration["LIGHT_STARTUP_OFFSET_SECONDS"]);
        _logger.LogInformation("Light startup offset: {Offset}s", LightStartupOffsetSeconds);

        _songEndTimer = new Timer(_ => OnSongEndTimer(), null, Timeout.Infinite, Timeout.Infinite);
        LoadMappings();
    }

    private double ReadLightStartupOffset(string? configured)
    {
        if (string.IsNullOrWhiteSpace(configured))
            return DefaultLightStartupOffsetSeconds;

        if (!double.TryParse(configured, NumberStyles.Float, CultureInfo.InvariantCulture, out var value) || !double.IsFinite(value))
        {
            _logger.LogWarning("Invalid LIGHT_STARTUP_OFFSET_SECONDS value {Value}, using {Default}s", configured, DefaultLightStartupOffsetSeconds);
            return DefaultLightStartupOffsetSeconds;
        }

        return Math.Clamp(value, 0, MaxLightStartupOffsetSeconds);
    }

    public void HandleSongPayload(string payload)
    {
        if (string.IsNullOrEmpty(payload))
            return;

        lock (_stateLock)
        {
            var now = DateTime.UtcNow;

            // A repeat of the same payload counts as a new play if the previous play already finished,
            // or if it arrives at least RestartDebounceSeconds after the current play started (a manual
            // restart from Home Assistant). Quicker repeats are duplicate MQTT deliveries and are debounced.
            var isNewSong = _currentPayload != payload
                || !IsSongInProgressLocked(now)
                || (now - _songStartTime).TotalSeconds >= RestartDebounceSeconds;
            _currentPayload = payload;
            _lastUpdate = now;

            if (isNewSong)
            {
                _songStartTime = now;
            }

            var mapping = FindMappingLocked(payload);
            if (mapping != null)
            {
                _currentSong = mapping.Filename;
                _logger.LogInformation("Song payload received: {Payload} -> {Song} (start {StartTime:O}, new play: {IsNew})",
                    payload, mapping.Title, _songStartTime, isNewSong);
            }
            else
            {
                _logger.LogWarning("Unknown song payload: {Payload}", payload);
                _currentSong = null;
            }

            ScheduleSongEndLocked(now);
        }

        Broadcast();
    }

    public NowPlayingState GetCurrentState()
    {
        lock (_stateLock)
        {
            return BuildStateLocked(DateTime.UtcNow);
        }
    }

    private NowPlayingState BuildStateLocked(DateTime now)
    {
        var mapping = _currentPayload != null ? FindMappingLocked(_currentPayload) : null;
        var hasStarted = _currentSong != null && _songStartTime != default;
        var duration = hasStarted ? GetCurrentDurationLocked() : 0;
        var effectiveStart = _songStartTime == default
            ? UtcMinValue
            : _songStartTime.AddSeconds(LightStartupOffsetSeconds);

        double currentPosition = 0;
        if (hasStarted && now >= effectiveStart)
        {
            currentPosition = Math.Clamp((now - effectiveStart).TotalSeconds, 0, duration);
        }

        return new NowPlayingState
        {
            Payload = _currentPayload,
            SongFilename = _currentSong,
            SongTitle = mapping?.Title ?? _currentPayload ?? "No song playing",
            LastUpdate = _lastUpdate,
            StartTime = _songStartTime,
            CurrentPosition = currentPosition,
            IsPlaying = IsSongInProgressLocked(now),
            ServerTimeUtc = now,
            EffectiveStartTimeUtc = effectiveStart,
            Duration = duration,
            LightStartupOffsetSeconds = LightStartupOffsetSeconds
        };
    }

    private SongMapping? FindMappingLocked(string payload)
    {
        return _mappings.FirstOrDefault(m => string.Equals(m.Payload, payload, StringComparison.OrdinalIgnoreCase));
    }

    // Duration of the current song, falling back to a default when unknown
    private double GetCurrentDurationLocked()
    {
        var mapping = _currentPayload != null ? FindMappingLocked(_currentPayload) : null;
        return mapping is { Duration: > 0 } ? mapping.Duration : DefaultDurationSeconds;
    }

    // True only while the lights have not yet run past the startup offset plus the song duration
    private bool IsSongInProgressLocked(DateTime now)
    {
        if (_currentSong == null || _songStartTime == default)
            return false;

        return (now - _songStartTime).TotalSeconds < LightStartupOffsetSeconds + GetCurrentDurationLocked();
    }

    private void ScheduleSongEndLocked(DateTime now)
    {
        if (_disposed)
            return;

        if (!IsSongInProgressLocked(now))
        {
            _songEndTimer.Change(Timeout.Infinite, Timeout.Infinite);
            return;
        }

        var remainingSeconds = LightStartupOffsetSeconds + GetCurrentDurationLocked() - (now - _songStartTime).TotalSeconds;
        // Small margin so the callback observes the song as ended; the cap keeps Timer.Change in range
        // and the callback reschedules if the song is still playing.
        var dueSeconds = Math.Clamp(remainingSeconds + 0.05, 0, MaxTimerDueSeconds);

        _songEndTimer.Change(TimeSpan.FromSeconds(dueSeconds), Timeout.InfiniteTimeSpan);
    }

    private void OnSongEndTimer()
    {
        try
        {
            lock (_stateLock)
            {
                var now = DateTime.UtcNow;
                if (IsSongInProgressLocked(now))
                {
                    ScheduleSongEndLocked(now);
                    return;
                }

                _logger.LogInformation("Song ended: {Payload}", _currentPayload);
            }

            Broadcast();
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Error handling song end notification");
        }
    }

    // Subscribes a client identified by clientKey (its IP). Returns the global-cap or per-client-cap
    // failure instead of a subscription when a limit is reached.
    public SubscribeResult TrySubscribe(string clientKey, out NowPlayingSubscription? subscription)
    {
        subscription = null;
        lock (_subscribersLock)
        {
            if (_disposed || _subscribers.Count >= MaxSubscribers)
                return SubscribeResult.GlobalLimit;

            _subscribersPerClient.TryGetValue(clientKey, out var clientCount);
            if (clientCount >= MaxSubscribersPerClient)
                return SubscribeResult.ClientLimit;

            var channel = Channel.CreateBounded<NowPlayingState>(new BoundedChannelOptions(SubscriberQueueCapacity)
            {
                FullMode = BoundedChannelFullMode.DropOldest,
                SingleReader = true,
                SingleWriter = false
            });
            var id = Guid.NewGuid();
            _subscribers[id] = new Subscriber(channel, clientKey);
            _subscribersPerClient[clientKey] = clientCount + 1;
            subscription = new NowPlayingSubscription(channel.Reader, () => Unsubscribe(id));
            return SubscribeResult.Subscribed;
        }
    }

    private void Unsubscribe(Guid id)
    {
        lock (_subscribersLock)
        {
            if (_subscribers.Remove(id, out var subscriber))
            {
                subscriber.Channel.Writer.TryComplete();
                if (_subscribersPerClient.TryGetValue(subscriber.ClientKey, out var count) && count > 1)
                {
                    _subscribersPerClient[subscriber.ClientKey] = count - 1;
                }
                else
                {
                    _subscribersPerClient.Remove(subscriber.ClientKey);
                }
            }
        }
    }

    private void Broadcast()
    {
        var state = GetCurrentState();
        lock (_subscribersLock)
        {
            foreach (var subscriber in _subscribers.Values)
            {
                subscriber.Channel.Writer.TryWrite(state);
            }
        }
    }

    // Returns the full path of a mapped song inside the songs folder, or null.
    public string? GetSongFilePath(string? filename)
    {
        if (!IsBareFilename(filename))
            return null;

        string? storedFilename;
        lock (_stateLock)
        {
            // Open the exact filename stored in the mapping, so a case-insensitive match
            // still resolves to the correctly cased file on a case-sensitive filesystem.
            storedFilename = _mappings
                .FirstOrDefault(m => string.Equals(m.Filename, filename, StringComparison.OrdinalIgnoreCase))
                ?.Filename;
        }

        return storedFilename == null ? null : ResolveContainedPath(storedFilename);
    }

    public static bool IsBareFilename(string? filename)
    {
        if (string.IsNullOrWhiteSpace(filename))
            return false;

        return Path.GetFileName(filename) == filename
            && !filename.Contains('/')
            && !filename.Contains('\\')
            && !filename.Contains("..");
    }

    private string? ResolveContainedPath(string filename)
    {
        if (!IsBareFilename(filename))
            return null;

        try
        {
            var fullTarget = Path.GetFullPath(Path.Combine(_fullSongsRoot, filename));
            var comparison = OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal;
            if (!fullTarget.StartsWith(_fullSongsRoot, comparison))
                return null;

            if (!File.Exists(fullTarget))
                return null;

            // A symlink inside the songs folder must not lead outside it.
            var linkTarget = new FileInfo(fullTarget).ResolveLinkTarget(returnFinalTarget: true);
            if (linkTarget != null && !IsInsideSongsRoot(linkTarget.FullName, comparison))
            {
                _logger.LogWarning("Rejected song file {Filename}: symlink target is outside the songs folder", filename);
                return null;
            }

            return fullTarget;
        }
        catch (Exception ex) when (ex is ArgumentException or NotSupportedException or PathTooLongException or IOException or UnauthorizedAccessException)
        {
            return null;
        }
    }

    private bool IsInsideSongsRoot(string fullPath, StringComparison comparison)
    {
        if (fullPath.StartsWith(_fullSongsRoot, comparison))
            return true;

        // The songs folder itself may be reached through a symlink; accept targets inside its real location.
        var realRoot = new DirectoryInfo(_fullSongsRoot.TrimEnd(Path.DirectorySeparatorChar)).ResolveLinkTarget(returnFinalTarget: true)?.FullName;
        if (realRoot == null)
            return false;

        if (!realRoot.EndsWith(Path.DirectorySeparatorChar))
        {
            realRoot += Path.DirectorySeparatorChar;
        }
        return fullPath.StartsWith(realRoot, comparison);
    }

    private void LoadMappings()
    {
        List<SongMapping> mappings;
        var created = false;
        // Never overwrite a file that exists but could not be read; the operator may want to fix it.
        var loadFailed = false;
        try
        {
            if (File.Exists(_mappingsPath))
            {
                var json = File.ReadAllText(_mappingsPath);
                var loaded = JsonSerializer.Deserialize<List<SongMapping>>(json, MappingJsonOptions) ?? new();
                mappings = loaded
                    .Where(m => m != null && !string.IsNullOrWhiteSpace(m.Payload) && !string.IsNullOrWhiteSpace(m.Filename))
                    .ToList();
                var dropped = loaded.Count - mappings.Count;
                if (dropped > 0)
                {
                    _logger.LogWarning("Ignored {Count} song mapping(s) with an empty payload or filename", dropped);
                }
                _logger.LogInformation("Loaded {Count} song mappings", mappings.Count);
            }
            else
            {
                mappings = CreateDefaultMappings();
                created = true;
            }
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Failed to load song mappings, using defaults (the file on disk is left untouched)");
            mappings = CreateDefaultMappings();
            loadFailed = true;
        }

        var changed = DetectDurations(mappings);
        lock (_stateLock)
        {
            _mappings = mappings;
        }

        if (!loadFailed && (created || changed))
        {
            SaveMappings(mappings);
        }

        if (created)
        {
            _logger.LogInformation("Created default song mappings");
        }
    }

    // Fills in missing durations. Returns true when at least one duration was newly detected from a file.
    private bool DetectDurations(List<SongMapping> mappings)
    {
        var changed = false;
        foreach (var mapping in mappings)
        {
            // Skip if duration is already set (from JSON)
            if (mapping.Duration > 0)
            {
                continue;
            }

            var filePath = ResolveContainedPath(mapping.Filename);
            if (filePath == null)
            {
                _logger.LogWarning("Song file not found: {Filename}, using default duration {Duration}s", mapping.Filename, DefaultDurationSeconds);
                mapping.Duration = DefaultDurationSeconds;
                continue;
            }

            var detected = TryReadDurationWithTagLib(filePath) ?? TryReadDurationWithNAudio(filePath);
            if (detected is > 0)
            {
                mapping.Duration = detected.Value;
                changed = true;
                _logger.LogInformation("Detected duration for {Song}: {Duration}s", mapping.Title, mapping.Duration);
            }
            else
            {
                _logger.LogWarning("Could not detect duration for {Filename}, using default duration {Duration}s", mapping.Filename, DefaultDurationSeconds);
                mapping.Duration = DefaultDurationSeconds;
            }
        }

        return changed;
    }

    private double? TryReadDurationWithTagLib(string filePath)
    {
        try
        {
            using var file = TagLib.File.Create(filePath);
            var seconds = file.Properties?.Duration.TotalSeconds ?? 0;
            return seconds > 0 ? seconds : null;
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "TagLib could not read duration for {FilePath}", filePath);
            return null;
        }
    }

    // NAudio's MP3 decoder depends on Windows codecs, so this fallback usually only works on Windows.
    private double? TryReadDurationWithNAudio(string filePath)
    {
        try
        {
            using var reader = new AudioFileReader(filePath);
            var seconds = reader.TotalTime.TotalSeconds;
            return seconds > 0 ? seconds : null;
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "NAudio could not read duration for {FilePath}", filePath);
            return null;
        }
    }

    private void SaveMappings(List<SongMapping> mappings)
    {
        lock (_saveLock)
        {
            try
            {
                var directory = Path.GetDirectoryName(_mappingsPath);
                if (!string.IsNullOrEmpty(directory) && !Directory.Exists(directory))
                {
                    Directory.CreateDirectory(directory);
                }

                var options = new JsonSerializerOptions { WriteIndented = true };
                var json = JsonSerializer.Serialize(mappings, options);
                File.WriteAllText(_mappingsPath, json);
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "Failed to save song mappings");
            }
        }
    }

    private List<SongMapping> CreateDefaultMappings()
    {
        return new List<SongMapping>
        {
            new SongMapping { Payload = "carol_of_the_bells", Filename = "Carol_of_the_Bells.mp3", Title = "Carol of the Bells" },
            new SongMapping { Payload = "12_days_redneck", Filename = "12_redneck_days.mp3", Title = "Redneck 12 Days of Christmas" },
            new SongMapping { Payload = "chicken_song", Filename = "chicken_song.mp3", Title = "Chicken Song" },
            new SongMapping { Payload = "my_front_porch_looking_in", Filename = "my_front_porch_looking_in.mp3", Title = "My Front Porch Looking In" },
            new SongMapping { Payload = "drink_swear_steal_and_lie", Filename = "drink_swear_steal_and_lie.mp3", Title = "Drink Swear Steal and Lie" },
            new SongMapping { Payload = "start_an_f_16", Filename = "start_an_f_16.mp3", Title = "Start an F-16" },
            new SongMapping { Payload = "thunderstruck", Filename = "thunderstruck.mp3", Title = "Thunderstruck" }
        };
    }

    public List<SongMapping> GetMappings()
    {
        lock (_stateLock)
        {
            return _mappings.ToList();
        }
    }

    // Returns null when the mappings are valid, otherwise a reason suitable for a 400 response.
    public static string? ValidateMappings(List<SongMapping>? mappings)
    {
        if (mappings == null)
            return "Mappings are required";

        if (mappings.Count > MaxMappings)
            return $"At most {MaxMappings} mappings are allowed";

        for (var i = 0; i < mappings.Count; i++)
        {
            var mapping = mappings[i];
            if (mapping == null)
                return $"Mapping {i} is empty";
            if (string.IsNullOrWhiteSpace(mapping.Payload))
                return $"Mapping {i} has no payload";
            if (!IsBareFilename(mapping.Filename))
                return $"Mapping {i} has an invalid filename";
            if (!double.IsFinite(mapping.Duration) || mapping.Duration < 0 || mapping.Duration > MaxMappingDurationSeconds)
                return $"Mapping {i} has an invalid duration";
        }

        return null;
    }

    public void UpdateMappings(List<SongMapping> mappings)
    {
        var copy = mappings
            .Select(m => new SongMapping { Payload = m.Payload, Filename = m.Filename, Title = m.Title ?? string.Empty, Duration = m.Duration })
            .ToList();

        // Re-detect durations for any mappings that don't have them set
        DetectDurations(copy);

        lock (_stateLock)
        {
            _mappings = copy;
            var mapping = _currentPayload != null ? FindMappingLocked(_currentPayload) : null;
            if (_currentPayload != null)
            {
                _currentSong = mapping?.Filename;
            }
            ScheduleSongEndLocked(DateTime.UtcNow);
        }

        SaveMappings(copy);
        _logger.LogInformation("Updated song mappings ({Count} entries)", copy.Count);
        Broadcast();
    }

    public void Dispose()
    {
        lock (_stateLock)
        {
            _disposed = true;
            _songEndTimer.Dispose();
        }

        lock (_subscribersLock)
        {
            foreach (var subscriber in _subscribers.Values)
            {
                subscriber.Channel.Writer.TryComplete();
            }
            _subscribers.Clear();
            _subscribersPerClient.Clear();
        }
    }
}

public enum SubscribeResult
{
    Subscribed,
    GlobalLimit,
    ClientLimit
}

internal sealed record Subscriber(Channel<NowPlayingState> Channel, string ClientKey);

public sealed class NowPlayingSubscription : IDisposable
{
    private readonly Action _onDispose;
    private int _disposed;

    public NowPlayingSubscription(ChannelReader<NowPlayingState> reader, Action onDispose)
    {
        Reader = reader;
        _onDispose = onDispose;
    }

    public ChannelReader<NowPlayingState> Reader { get; }

    public void Dispose()
    {
        if (Interlocked.Exchange(ref _disposed, 1) == 0)
        {
            _onDispose();
        }
    }
}

public class NowPlayingState
{
    public string? Payload { get; set; }
    public string? SongFilename { get; set; }
    public string SongTitle { get; set; } = string.Empty;
    public DateTime LastUpdate { get; set; }
    public DateTime StartTime { get; set; }
    public double CurrentPosition { get; set; }
    public bool IsPlaying { get; set; }
    public DateTime ServerTimeUtc { get; set; }
    public DateTime EffectiveStartTimeUtc { get; set; }
    public double Duration { get; set; }
    public double LightStartupOffsetSeconds { get; set; }
}
