using MQTTnet;
using MQTTnet.Client;
using System.Text;

namespace PlaylistPlayer.Api.Services;

public class MqttListenerService : IHostedService, IDisposable
{
    private static readonly TimeSpan[] RetryDelays =
    {
        TimeSpan.FromSeconds(2),
        TimeSpan.FromSeconds(5),
        TimeSpan.FromSeconds(10),
        TimeSpan.FromSeconds(30)
    };

    // Safety net in case a disconnect notification is missed
    private static readonly TimeSpan ConnectionCheckInterval = TimeSpan.FromSeconds(30);

    private readonly IMqttClient _mqttClient;
    private readonly ILogger<MqttListenerService> _logger;
    private readonly NowPlayingService _nowPlayingService;
    private readonly string _brokerHost;
    private readonly int _brokerPort;
    private readonly string? _username;
    private readonly string? _password;
    private readonly string _listenTopic;
    private readonly SemaphoreSlim _disconnectSignal = new(0, 1);
    private CancellationTokenSource? _cancellationTokenSource;
    private Task? _connectionLoopTask;

    public MqttListenerService(
        IConfiguration configuration,
        ILogger<MqttListenerService> logger,
        NowPlayingService nowPlayingService)
    {
        _logger = logger;
        _nowPlayingService = nowPlayingService;
        _brokerHost = configuration["MQTT_HOST"] ?? configuration["MQTT_BROKER_HOST"] ?? "127.0.0.1";
        _brokerPort = int.Parse(configuration["MQTT_PORT"] ?? configuration["MQTT_BROKER_PORT"] ?? "1883");
        _username = configuration["MQTT_USERNAME"] ?? string.Empty;
        _password = configuration["MQTT_PASSWORD"] ?? string.Empty;
        _listenTopic = configuration["MQTT_LISTEN_TOPIC"] ?? "christmas/lights/play";
        
        if (string.IsNullOrEmpty(_username) || string.IsNullOrEmpty(_password))
        {
            _logger.LogWarning("MQTT credentials not configured. Please set MQTT_USERNAME and MQTT_PASSWORD environment variables.");
        }

        var factory = new MqttFactory();
        _mqttClient = factory.CreateMqttClient();
    }

    public Task StartAsync(CancellationToken cancellationToken)
    {
        _cancellationTokenSource = new CancellationTokenSource();
        var token = _cancellationTokenSource.Token;

        _mqttClient.ApplicationMessageReceivedAsync += e =>
        {
            try
            {
                var topic = e.ApplicationMessage.Topic;
                var payload = Encoding.UTF8.GetString(e.ApplicationMessage.PayloadSegment);
                _logger.LogInformation("MQTT message received: {Topic} = {Payload}", topic, payload);

                if (topic == _listenTopic)
                {
                    _logger.LogInformation("Processing song payload: {Payload}", payload);
                    _nowPlayingService.HandleSongPayload(payload);
                }
                else
                {
                    _logger.LogDebug("Ignoring message on topic: {Topic} (listening to {ListenTopic})", topic, _listenTopic);
                }
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "Error processing MQTT message");
            }
            return Task.CompletedTask;
        };

        _mqttClient.DisconnectedAsync += e =>
        {
            if (token.IsCancellationRequested)
                return Task.CompletedTask;

            _logger.LogWarning("MQTT client disconnected. Reason: {Reason}. Client was connected: {WasConnected}",
                e.Reason, e.ClientWasConnected);

            if (e.ClientWasConnected)
            {
                SignalDisconnect();
            }
            return Task.CompletedTask;
        };

        // The single connection loop owns every connect attempt, so disconnect events cannot start parallel loops
        _connectionLoopTask = Task.Run(() => ConnectionLoopAsync(token));
        return Task.CompletedTask;
    }

    private void SignalDisconnect()
    {
        try
        {
            _disconnectSignal.Release();
        }
        catch (SemaphoreFullException)
        {
            // A reconnect is already pending
        }
        catch (ObjectDisposedException)
        {
            // Service is shutting down
        }
    }

    private async Task ConnectionLoopAsync(CancellationToken cancellationToken)
    {
        var failures = 0;
        var attempt = 0;
        var isFirstAttempt = true;

        try
        {
            while (!cancellationToken.IsCancellationRequested)
            {
                if (_mqttClient.IsConnected)
                {
                    await _disconnectSignal.WaitAsync(ConnectionCheckInterval, cancellationToken);
                    continue;
                }

                if (!isFirstAttempt)
                {
                    var delay = RetryDelays[Math.Clamp(failures - 1, 0, RetryDelays.Length - 1)];
                    _logger.LogInformation("Reconnecting to MQTT broker in {Delay}s", delay.TotalSeconds);
                    await Task.Delay(delay, cancellationToken);
                }
                isFirstAttempt = false;

                attempt++;
                if (await TryConnectAndSubscribeAsync(attempt, cancellationToken))
                {
                    failures = 0;
                    attempt = 0;
                }
                else
                {
                    failures++;
                }
            }
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            // Stopping
        }
    }

    private async Task<bool> TryConnectAndSubscribeAsync(int attempt, CancellationToken cancellationToken)
    {
        try
        {
            var options = new MqttClientOptionsBuilder()
                .WithTcpServer(_brokerHost, _brokerPort)
                .WithCredentials(_username, _password)
                .WithClientId($"playlist-listener-{Guid.NewGuid()}")
                .WithTimeout(TimeSpan.FromSeconds(10))
                .Build();

            _logger.LogInformation("Attempting to connect to MQTT broker at {Host}:{Port} (attempt {Attempt})",
                _brokerHost, _brokerPort, attempt);

            var result = await _mqttClient.ConnectAsync(options, cancellationToken);
            if (result.ResultCode != MqttClientConnectResultCode.Success)
            {
                _logger.LogWarning("Failed to connect to MQTT broker. Result code: {ResultCode} (attempt {Attempt})",
                    result.ResultCode, attempt);
                return false;
            }

            _logger.LogInformation("Successfully connected to MQTT broker at {Host}:{Port}", _brokerHost, _brokerPort);

            var subscribeOptions = new MqttClientSubscribeOptionsBuilder()
                .WithTopicFilter(_listenTopic)
                .Build();

            var subscribeResult = await _mqttClient.SubscribeAsync(subscribeOptions, cancellationToken);
            _logger.LogInformation("Subscribed to MQTT topic: {Topic}. Result: {Result}",
                _listenTopic, subscribeResult.ReasonString ?? "Success");
            return true;
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception ex)
        {
            // Retries never stop, so only include the stack trace for the first few attempts
            if (attempt <= 3)
            {
                _logger.LogWarning(ex, "Exception while connecting to MQTT broker at {Host}:{Port} (attempt {Attempt}). Will retry...",
                    _brokerHost, _brokerPort, attempt);
            }
            else
            {
                _logger.LogWarning("Exception while connecting to MQTT broker at {Host}:{Port} (attempt {Attempt}): {Error}. Will retry...",
                    _brokerHost, _brokerPort, attempt, ex.Message);
            }

            // A failed subscribe can leave the client connected without a subscription
            if (_mqttClient.IsConnected)
            {
                try
                {
                    await _mqttClient.DisconnectAsync(cancellationToken: CancellationToken.None);
                }
                catch (Exception disconnectEx)
                {
                    _logger.LogDebug(disconnectEx, "Error disconnecting after failed subscribe");
                }
            }
            return false;
        }
    }

    public async Task StopAsync(CancellationToken cancellationToken)
    {
        _cancellationTokenSource?.Cancel();

        if (_connectionLoopTask != null)
        {
            try
            {
                await _connectionLoopTask.WaitAsync(cancellationToken);
            }
            catch (OperationCanceledException)
            {
                // Expected when stopping
            }
        }

        if (_mqttClient.IsConnected)
        {
            await _mqttClient.DisconnectAsync(cancellationToken: cancellationToken);
        }
    }

    public void Dispose()
    {
        _cancellationTokenSource?.Cancel();
        _cancellationTokenSource?.Dispose();
        _disconnectSignal.Dispose();
        _mqttClient?.Dispose();
    }
}
