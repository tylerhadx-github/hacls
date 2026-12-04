using PlaylistPlayer.Api.Services;
using Serilog;

// Configure Serilog
Log.Logger = new LoggerConfiguration()
    .WriteTo.Console()
    .WriteTo.File(
        "/app/logs/playlist-player-.log",
        rollingInterval: RollingInterval.Day,
        retainedFileCountLimit: 7,
        outputTemplate: "{Timestamp:yyyy-MM-dd HH:mm:ss.fff zzz} [{Level:u3}] {Message:lj}{NewLine}{Exception}")
    .CreateLogger();

try
{
    Log.Information("Starting Playlist Player API");

    var builder = WebApplication.CreateBuilder(args);

    // Use Serilog for logging
    builder.Host.UseSerilog();

    // Configure port from environment variable (defaults to 5002)
    var port = Environment.GetEnvironmentVariable("PORT") ?? "5002";
    var urls = $"http://+:{port}";
    builder.WebHost.UseUrls(urls);
    Log.Information("Configured to listen on port {Port}", port);

    // Add services to the container
    builder.Services.AddControllers();
    builder.Services.AddEndpointsApiExplorer();
    builder.Services.AddSwaggerGen();

// Register application services
builder.Services.AddSingleton<NowPlayingService>();
builder.Services.AddHostedService<MqttListenerService>();

// Configure CORS. The frontend is served from the same origin, so production only
// permits read-only cross-origin access. Dev servers may also POST.
builder.Services.AddCors(options =>
{
    options.AddPolicy("AllowFrontend", policy =>
    {
        if (builder.Environment.IsDevelopment())
        {
            policy.WithOrigins("http://localhost:5173", "http://localhost:5174", "http://localhost:5000")
                  .WithMethods("GET", "HEAD", "POST")
                  .AllowAnyHeader();
        }
        else
        {
            policy.AllowAnyOrigin()
                  .WithMethods("GET", "HEAD")
                  .AllowAnyHeader();
        }
    });
});

var app = builder.Build();

// Configure the HTTP request pipeline
if (app.Environment.IsDevelopment())
{
    app.UseSwagger();
    app.UseSwaggerUI();
}

app.UseCors("AllowFrontend");
app.UseAuthorization();
app.MapControllers();

// Serve static files from wwwroot (for the Vue frontend)
app.UseStaticFiles();

// Fallback to index.html for SPA routing
app.MapFallbackToFile("index.html");

Log.Information("Playlist Player API started successfully");

app.Run();
}
catch (Exception ex)
{
    Log.Fatal(ex, "Application terminated unexpectedly");
    throw;
}
finally
{
    Log.CloseAndFlush();
}

